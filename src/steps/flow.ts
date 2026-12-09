import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { ensureApp } from "../app/ensure.js";
import { fmtMs, type RunningApp } from "../app/manager.js";
import { asRole } from "../auth/jar.js";
import { envFor, whereToSet } from "../env.js";
import { ensureLogin, LoginError, relogin } from "../auth/login.js";
import { asksForLoginPage, isLoginPage, needsLogin, roleOf } from "../auth/roles.js";
import { authStatePath } from "../auth/state.js";
import { AFTER_CRASH, crashReason, isBrowserCrash } from "../browser/crash.js";
import { browserPool } from "../browser/pool.js";
import { carriedOver, projectSession } from "../browser/project-session.js";
import { resolveViewport, type NamedViewport } from "../browser/viewports.js";
import { collect } from "../check/collect.js";
import { readErrorOverlay } from "../check/inspect.js";
import { errorCore, oneLine, type Problem } from "../check/problems.js";
import { shortenPaths, slug } from "../check/run.js";
import { serverLogProblems } from "../check/server-log.js";
import { ConfigError } from "../config/errors.js";
import type { ResolvedProject } from "../config/load.js";
import type { FlowConfig, Step } from "../config/types.js";
import { describeStep } from "./describe.js";
import { stepLog, type LoggedStep } from "./log.js";
import { DEFAULT_STEP_TIMEOUT_MS, missingEnv, runStep, shortUrl, type StepOutcome } from "./runner.js";
import { stateDir } from "../config/paths.js";
import { setMotion } from "../browser/settle.js";
import { findToken } from "../secrets.js";

export interface FlowOptions {
  /** Flow name from the config, or undefined for a one-off step list. */
  name?: string;
  steps: Step[];
  role: string;
  viewport?: string;
  watch?: boolean;
  /** Per-step timeout in ms. */
  timeout?: number;
  /** Take a screenshot at the end even when everything passed. */
  screenshot?: boolean;
  /** Leave animations, transitions and smooth scrolling on. Default false. */
  motion?: boolean;
  /** Start from a new tab: no cookies, storage or page from earlier calls. A role still gets its saved login. */
  fresh?: boolean;
  /** false: a bounce to the login page is left alone (no logging in again, no re-run), to test a dead session. Default true. */
  relogin?: boolean;
}

type ExpectStep = Extract<Step, { action: "expect" }>;
const checksScroll = (s: Step): s is ExpectStep => s.action === "expect" && (s.scrollY !== undefined || s.inViewport !== undefined);
const actsOnPage = (s: Step) => s.action === "click" || s.action === "press" || s.action === "back" || s.action === "forward";

/**
 * With motion off the app takes its reduced-motion path, so a scroll check after a click says where the page
 * ended up, not that the animation works. Say so, or a broken smooth scroll passes quietly.
 */
export function motionNote(steps: Step[], motion: boolean | undefined): string | undefined {
  if (motion) return "ran with motion on: animations and smooth scrolling were real, so timings can vary run to run";
  const acted = steps.findIndex(actsOnPage);
  if (acted < 0 || !steps.slice(acted + 1).some(checksScroll)) return undefined;
  return "motion is off, so animations and smooth scrolling were skipped and the scroll checks only show where the page ended up. Pass motion: true to test the animated path";
}

/** A token typed straight into a goto URL ends up in reports, traces and saved tests. */
function tokenNote(steps: Step[]): string | undefined {
  const at = steps.findIndex((s) => s.action === "goto" && typeof s.url === "string" && findToken(s.url) !== undefined);
  if (at < 0) return undefined;
  return `step ${at + 1}'s URL looks like it holds a token. Put the URL in an env var and use goto { env: "NAME" }, so it stays out of reports and saved tests`;
}

export interface FlowStepResult {
  entry: LoggedStep<Step>;
  outcome: StepOutcome;
}

export interface FlowResult {
  name?: string;
  role: string;
  viewport: NamedViewport;
  app: RunningApp;
  appNote?: string;
  /** Logged in before running (no saved login yet). */
  loginNote?: string;
  /** A guest tab's cookies / localStorage from earlier calls (`carriedOver`). */
  carried?: string;
  total: number;
  ran: FlowStepResult[];
  failed?: FlowStepResult;
  /**
   * The run stopped for a reason that isn't a step: logging in again failed, the browser closed. First line = why,
   * the rest = details (the login report). Set means the run didn't finish, so the report must never say OK.
   */
  crashed?: string[];
  ms: number;
  /** Where the tab ended up. */
  url?: string;
  title?: string;
  /** Console / uncaught / network / dev server problems seen while the steps ran. */
  problems: Problem[];
  /** Error overlay text when a step failed and the framework was showing one. */
  overlay?: string;
  notes: string[];
  screenshotPath?: string;
  screenshot?: Buffer;
  tracePath?: string;
}

