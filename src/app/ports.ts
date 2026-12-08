import { request } from "node:http";
import { Socket } from "node:net";

const HOSTS = ["127.0.0.1", "::1"];

function canConnect(host: string, port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new Socket();
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.connect(port, host);
  });
}

/** True if anything is listening on the port (IPv4 or IPv6 loopback). */
export async function isPortBusy(port: number): Promise<boolean> {
  const results = await Promise.all(HOSTS.map((h) => canConnect(h, port)));
  return results.some(Boolean);
}

/** First free port after `from` (exclusive), up to `tries` attempts. */
export async function findFreePort(from: number, tries = 30): Promise<number | undefined> {
  for (let p = from + 1; p <= Math.min(from + tries, 65535); p++) {
    if (!(await isPortBusy(p))) return p;
  }
  return undefined;
}

export interface HttpProbe {
  status: number;
  /** The page's <title>, if the response was HTML and had one. */
  title?: string;
  host: string;
}

function probeHost(host: string, port: number, path: string, timeoutMs: number, extra: Record<string, string>): Promise<HttpProbe | undefined> {
  return new Promise((resolve) => {
    const req = request({ host, port, path, method: "GET", timeout: timeoutMs, headers: { accept: "text/html", ...extra } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => {
        if (body.length < 64_000) body += c;
      });
      res.on("end", () => {
        const title = /<title[^>]*>([^<]*)<\/title>/i.exec(body)?.[1]?.trim();
        resolve({ status: res.statusCode ?? 0, title: title || undefined, host });
      });
      res.on("error", () => resolve({ status: res.statusCode ?? 0, host }));
    });
    req.on("timeout", () => {
      req.destroy();
      resolve(undefined);
    });
    req.on("error", () => resolve(undefined));
    req.end();
  });
}

/** Any HTTP response at all from the port (IPv4 first, then IPv6). */
export async function probeHttp(port: number, path = "/", timeoutMs = 3000, headers: Record<string, string> = {}): Promise<HttpProbe | undefined> {
  for (const host of HOSTS) {
    const r = await probeHost(host, port, path, timeoutMs, headers);
    if (r) return r;
  }
  return undefined;
}
