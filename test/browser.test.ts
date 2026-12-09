import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { chromium, firefox } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppManager } from "../src/app/manager.js";
import { BrowserNotInstalledError, BrowserPool } from "../src/browser/pool.js";
import { openPage } from "../src/browser/settle.js";
import { resolveViewport } from "../src/browser/viewports.js";
import { resolveProject } from "../src/config/load.js";
import type { UitestConfig } from "../src/config/types.js";
import { tempTree } from "./helpers.js";

const FIXTURES = resolve(import.meta.dirname, "..", "fixtures");
const config: UitestConfig = {};
const desktop = resolveViewport(config, "desktop");
const mobile = resolveViewport(config, "mobile");

const apps = new AppManager();
const pool = new BrowserPool();
let staticURL = "";
let viteURL = "";
let root = ""; // traces land here, not in fixtures/

beforeAll(async () => {
  staticURL = (await apps.start(await resolveProject({ cwd: join(FIXTURES, "static") }))).app.url;
  viteURL = (await apps.start(await resolveProject({ cwd: join(FIXTURES, "vite") }))).app.url;
}, 60_000);

afterAll(async () => {
  await pool.closeAll();
  apps.stopAllSync();
});

const session = (vp = desktop, extra: { role?: string; baseURL?: string } = {}) =>
  pool.session({ root: (root ||= tempTree({ ".keep": "" })), baseURL: extra.baseURL ?? staticURL, viewport: vp, role: extra.role });

describe("viewports", () => {
  it("desktop: real size, 1x, mouse, reduced motion", async () => {
    const page = await (await session()).page();
    await openPage(page, "/");
    const env = await page.evaluate(() => ({
      w: innerWidth,
      h: innerHeight,
      dpr: devicePixelRatio,
      touch: navigator.maxTouchPoints,
      coarse: matchMedia("(pointer: coarse)").matches,
      reduced: matchMedia("(prefers-reduced-motion: reduce)").matches,
      ua: navigator.userAgent,
    }));
    expect(env).toMatchObject({ w: 1280, h: 800, dpr: 1, touch: 0, coarse: false, reduced: true });
    expect(env.ua).not.toContain("Mobile");
  });

  it("mobile: touch, mobile UA, meta viewport honoured, still 1x", async () => {
    const page = await (await session(mobile)).page();
    await openPage(page, "/");
    const env = await page.evaluate(() => ({
      w: innerWidth,
      dpr: devicePixelRatio,
      touch: navigator.maxTouchPoints > 0,
      coarse: matchMedia("(pointer: coarse)").matches,
      ua: navigator.userAgent,
    }));
    expect(env).toMatchObject({ w: 390, dpr: 1, touch: true, coarse: true });
    expect(env.ua).toMatch(/Android .* Mobile/);
  });

  it("tablet is available by name; unknown names list the options", () => {
    expect(resolveViewport(config, "tablet")).toMatchObject({ width: 820, mobile: true });
    expect(() => resolveViewport(config, "watch")).toThrow('unknown viewport "watch" (have: tablet, desktop, mobile)');
    expect(resolveViewport({ viewports: { tablet: { width: 700, height: 900 } } }, "tablet").width).toBe(700);
  });
});

describe("sessions", () => {
  it("reuses one context per role + viewport, and keeps roles apart", async () => {
    const a = await session(desktop, { role: "admin" });
    expect(await session(desktop, { role: "admin" })).toBe(a);
    const b = await session(desktop, { role: "guest" });
    expect(b).not.toBe(a);
    expect(await session(mobile, { role: "admin" })).not.toBe(a);

    const pa = await a.page();
    await openPage(pa, "/");
    await pa.evaluate(() => localStorage.setItem("who", "admin"));
    const pb = await b.page();
    await openPage(pb, "/");
    expect(await pb.evaluate(() => localStorage.getItem("who"))).toBeNull();
  });

  it("makes a fresh context when the app URL changes", async () => {
    const a = await session(desktop, { role: "moved" });
    const b = await session(desktop, { role: "moved", baseURL: viteURL });
    expect(b).not.toBe(a);
    expect(a.context.pages().length).toBe(0); // old one was closed
  });

  it("only one browser process is shared by all sessions", async () => {
    const browsers = new Set([(await session()).context.browser(), (await session(mobile)).context.browser()]);
    expect(browsers.size).toBe(1);
  });
});

describe("determinism: same page, same pixels, 5 times in a row", () => {
  for (const vp of [desktop, mobile]) {
    for (const [name, url, base] of [
      ["animated static page", "/animated", () => staticURL],
      ["vite app", "/", () => viteURL],
    ] as const) {
      it(`${name} at ${vp.name}`, async () => {
        const shots: Buffer[] = [];
        for (let i = 0; i < 5; i++) {
          // New role each time = brand new context, like a cold load.
          const s = await session(vp, { role: `det-${name}-${i}`, baseURL: base() });
          const page = await s.page();
          const r = await openPage(page, url);
          expect(r.notes).toEqual([]);
          shots.push(await page.screenshot({ fullPage: true }));
        }
        for (const shot of shots.slice(1)) expect(shot.equals(shots[0]!)).toBe(true);
      });
    }
  }

  it("animations really end in their final state", async () => {
    const page = await (await session(desktop, { role: "anim" })).page();
    await openPage(page, "/animated");
    const state = await page.evaluate(() => ({
      fade: getComputedStyle(document.querySelector("h1")!).opacity,
      slide: getComputedStyle(document.getElementById("slide")!).transform,
      waapi: getComputedStyle(document.getElementById("waapi")!).transform,
      running: document.getAnimations().filter((a) => a.playState === "running").length,
    }));
    expect(state).toEqual({ fade: "1", slide: "matrix(1, 0, 0, 1, 300, 0)", waapi: "matrix(1, 0, 0, 1, 250, 0)", running: 0 });
  });
});

