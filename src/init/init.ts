import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { chromiumInstalled, ensureChromium, installCommand } from "../browser/install.js";
import { ConfigError } from "../config/errors.js";
import { CONFIG_FILES, configFileIn, displayPath, resolveProject } from "../config/load.js";
import { workConfig, workDir } from "../config/paths.js";
import { fmtMs } from "../app/manager.js";
import { configSource, type Mode } from "./config-source.js";
import { detectApp } from "./detect.js";
import { ignoreForPersonal, leakLine, moveIntoGitFolder, moveStateIntoGitFolder, uitestLeaks } from "./git.js";
import { findLoginPage, MAX_ROUTES, needsParams, scanRoutes } from "./routes.js";

export interface InitOptions {
  /** Folder of the app. Default: the working folder. */
  dir?: string;
  mode?: Mode;
  overwrite?: boolean;
  /** Install Chromium if it's missing. Default true. */
  installBrowser?: boolean;
}

export interface InitResult {
  /** Something was written. False = a question or a refusal; nothing changed. */
  done: boolean;
  lines: string[];
  isError?: boolean;
}

const CONFIG_FILE = "uitest.config.ts";

const listShort = (xs: string[], n = 4) => xs.slice(0, n).join(", ") + (xs.length > n ? `, +${xs.length - n} more` : "");

/** `C:\repo\.git\uitest\apps\web\config.ts` → `.git/uitest/apps/web/config.ts`. */
const inGit = (path: string) => path.split("\\").join("/").replace(/^.*(?=\.git\/uitest)/, "");

/** Work mode on an app already set up in its own folder: move what's there, so nothing is lost. */
function moveSetup(dir: string, existing: string, home: string, cwd: string): InitResult {
  const shown = displayPath(existing, cwd);
  if (uitestLeaks(dir)?.tracked.length) {
    return { done: false, isError: true, lines: [`${shown} is committed, so it wasn't moved. ${leakLine(dir)}`] };
  }
  const left = moveIntoGitFolder(dir, existing, home);
  const lines = [`moved ${shown} and saved files to ${inGit(join(home, "config.ts"))}, so lint and tsc can't see them`];
  if (left.length) lines.push(`couldn't move ${left.join(", ")} (in use?). They're not needed, so delete them when the dev server stops`);
  lines.push(leakLine(dir));
  return { done: true, lines };
}

