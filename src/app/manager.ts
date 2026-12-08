import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { basicAuthFor, basicAuthHeader } from "../auth/roles.js";
import { DEFAULT_PORTS, DEFAULT_TIMEOUT_MS } from "../config/defaults.js";
import { ConfigError } from "../config/errors.js";
import type { ResolvedProject } from "../config/load.js";
import type { AppType } from "../config/types.js";
import { log } from "../log.js";
import { launchSpec } from "./commands.js";
import { isAlive, killTree, killTreeSync, sleep } from "./kill.js";
import { LogBuffer, type LogLine } from "./logs.js";
import { findFreePort, isPortBusy, probeHttp } from "./ports.js";
import { startStaticServer, type StaticServer } from "./static-server.js";
import { stateDir } from "../config/paths.js";

export type AppKind =
  /** A dev server process uitest spawned (or adopted from an earlier session's pidfile). */
  | "process"
  /** uitest's built-in static file server, running in this process. */
  | "static"
  /** Something else already on the port. Reused, never killed. */
  | "external";

export interface RunningApp {
  root: string;
  name: string;
  type: AppType;
  kind: AppKind;
  url: string;
  port: number;
  pid?: number;
  startedAt: number;
  /** What was run, for reports. */
  display: string;
  logs: LogBuffer;
  /** Set when the process has exited (on its own, or because we stopped it). */
  exited?: { code: number | null; signal: NodeJS.Signals | null };
  /** We're killing it on purpose; don't report the exit as a crash. */
  stopping?: boolean;
  proc?: ChildProcess;
  server?: StaticServer;
}

export class StartError extends Error {
  constructor(
    message: string,
    readonly logTail: LogLine[] = [],
  ) {
    super(message);
  }
}

export interface StartResult {
  app: RunningApp;
  status: "started" | "already-running" | "reused-external" | "adopted";
  ms?: number;
  notes: string[];
}

interface PidFile {
  pid: number;
  port: number;
  startedAt: number;
  display: string;
}

const pidFilePath = (root: string) => join(stateDir(root), "app.json");

function readPidFile(root: string): PidFile | undefined {
  try {
    return JSON.parse(readFileSync(pidFilePath(root), "utf8")) as PidFile;
  } catch {
    return undefined;
  }
}

function writePidFile(root: string, data: PidFile): void {
  try {
    mkdirSync(stateDir(root), { recursive: true });
    writeFileSync(pidFilePath(root), JSON.stringify(data, null, 2));
  } catch (err) {
    log(`couldn't write pidfile: ${String(err)}`);
  }
}

function removePidFile(root: string): void {
  rmSync(pidFilePath(root), { force: true });
}

export class AppManager {
  private apps = new Map<string, RunningApp>();
  private locks = new Map<string, Promise<unknown>>();

  get(root: string): RunningApp | undefined {
    const app = this.apps.get(resolve(root));
    return app && !app.exited ? app : undefined;
  }

  /** One start/stop at a time per project. */
  private async locked<T>(root: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(root) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.locks.set(root, next);
    try {
      return await next;
    } finally {
      if (this.locks.get(root) === next) this.locks.delete(root);
    }
  }

  start(project: ResolvedProject, opts: { restart?: boolean } = {}): Promise<StartResult> {
    return this.locked(project.root, () => this.doStart(project, opts));
  }

  stop(root: string): Promise<string> {
    return this.locked(resolve(root), () => this.doStop(resolve(root)));
  }

