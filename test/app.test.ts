import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AppManager, StartError } from "../src/app/manager.js";
import { isPortBusy, probeHttp } from "../src/app/ports.js";
import { resolveProject } from "../src/config/load.js";
import { cfg, tempTree } from "./helpers.js";
import { processTree, stillAlive } from "./procs.js";

const FIXTURES = resolve(import.meta.dirname, "..", "fixtures");

const managers: AppManager[] = [];
const closers: (() => Promise<void>)[] = [];
function manager() {
  const m = new AppManager();
  managers.push(m);
  return m;
}
afterEach(async () => {
  for (const m of managers.splice(0)) m.stopAllSync();
  for (const c of closers.splice(0)) await c();
});

/** Listen on 127.0.0.1 and register a cleanup that also drops open sockets (close() waits for them). */
function listen(server: Server | ReturnType<typeof createTcpServer>, port: number) {
  const sockets = new Set<import("node:net").Socket>();
  server.on("connection", (s: import("node:net").Socket) => sockets.add(s));
  closers.push(
    () =>
      new Promise((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  );
  return new Promise<void>((r) => server.listen(port, "127.0.0.1", () => r()));
}

describe("static mode", () => {
  it("serves the folder, logs 404s, and stops cleanly", async () => {
    const m = manager();
    const project = await resolveProject({ cwd: join(FIXTURES, "static") });
    const r = await m.start(project);
    expect(r.status).toBe("started");
    expect(r.app.url).toBe("http://localhost:4310");

    expect((await probeHttp(4310, "/about"))?.title).toBe("About · Static fixture");
    expect((await probeHttp(4310, "/nope"))?.status).toBe(404);
    expect(r.app.logs.all().some((l) => l.text.includes("GET /nope 404"))).toBe(true);

    expect((await m.start(project)).status).toBe("already-running");

    expect(await m.stop(project.root)).toMatch(/stopped static server on port 4310, port 4310 is free/);
    expect(await isPortBusy(4310)).toBe(false);
    expect(await m.stop(project.root)).toBe("nothing running");
  });

  it("won't serve files outside the folder", async () => {
    const m = manager();
    const project = await resolveProject({ cwd: join(FIXTURES, "static") });
    await m.start(project);
    expect((await probeHttp(4310, "/../uitest.config.ts"))?.status).not.toBe(200);
    expect((await probeHttp(4310, "/..%2F..%2Fpackage.json"))?.status).toBe(404);
    await m.stop(project.root);
  });
});

describe("vite mode", () => {
  it("starts, reuses, restarts and stops with no orphan processes", async () => {
    const m = manager();
    const project = await resolveProject({ cwd: join(FIXTURES, "vite") });

    const first = await m.start(project);
    expect(first.status).toBe("started");
    expect((await probeHttp(5310, "/"))?.title).toBe("Vite fixture");
    const tree1 = processTree(first.app.pid!);
    expect(existsSync(join(project.root, ".uitest", "app.json"))).toBe(true);

    expect((await m.start(project)).status).toBe("already-running");

    const second = await m.start(project, { restart: true });
    expect(second.status).toBe("started");
    expect(second.app.pid).not.toBe(first.app.pid);
    expect(stillAlive(tree1)).toEqual([]);
    const tree2 = processTree(second.app.pid!);

    expect(await m.stop(project.root)).toMatch(/stopped vite --port 5310 --strictPort \(pid \d+\), port 5310 is free/);
    expect(stillAlive(tree2)).toEqual([]);
    expect(existsSync(join(project.root, ".uitest", "app.json"))).toBe(false);
  });

  it("adopts a dev server left over from an earlier session", async () => {
    const project = await resolveProject({ cwd: join(FIXTURES, "vite") });
    const old = manager();
    const r = await old.start(project);
    const tree = processTree(r.app.pid!);

    // New session: a fresh manager that knows nothing, like a restarted MCP server.
    const fresh = manager();
    const adopted = await fresh.start(project);
    expect(adopted.status).toBe("adopted");
    expect(adopted.app.pid).toBe(r.app.pid);

    expect(await fresh.stop(project.root)).toMatch(/port 5310 is free/);
    expect(stillAlive(tree)).toEqual([]);
  });

  it("stopAllSync (exit handler) kills the tree", async () => {
    const m = manager();
    const project = await resolveProject({ cwd: join(FIXTURES, "vite") });
    const r = await m.start(project);
    const tree = processTree(r.app.pid!);
    m.stopAllSync();
    expect(stillAlive(tree)).toEqual([]);
  });
});

describe("ports", () => {
  it("reuses a server it didn't start, and never kills it", async () => {
    const other = createHttpServer((_, res) => res.end("<title>Someone else</title>"));
    await listen(other, 4321);

    const root = tempTree({ "uitest.config.ts": cfg(`{ app: { type: "static", port: 4321 } }`) });
    const m = manager();
    const r = await m.start(await resolveProject({ cwd: root }));
    expect(r.status).toBe("reused-external");
    expect(r.notes[0]).toContain('title "Someone else"');
    expect(await m.stop(root)).toMatch(/wasn't started by uitest; left it running/);
    expect(await isPortBusy(4321)).toBe(true);
  });

  it("explains a port held by something that isn't HTTP", async () => {
    const tcp = createTcpServer(() => {}); // accepts, never answers
    await listen(tcp, 4322);

    const root = tempTree({ "uitest.config.ts": cfg(`{ app: { type: "static", port: 4322 } }`) });
    const err = await manager()
      .start(await resolveProject({ cwd: root }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartError);
    expect((err as Error).message).toBe(
      "port 4322 is in use by something that isn't answering HTTP. Free the port or change app.port in the config.",
    );
  });

  it("picks a free port when the default port is taken and none was set", async () => {
    const tcp = createTcpServer(() => {});
    await listen(tcp, 4173);

    const root = tempTree({ "uitest.config.ts": cfg(`{ app: { type: "static" } }`), "index.html": "<title>x</title>" });
    const m = manager();
    const r = await m.start(await resolveProject({ cwd: root }));
    expect(r.app.port).toBeGreaterThan(4173);
    expect(r.notes.join()).toMatch(/port 4173 was busy, using \d+ instead/);
    await m.stop(root);
  });
});

describe("failures", () => {
  it("reports a dev server that exits early, with its logs", async () => {
    const root = tempTree({
      "uitest.config.ts": cfg(`{ app: { type: "vite", port: 4323, command: 'node -e "console.error(\\'boom\\'); process.exit(3)"' } }`),
    });
    const err = await manager()
      .start(await resolveProject({ cwd: root }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartError);
    expect((err as StartError).message).toBe("dev server exited (code 3) before it responded");
    expect((err as StartError).logTail.map((l) => l.text)).toContain("boom");
  });

  it("times out, stops the process, and says so", async () => {
    const root = tempTree({
      "uitest.config.ts": cfg(`{ app: { type: "vite", port: 4324, timeout: 1500, command: 'node -e "setInterval(() => {}, 1000)"' } }`),
    });
    const err = await manager()
      .start(await resolveProject({ cwd: root }))
      .catch((e: unknown) => e);
    expect((err as Error).message).toBe("dev server didn't respond on port 4324 within 2s (stopped it)");
  });

  it("follows a custom command that picks its own port", async () => {
    const script = `require('http').createServer((q,s)=>s.end('ok')).listen(4326,()=>console.log('ready on http://localhost:4326'))`;
    const root = tempTree({
      "server.cjs": script,
      "uitest.config.ts": cfg(`{ app: { type: "vite", port: 4325, command: "node server.cjs" } }`),
    });
    const m = manager();
    const r = await m.start(await resolveProject({ cwd: root }));
    expect(r.app.port).toBe(4326);
    expect(r.notes).toContain("dev server chose port 4326 instead of 4325");
    expect(await m.stop(root)).toMatch(/port 4326 is free/);
  });

  it("says when next/vite isn't installed", async () => {
    const root = tempTree({ "uitest.config.ts": cfg(`{ app: { type: "next", port: 4327 } }`) });
    // Temp dir is outside this repo, so there's no node_modules/next anywhere above it.
    const err = await manager()
      .start(await resolveProject({ cwd: root }))
      .catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/next isn't installed in .* \(no node_modules\/next\)/);
  });
});