export async function initProject(opts: InitOptions, cwd = process.cwd()): Promise<InitResult> {
  const dir = resolve(cwd, opts.dir ?? ".");
  if (!existsSync(dir)) return { done: false, isError: true, lines: [`no folder ${dir}`] };
  const name = basename(dir);

  const existing = configFileIn(dir);
  const home = workDir(dir); // undefined: not a git repo, so work mode has nowhere else to go
  const inAppFolder = existing !== undefined && existing !== workConfig(dir);
  if (existing && !opts.overwrite) {
    if (opts.mode === "work" && inAppFolder && home) return moveSetup(dir, existing, home, cwd);
    const move = inAppFolder && home && opts.mode !== "personal" ? `, or mode: "work" to move it into the git folder` : "";
    return {
      done: false,
      lines: [`${displayPath(existing, cwd)} already exists, so nothing was changed. Pass overwrite: true to replace it (your edits in it would be lost)${move}`],
    };
  }

  const detected = detectApp(dir);
  if (!detected.ok) return { done: false, isError: true, lines: [`can't tell what app this is: ${detected.why}`] };
  const { app } = detected;
  const { routes: all, warnings } = scanRoutes(dir, app);
  const notes = warnings.map((w) => `note: ${w}`);
  if (app.staticRoot) {
    const { serveDir, routePrefix, example } = app.staticRoot;
    notes.push(`note: the pages load files from above their folder (${example}), so it serves ${serveDir} and routes start with ${routePrefix}`);
  }
  const routes = all.slice(0, MAX_ROUTES);
  const dynamic = needsParams(routes);
  const loginPage = findLoginPage(all);
  const found = `${app.label} · ${all.length} route${all.length === 1 ? "" : "s"}${dynamic.length ? ` (${dynamic.length} need sample values)` : ""}`;

  if (!opts.mode) {
    return {
      done: false,
      lines: [
        `init: ${name} · found ${found}. Nothing written yet.`,
        ...notes,
        "Ask me which mode, then call init_project again with mode:",
        '  - "personal": my own project. uitest.config.ts gets committed; .uitest/ goes in .gitignore.',
        '  - "work": someone else\'s repo. Nothing gets committed, and lint and tsc can\'t see it: the config and saved files go in .git/uitest (local: true). A fresh clone won\'t have them.',
      ],
    };
  }

  const inGitFolder = opts.mode === "work" && home !== undefined;
  const configPath = inGitFolder ? join(home, "config.ts") : join(dir, CONFIG_FILE);
  if (existing && existing !== configPath && !inGitFolder) {
    // Going from work to personal: a config left in the git folder would win over the new one.
    if (!inAppFolder) rmSync(existing);
    else return { done: false, isError: true, lines: [`${displayPath(existing, cwd)} exists. Delete it first: init_project writes ${CONFIG_FILE}`] };
  }
  // Work mode with an older setup still in the app folder (this call's `existing`, or one an earlier overwrite
  // left behind a git-folder config). Clear it out like the plain move does: a dead config there looks live,
  // and `.uitest/` would keep old traces. Saved logins move over. Committed files are left for the leak line.
  const cleanup: string[] = [];
  if (inGitFolder) {
    const old = CONFIG_FILES.map((f) => join(dir, f)).find((p) => existsSync(p));
    const oldState = existsSync(join(dir, ".uitest"));
    if ((old || oldState) && !uitestLeaks(dir)?.tracked.length) {
      mkdirSync(home, { recursive: true });
      const left = old ? moveIntoGitFolder(dir, old, home) : moveStateIntoGitFolder(dir, home);
      const what = [old ? displayPath(old, cwd) : "", oldState ? ".uitest/" : ""].filter(Boolean).join(" and ");
      cleanup.push(`cleared the old setup from the app folder (${what}); saved logins moved to the git folder`);
      if (left.length) cleanup.push(`couldn't move ${left.join(", ")} (in use?). They're not needed, so delete them when the dev server stops`);
    }
  }
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, configSource({ app, mode: opts.mode, routes, extraRoutes: all.length - routes.length, loginPage }));

  const lines = [`init: ${name} · ${app.label} · ${opts.mode} mode`];
  const shownConfig = inGitFolder ? inGit(configPath) : CONFIG_FILE;
  lines.push(`${existing ? "replaced" : "wrote"} ${shownConfig} · ${routes.length} route${routes.length === 1 ? "" : "s"}${all.length > routes.length ? ` (first ${MAX_ROUTES} of ${all.length})` : ""}`);
  lines.push(...cleanup);
  if (dynamic.length) lines.push(`  need sample values (params) before check_page can open them: ${listShort(dynamic)}`);
  lines.push(...notes);

  // Make sure what we wrote actually loads.
  try {
    await resolveProject({ cwd: dir });
  } catch (err) {
    const msg = err instanceof ConfigError ? err.message : String(err);
    lines.push(`BUG: the written config doesn't load: ${msg}`);
    return { done: true, isError: true, lines };
  }

  if (opts.mode === "personal") {
    lines.push(`git: ${ignoreForPersonal(dir)}`);
  } else if (inGitFolder) {
    lines.push("files: the config and saved files live in the git folder, where git, lint and tsc can't see them");
    lines.push(leakLine(dir));
  } else {
    lines.push("git: not a repo, so the config stays in this folder");
  }

  if (opts.installBrowser === false) {
    lines.push(chromiumInstalled() ? "chromium: installed" : `chromium: missing. Install with: ${installCommand("chromium")}`);
  } else {
    // Also when the executable is there: an install may still be unpacking the rest.
    const r = await ensureChromium();
    if (r.kind === "installed") lines.push(r.ms === undefined ? "chromium: installed" : `chromium: installed it (${fmtMs(r.ms)})`);
    else if (r.kind === "failed") lines.push(`chromium: install failed (${r.tail || "no output"}). Run: ${installCommand("chromium")}`);
    else {
      const ago = fmtMs(Date.now() - r.startedAt);
      lines.push(
        `chromium: ${r.already ? "an install was already running" : "installing"} in the background (started ${ago} ago). ` +
          `It carries on after this call; until it's done, check_page says "still installing"`,
      );
    }
  }

  if (loginPage) {
    // Name the exact file: `.uitest/.env` was the natural guess when only `.uitest/env` was read.
    const envFile = inGitFolder ? inGit(join(home, "env")) : ".uitest/env";
    lines.push(`login page at ${loginPage}: fill in the commented roles example to use login_as, and put the login's env vars in ${envFile}`);
  }
  lines.push(`next: check_page "${routes[0] ?? "/"}" to try it${dynamic.length ? ", and add params for the dynamic routes" : ""}`);
  return { done: true, lines };
}
