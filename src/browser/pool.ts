import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { chromium, firefox, webkit, type Browser, type BrowserContext, type BrowserType, type Page } from "playwright";
import { log } from "../log.js";
import { crashReason, isBrowserCrash } from "./crash.js";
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
  /** The pool replaced a crashed browser to make this session. Said once, by `takeRestartNote`. */
  restartedAfter?: string;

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

  /** The session's tab. Reused across calls so it behaves like one user; reopened if it was closed or crashed. */
  async page(): Promise<Page> {
    if (!this._page || this._page.isClosed()) {
      const page = await this.context.newPage();
      // A crashed tab stays open but answers nothing: the next call gets a new one.
      page.once("crash", () => {
        if (this._page === page) this._page = undefined;
        void page.close().catch(() => {});
      });
      this._page = page;
    }
    return this._page;
  }

  /** The report line when this session had to start a new browser, once. */
  takeRestartNote(): string | undefined {
    const why = this.restartedAfter;
    this.restartedAfter = undefined;
    return why && `the browser had crashed (${why}), so uitest started a new one. Tabs from earlier calls are gone`;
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
  /** `browser` is set as soon as the launch finishes, so `discard` can find it without waiting. */
  private browsers = new Map<string, { launch: Promise<Browser>; browser?: Browser }>();
  private sessions = new Map<string, Promise<Session>>();
  /** Browsers dropped after a crash. Their sessions are never reused, even before they leave the map. */
  private broken = new WeakSet<Browser>();

  private browser(engine: Engine, watch: boolean): Promise<Browser> {
    const key = `${engine}|${watch ? "headed" : "headless"}`;
    const known = this.browsers.get(key);
    if (known) return known.launch;
    const type = ENGINES[engine];
    // Mid-install the executable can already be there while the rest is still unpacking.
    const install = engine === "chromium" ? installState() : undefined;
    if (install?.kind === "installing") return Promise.reject(new BrowserNotInstalledError(engine, install.startedAt));
    if (!existsSync(type.executablePath())) return Promise.reject(new BrowserNotInstalledError(engine));
    const entry: { launch: Promise<Browser>; browser?: Browser } = {
      launch: type.launch({ headless: !watch, slowMo: watch ? WATCH_SLOW_MO_MS : 0, ...(engine === "chromium" ? { args: STEADY_TEXT_ARGS } : {}) }).then((b) => {
        entry.browser = b;
        b.on("disconnected", () => this.discard(b));
        return b;
      }),
    };
    entry.launch.catch(() => {
      if (this.browsers.get(key) === entry) this.browsers.delete(key);
    });
    this.browsers.set(key, entry);
    return entry.launch;
  }

  /**
   * Stop using this browser: it crashed or went away. Its sessions go, it gets closed, and the next call launches a new
   * one. Only this browser: a new one may already be up under the same key (two viewports crashing at once).
   */
  discard(browser: Browser | null | undefined): void {
    if (!browser || this.broken.has(browser)) return;
    this.broken.add(browser);
    for (const [k, e] of this.browsers) if (e.browser === browser) this.browsers.delete(k);
    for (const [k, p] of this.sessions) {
      p.then(
        (s) => {
          if (s.context.browser() === browser && this.sessions.get(k) === p) this.sessions.delete(k);
        },
        () => {},
      );
    }
    void browser.close().catch(() => {});
  }

  /** `err` says the browser crashed? Then drop the session's browser (`discard`) and return true. */
  handleCrash(session: Session, err: unknown): boolean {
    if (!isBrowserCrash(err)) return false;
    log(`browser crashed (${crashReason(err)}), dropping it`);
    this.discard(session.context.browser());
    return true;
  }

  private usable(s: Session): boolean {
    const b = s.context.browser();
    return !!b && b.isConnected() && !this.broken.has(b);
  }

  /**
   * Get (or make) the session for this project + role + viewport. `fresh`: throw the old one away (cookies, storage,
   * tab) and start a new one, after anything still running on it has finished. A role still gets its saved login.
   * A browser that crashed (no new contexts or tabs) is replaced once; the session then says so (`takeRestartNote`).
   */
  async session(opts: SessionOptions, fresh = false): Promise<Session> {
    try {
      return await this.openSession(opts, fresh);
    } catch (err) {
      if (!isBrowserCrash(err)) throw err;
      // The crashed browser is dropped by now, so this can't land on it again.
      const s = await this.openSession(opts, fresh);
      s.restartedAfter = crashReason(err);
      return s;
    }
  }

  private async openSession(opts: SessionOptions, fresh: boolean): Promise<Session> {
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
        this.usable(s) &&
        s.opts.baseURL === full.baseURL &&
        sameViewport(s.viewport, full.viewport) &&
        s.opts.storageState === full.storageState &&
        JSON.stringify(s.opts.httpCredentials) === JSON.stringify(full.httpCredentials)
      ) {
        // Its tab may be gone: a new one needs a working browser.
        await this.guard(s.context.browser(), () => s.page());
        return s;
      }
      if (this.sessions.get(key) === existing) this.sessions.delete(key);
      // A crashed browser may never answer, and closing it already takes its contexts along.
      if (s && this.usable(s)) await s.context.close().catch(() => {});
    }

    const p = this.newSession(key, full);
    p.catch(() => {
      if (this.sessions.get(key) === p) this.sessions.delete(key);
    });
    this.sessions.set(key, p);
    return p;
  }

  /** A session that isn't kept in the pool (e.g. for logging in). The caller closes its context. */
  async scratchSession(opts: SessionOptions): Promise<Session> {
    const full = { role: "guest", engine: "chromium" as Engine, watch: false, ...opts };
    const make = () => this.newSession(`scratch|${full.root}|${full.role}`, full);
    try {
      return await make();
    } catch (err) {
      if (!isBrowserCrash(err)) throw err;
      const s = await make();
      s.restartedAfter = crashReason(err);
      return s;
    }
  }

  /** Run `fn` on `browser`; if it fails because the browser crashed, drop that browser before passing the error on. */
  private async guard<T>(browser: Browser | null, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (isBrowserCrash(err)) {
        log(`browser crashed (${crashReason(err)}), starting a new one`);
        this.discard(browser);
      }
      throw err;
    }
  }

  private async newSession(key: string, full: Session["opts"]): Promise<Session> {
    const browser = await this.browser(full.engine, full.watch);
    return this.guard(browser, async () => {
      const context = await browser.newContext({
        ...contextOptionsFor(full.viewport, full.engine),
        baseURL: full.baseURL,
        ...(full.storageState && existsSync(full.storageState) ? { storageState: full.storageState } : {}),
        ...(full.httpCredentials ? { httpCredentials: full.httpCredentials } : {}),
      });
      await installDeterminism(context);
      if (full.stable) await installStable(context, full.stable);
      await context.tracing.start({ screenshots: true, snapshots: true });
      const session = new Session(key, context, full);
      // Open the tab now: a browser that can still make contexts but not tabs is broken too.
      await session.page();
      return session;
    });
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
    await Promise.all(browsers.map((e) => e.launch.then((b) => b.close()).catch(() => {})));
  }
}

function sameViewport(a: NamedViewport, b: NamedViewport) {
  return a.width === b.width && a.height === b.height && !!a.mobile === !!b.mobile;
}

/** One pool per MCP server process. */
export const browserPool = new BrowserPool();
