import { createReadStream, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { extname, join, normalize, resolve, sep } from "node:path";
import type { LogBuffer } from "./logs.js";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml",
  ".map": "application/json",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

export interface StaticServer {
  port: number;
  close(): Promise<void>;
}

function fileFor(root: string, urlPath: string): string | undefined {
  let path: string;
  try {
    path = decodeURIComponent(urlPath.split("?")[0]!.split("#")[0]!);
  } catch {
    return undefined;
  }
  const full = normalize(join(root, path));
  if (full !== root && !full.startsWith(root + sep)) return undefined; // no ../ escapes
  // /about → about.html, /docs/ → docs/index.html
  for (const candidate of [full, `${full}.html`, join(full, "index.html")]) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* try next */
    }
  }
  return undefined;
}

/** A small file server for plain HTML/CSS folders. Logs 4xx/5xx like a dev server would. */
export function startStaticServer(dir: string, port: number, logs: LogBuffer): Promise<StaticServer> {
  const root = resolve(dir);
  const sockets = new Set<Socket>();

  const server: Server = createServer((req, res) => {
    const file = req.method === "GET" || req.method === "HEAD" ? fileFor(root, req.url ?? "/") : undefined;
    if (!file) {
      const status = req.method === "GET" || req.method === "HEAD" ? 404 : 405;
      logs.write("err", `${req.method} ${req.url} ${status}\n`);
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(status === 404 ? "Not found" : "");
      return;
    }
    res.writeHead(200, {
      "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
      "cache-control": "no-store",
    });
    if (req.method === "HEAD") return void res.end();
    createReadStream(file)
      .on("error", () => res.destroy())
      .pipe(res);
  });

  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });

  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    // "::" with dual-stack accepts both 127.0.0.1 and ::1, so "localhost" works either way.
    server.listen({ port, host: "::", ipv6Only: false }, () => {
      server.off("error", reject);
      logs.write("out", `serving ${root} on port ${port}\n`);
      resolvePromise({
        port: (server.address() as AddressInfo).port,
        close: () =>
          new Promise<void>((r) => {
            for (const s of sockets) s.destroy();
            server.close(() => r());
          }),
      });
    });
  });
}
