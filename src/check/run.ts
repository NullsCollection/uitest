import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ensureApp } from "../app/ensure.js";
import { fmtMs, type RunningApp } from "../app/manager.js";
import { asRole } from "../auth/jar.js";
import { ensureLogin, relogin } from "../auth/login.js";
import { asksForLoginPage, isLoginPage, needsLogin, roleOf } from "../auth/roles.js";
import { authStatePath } from "../auth/state.js";
import { AFTER_CRASH, crashReason } from "../browser/crash.js";
import { browserPool } from "../browser/pool.js";
import { carriedOver, projectSession } from "../browser/project-session.js";
import { openPage, settle } from "../browser/settle.js";
import { resolveViewport, type NamedViewport } from "../browser/viewports.js";
import { dynamicSegments, routesOf } from "../config/defaults.js";
import { ConfigError } from "../config/errors.js";
import { stateDir } from "../config/paths.js";
import type { ResolvedProject } from "../config/load.js";
import type { StableConfig, StorageValues, VisualConfig } from "../config/types.js";
import { findMasks, maskStyle, stableContextOf, stableFor } from "../browser/stable.js";
import { setStorage } from "../browser/storage.js";
import { collect } from "./collect.js";
import { checkA11y, checkLayout, readErrorOverlay } from "./inspect.js";
import { stepLog } from "../steps/log.js";
import { bounceKind, errorCore, oneLine, type Category, type Problem } from "./problems.js";
import { serverLogProblems } from "./server-log.js";

export interface CheckOptions {
  route: string;
  viewports?: string[];
  role?: string;
  screenshot?: boolean;
  watch?: boolean;
  /** Run axe. Default true. `"details"`: every rule, with every failing element (selector, text, contrast numbers). */
  a11y?: boolean | "details";
  /** Storage keys to set before the page loads. Wins over the route's `storage` in the config, key by key. */
  storage?: StorageValues;
  /** Run the layout check. Default true. */
  layout?: boolean;
  /** Screenshot the whole page, not just the viewport (visual_diff). */
  fullPage?: boolean;
  /** Add this check to the step log (for save_as_test). Default true. */
  log?: boolean;
  /** Start from a new tab: no cookies, storage or page from earlier calls. A role still gets its saved login. */
  fresh?: boolean;
}

export interface ViewportResult {
  viewport: NamedViewport;
  ms: number;
  status?: number;
  title?: string;
  finalPath?: string;
  /** Landed on a login or error page, so the page asked for never got checked. */
  bounced?: boolean;
  /** A guest tab's cookies / localStorage from earlier calls (`carriedOver`). */
  carried?: string;
  problems: Problem[];
  notes: string[];
  screenshotPath?: string;
  screenshot?: Buffer;
  tracePath?: string;
}

export interface CheckResult {
  path: string;
  role: string;
  app: RunningApp;
  appNote?: string;
  /** Logged in before checking (no saved login yet). */
  loginNote?: string;
  /** Storage keys that were set for this check. */
  storage?: StorageValues;
  /** Frozen clock, seed and masks this check ran with. */
  stable?: StableConfig;
  results: ViewportResult[];
  serverProblems: Problem[];
}

/** `/users/[id]` + config params → `/users/1`. Paths without brackets pass through. */
export function resolveRoute(
  project: ResolvedProject,
  route: string,
): { path: string; role?: string; storage?: StorageValues; stable?: StableConfig; visual?: VisualConfig } {
  // Any scheme (http:, file:) or drive letter (C:/). Without this, file:///x became /file:///x on the dev server.
  if (/^[a-z][a-z0-9+.-]*:/i.test(route)) {
    const hint = /^file:/i.test(route) ? `. For a file:// page, use run_steps with a goto step` : "";
    throw new ConfigError(`pass a path on the app like "/about", not a full URL or file path (${route})${hint}`);
  }
  const path = route.startsWith("/") ? route : `/${route}`;
  const known = routesOf(project.config).find((r) => r.path === path);
  let filled = path;
  for (const seg of dynamicSegments(path)) {
    const value = known?.params?.[seg];
    if (value === undefined) {
      throw new ConfigError(
        `route ${path} needs a value for [${seg}]. Add \`params: { ${seg}: "..." }\` to it in the config, or pass a real path like ${path.replace(/\[(\.\.\.)?[^\]]+\]/, "1")}`,
      );
    }
    filled = filled.replace(new RegExp(`\\[(\\.\\.\\.)?${seg}\\]`), value);
  }
  const stable = stableFor(project.config, known);
  const base = project.config.visual;
  const own = known?.visual;
  const viewports = own?.viewports ?? base?.viewports;
  const threshold = own?.threshold ?? base?.threshold;
  const visual = viewports || threshold !== undefined ? { ...(viewports ? { viewports } : {}), ...(threshold !== undefined ? { threshold } : {}) } : undefined;
  return {
    path: filled,
    role: known?.role,
    ...(known?.storage ? { storage: known.storage } : {}),
    ...(stable ? { stable } : {}),
    ...(visual ? { visual } : {}),
  };
}

