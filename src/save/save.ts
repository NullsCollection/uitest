import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { authStatePath } from "../auth/state.js";
import { needsLogin, roleOf } from "../auth/roles.js";
import { contextOptionsFor, resolveViewport, type Engine } from "../browser/viewports.js";
import { ConfigError } from "../config/errors.js";
import type { ResolvedProject } from "../config/load.js";
import { stateDir } from "../config/paths.js";
import type { Step, Value } from "../config/types.js";
import { findToken, maskSecrets } from "../secrets.js";
import { describeStep } from "../steps/describe.js";
import { stepLog, type LoggedStep } from "../steps/log.js";
import { shortUrl } from "../steps/runner.js";
import { stableContextOf } from "../browser/stable.js";
import { specSource, stableSetup, valueCode, type SpecGroup } from "./generate.js";

export interface SaveOptions {
  /** The test's name. Also the file name, cleaned up. */
  name: string;
  /** Step ids to save, like ["s3", "s4"]. Default: everything since the last save that passed. */
  steps?: string[];
  /** Replace a spec with this name. */
  overwrite?: boolean;
}

export interface SaveResult {
  ok: boolean;
  lines: string[];
}

const slash = (p: string) => p.split("\\").join("/");
const fileName = (name: string) => name.trim().toLowerCase().replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "") || "test";

/** The steps to save, or why there's nothing to save. */
function pick(root: string, ids: string[] | undefined): { picked: LoggedStep[]; failed: number } {
  if (ids?.length) {
    const all = new Map(stepLog.forProject(root).map((e) => [e.id, e]));
    const unknown = ids.filter((id) => !all.has(id));
    if (unknown.length) throw new ConfigError(`no step ${unknown.join(", ")} in this session's log. The log starts empty when uitest restarts`);
    const bad = ids.filter((id) => !all.get(id)!.ok);
    if (bad.length) throw new ConfigError(`${bad.join(", ")} failed, so a test made from it would fail too. Leave it out`);
    const wanted = new Set(ids);
    return { picked: stepLog.forProject(root).filter((e) => wanted.has(e.id)), failed: 0 };
  }
  const since = stepLog.sinceLastSave(root);
  const picked = since.filter((e) => e.ok);
  return { picked, failed: since.length - picked.length };
}

/** Steps that only look. Leaving them out of a test changes nothing for the steps after them. */
const onlyLooks = (e: LoggedStep) => e.step.action === "expect" || e.step.action === "wait" || e.step.action === "check";

/**
 * Where a group's steps carried on from, when its first step doesn't open a page itself. Also the steps that
 * ran on that page first and aren't in the test: a fresh page won't have their scroll position, typed text
 * or login, so the test may not pass without them.
 */
function startingPage(root: string, first: LoggedStep, picked: Set<string>): { url: string; left: LoggedStep[] } {
  // A storage step opens its own blank page when it has to.
  if (first.step.action === "goto" || first.step.action === "check" || first.step.action === "storage") return { url: "", left: [] };
  const log = stepLog.forProject(root);
  const earlier = log.slice(0, log.indexOf(first)).filter((e) => e.role === first.role && e.viewport === first.viewport);
  const before = earlier.at(-1);
  const url = before ? shortUrl(before.url, first.baseURL) : undefined;
  if (!url || url === "about:blank") throw new ConfigError(`${first.id} doesn't open a page, and nothing before it did. Start with a goto step`);
  if (maskSecrets(url) !== url) throw new ConfigError(`${first.id} carries on from a page whose URL holds a secret. Pick the goto step that opened it too`);
  if (findToken(url)) throw new ConfigError(`${first.id} carries on from a page whose URL looks like it holds a token. Open it with goto { env: "NAME" } and pick that step too`);
  const opened = earlier.map((e) => e.step.action === "goto" || e.step.action === "check").lastIndexOf(true);
  const left = earlier.slice(opened + 1).filter((e) => e.ok && !onlyLooks(e) && !picked.has(e.id));
  return { url, left };
}