/** Thrown before anything runs (unknown flow, missing env var). The tool reports it as an error. */
export class FlowSetupError extends Error {}

/** A flow from the config, normalized. */
export function flowFromConfig(project: ResolvedProject, name: string): { role?: string; motion?: boolean; relogin?: boolean; steps: Step[] } {
  const flows = project.config.flows ?? {};
  const flow: FlowConfig | undefined = flows[name];
  if (!flow) {
    const names = Object.keys(flows);
    throw new ConfigError(
      names.length
        ? `no flow "${name}". Flows: ${names.join(", ")}`
        : `no flows in the config. Add \`flows: { ${name}: [ ...steps ] }\`, or use run_steps for a one-off list`,
    );
  }
  return Array.isArray(flow) ? { steps: flow } : flow;
}

export async function runFlow(project: ResolvedProject, opts: FlowOptions): Promise<FlowResult> {
  const role = roleOf(project, opts.role);
  const env = envFor(project.root);
  const missing = missingEnv(opts.steps, env);
  if (missing.length) {
    const names = [...new Set(missing.map((m) => m.name))];
    const first = missing[0]!;
    throw new FlowSetupError(
      `env var${names.length > 1 ? "s" : ""} ${names.join(", ")} ${names.length > 1 ? "aren't" : "isn't"} set ` +
        `(step ${first.index + 1}: ${describeStep(opts.steps[first.index]!)}). ${whereToSet(project.root, env, names)}.`,
    );
  }

  const viewport = resolveViewport(project.config, opts.viewport ?? "desktop");
  const { app, note: appNote } = await ensureApp(project);
  const loginNote = await ensureLogin(project, app, role, { watch: opts.watch });
  const session = await projectSession(project, app, { role, viewport, watch: opts.watch, fresh: opts.fresh });
  const carried = await carriedOver(session, role, app.url);
  const timeout = opts.timeout ?? DEFAULT_STEP_TIMEOUT_MS;
  const stepOpts = { baseURL: app.url, timeout, gotoTimeout: Math.max(timeout, project.config.app?.timeout ?? 60_000), env };
  const source = opts.name ? `flow:${opts.name}` : "run_steps";
  const label = opts.name ? `flow-${opts.name}` : "steps";
  const notes: string[] = [];
  for (const note of [session.takeRestartNote(), motionNote(opts.steps, opts.motion), tokenNote(opts.steps)]) if (note) notes.push(note);

  const logStart = Date.now();
  const result: FlowResult = {
    name: opts.name,
    role: opts.role,
    viewport,
    app,
    appNote,
    ...(loginNote ? { loginNote } : {}),
    ...(carried ? { carried } : {}),
    total: opts.steps.length,
    ran: [],
    ms: 0,
    problems: [],
    notes,
  };

  const shoot = async (page: Page, animations: "allow" | "disabled") => {
    const dir = join(stateDir(project.root), "screenshots");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${slug(label)}-${viewport.name}${result.failed ? "-failed" : ""}.png`);
    result.screenshot = await page.screenshot({ path, animations }).catch(() => undefined);
    // No picture (the tab crashed): no path either, or the report points at an older file.
    if (result.screenshot) result.screenshotPath = path;
  };

  // Logged in: no other load of this role meanwhile, starting from its newest cookies (apps that rotate refresh tokens).
  const asLoggedIn = <T,>(fn: () => Promise<T>) =>
    needsLogin(role) ? asRole(project.root, role.name, authStatePath(project.root, role.name), session.context, fn) : fn();
  let thrown: Error | undefined;
  const traced = await asLoggedIn(() =>
    session.traced(
      label,
      async (page) => {
        const collector = collect(page, new URL(app.url).origin);
        try {
          if (opts.motion) await setMotion(page, true);
          let lastGoto = -1;
          let retried = false;
          for (let i = 0; i < opts.steps.length; i++) {
            const step = opts.steps[i]!;
            if (step.action === "goto") lastGoto = i;
            const outcome = await runStep(page, step, stepOpts);
            const entry = stepLog.add({
              root: project.root,
              role: opts.role,
              viewport: viewport.name,
              ...(opts.motion ? { motion: true } : {}),
              source,
              step,
              ok: outcome.ok,
              ...(outcome.error ? { error: outcome.error } : {}),
              ms: outcome.ms,
              url: page.url(),
              baseURL: app.url,
            });
            const r = { entry, outcome };
            result.ran.push(r);
            // Bounced to the login page (right after a goto, or a step failed there)? The saved login
            // expired: log in again once and re-run from the last goto.
            const asked = lastGoto >= 0 ? (opts.steps[lastGoto] as Extract<Step, { action: "goto" }>).url : undefined;
            const bounced =
              !retried &&
              asked !== undefined &&
              needsLogin(role) &&
              (step.action === "goto" || !outcome.ok) &&
              isLoginPage(page.url(), role, app.url) &&
              !(typeof asked === "string" && asksForLoginPage(asked, role));
            if (bounced && opts.relogin === false) {
              // Testing a dead session: the bounce is what's under test, so leave it. Said once, so a pass isn't a surprise.
              retried = true;
              notes.push(`step ${i + 1} landed on the login page (${shortUrl(page.url(), app.url)}). Didn't log in again: relogin is off`);
            } else if (bounced) {
              retried = true;
              const again = await relogin(project, app, role, logStart);
              const redo = result.ran.splice(lastGoto);
              stepLog.drop(redo.map((x) => x.entry.id));
              notes.push(`saved login for ${role.name} didn't work any more (expired or signed out), logged in again (${fmtMs(again.ms)}) and re-ran from step ${lastGoto + 1}`);
              i = lastGoto - 1;
              continue;
            }
            if (!outcome.ok) {
              result.failed = r;
              break;
            }
          }
          // With motion on, shoot now: turning motion off (and `animations: "disabled"`) jumps every
          // transition to its end, so a scroll reveal could never be caught part-way.
          if (opts.motion && opts.screenshot && !result.failed) await shoot(page, "allow");
        } finally {
          result.problems.push(...collector.stop());
        }
        try {
          if (result.failed) {
            const overlay = await readErrorOverlay(page, app.type === "static" ? 0 : 1000);
            if (overlay) {
              // Same error the browser already reported? Tag it rather than saying it twice.
              const needle = errorCore(overlay.text.replace(/^[^:]*:\s*/, ""));
              const dups = needle ? result.problems.filter((p) => p.category !== "network" && p.text.toLowerCase().includes(needle)) : [];
              for (const d of dups) d.text += ` [in ${overlay.framework} overlay]`;
              if (!dups.length) result.overlay = `${overlay.framework}: ${oneLine(overlay.text)}`;
            }
          }
          result.url = shortUrl(page.url(), app.url);
          result.title = await page.title().catch(() => undefined);
          // A failed run is shot last (so a Next overlay is in it), but still with the run's motion setting: turning
          // motion off first would show the page's reduced-motion layout, which the run never saw.
          if ((result.failed || opts.screenshot) && !result.screenshot) await shoot(page, opts.motion ? "allow" : "disabled");
        } finally {
          // The tab is shared with later calls, which expect the steady setup.
          if (opts.motion) await setMotion(page, false).catch(() => {});
        }
        return result;
      },
      (r) => !!r.failed || r.problems.length > 0,
    ),
  ).catch((err: Error & { tracePath?: string }) => {
      // Not a step failure (those are results): logging in again failed, or the browser closed.
      result.crashed =
        err instanceof LoginError
          ? [`the saved login for ${role.name} stopped working, and logging in again failed:`, ...err.report.split("\n")]
          : [oneLine(err.message)];
      thrown = err;
      return { value: result, tracePath: err.tracePath };
    });
  result.tracePath = traced.tracePath;

  // A dead browser says nothing about the app: it's a crash, not a failed step. Never re-run the steps on our own
  // (a form could get sent twice); drop the browser so the next call gets a new one.
  const crashErr = result.failed && isBrowserCrash(result.failed.outcome.error) ? result.failed.outcome.error : thrown;
  if (crashErr !== undefined && browserPool.handleCrash(session, crashErr)) {
    const during = result.failed ? ` during step ${result.ran.indexOf(result.failed) + 1} (${describeStep(result.failed.entry.step)})` : "";
    if (result.failed) {
      stepLog.drop(result.ran.splice(result.ran.indexOf(result.failed)).map((x) => x.entry.id));
      delete result.failed;
    }
    result.crashed = [`the browser crashed${during}: ${oneLine(crashReason(crashErr))}. ${AFTER_CRASH}`];
  }
  result.ms = Date.now() - logStart;

  if (app.kind === "process") {
    const browser = result.problems.map((p) => p.text.toLowerCase());
    for (const s of serverLogProblems(app.logs.since(logStart))) {
      const core = errorCore(s.text);
      if (!core || !browser.some((b) => b.includes(core))) result.problems.push(s);
    }
  }
  for (const p of result.problems) p.text = shortenPaths(p.text, project.root);
  if (result.failed?.outcome.error) result.failed.outcome.error = shortenPaths(result.failed.outcome.error, project.root);
  if (result.crashed) result.crashed = result.crashed.map((line) => shortenPaths(line, project.root));
  if (result.overlay) result.overlay = shortenPaths(result.overlay, project.root);
  return result;
}