  private async doStart(project: ResolvedProject, opts: { restart?: boolean }): Promise<StartResult> {
    const cfg = project.config.app;
    if (!cfg) throw new ConfigError(`no \`app\` in ${project.configPath}, so there's nothing to start`);
    const root = project.root;
    const readyPath = cfg.readyPath ?? "/";
    const notes: string[] = [];

    // Already tracking one?
    const existing = this.apps.get(root);
    if (existing && !existing.exited) {
      if (opts.restart) {
        if (existing.kind === "external") {
          throw new StartError(
            `${existing.url} is a server uitest didn't start, so it can't restart it. Stop it yourself, then call start_app.`,
          );
        }
        notes.push(await this.doStop(root));
      } else if (await probeHttp(existing.port, readyPath)) {
        return { app: existing, status: "already-running", notes };
      } else {
        notes.push(`${existing.url} stopped responding; restarting it`);
        await this.doStop(root);
      }
    } else if (existing) {
      notes.push(`previous dev server had exited (code ${existing.exited?.code ?? "?"}); starting a new one`);
      this.apps.delete(root);
    }

    const wantPort = cfg.port ?? DEFAULT_PORTS[cfg.type];

    // A dev server from an earlier uitest session (MCP server was killed without cleanup)?
    const pf = readPidFile(root);
    if (pf) {
      if (isAlive(pf.pid) && (await probeHttp(pf.port, readyPath))) {
        if (opts.restart) {
          await killTree(pf.pid);
          removePidFile(root);
          notes.push(`stopped dev server left over from an earlier session (pid ${pf.pid})`);
        } else {
          const app = this.track(root, project.name, cfg.type, "process", pf.port, pf.display, pf.pid, pf.startedAt);
          notes.push("started by uitest in an earlier session; logs from before now aren't available");
          return { app, status: "adopted", notes };
        }
      } else {
        removePidFile(root);
      }
    }

    // Port in use?
    let port = wantPort;
    if (await isPortBusy(port)) {
      const probe = await probeHttp(port, readyPath);
      if (probe && !opts.restart) {
        const app = this.track(root, project.name, cfg.type, "external", port, "external server");
        const title = probe.title ? ` (title "${probe.title}")` : "";
        notes.push(`port ${port} already had a server${title}; reusing it. uitest didn't start it, so stop_app won't kill it`);
        return { app, status: "reused-external", notes };
      }
      if (cfg.port !== undefined) {
        const why = probe ? "a server uitest didn't start" : "something that isn't answering HTTP";
        throw new StartError(`port ${port} is in use by ${why}. Free the port or change app.port in the config.`);
      }
      const free = await findFreePort(port);
      if (!free) throw new StartError(`port ${port} and the next 30 ports are all in use`);
      notes.push(`port ${port} was busy, using ${free} instead`);
      port = free;
    }

    const started = Date.now();
    const logs = new LogBuffer();
    const cwd = resolve(root, cfg.dir ?? ".");
    let app: RunningApp;

    if (cfg.type === "static" && !cfg.command) {
      let server: StaticServer;
      try {
        server = await startStaticServer(cwd, port, logs);
      } catch (err) {
        throw new StartError(`static server couldn't start on port ${port}: ${(err as Error).message}`);
      }
      app = this.track(root, project.name, cfg.type, "static", server.port, `static server for ${cwd}`, undefined, started, logs);
      app.server = server;
    } else {
      const spec = launchSpec(cfg, cwd, port);
      const env: NodeJS.ProcessEnv = { ...withoutAgentEnv(process.env), ...cfg.env, PORT: String(port), BROWSER: "none", FORCE_COLOR: "0" };
      delete env.NODE_ENV; // next dev misbehaves with a non-development NODE_ENV
      const proc = spawn(spec.command, spec.args, {
        cwd,
        env,
        shell: spec.shell,
        windowsHide: true,
        detached: process.platform !== "win32", // own process group, so we can kill the whole tree on POSIX
        stdio: ["ignore", "pipe", "pipe"],
      });
      app = this.track(root, project.name, cfg.type, "process", port, spec.display, proc.pid, started, logs);
      app.proc = proc;
      proc.stdout?.on("data", (c: Buffer) => logs.write("out", c));
      proc.stderr?.on("data", (c: Buffer) => logs.write("err", c));
      proc.on("error", (err) => {
        logs.write("err", `failed to spawn: ${err.message}\n`);
        app.exited ??= { code: null, signal: null };
      });
      proc.on("exit", (code, signal) => {
        logs.flush();
        app.exited = { code, signal };
        if (readPidFile(root)?.pid === proc.pid) removePidFile(root);
        if (!app.stopping) log(`${project.name}: dev server exited on its own (code ${code ?? signal})`);
      });
      if (proc.pid) writePidFile(root, { pid: proc.pid, port, startedAt: started, display: spec.display });
    }

    await this.waitReady(app, readyPath, cfg.timeout ?? DEFAULT_TIMEOUT_MS, notes);

    if (cfg.warmup?.length) notes.push(await this.warmup(app, cfg.warmup, warmupHeaders(project, app.url)));

    return { app, status: "started", ms: Date.now() - started, notes };
  }

  private track(
    root: string,
    name: string,
    type: AppType,
    kind: AppKind,
    port: number,
    display: string,
    pid?: number,
    startedAt = Date.now(),
    logs = new LogBuffer(),
  ): RunningApp {
    const app: RunningApp = { root, name, type, kind, port, url: `http://localhost:${port}`, pid, startedAt, display, logs };
    this.apps.set(root, app);
    return app;
  }

