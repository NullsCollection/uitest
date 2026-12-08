import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

function git(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim();
  } catch {
    return undefined;
  }
}

/** Is this folder in a git repo? */
export const inGitRepo = (dir: string) => git(dir, ["rev-parse", "--show-toplevel"]) !== undefined;

const linesOf = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/).map((l) => l.trim()) : []);

/** Append lines that aren't there yet. Returns the ones added. */
function addLines(file: string, header: string, lines: string[]): string[] {
  const have = new Set(linesOf(file));
  const missing = lines.filter((l) => !have.has(l));
  if (!missing.length) return [];
  mkdirSync(dirname(file), { recursive: true });
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lead = !text ? "" : text.endsWith("\n") ? "\n" : "\n\n"; // one blank line before our block
  writeFileSync(file, `${text}${lead}${header}\n${missing.join("\n")}\n`);
  return missing;
}

/** Personal mode: `.uitest/` in the app's .gitignore. The config itself gets committed. */
export function ignoreForPersonal(appDir: string): string {
  const repo = inGitRepo(appDir);
  if (repo && git(appDir, ["check-ignore", "-q", ".uitest/auth/x.json"]) !== undefined) return ".uitest/ is already git-ignored";
  const added = addLines(join(appDir, ".gitignore"), "# uitest (saved logins, traces, screenshots)", [".uitest/"]);
  return added.length ? "added .uitest/ to .gitignore" : ".uitest/ is already in .gitignore";
}

/**
 * Move an older work setup (config and `.uitest/` in the app folder) into the git folder, edits and saved logins
 * included. Returns a line per thing that couldn't move, e.g. a file a running dev server holds open.
 */
export function moveIntoGitFolder(appDir: string, configPath: string, home: string): string[] {
  mkdirSync(home, { recursive: true });
  rmSync(join(home, "config.ts"), { force: true }); // a rename onto an existing file fails on Windows
  renameSync(configPath, join(home, "config.ts"));
  return moveStateIntoGitFolder(appDir, home);
}

/** The `.uitest/` half of the move: saved logins, screenshots, traces. Returns what couldn't move. */
export function moveStateIntoGitFolder(appDir: string, home: string): string[] {
  mkdirSync(home, { recursive: true });
  const left: string[] = [];
  const state = join(appDir, ".uitest");
  if (existsSync(state)) {
    for (const name of readdirSync(state)) {
      try {
        rmSync(join(home, name), { recursive: true, force: true });
        renameSync(join(state, name), join(home, name));
      } catch {
        left.push(`.uitest/${name}`);
      }
    }
    if (!left.length) rmSync(state, { recursive: true, force: true });
  }
  return left;
}

/**
 * Work-mode leak check: uitest files that git can see (untracked-but-visible or already tracked).
 * Empty = nothing leaks. Undefined = not a git repo.
 */
export function uitestLeaks(appDir: string): { visible: string[]; tracked: string[] } | undefined {
  if (!inGitRepo(appDir)) return undefined;
  const paths = ["uitest.config.ts", "uitest.config.mts", "uitest.config.js", "uitest.config.mjs", ".uitest"];
  const status = git(appDir, ["status", "--porcelain", "--untracked-files=all", "--", ...paths]) ?? "";
  const tracked = git(appDir, ["ls-files", "--", ...paths]) ?? "";
  const files = (s: string, strip: boolean) =>
    s
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => (strip ? l.slice(3) : l).replace(/^"|"$/g, ""));
  return { visible: files(status, true), tracked: files(tracked, false) };
}

/** One line for reports: fine, or what leaks and how to fix it. */
export function leakLine(appDir: string): string {
  const leaks = uitestLeaks(appDir);
  if (!leaks) return "git: not a repo";
  if (leaks.tracked.length) {
    return `git: WARNING already committed: ${leaks.tracked.join(", ")}. Untrack with: git rm -r --cached ${leaks.tracked.join(" ")}`;
  }
  if (leaks.visible.length) {
    const shown = leaks.visible.slice(0, 5).join(", ") + (leaks.visible.length > 5 ? ` +${leaks.visible.length - 5} more` : "");
    return `git: WARNING shows up in git status: ${shown}. Run init_project again (mode "work") to move it into the git folder`;
  }
  return "git: clean (no uitest files show up)";
}