/** The context options that made the run behave as it did. */
function viewportUse(project: ResolvedProject, name: string, engine: Engine): string[] {
  const o = contextOptionsFor(resolveViewport(project.config, name), engine);
  const v = o.viewport as { width: number; height: number };
  return [
    `viewport: { width: ${v.width}, height: ${v.height} },`,
    ...(o.isMobile ? [`isMobile: true,`] : []),
    ...(o.hasTouch ? [`hasTouch: true,`] : []),
    ...(o.userAgent ? [`userAgent: ${JSON.stringify(o.userAgent)},`] : []),
  ];
}

function credentials(project: ResolvedProject, notes: string[]): string[] {
  const basic = project.config.basicAuth;
  if (!basic) return [];
  const isEnv = (v: Value) => typeof v !== "string";
  if (!isEnv(basic.username) || !isEnv(basic.password)) {
    notes.push("basicAuth in the config has a plain value, so it wasn't copied into the spec. Add httpCredentials by hand");
    return [];
  }
  return [`httpCredentials: { username: ${valueCode(basic.username)}, password: ${valueCode(basic.password)} },`];
}

/** Can a file in this folder import `@playwright/test`? */
function hasPlaywrightTest(root: string): boolean {
  try {
    createRequire(join(root, "x.js")).resolve("@playwright/test/package.json");
    return true;
  } catch {
    return false;
  }
}

function envNames(entries: LoggedStep[]): string[] {
  const names = entries.flatMap((e) => {
    const v = e.step.action === "fill" ? e.step.value : e.step.action === "goto" ? e.step.url : undefined;
    return v !== undefined && typeof v !== "string" ? [v.env] : [];
  });
  return [...new Set(names)];
}

/** The frozen clock and seed a `check_page` ran with, if any. */
const stableOf = (e: LoggedStep) => (e.step.action === "check" ? stableContextOf(e.step) : undefined);

/** Every plain value a step would put in the spec, as one text to search. Functions (`fn`) drop out. */
const stepText = (e: LoggedStep) => JSON.stringify(e.step, (_key, v: unknown) => (v instanceof RegExp ? String(v) : v)) ?? "";