describe("traces", () => {
  const traces = () => {
    const dir = join(root, ".uitest", "traces");
    return existsSync(dir) ? readdirSync(dir) : [];
  };

  it("are thrown away when things go fine", async () => {
    const s = await session(desktop, { role: "trace-ok" });
    const before = traces().length;
    const r = await s.traced("ok", async (page) => (await openPage(page, "/")).response?.status());
    expect(r).toEqual({ value: 200 });
    expect(traces().length).toBe(before);
  });

  it("are saved on a thrown error", async () => {
    const s = await session(desktop, { role: "trace-throw" });
    const err = await s
      .traced("boom", async (page) => {
        await openPage(page, "/");
        await page.click("#does-not-exist", { timeout: 500 });
      })
      .catch((e: Error & { tracePath?: string }) => e);
    expect((err as { tracePath?: string }).tracePath).toMatch(/[\\/]\.uitest[\\/]traces[\\/].*-boom-desktop\.zip$/);
    expect(existsSync((err as { tracePath: string }).tracePath)).toBe(true);
  });

  it("are saved when the result counts as a failure", async () => {
    const s = await session(desktop, { role: "trace-fail" });
    const r = await s.traced("missing", async (page) => (await openPage(page, "/nope")).response?.status(), (status) => status !== 200);
    expect(r.value).toBe(404);
    expect(r.tracePath && existsSync(r.tracePath)).toBe(true);
  });
});

describe("crashes", () => {
  // Seen after a long session: the browser process stayed up (no `disconnected`), but every new context and tab
  // failed with "Target crashed", call after call. Faked here by making the browser's own calls fail like that.
  const crashed = (what: string) => () => Promise.reject(new Error(`${what}: Target crashed`));

  it("a browser that can't make contexts any more is replaced, and the session says so once", async () => {
    const a = await session(desktop, { role: "crash-a" });
    const old = a.context.browser()!;
    old.newContext = crashed("browser.newContext");

    const b = await session(desktop, { role: "crash-b" });
    expect(b.context.browser()).not.toBe(old);
    expect(b.takeRestartNote()).toBe("the browser had crashed (Target crashed), so uitest started a new one. Tabs from earlier calls are gone");
    expect(b.takeRestartNote()).toBeUndefined();

    // Sessions on the old browser aren't reused either.
    const a2 = await session(desktop, { role: "crash-a" });
    expect(a2).not.toBe(a);
    expect(a2.context.browser()).toBe(b.context.browser());
    expect((await openPage(await a2.page(), "/")).response?.status()).toBe(200);
  });

  it("a browser that can still make contexts but not tabs is replaced too", async () => {
    const a = await session(desktop, { role: "no-tabs" });
    await (await a.page()).close(); // the next call needs a new tab
    a.context.newPage = crashed("browserContext.newPage");

    const b = await session(desktop, { role: "no-tabs" });
    expect(b).not.toBe(a);
    expect(b.context.browser()).not.toBe(a.context.browser());
    expect(b.takeRestartNote()).toMatch(/^the browser had crashed \(Target crashed\)/);
  });

  it("a tab that crashed is replaced on the next call", async () => {
    const s = await session(desktop, { role: "tab-crash" });
    const page = await s.page();
    await openPage(page, "/");
    const crash = page.waitForEvent("crash", { timeout: 10_000 });
    void page.goto("chrome://crash").catch(() => {});
    await crash;

    const next = await s.page();
    expect(next).not.toBe(page);
    expect((await openPage(next, "/")).response?.status()).toBe(200);
  });

  it("an old browser closing later leaves the new browser's sessions alone", async () => {
    const a = await session(desktop, { role: "old-browser" });
    const old = a.context.browser()!;
    // Hold the old browser's close until a session exists on the new one.
    let release = () => {};
    const close = old.close.bind(old);
    old.close = () => new Promise<void>((r) => (release = r)).then(() => close());
    const gone = new Promise((r) => old.once("disconnected", r));
    pool.discard(old);

    const b = await session(desktop, { role: "new-browser" });
    expect(b.context.browser()).not.toBe(old);
    release();
    await gone;
    expect(await session(desktop, { role: "new-browser" })).toBe(b);
  });
});

describe("engines", () => {
  it("says how to install a missing browser, with uitest's own Playwright version", async () => {
    const missing = [firefox, chromium].find((b) => !existsSync(b.executablePath()));
    if (!missing) return; // everything installed; nothing to check
    const err = await pool
      .session({ root, baseURL: staticURL, viewport: desktop, engine: missing.name() as "firefox" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BrowserNotInstalledError);
    // A bare `npx playwright` would use the project's Playwright or the latest one: maybe another browser build.
    const version = (createRequire(import.meta.url)("playwright/package.json") as { version: string }).version;
    expect((err as Error).message).toBe(
      `${missing.name()} isn't installed for Playwright. Run: npx -y playwright@${version} install ${missing.name()}`,
    );
  });
});
