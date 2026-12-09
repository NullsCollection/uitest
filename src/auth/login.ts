import { mkdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { Page } from "playwright";
import { fmtMs, type RunningApp } from "../app/manager.js";
import { AFTER_CRASH, crashReason, isBrowserCrash } from "../browser/crash.js";
import { browserPool } from "../browser/pool.js";
import { openPage } from "../browser/settle.js";
import { resolveViewport } from "../browser/viewports.js";
import { oneLine } from "../check/problems.js";
import type { ResolvedProject } from "../config/load.js";
import { describeStep } from "../steps/describe.js";
import { DEFAULT_STEP_TIMEOUT_MS, missingEnv, runStep, shortUrl } from "../steps/runner.js";
import { envFor, whereToSet } from "../env.js";
import { asRole } from "./jar.js";
import { asksForLoginPage, basicAuthFor, isLoginPage, needsLogin, type Role } from "./roles.js";
import { authStatePath, forgetLogin, hashSteps, savedLogin, writeMeta } from "./state.js";
import { stateDir } from "../config/paths.js";

/** Login didn't work. `report` is the short text to show (which step, why, screenshot, trace). */
export class LoginError extends Error {
  constructor(readonly report: string) {
    super(report.split("\n")[0]);
  }
}

export interface LoginResult {
  role: string;
  ms: number;
  steps: number;
  statePath: string;
  /** Where the login steps ended (also the default page to check the login with). */
  landed: string;
  finishedAt: number;
}

export interface LoginOptions {
  watch?: boolean;
  /** Per-step timeout in ms. */
  timeout?: number;
}

const key = (root: string, role: string) => `${root}|${role}`;
const inflight = new Map<string, Promise<LoginResult>>();
const lastLogin = new Map<string, LoginResult>();

const rel = (root: string, p: string) => relative(root, p).split("\\").join("/");
const shorten = (text: string, root: string) => text.split(root).join("").split(root.split("\\").join("/")).join("");

/** Run the role's login steps in a fresh browser context and save the result. One at a time per role. */
export function logIn(project: ResolvedProject, app: RunningApp, role: Role, opts: LoginOptions = {}): Promise<LoginResult> {
  const k = key(project.root, role.name);
  let p = inflight.get(k);
  if (!p) {
    p = doLogin(project, app, role, opts).finally(() => inflight.delete(k));
    inflight.set(k, p);
  }
  return p;
}

/**
 * A page bounced to the login page: log in again, unless another viewport already did since `since`.
 */
export function relogin(project: ResolvedProject, app: RunningApp, role: Role, since: number): Promise<LoginResult> {
  const last = lastLogin.get(key(project.root, role.name));
  if (last && last.finishedAt > since) return Promise.resolve(last);
  return logIn(project, app, role);
}

/**
 * Make sure a role is logged in before check_page / run_steps use it. Trusts a saved login without
 * opening a page (a later bounce to the login page triggers one re-login). Returns a note if it logged in.
 */
export async function ensureLogin(project: ResolvedProject, app: RunningApp, role: Role, opts: LoginOptions = {}): Promise<string | undefined> {
  if (!needsLogin(role)) return undefined;
  const saved = savedLogin(project.root, role);
  if (saved.status === "ok") return undefined;
  if (saved.status === "stale") forgetLogin(project.root, role.name);
  const r = await logIn(project, app, role, opts);
  return `logged in as ${role.name} first${saved.status === "stale" ? ` (${saved.why})` : ""}, took ${fmtMs(r.ms)}`;
}

/** Open the role's home page with the saved login. Expired = bounced to the login page, or 401/403. */
export async function checkSavedLogin(
  project: ResolvedProject,
  app: RunningApp,
  role: Role,
  opts: LoginOptions = {},
): Promise<{ ok: boolean; home: string; landed: string; ms: number; status?: number }> {
  const saved = savedLogin(project.root, role);
  if (saved.status !== "ok") throw new Error(`no usable saved login for ${role.name}`);
  const home = role.home ?? saved.meta.home;
  const session = await browserPool.scratchSession({
    ...sessionBase(project, app, role, opts),
    storageState: saved.path,
  });
  const t = Date.now();
  try {
    // Opening home can rotate the login cookie: do it as one locked load, and keep the new cookie.
    return await asRole(project.root, role.name, saved.path, session.context, async () => {
      const page = await session.page();
      const opened = await openPage(page, home, { timeoutMs: gotoTimeout(project, opts), networkIdleMs: 3000, assetsMs: 0 });
      const status = opened.response?.status();
      const bounced = isLoginPage(page.url(), role, app.url) && !asksForLoginPage(home, role);
      return { ok: !bounced && status !== 401 && status !== 403, home, landed: shortUrl(page.url(), app.url), ms: Date.now() - t, status };
    });
  } catch (err) {
    browserPool.handleCrash(session, err); // so the next call gets a working browser
    throw err;
  } finally {
    await session.context.close().catch(() => {});
  }
}

function sessionBase(project: ResolvedProject, app: RunningApp, role: Role, opts: LoginOptions) {
  const credentials = basicAuthFor(project.config, app.url, project.root);
  return {
    root: project.root,
    baseURL: app.url,
    viewport: resolveViewport(project.config, "desktop"),
    role: role.name,
    engine: project.config.browser ?? "chromium",
    watch: opts.watch ?? project.config.watch ?? false,
    ...(credentials ? { httpCredentials: credentials } : {}),
  };
}

const gotoTimeout = (project: ResolvedProject, opts: LoginOptions) =>
  Math.max(opts.timeout ?? DEFAULT_STEP_TIMEOUT_MS, project.config.app?.timeout ?? 60_000);

async function doLogin(project: ResolvedProject, app: RunningApp, role: Role, opts: LoginOptions): Promise<LoginResult> {
  const env = envFor(project.root);
  const missing = missingEnv(role.steps, env);
  if (missing.length) {
    const names = [...new Set(missing.map((m) => m.name))];
    const first = missing[0]!;
    throw new LoginError(
      `can't log in as ${role.name}: env var${names.length > 1 ? "s" : ""} ${names.join(", ")} ${names.length > 1 ? "aren't" : "isn't"} set ` +
        `(login step ${first.index + 1}: ${describeStep(role.steps[first.index]!)}). ${whereToSet(project.root, env, names)}.`,
    );
  }

  const root = project.root;
  const statePath = authStatePath(root, role.name);
  const session = await browserPool.scratchSession(sessionBase(project, app, role, opts));
  const timeout = opts.timeout ?? DEFAULT_STEP_TIMEOUT_MS;
  const stepOpts = { baseURL: app.url, timeout, gotoTimeout: gotoTimeout(project, opts), env };
  const t = Date.now();

  type Outcome = { failure?: string[]; landed: string; crashed?: boolean };
  try {
    const traced = await session
      .traced(
        `login-${role.name}`,
        async (page): Promise<Outcome> => {
          for (const [i, step] of role.steps.entries()) {
            const out = await runStep(page, step, stepOpts);
            if (!out.ok && isBrowserCrash(out.error)) throw new Error(out.error);
            if (!out.ok) {
              // The page often says why ("Wrong password", "Cannot reach the server"): show it with the failed step.
              const said = await alertText(page);
              return {
                landed: shortUrl(page.url(), app.url),
                failure: [
                  `login as ${role.name} FAILED at step ${i + 1} of ${role.steps.length} · ${fmtMs(Date.now() - t)}`,
                  `  ✗ ${describeStep(step)}`,
                  `    → ${shorten(out.error ?? "failed", root)}`,
                  ...(said ? [`  page says: "${said}"`] : []),
                  ...(await where(page, app)),
                  ...(await screenshot(page, root, role.name)),
                ],
              };
            }
          }
          // A submit click often navigates after the step returns. Give it a moment to leave the login page.
          if (isLoginPage(page.url(), role, app.url)) {
            await page.waitForURL((u) => !isLoginPage(u.href, role, app.url), { timeout: 5000, waitUntil: "commit" }).catch(() => {});
          }
          await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {});
          if (isLoginPage(page.url(), role, app.url)) {
            const said = await alertText(page);
            return {
              landed: shortUrl(page.url(), app.url),
              failure: [
                `login as ${role.name} FAILED · all ${role.steps.length} steps ran, but it's still on ${role.loginPath} · ${fmtMs(Date.now() - t)}`,
                ...(said ? [`  page says: "${said}"`] : []),
                "  → check the credentials (env vars) and that the steps submit the form",
                ...(await where(page, app)),
                ...(await screenshot(page, root, role.name)),
              ],
            };
          }
          mkdirSync(dirname(statePath), { recursive: true });
          await page.context().storageState({ path: statePath });
          return { landed: shortUrl(page.url(), app.url) };
        },
        (o) => !!o.failure,
      )
      .catch((err: Error & { tracePath?: string }) => {
        const crashed = browserPool.handleCrash(session, err);
        const why = crashed
          ? `the browser crashed while logging in as ${role.name} (${oneLine(crashReason(err))}). ${AFTER_CRASH}`
          : `login as ${role.name} crashed: ${oneLine(err.message)}`;
        return { value: { landed: "?", crashed, failure: [why] } as Outcome, tracePath: err.tracePath };
      });

    const { value } = traced;
    if (value.failure) {
      if (traced.tracePath) value.failure.push(`trace: ${rel(root, traced.tracePath)} (open with: npx playwright show-trace <file>)`);
      // A crash says nothing about the login: keep the one that's saved.
      if (!value.crashed) forgetLogin(root, role.name);
      throw new LoginError(value.failure.join("\n"));
    }

    writeMeta(root, role.name, { savedAt: Date.now(), home: role.home ?? value.landed, stepsHash: hashSteps(role.steps) });
    await browserPool.applyStorageState(root, role.name, statePath);
    const result: LoginResult = { role: role.name, ms: Date.now() - t, steps: role.steps.length, statePath, landed: value.landed, finishedAt: Date.now() };
    lastLogin.set(key(root, role.name), result);
    return result;
  } finally {
    await session.context.close().catch(() => {});
  }
}

async function where(page: Page, app: RunningApp): Promise<string[]> {
  const title = await page.title().catch(() => "");
  return [`now on ${shortUrl(page.url(), app.url)}${title ? ` "${title}"` : ""}`];
}

/** Text of a visible error/alert on the page (e.g. "Wrong password"), if there is one. */
async function alertText(page: Page): Promise<string | undefined> {
  const loc = page.locator('[role="alert"], [aria-live="assertive"], .error, .alert-danger').filter({ visible: true }).first();
  const text = await loc.textContent({ timeout: 500 }).catch(() => null);
  const t = text?.replace(/\s+/g, " ").trim();
  return t ? (t.length > 120 ? `${t.slice(0, 119)}…` : t) : undefined;
}

async function screenshot(page: Page, root: string, role: string): Promise<string[]> {
  const dir = join(stateDir(root), "screenshots");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `login-${role.replace(/[^\w-]+/g, "_")}-failed.png`);
  const ok = await page.screenshot({ path, animations: "disabled" }).then(() => true, () => false);
  return ok ? [`screenshot: ${rel(root, path)}`] : [];
}
