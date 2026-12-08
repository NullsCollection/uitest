import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import type { NamedViewport } from "../browser/viewports.js";
import { checkPage, resolveRoute, slug, type CheckResult } from "../check/run.js";
import type { ResolvedProject } from "../config/load.js";
import { stateDir } from "../config/paths.js";
import { cropAround, diffImages, type ImageDiff } from "./diff.js";

/**
 * Baselines: committed in personal mode (`uitest/baselines/`, so a teammate or CI compares against the same look),
 * in the state folder in work mode (never committed). The latest capture and diff image always go in the state folder.
 */
export function baselineDir(project: ResolvedProject): string {
  return project.config.local ? join(stateDir(project.root), "baselines") : join(project.root, "uitest", "baselines");
}
const workDirOf = (project: ResolvedProject) => join(stateDir(project.root), "visual");

/** `home-desktop.png`, `dashboard@admin-mobile.png`: one baseline per route + role + viewport. */
export const baselineName = (path: string, role: string, viewport: string) => `${slug(path)}${role === "guest" ? "" : `@${role}`}-${viewport}`;

export interface VisualOptions {
  route: string;
  role?: string;
  viewports?: string[];
  watch?: boolean;
  /** Save what it sees as the new baseline instead of comparing (approve_baseline). */
  approve?: boolean;
}

export type VisualOutcome =
  /** Same as the baseline (or within the threshold). */
  | { kind: "same"; diff: ImageDiff }
  | { kind: "changed"; diff: ImageDiff; diffPath: string; currentPath: string; image: Buffer }
  /** No baseline yet: this capture became it. */
  | { kind: "new"; }
  /** approve_baseline: saved over the old one (`replaced`) or as the first one. */
  | { kind: "approved"; replaced: boolean }
  /** Couldn't compare: the page didn't load right (bounce, error status) or the screenshot failed. Nothing saved. */
  | { kind: "skipped"; why: string };

export interface VisualViewportResult {
  viewport: NamedViewport;
  baselinePath: string;
  outcome: VisualOutcome;
  /** Other problems check_page saw on the way (console errors, failed requests…), just counted. */
  otherProblems: number;
}

export interface VisualResult {
  path: string;
  role: string;
  threshold: number;
  check: CheckResult;
  results: VisualViewportResult[];
}

export async function visualDiff(project: ResolvedProject, opts: VisualOptions): Promise<VisualResult> {
  const { visual } = resolveRoute(project, opts.route);
  const threshold = visual?.threshold ?? 0;
  const check = await checkPage(project, {
    route: opts.route,
    viewports: opts.viewports?.length ? opts.viewports : (visual?.viewports ?? ["desktop"]),
    ...(opts.role ? { role: opts.role } : {}),
    ...(opts.watch ? { watch: true } : {}),
    screenshot: true,
    fullPage: true,
    a11y: false,
    layout: false,
    log: false,
  });

  const baselines = baselineDir(project);
  const work = workDirOf(project);
  const results = check.results.map((r): VisualViewportResult => {
    const name = baselineName(check.path, check.role, r.viewport.name);
    const baselinePath = join(baselines, `${name}.png`);
    const currentPath = join(work, `${name}.png`);
    const diffPath = join(work, `${name}-diff.png`);
    const blocking = r.problems.filter((p) => p.category === "page");
    const otherProblems = r.problems.length - blocking.length;
    const done = (outcome: VisualOutcome): VisualViewportResult => ({ viewport: r.viewport, baselinePath, outcome, otherProblems });

    // A login or error page isn't the page's look: never save or compare it.
    if (blocking.length || r.bounced) return done({ kind: "skipped", why: blocking[0]?.text ?? "the page redirected somewhere else" });
    if (!r.screenshot) return done({ kind: "skipped", why: "the screenshot failed" });

    const hadBaseline = existsSync(baselinePath);
    if (opts.approve || !hadBaseline) {
      mkdirSync(baselines, { recursive: true });
      writeFileSync(baselinePath, r.screenshot);
      for (const p of [currentPath, diffPath]) rmSync(p, { force: true });
      return done(opts.approve ? { kind: "approved", replaced: hadBaseline } : { kind: "new" });
    }

    const diff = diffImages(readFileSync(baselinePath), r.screenshot);
    const changed = diff.changed > 0 && (threshold === 0 || diff.percent > threshold);
    if (!changed) {
      for (const p of [currentPath, diffPath]) rmSync(p, { force: true });
      delete diff.png;
      return done({ kind: "same", diff });
    }
    mkdirSync(work, { recursive: true });
    writeFileSync(currentPath, r.screenshot);
    writeFileSync(diffPath, PNG.sync.write(diff.png!));
    const image = diff.box ? cropAround(diff.png!, diff.box) : PNG.sync.write(diff.png!);
    delete diff.png;
    return done({ kind: "changed", diff, diffPath, currentPath, image });
  });

  return { path: check.path, role: check.role, threshold, check, results };
}
