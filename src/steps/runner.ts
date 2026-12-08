import type { Locator, Page } from "playwright";
import type { Step, Target, Value } from "../config/types.js";
import { setStorage } from "../browser/storage.js";
import { processEnv, type EnvLookup } from "../env.js";
import { rememberSecret } from "../secrets.js";
import { candidates, cleanError, explainActionError } from "./explain.js";
import { describeTarget, locate } from "./describe.js";
import { shortUrl, urlMatches } from "./url.js";
import { coveredBy } from "./covered.js";

export { shortUrl, urlMatches };

export interface StepOutcome {
  ok: boolean;
  ms: number;
  /** Why it failed, in one sentence. */
  error?: string;
  /** Something worth knowing even though it passed (e.g. `responded 404`). */
  note?: string;
}

export interface RunStepOptions {
  baseURL: string;
  /** Max wait per action / expect / wait step. */
  timeout: number;
  /** Max wait for a goto (dev servers compile on first visit). */
  gotoTimeout: number;
  /** Where `{ env }` values come from (env vars + the project's env files). Default: env vars only. */
  env?: EnvLookup;
}

export const DEFAULT_STEP_TIMEOUT_MS = 10_000;

/** Env vars that `{ env: "X" }` values in these steps read but that aren't set right now. */
export function missingEnv(steps: Step[], env: EnvLookup = processEnv): { name: string; index: number }[] {
  const out: { name: string; index: number }[] = [];
  steps.forEach((s, index) => {
    const value = s.action === "fill" ? s.value : s.action === "goto" ? s.url : undefined;
    if (value !== undefined && typeof value !== "string" && !env.get(value.env)) out.push({ name: value.env, index });
  });
  return out;
}

function resolveValue(v: Value, env: EnvLookup = processEnv): string {
  if (typeof v === "string") return v;
  const got = env.get(v.env);
  if (got === undefined) throw new Error(`env var ${v.env} isn't set`);
  rememberSecret(v.env, got);
  return got;
}

/** Run one step. Never throws: failures come back as `{ ok: false, error }`. */
export async function runStep(page: Page, step: Step, opts: RunStepOptions): Promise<StepOutcome> {
  const t = Date.now();
  const done = (error?: string, note?: string): StepOutcome => ({
    ok: !error,
    ms: Date.now() - t,
    ...(error ? { error } : {}),
    ...(note ? { note } : {}),
  });
  const needsPage = !(
    step.action === "goto" ||
    step.action === "fn" ||
    step.action === "storage" ||
    (step.action === "wait" && !step.target && step.url === undefined)
  );
  if (needsPage && page.url() === "about:blank") return done("the tab is blank. Start with a goto step");

  try {
    switch (step.action) {
      case "goto": {
        const res = await page.goto(resolveValue(step.url, opts.env), { waitUntil: "load", timeout: opts.gotoTimeout });
        const status = res?.status();
        return done(undefined, status && status >= 400 ? `responded ${status}` : undefined);
      }
      case "back":
      case "forward":
        return done(await historyStep(page, step.action, opts));
      case "storage": {
        const { opened } = await setStorage(page, opts.baseURL, step);
        return done(undefined, opened ? "opened a blank page on the app to set it. Follow with a goto" : undefined);
      }
      case "click":
        return done(await act(page, step.target, opts, (l) => l.click({ timeout: opts.timeout })));
      case "fill": {
        const value = resolveValue(step.value, opts.env);
        return done(await act(page, step.target, opts, (l) => l.fill(value, { timeout: opts.timeout })));
      }
      case "select":
        return done(await act(page, step.target, opts, (l) => l.selectOption(step.value, { timeout: opts.timeout })));
      case "press":
        if (step.target) {
          const key = step.key;
          return done(await act(page, step.target, opts, (l) => l.press(key, { timeout: opts.timeout })));
        }
        await page.keyboard.press(step.key);
        return done();
      case "scroll": {
        const { error, note } = await scrollStep(page, step, opts);
        return done(error, note);
      }
      case "expect":
        return done(await expectStep(page, step, opts));
      case "wait":
        return done(await waitStep(page, step, opts));
      case "fn":
        await step.run({ page, baseURL: opts.baseURL });
        return done();
    }
  } catch (err) {
    const msg = cleanError((err as Error)?.message ?? String(err));
    return done(step.action === "fn" ? `threw: ${msg}` : msg);
  }
}

async function act(page: Page, target: Target, opts: RunStepOptions, fn: (l: Locator) => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn(locate(page, target));
    return undefined;
  } catch (err) {
    return explainActionError(page, target, err as Error, opts.timeout);
  }
}

// ---------- history ----------

/**
 * The browser's Back / Forward. Playwright returns null both when there's nowhere to go and for a move inside a
 * single-page app (no new document), so the URL is what tells them apart.
 */