  private async waitReady(app: RunningApp, readyPath: string, timeoutMs: number, notes: string[]): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const triedAlt = new Set<number>();
    while (Date.now() < deadline) {
      if (app.exited) {
        this.apps.delete(app.root);
        const how = app.exited.code !== null ? `code ${app.exited.code}` : `signal ${app.exited.signal ?? "?"}`;
        throw new StartError(`dev server exited (${how}) before it responded`, app.logs.tail(15));
      }
      if (await probeHttp(app.port, readyPath, 2000)) return;

      // A custom command might ignore PORT and print its own URL.
      for (const line of app.logs.tail(30)) {
        const m = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0):(\d{2,5})/.exec(line.text);
        const alt = m ? Number(m[1]) : undefined;
        if (alt && alt !== app.port && !triedAlt.has(alt)) {
          triedAlt.add(alt);
          if (await probeHttp(alt, readyPath, 2000)) {
            notes.push(`dev server chose port ${alt} instead of ${app.port}`);
            app.port = alt;
            app.url = `http://localhost:${alt}`;
            if (app.pid) writePidFile(app.root, { pid: app.pid, port: alt, startedAt: app.startedAt, display: app.display });
            return;
          }
        }
      }
      await sleep(250);
    }
    const tail = app.logs.tail(15);
    await this.doStop(app.root);
    throw new StartError(`dev server didn't respond on port ${app.port} within ${Math.round(timeoutMs / 1000)}s (stopped it)`, tail);
  }

  private async warmup(app: RunningApp, paths: string[], headers: Record<string, string>): Promise<string> {
    const parts: string[] = [];
    for (const path of paths) {
      const t = Date.now();
      const r = await probeHttp(app.port, path, 120_000, headers);
      const status = r ? (r.status >= 400 ? ` (${r.status})` : "") : " (no response)";
      parts.push(`${path} ${fmtMs(Date.now() - t)}${status}`);
    }
    return `warmed up: ${parts.join(", ")}`;
  }

  private async doStop(root: string): Promise<string> {
    const app = this.apps.get(root);

    if (!app) {
      const pf = readPidFile(root);
      if (pf && isAlive(pf.pid)) {
        await killTree(pf.pid);
        removePidFile(root);
        return `stopped dev server left over from an earlier session (pid ${pf.pid})${await portNote(pf.port)}`;
      }
      if (pf) removePidFile(root);
      return "nothing running";
    }

    this.apps.delete(root);
    switch (app.kind) {
      case "external":
        return `${app.url} wasn't started by uitest; left it running`;
      case "static":
        await app.server?.close();
        return `stopped static server on port ${app.port}${await portNote(app.port)}`;
      case "process": {
        app.stopping = true;
        if (app.pid && !app.exited) await killTree(app.pid);
        if (readPidFile(root)?.pid === app.pid) removePidFile(root);
        return `stopped ${app.display} (pid ${app.pid ?? "?"})${await portNote(app.port)}`;
      }
    }
  }

  /** Kill everything we own, synchronously. For process exit handlers. */
  stopAllSync(): void {
    for (const app of this.apps.values()) {
      if (app.kind === "process" && app.pid && !app.exited) {
        app.stopping = true;
        killTreeSync(app.pid);
        if (readPidFile(app.root)?.pid === app.pid) removePidFile(app.root);
      }
    }
    this.apps.clear();
  }

  /**
   * One-line status for project_info. It asks the port, not just what this process has started: a fresh
   * session knows of no app yet, while the user's own dev server (or one from an earlier session) is up.
   */
  async describe(project: ResolvedProject): Promise<string> {
    const app = this.get(project.root);
    if (app) {
      const who = app.kind === "external" ? "external, not started by uitest" : `${app.display}${app.pid ? `, pid ${app.pid}` : ""}`;
      return `running at ${app.url} (${who}, up ${fmtMs(Date.now() - app.startedAt)})`;
    }
    const cfg = project.config.app;
    if (!cfg) return "not running (call start_app)";
    const readyPath = cfg.readyPath ?? "/";
    const pf = readPidFile(project.root);
    if (pf && isAlive(pf.pid) && (await probeHttp(pf.port, readyPath, 1500))) {
      return `running at http://localhost:${pf.port} (${pf.display}, pid ${pf.pid}, started by uitest in an earlier session)`;
    }
    const port = cfg.port ?? DEFAULT_PORTS[cfg.type];
    if (await probeHttp(port, readyPath, 1500)) return `running at http://localhost:${port} (external, not started by uitest)`;
    return "not running (call start_app)";
  }
}

async function portNote(port: number): Promise<string> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!(await isPortBusy(port))) return `, port ${port} is free`;
    await sleep(100);
  }
  return `, but port ${port} is still in use`;
}

/**
 * Env vars that tell tools "an AI agent is running this" (the list @vercel/detect-agent checks).
 * Next 16 writes AGENTS.md / CLAUDE.md into the app on `next dev` when it sees one, which would leak
 * files into a work repo. The dev server doesn't need them, so they're dropped.
 */
const AGENT_ENV = /^(AI_AGENT|ANTIGRAVITY_AGENT|AUGMENT_AGENT|CLAUDECODE|CLAUDE_CODE.*|CODEX_.*|COPILOT_.*|CURSOR_AGENT|CURSOR_EXTENSION_HOST_ROLE|CURSOR_TRACE_ID|GEMINI_CLI|OPENCODE_CLIENT|REPL_ID)$/;

export function withoutAgentEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !AGENT_ENV.test(k.toUpperCase())));
}

/** Basic auth for warmup requests, so they compile the real route instead of hitting a 401. */
function warmupHeaders(project: ResolvedProject, baseURL: string): Record<string, string> {
  try {
    const c = basicAuthFor(project.config, baseURL, project.root);
    return c ? { authorization: basicAuthHeader(c) } : {};
  } catch {
    return {}; // env var missing: the browser tools report it
  }
}

export function fmtMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60}m`;
}

/** One manager per MCP server process. */
export const appManager = new AppManager();