/** The route's storage from the config, with the call's on top. Undefined when neither sets a key. */
function mergeStorage(route: StorageValues | undefined, call: StorageValues | undefined): StorageValues | undefined {
  const local = { ...route?.local, ...call?.local };
  const session = { ...route?.session, ...call?.session };
  const out: StorageValues = { ...(Object.keys(local).length ? { local } : {}), ...(Object.keys(session).length ? { session } : {}) };
  return out.local || out.session ? out : undefined;
}

/** What a saved test checks. a11y, layout and dev log findings don't go in a spec, so they don't keep a check out of one. */
const FAILS_A_SAVED_TEST = new Set<Category>(["page", "overlay", "hydration", "uncaught", "console", "network"]);

/** Playwright's errors when the page navigated away under a running `evaluate` (axe, the layout check). */
const NAVIGATED = /Execution context was destroyed|because of a navigation|Frame was detached/i;

/** Masked areas are painted this colour: loud on purpose, so nobody takes one for part of the page. */
export const MASK_COLOR = "#ff00ff";

export const slug =(s: string) => s.replace(/^\/+/, "").replace(/[^\w-]+/g, "_").slice(0, 50) || "home";

export async function checkPage(project: ResolvedProject, opts: CheckOptions): Promise<CheckResult> {
  const { path, role: routeRole, storage: routeStorage, stable } = resolveRoute(project, opts.route);
  const stableContext = stableContextOf(stable);
  const storage = mergeStorage(routeStorage, opts.storage);
  const role = roleOf(project, opts.role ?? routeRole ?? "guest");
  const viewports = (opts.viewports?.length ? opts.viewports : ["desktop", "mobile"]).map((v) => resolveViewport(project.config, v));

  // Start the app (and log in) if needed — one call should give one answer.
  const { app, note: appNote } = await ensureApp(project);
  const loginNote = await ensureLogin(project, app, role, { watch: opts.watch });
  const logStart = Date.now();

  const checkViewport = async (viewport: NamedViewport, retry = false): Promise<ViewportResult> => {
      const session = await projectSession(project, app, { role, viewport, watch: opts.watch, fresh: opts.fresh, ...(stableContext ? { stable: stableContext } : {}) });
      const carried = await carriedOver(session, role, app.url);
      const r: ViewportResult = { viewport, ms: 0, ...(carried ? { carried } : {}), problems: [], notes: [] };
      const restarted = session.takeRestartNote();
      if (restarted) r.notes.push(restarted);
      const isFailure = (x: ViewportResult) => x.problems.length > 0;
      // The browser crashed (this tab, or it can't open new ones, which axe does): that's not a finding about the page.
      let crash: string | undefined;
      const failed = (category: Category, what: string) => (e: Error): Problem[] => {
        if (!browserPool.handleCrash(session, e)) return [{ category, text: `${what}: ${oneLine(e.message)}` }];
        crash ??= oneLine(crashReason(e));
        return [];
      };

      const traced = await session
        .traced(
          `check${path}`,
          async (page) => {
            const t = Date.now();
            // Before anything loads, so the app reads these on its first render. Put back at the end:
            // one check shouldn't change what the next one sees.
            let restore: StorageValues | undefined;
            if (storage) {
              try {
                restore = (await setStorage(page, app.url, storage)).previous;
              } catch (err) {
                r.problems.push({ category: "page", text: `couldn't set storage: ${oneLine((err as Error).message)}` });
              }
            }
            let collector = collect(page, new URL(app.url).origin);
            let wwwAuth: string | undefined;
            const load = async () => {
              try {
                const opened = await openPage(page, path);
                r.status = opened.response?.status();
                wwwAuth = opened.response?.headers()["www-authenticate"];
                return opened.notes;
              } catch (err) {
                r.problems.push(...failed("page", "couldn't load")(err as Error));
                return [];
              }
            };
            let stuckOnLogin = false;
            // Bounced to the login page? The saved login stopped working: log in again once and retry.
            const bounced = () => needsLogin(role) && isLoginPage(page.url(), role, app.url) && !asksForLoginPage(path, role);
            // Logged in: one load at a time per role, from the newest cookies (apps that rotate refresh tokens).
            const asLoggedIn = <T,>(fn: () => Promise<T>) =>
              needsLogin(role) ? asRole(project.root, role.name, authStatePath(project.root, role.name), page.context(), fn) : fn();
            const loadNotes = await asLoggedIn(async () => {
              const first = await load();
              if (!bounced()) return first;
              collector.stop(); // that load was the login page, not the one asked for
              const again = await relogin(project, app, role, t);
              r.notes.push(`saved login for ${role.name} didn't work any more (expired or signed out), logged in again (${fmtMs(again.ms)})`);
              collector = collect(page, new URL(app.url).origin);
              const second = await load();
              if (bounced()) {
                stuckOnLogin = true;
                r.problems.push({ category: "page", text: `went to the login page ${role.loginPath} even after logging in again as ${role.name}` });
              }
              return second;
            });
            r.notes.push(...loadNotes);
            r.title = await page.title().catch(() => undefined);
            const finalPath = new URL(page.url()).pathname;
            if (finalPath !== new URL(path, app.url).pathname) r.finalPath = finalPath;
            const bounce = r.finalPath ? bounceKind(finalPath, path, isLoginPage(page.url(), role, app.url)) : undefined;
            if (bounce) {
              r.bounced = true;
              const hint = bounce === "login" && !needsLogin(role) ? ". Pass a role to check it logged in" : "";
              if (!stuckOnLogin) {
                r.problems.push({ category: "page", text: `redirected to ${finalPath} (${bounce === "login" ? "a login page" : "an error page"}), so ${path} never got checked${hint}` });
              }
            }
            if (r.status && r.status >= 400) {
              const basic = r.status === 401 && /^basic/i.test(wwwAuth ?? "");
              const hint = !basic ? "" : project.config.basicAuth ? " (HTTP Basic Auth: the basicAuth username/password were refused)" : " (HTTP Basic Auth: add `basicAuth: { username, password }` to the config)";
              r.problems.push({ category: "page", text: `responded ${r.status}${hint}` });
            }

            // On an error response the page is the framework's error page; its a11y/layout isn't yours.
            // After a bounce it's a different page from the one asked for, so skip those checks too.
            const isErrorPage = !!r.status && r.status >= 400;
            const skipPageChecks = isErrorPage || !!bounce;
            // The page can reload or move on by itself while they run (a JS redirect; Vite reloads a page with a build
            // error when any file changes, even uitest's own screenshot). That's not an a11y or layout finding.
            let navigated = false;
            const pageCheck = <T,>(run: () => Promise<T>, category: Category) => (): Promise<T | Problem[]> =>
              run().catch((e: Error) => {
                if (!NAVIGATED.test(e.message)) return failed(category, "check failed")(e);
                navigated = true;
                return [];
              });
            const runChecks = () =>
              Promise.all([
                skipPageChecks || opts.layout === false ? [] : pageCheck(() => checkLayout(page, !!viewport.mobile), "layout")(),
                skipPageChecks || opts.a11y === false ? [] : pageCheck(() => checkA11y(page, { details: opts.a11y === "details" }), "a11y")(),
              ]);
            let [layout, a11y] = await runChecks();
            if (navigated) {
              navigated = false;
              await page.waitForLoadState("load").catch(() => {});
              r.notes.push(...(await settle(page, { networkIdleMs: 3000 }).catch(() => [])));
              const now = new URL(page.url()).pathname;
              if (now !== (r.finalPath ?? new URL(path, app.url).pathname)) {
                r.problems.push({ category: "page", text: `went to ${now} by itself after loading, so a11y and layout were skipped` });
                [layout, a11y] = [[], []];
              } else {
                [layout, a11y] = await runChecks();
                r.notes.push(
                  navigated
                    ? "the page kept reloading during the a11y and layout checks, so they were skipped"
                    : "the page reloaded by itself during the a11y and layout checks, so they ran again",
                );
              }
            }
            const seen = collector.stop();
            // Errors so far? The overlay may still be on its way.
            const mayHaveOverlay = app.type !== "static" && (seen.length > 0 || isErrorPage);
            const overlay = await readErrorOverlay(page, mayHaveOverlay ? 1500 : 0);
            r.problems.push(...seen, ...layout, ...a11y);
            if (overlay) mergeOverlay(r.problems, overlay.framework, overlay.count, overlay.text);
            r.ms = Date.now() - t;

            if (r.problems.length || opts.screenshot) {
              const dir = join(stateDir(project.root), "screenshots");
              mkdirSync(dir, { recursive: true });
              const shotPath = join(dir, `${slug(path)}-${viewport.name}.png`);
              const masks = await findMasks(page, stable?.mask ?? []);
              r.notes.push(...masks.notes);
              r.screenshot = await page
                .screenshot({
                  path: shotPath,
                  animations: "disabled",
                  fullPage: !!opts.fullPage,
                  mask: masks.selectors.map((s) => page.locator(s)),
                  maskColor: MASK_COLOR,
                  ...(masks.selectors.length ? { style: maskStyle(masks.selectors) } : {}),
                })
                .catch(() => undefined);
              // No picture: no path either, or the report points at an older file.
              if (r.screenshot) r.screenshotPath = shotPath;
            }
            if (restore) {
              await setStorage(page, app.url, restore).catch(() => r.notes.push("couldn't put the storage keys back, so they're still set in this session"));
            }
            return r;
          },
          isFailure,
        )
        .catch((err: Error & { tracePath?: string }) => {
          r.problems.push(...failed("page", "check crashed")(err));
          return { value: r, tracePath: err.tracePath };
        });
      traced.value.tracePath = traced.tracePath;
      if (crash) {
        // The crashed browser is dropped by now. A check only reads the page, so checking again in a new one is safe.
        if (!retry) {
          const again = await checkViewport(viewport, true);
          again.notes.unshift(`the browser crashed during the check (${crash}), so uitest started a new one and checked again`);
          return again;
        }
        r.problems.push({ category: "page", text: `the browser crashed again, in a new browser too (${crash}). ${AFTER_CRASH}` });
      }
      return traced.value;
  };
  const results = await Promise.all(viewports.map((viewport) => checkViewport(viewport)));

  const serverProblems = app.kind === "process" ? dedupeServerLog(serverLogProblems(app.logs.since(logStart)), results) : [];
  for (const p of [...results.flatMap((x) => x.problems), ...serverProblems]) p.text = shortenPaths(p.text, project.root);
  for (const r of opts.log === false ? [] : results) {
    stepLog.add({
      root: project.root,
      role: role.name,
      viewport: r.viewport.name,
      source: "check_page",
      step: { action: "check", path, ...(storage ? { storage } : {}), ...(stableContext ?? {}) },
      ok: !r.problems.some((p) => FAILS_A_SAVED_TEST.has(p.category)),
      ms: r.ms,
      url: new URL(r.finalPath ?? path, app.url).href,
      baseURL: app.url,
    });
  }
  return { path, role: role.name, app, appNote, ...(loginNote ? { loginNote } : {}), ...(storage ? { storage } : {}), ...(stable ? { stable } : {}), results, serverProblems };
}