async function historyStep(page: Page, dir: "back" | "forward", opts: RunStepOptions): Promise<string | undefined> {
  const before = page.url();
  const nav = { waitUntil: "load" as const, timeout: opts.gotoTimeout };
  const response = dir === "back" ? await page.goBack(nav) : await page.goForward(nav);
  if (response) return undefined;
  const deadline = Date.now() + 1000;
  while (page.url() === before && Date.now() < deadline) await page.waitForTimeout(50);
  if (page.url() !== before) return undefined;
  return dir === "back" ? "nowhere to go back to: this is the first page in this tab's history" : "nowhere to go forward to: this is the newest page in this tab's history";
}

// ---------- scrolling ----------

/** The page itself. Run these on it, and they use `document.scrollingElement`. */
const pageRoot = (page: Page) => page.locator("html");

/** The element's scroll position. A locator for `html` means the page. */
const scrollTopOf = (loc: Locator) =>
  loc.evaluate((el) => (el === document.documentElement ? (document.scrollingElement ?? el) : el).scrollTop);

const sameY = (a: number, b: number) => Math.abs(a - b) <= 1;

/** Same test as Playwright's `toBeInViewport`: any part of it showing, counting clipping by parents. */
const isInViewport = (loc: Locator) =>
  loc.evaluate(
    (el) =>
      new Promise<boolean>((resolve) => {
        const observer = new IntersectionObserver((entries) => {
          observer.disconnect();
          resolve((entries[0]?.intersectionRatio ?? 0) > 0);
        });
        observer.observe(el);
        setTimeout(() => resolve(false), 1000); // no frame came, e.g. a hidden tab
      }),
  );

type ScrollStep = Extract<Step, { action: "scroll" }>;

/**
 * A scroll that can't happen isn't an error (a page can fit on desktop and scroll on mobile), but it must be
 * visible: a check after it may pass for the wrong reason. So it comes back as a note.
 */
async function scrollStep(page: Page, s: ScrollStep, opts: RunStepOptions): Promise<{ error?: string; note?: string }> {
  const goal = s.to ?? s.y;
  if (goal === undefined) {
    return { error: await act(page, s.target!, opts, (l) => l.scrollIntoViewIfNeeded({ timeout: opts.timeout })) };
  }

  let moved = { before: 0, after: 0, max: 0 };
  const scroll = async (l: Locator) => {
    moved = await l.evaluate(async (el, to) => {
      const box = el === document.documentElement ? (document.scrollingElement ?? el) : el;
      const max = box.scrollHeight - box.clientHeight;
      const before = box.scrollTop;
      box.scrollTo({ top: to === "top" ? 0 : to === "bottom" ? max : to, behavior: "instant" });
      // Scroll snap and scroll handlers move it again a frame later. Report where it really ended up.
      const frame = () => new Promise<void>((r) => { const t = setTimeout(r, 100); requestAnimationFrame(() => { clearTimeout(t); r(); }); });
      await frame();
      await frame();
      return { before, after: box.scrollTop, max };
    }, goal, { timeout: opts.timeout });
  };
  const what = s.target ? describeTarget(s.target) : "the page";
  if (s.target) {
    const error = await act(page, s.target, opts, scroll);
    if (error) return { error };
  } else {
    await scroll(pageRoot(page));
  }

  const { before, after, max } = moved;
  const wanted = goal === "top" ? 0 : goal === "bottom" ? max : Math.min(goal, max);
  if (max <= 0 || (!sameY(after, wanted) && sameY(after, before))) {
    return { note: `didn't move: ${what} has nothing to scroll${s.target ? "" : ". If it scrolls inside an element, pass that as target"}` };
  }
  if (typeof goal === "number" && !sameY(goal, wanted) && sameY(after, wanted)) return { note: `stopped at y ${Math.round(after)}, the end of ${what}` };
  // The page put it somewhere else (scroll snap, a scroll handler). Say where, so a later scrollY check isn't a surprise.
  if (Math.round(after) !== Math.round(wanted)) return { note: `landed at y ${Math.round(after)}` };
  return {};
}

// ---------- expect / wait ----------

const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
const quote = (s: string, max = 80) => `"${s.length > max ? `${s.slice(0, max - 1)}…` : s}"`;
const sec = (ms: number) => `${Math.round(ms / 100) / 10}s`;

type ExpectStep = Extract<Step, { action: "expect" }>;
type Check = { msg: string; notFound?: Target } | undefined;

