import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { chromium, firefox, webkit, type Browser, type BrowserContext, type BrowserType, type Page } from "playwright";
import { log } from "../log.js";
import { installCommand, installState } from "./install.js";
import { installDeterminism } from "./settle.js";
import { installStable, type StableContext } from "./stable.js";
import { contextOptionsFor, type Engine, type NamedViewport } from "./viewports.js";
import { stateDir } from "../config/paths.js";

const ENGINES: Record<Engine, BrowserType> = { chromium, firefox, webkit };

/** Headed mode: slow enough to follow along. */
export const WATCH_SLOW_MO_MS = 250;
const MAX_TRACES = 20;

/**
 * Text is the part of a screenshot that differs most between machines. No hinting and no LCD (subpixel)
 * smoothing: both depend on the screen and OS settings, and neither matters for checking a page.
 */
const STEADY_TEXT_ARGS = ["--font-render-hinting=none", "--disable-lcd-text"];

export class BrowserNotInstalledError extends Error {
  /** `installingSince`: an install (from `init_project`) is running in the background. */
  constructor(
    readonly engine: Engine,
    installingSince?: number,
  ) {
    super(
      installingSince === undefined
        ? `${engine} isn't installed for Playwright. Run: ${installCommand(engine)}`
        : `${engine} is still installing (started ${Math.round((Date.now() - installingSince) / 1000)}s ago). Try again in a minute`,
    );
  }
}

export interface SessionOptions {
  /** Project root (traces go in <root>/.uitest/traces). */
  root: string;
  baseURL: string;
  viewport: NamedViewport;
  /** Role name, or "guest". Each role gets its own cookies/storage. */
  role?: string;
  engine?: Engine;
  /** Headed + slowed down, so you can watch. */
  watch?: boolean;
  /** Saved login state file for the role. Loaded when the context is made, if it exists. */
  storageState?: string;
  /** HTTP Basic Auth, sent only to `origin`. */
  httpCredentials?: { username: string; password: string; origin: string };
  /** Frozen clock and seed. A context can't drop them, so a session with them is its own session (own tab). */
  stable?: StableContext;
}

/** One browser context (cookies, storage) and its page, for one project + role + viewport. */
export class Session {
  private queue: Promise<unknown> = Promise.resolve();
  private _page?: Page;

  constructor(
    readonly key: string,
    readonly context: BrowserContext,
    readonly opts: Required<Omit<SessionOptions, "storageState" | "httpCredentials" | "stable">> &
      Pick<SessionOptions, "storageState" | "httpCredentials" | "stable">,
  ) {}

  get viewport() {
    return this.opts.viewport;
  }
  get role() {
    return this.opts.role;
  }

  /** The session's tab. Reused across calls so it behaves like one user; reopened if it was closed. */
  async page(): Promise<Page> {
    if (!this._page || this._page.isClosed()) this._page = await this.context.newPage();
    return this._page;
  }

  /** Run one operation at a time on this session (tracing chunks can't overlap). */
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.catch(() => {}).then(fn);
    this.queue = next;
    return next;
  }

  /**
   * Run `fn` with tracing. The trace is saved to `.uitest/traces/` only if `fn` throws or
   * `isFailure(result)` is true; otherwise it's thrown away.
   */
  traced<T>(label: string, fn: (page: Page) => Promise<T>, isFailure: (v: T) => boolean = () => false) {
    return this.run(async (): Promise<{ value: T; tracePath?: string }> => {
      const page = await this.page();
      const tracing = this.context.tracing;
      await tracing.startChunk({ title: label });
      let value: T;
      try {
        value = await fn(page);
      } catch (err) {
        const tracePath = await this.saveChunk(label);
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { tracePath });
      }
      if (isFailure(value)) return { value, tracePath: await this.saveChunk(label) };
      await tracing.stopChunk().catch(() => {});
      return { value };
    });
  }

  private async saveChunk(label: string): Promise<string | undefined> {
    const dir = join(stateDir(this.opts.root), "traces");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const slug = `${label}-${this.opts.viewport.name}`.replace(/[^\w-]+/g, "_").slice(0, 60);
    const path = join(dir, `${stamp}-${slug}.zip`);
    try {
      mkdirSync(dir, { recursive: true });
      await this.context.tracing.stopChunk({ path });
      pruneTraces(dir);
      return path;
    } catch (err) {
      log(`couldn't save trace: ${String(err)}`);
      return undefined;
    }
  }
}

function pruneTraces(dir: string) {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".zip"))
    .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  for (const { f } of files.slice(MAX_TRACES)) rmSync(join(dir, f), { force: true });
}

/** One shared browser per engine (+ headed/headless), many contexts. */
export class BrowserPool {
  private browsers = new Map<string, Promise<Browser>>();
  private sessions = new Map<string, Promise<Session>>();