/**
 * The overlay usually repeats an error the browser already reported. Tag those items instead of
 * listing it twice; only add an overlay line when it says something new.
 */
function mergeOverlay(problems: Problem[], framework: string, count: number, text: string) {
  const needle = errorCore(text.replace(/^[^:]*:\s*/, ""));
  const dups = needle ? problems.filter((p) => p.category !== "network" && p.text.toLowerCase().includes(needle)) : [];
  if (dups.length) {
    for (const d of dups) d.text += ` [in ${framework} overlay]`;
    if (count > 1) problems.push({ category: "overlay", text: `${framework} overlay shows ${count} issues` });
  } else {
    problems.push({ category: "overlay", text: `${framework}${count > 1 ? ` (${count} issues)` : ""}: ${oneLine(text)}` });
  }
}

/** Drop dev-server lines that repeat a browser-side problem; tag that problem instead. */
function dedupeServerLog(server: Problem[], results: ViewportResult[]): Problem[] {
  const browser = results.flatMap((r) => r.problems).filter((p) => p.category !== "network");
  return server.filter((s) => {
    const needle = errorCore(s.text);
    const matches = needle ? browser.filter((b) => b.text.toLowerCase().includes(needle)) : [];
    for (const m of matches) if (!m.text.includes("+ dev server log")) m.text += " [+ dev server log]";
    return matches.length === 0;
  });
}

/** `C:\\Users\\me\\app\\src\\x.js` → `src/x.js` when it's inside the project. */
export function shortenPaths(text: string, root: string): string {
  const variants = [root, root.split("\\").join("/")].map((r) => r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return text.replace(new RegExp(`(${variants.join("|")})[\\\\/]?`, "gi"), "");
}