async function checkOnce(page: Page, s: ExpectStep, opts: RunStepOptions): Promise<Check> {
  if (s.url !== undefined && !urlMatches(page.url(), s.url, opts.baseURL)) {
    return { msg: `expected url ${String(s.url)}, but it's ${shortUrl(page.url(), opts.baseURL)}` };
  }
  if (s.title !== undefined) {
    const title = norm(await page.title());
    const ok = s.title instanceof RegExp ? s.title.test(title) : title === norm(s.title);
    if (!ok) return { msg: `expected title ${s.title instanceof RegExp ? String(s.title) : quote(s.title)}, but it's ${quote(title)}` };
  }
  if (!s.target) {
    if (s.scrollY === undefined) return undefined;
    const y = await scrollTopOf(pageRoot(page));
    return sameY(y, s.scrollY) ? undefined : { msg: `expected scrollY ${s.scrollY}, but it's ${Math.round(y)}` };
  }

  const loc = locate(page, s.target);
  const desc = describeTarget(s.target);
  const n = await loc.count();
  const scrollChecks = s.inViewport !== undefined || s.scrollY !== undefined;
  if (s.count !== undefined) {
    if (n !== s.count) return { msg: `expected ${s.count} × ${desc}, found ${n}`, ...(n === 0 ? { notFound: s.target } : {}) };
    if (s.state === undefined && s.text === undefined && !scrollChecks) return undefined;
  }
  const state = s.state ?? (s.text === undefined && s.count === undefined && !scrollChecks ? "visible" : undefined);

  if (state === "hidden") {
    if (n === 0) return undefined;
    if (n > 1) return { msg: `expected ${desc} to be hidden, but ${n} elements match it` };
    return (await loc.isHidden()) ? undefined : { msg: `expected ${desc} to be hidden, but it's visible` };
  }
  if (n === 0) return { msg: `expected ${desc}${state ? ` to be ${state}` : ""}, but no element matches it`, notFound: s.target };
  if (n > 1) return { msg: `${n} elements match ${desc}. Use a more exact name, exact: true, or nth` };

  if (state === "visible" && !(await loc.isVisible())) return { msg: `expected ${desc} to be visible, but it's hidden` };
  if (state === "enabled" && !(await loc.isEnabled())) return { msg: `expected ${desc} to be enabled, but it's disabled` };
  if (state === "disabled" && !(await loc.isDisabled())) return { msg: `expected ${desc} to be disabled, but it's enabled` };
  if (state === "checked" && !(await loc.isChecked())) return { msg: `expected ${desc} to be checked, but it isn't` };
  if (s.text !== undefined) {
    const text = norm(await loc.textContent());
    if (!text.includes(norm(s.text))) {
      return { msg: `expected ${desc} to contain ${quote(s.text, 40)}, but ${text ? `it says ${quote(text)}` : "it's empty"}` };
    }
  }
  if (s.inViewport !== undefined && (await isInViewport(loc)) !== s.inViewport) {
    return { msg: s.inViewport ? `expected ${desc} to be in the viewport, but it's off-screen` : `expected ${desc} to be off-screen, but it's in the viewport` };
  }
  if (s.uncovered !== undefined) {
    const by = await loc.evaluate(coveredBy);
    if (s.uncovered && by === "off-screen") return { msg: `expected ${desc} to be uncovered, but it's off-screen` };
    if (s.uncovered && by) return { msg: `expected ${desc} to be uncovered, but ${by} is on top of it` };
    if (!s.uncovered && !by) return { msg: `expected ${desc} to be covered, but nothing is on top of it` };
  }
  if (s.scrollY !== undefined) {
    const y = await scrollTopOf(loc);
    if (!sameY(y, s.scrollY)) return { msg: `expected ${desc} scrollY ${s.scrollY}, but it's ${Math.round(y)}` };
  }
  return undefined;
}

/** Poll until every condition holds or time runs out (like Playwright's `expect`). */
async function expectStep(page: Page, s: ExpectStep, opts: RunStepOptions): Promise<string | undefined> {
  const deadline = Date.now() + opts.timeout;
  for (;;) {
    let check: Check;
    try {
      check = await checkOnce(page, s, opts);
    } catch (err) {
      check = { msg: cleanError((err as Error).message) };
    }
    if (!check) return undefined;
    if (Date.now() >= deadline) {
      const hint = check.notFound ? await candidates(page, check.notFound) : "";
      return `${check.msg} (waited ${sec(opts.timeout)}).${hint}`;
    }
    await page.waitForTimeout(100);
  }
}

async function waitStep(page: Page, s: Extract<Step, { action: "wait" }>, opts: RunStepOptions): Promise<string | undefined> {
  if (s.ms !== undefined) await page.waitForTimeout(s.ms);
  if (s.target) {
    try {
      await locate(page, s.target).waitFor({ state: "visible", timeout: opts.timeout });
    } catch (err) {
      const { nth: _nth, ...anyMatch } = s.target;
      const n = await locate(page, anyMatch).count().catch(() => 0);
      if (n > 0 && !/strict mode/.test((err as Error).message)) {
        return `${describeTarget(s.target)} is there but stayed hidden (waited ${sec(opts.timeout)})`;
      }
      return explainActionError(page, s.target, err as Error, opts.timeout);
    }
  }
  if (s.url !== undefined && !urlMatches(page.url(), s.url, opts.baseURL)) {
    const url = s.url;
    try {
      await page.waitForURL((u) => urlMatches(u.href, url, opts.baseURL), { timeout: opts.timeout, waitUntil: "commit" });
    } catch {
      return `url is still ${shortUrl(page.url(), opts.baseURL)}, expected ${String(url)} (waited ${sec(opts.timeout)})`;
    }
  }
  if (s.networkIdle) {
    try {
      await page.waitForLoadState("networkidle", { timeout: opts.timeout });
    } catch {
      return `network didn't go idle (waited ${sec(opts.timeout)}). The page may poll or stream`;
    }
  }
  return undefined;
}