  private browser(engine: Engine, watch: boolean): Promise<Browser> {
    const key = `${engine}|${watch ? "headed" : "headless"}`;
    let p = this.browsers.get(key);
    if (!p) {
      const type = ENGINES[engine];
      // Mid-install the executable can already be there while the rest is still unpacking.
      const install = engine === "chromium" ? installState() : undefined;
      if (install?.kind === "installing") return Promise.reject(new BrowserNotInstalledError(engine, install.startedAt));
      if (!existsSync(type.executablePath())) return Promise.reject(new BrowserNotInstalledError(engine));
      p = type.launch({ headless: !watch, slowMo: watch ? WATCH_SLOW_MO_MS : 0, ...(engine === "chromium" ? { args: STEADY_TEXT_ARGS } : {}) }).then((b) => {
        b.on("disconnected", () => {
          if (this.browsers.get(key) === p) this.browsers.delete(key);
          for (const [k, s] of this.sessions) if (k.startsWith(`${key}|`)) this.sessions.delete(k);
        });
        return b;
      });
      p.catch(() => this.browsers.delete(key));
      this.browsers.set(key, p);
    }
    return p;
  }

  /**
   * Get (or make) the session for this project + role + viewport. `fresh`: throw the old one away (cookies, storage,
   * tab) and start a new one, after anything still running on it has finished. A role still gets its saved login.
   */
  async session(opts: SessionOptions, fresh = false): Promise<Session> {
    const full = { role: "guest", engine: "chromium" as Engine, watch: false, ...opts };
    // Root and role stay at index 2 and 3: applyStorageState and closeSessions read them from there.
    const key = [full.engine, full.watch ? "headed" : "headless", full.root, full.role, full.viewport.name, full.stable ? JSON.stringify(full.stable) : ""].join("|");

    const existing = this.sessions.get(key);
    if (existing) {
      const s = await existing.catch(() => undefined);
      if (fresh) await s?.run(async () => {}).catch(() => {});
      // Same app URL and viewport size? Reuse. Otherwise (app moved port, config changed) start fresh.
      if (
        !fresh &&
        s &&
        s.opts.baseURL === full.baseURL &&
        sameViewport(s.viewport, full.viewport) &&
        s.opts.storageState === full.storageState &&
        JSON.stringify(s.opts.httpCredentials) === JSON.stringify(full.httpCredentials)
      ) {
        return s;
      }
      this.sessions.delete(key);
      await s?.context.close().catch(() => {});
    }

    const p = this.newSession(key, full);
    p.catch(() => this.sessions.delete(key));
    this.sessions.set(key, p);
    return p;
  }

  /** A session that isn't kept in the pool (e.g. for logging in). The caller closes its context. */
  scratchSession(opts: SessionOptions): Promise<Session> {
    const full = { role: "guest", engine: "chromium" as Engine, watch: false, ...opts };
    return this.newSession(`scratch|${full.root}|${full.role}`, full);
  }

  private async newSession(key: string, full: Session["opts"]): Promise<Session> {
    const browser = await this.browser(full.engine, full.watch);
    const context = await browser.newContext({
      ...contextOptionsFor(full.viewport, full.engine),
      baseURL: full.baseURL,
      ...(full.storageState && existsSync(full.storageState) ? { storageState: full.storageState } : {}),
      ...(full.httpCredentials ? { httpCredentials: full.httpCredentials } : {}),
    });
    await installDeterminism(context);
    if (full.stable) await installStable(context, full.stable);
    await context.tracing.start({ screenshots: true, snapshots: true });
    return new Session(key, context, full);
  }

  /** A role just logged in again: load the new state into its open sessions (all viewports), tabs stay open. */
  async applyStorageState(root: string, role: string, statePath: string): Promise<void> {
    const updating: Promise<unknown>[] = [];
    for (const [key, p] of this.sessions) {
      const [, , r, ro] = key.split("|");
      if (r === root && ro === role) updating.push(p.then((s) => s.context.setStorageState(statePath)).catch(() => {}));
    }
    await Promise.all(updating);
  }

  /** Drop sessions (e.g. after a role's login state changes). Filters match on root and role. */
  async closeSessions(filter: { root?: string; role?: string } = {}): Promise<void> {
    const closing: Promise<unknown>[] = [];
    for (const [key, p] of this.sessions) {
      const [, , root, role] = key.split("|");
      if ((filter.root && filter.root !== root) || (filter.role && filter.role !== role)) continue;
      this.sessions.delete(key);
      closing.push(p.then((s) => s.context.close()).catch(() => {}));
    }
    await Promise.all(closing);
  }

  async closeAll(): Promise<void> {
    await this.closeSessions();
    const browsers = [...this.browsers.values()];
    this.browsers.clear();
    await Promise.all(browsers.map((p) => p.then((b) => b.close()).catch(() => {})));
  }
}

function sameViewport(a: NamedViewport, b: NamedViewport) {
  return a.width === b.width && a.height === b.height && !!a.mobile === !!b.mobile;
}

/** One pool per MCP server process. */
export const browserPool = new BrowserPool();
