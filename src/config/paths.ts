import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/** The repo's shared git folder. In a worktree `.git` is a file, so follow it (all worktrees share one config). */
function commonGitDir(top: string): string | undefined {
  const dotGit = join(top, ".git");
  try {
    if (statSync(dotGit).isDirectory()) return dotGit;
    const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
    if (!pointer) return undefined;
    const gitDir = resolve(top, pointer);
    const common = join(gitDir, "commondir");
    return existsSync(common) ? resolve(gitDir, readFileSync(common, "utf8").trim()) : gitDir;
  } catch {
    return undefined;
  }
}

/**
 * Work mode's home for this app: `<git folder>/uitest/<app path in the repo>`. Git, ESLint, Prettier and tsc all
 * skip the git folder, so nothing here can be committed or fail the project's checks.
 * Undefined when the folder isn't in a git repo.
 */
export function workDir(appDir: string): string | undefined {
  const start = resolve(appDir);
  for (let top = start; ; top = dirname(top)) {
    if (existsSync(join(top, ".git"))) {
      const git = commonGitDir(top);
      return git ? join(git, "uitest", relative(top, start)) : undefined;
    }
    if (dirname(top) === top) return undefined;
  }
}

/** This app's work-mode config, if it has one. */
export function workConfig(appDir: string): string | undefined {
  const dir = workDir(appDir);
  const file = dir && join(dir, "config.ts");
  return file && existsSync(file) ? file : undefined;
}

/** Where uitest keeps this project's saved logins, screenshots and traces. */
export function stateDir(root: string): string {
  return workConfig(root) ? workDir(root)! : join(root, ".uitest");
}