/** Turn logged steps into a spec on disk. */
export function saveAsTest(project: ResolvedProject, opts: SaveOptions): SaveResult {
  const { root, config } = project;
  const { picked, failed } = pick(root, opts.steps);
  if (!picked.length) {
    const why = failed ? `the ${failed === 1 ? "only step since the last save" : `${failed} steps since the last save`} failed` : "no steps since the last save";
    return { ok: false, lines: [`nothing to save: ${why}. Run run_steps, run_flow or check_page first (the log starts empty when uitest restarts)`] };
  }

  const dir = config.local ? join(stateDir(root), "tests") : join(root, "tests", "e2e");
  const path = join(dir, `${fileName(opts.name)}.spec.ts`);
  const shown = slash(relative(root, path));
  if (existsSync(path) && !opts.overwrite) {
    return { ok: false, lines: [`${shown} already exists, so nothing was changed. Pass overwrite: true to replace it, or use another name`] };
  }

  const notes: string[] = [];
  const engine: Engine = config.browser ?? "chromium";
  const byRun = new Map<string, LoggedStep[]>();
  for (const e of picked) {
    // A check with a frozen clock or a seed ran in its own browser session, so it's its own test too.
    const stable = stableOf(e);
    const key = `${e.role}\n${e.viewport}\n${e.motion ? "motion" : ""}\n${stable ? JSON.stringify(stable) : ""}`;
    byRun.set(key, [...(byRun.get(key) ?? []), e]);
  }
  const several = byRun.size > 1;
  const pickedIds = new Set(picked.map((e) => e.id));

  const groups: SpecGroup[] = [...byRun.values()].map((entries) => {
    const { role: roleName, viewport, motion } = entries[0]!;
    const role = roleOf(project, roleName);
    const use = viewportUse(project, viewport, engine);
    // Same switch the run had: off is uitest's steady default, on is what `motion: true` tested.
    use.push(motion ? `contextOptions: { reducedMotion: "no-preference" }, // ran with motion: true` : `contextOptions: { reducedMotion: "reduce" },`);
    if (needsLogin(role)) {
      const state = authStatePath(root, role.name);
      use.push(`storageState: ${JSON.stringify(slash(relative(root, state)))}, // uitest's saved login for ${role.name}. If it expires, run login_as again`);
      if (!existsSync(state)) notes.push(`no saved login for ${role.name} yet. Run login_as before running this spec`);
    }
    const { url: start, left } = startingPage(root, entries[0]!, pickedIds);
    if (start) notes.push(`${entries[0]!.id} carried on from ${start}, so the test opens that first`);
    if (left.length) {
      const shown = left.slice(0, 4).map((e) => `${e.id} ${describeStep(e.step as Step)}`).join(", ");
      const more = left.length > 4 ? `, +${left.length - 4} more` : "";
      notes.push(
        `WARNING: ${shown}${more} ran on that page first and ${left.length === 1 ? "isn't" : "aren't"} in the test. ` +
          `A fresh page won't have what ${left.length === 1 ? "it" : "they"} did (scroll position, typed text, a login), so the test may fail. Add ${left.length === 1 ? "it" : "them"} to steps`,
      );
    }
    const who = role.name !== "guest" ? ` as ${role.name}` : "";
    const stable = stableOf(entries[0]!);
    const title = several ? `${opts.name}${who} (${viewport}${motion ? ", motion" : ""}${stable ? ", stable" : ""})` : opts.name;
    return { name: opts.name, title, use, ...(stable ? { setup: stableSetup(stable) } : {}), ...(start ? { start } : {}), steps: entries.map((e) => e.step) };
  });

  const custom = picked.filter((e) => e.step.action === "fn").length;
  if (custom) notes.push(`${custom} custom fn step${custom === 1 ? "" : "s"} can't be copied. The spec has a comment where to add ${custom === 1 ? "it" : "them"}`);
  const env = envNames(picked);

  const baseURL = picked[0]!.baseURL;
  const header = [
    `Saved by uitest's save_as_test. It's a plain Playwright test: edit it, and it needs nothing from uitest.`,
    `Needs the app running at ${baseURL}. Set TEST_BASE_URL to test another address.`,
    ...(env.length ? [`Reads these env vars: ${env.join(", ")}`] : []),
  ];
  const use = [
    `serviceWorkers: "block",`,
    ...(engine === "chromium" ? [] : [`browserName: ${JSON.stringify(engine)},`]),
    ...credentials(project, notes),
  ];
  const text = specSource({ baseURL, use, header, groups });

  // Last line of defence: a literal in a step can hold the same text as an env value.
  if (maskSecrets(text) !== text) {
    return { ok: false, lines: ["not saved: the spec would contain the value of an env var. Use { env } in that step, or pick other steps"] };
  }
  // A token typed straight into a step (a goto URL, a fill, a storage value) isn't a known secret, so nothing
  // above catches it. A spec is a file that gets committed, so refuse rather than warn.
  const token = picked.map((e) => ({ id: e.id, found: findToken(stepText(e)) })).find((x) => x.found);
  if (token) {
    return {
      ok: false,
      lines: [
        `not saved: ${token.id} holds what looks like a login token (${token.found}), and a spec is a file that can get committed. ` +
          `Put the value in an env var, run the step again with { env: "NAME" }, then save`,
      ],
    };
  }

  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  stepLog.markSaved(root, picked.map((e) => e.id));

  const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const ids = picked.length === 1 ? picked[0]!.id : `${picked[0]!.id}–${picked.at(-1)!.id}`;
  const lines = [`saved ${shown} · ${count(groups.length, "test")} · ${count(picked.length, "step")} (${ids})${failed ? ` · left out ${failed} failed` : ""}`];
  // Playwright writes test-results/ where it runs, and a work repo may not ignore that. Keep it in the state folder.
  const output = config.local ? ` --output=${slash(relative(root, join(stateDir(root), "test-results")))}` : "";
  lines.push(`run it with the app running: npx playwright test ${shown}${output}`);
  if (!hasPlaywrightTest(root)) {
    lines.push(
      config.local
        ? "note: this project doesn't have @playwright/test. To run this without changing the repo: npm i --no-save @playwright/test"
        : "WARNING: this project doesn't have @playwright/test. Install it now (npm i -D @playwright/test), or tsc and next build will fail on this file",
    );
  }
  for (const n of notes) lines.push(`note: ${n}`);
  return { ok: true, lines };
}
