import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chromium } from "playwright";
import { isAlive } from "../app/kill.js";

const require = createRequire(import.meta.url);
const PLAYWRIGHT_VERSION = (require("playwright/package.json") as { version: string }).version;

export const chromiumInstalled = () => existsSync(chromium.executablePath());

/**
 * The command to tell people. It names uitest's own Playwright version: a bare `npx playwright install` uses the
 * project's Playwright, or the latest from npm, and each version needs its own browser build.
 */
export const installCommand = (engine: string) => `npx -y playwright@${PLAYWRIGHT_VERSION} install ${engine}`;

/** A status that says "running" for longer than this is a pid the OS gave to something else. */
const STALE_MS = 30 * 60_000;
const POLL_MS = 500;

/**
 * Runs the install and writes its exit code into the status file. Started detached, so it outlives the tool call and
 * the server: a client that gave up on `init_project` used to kill the install halfway, and Playwright's next install
 * deletes a half-done browser folder (and hangs when a live browser holds its files). The install itself runs with its
 * window hidden: a detached process has no console, so on Windows Playwright's download process would open a new one.
 * Plain CommonJS, run with `node -e`. argv: status file, log file, script, script args.
 */
const WORKER = [
  "const { spawn } = require('node:child_process');",
  "const { appendFileSync, openSync, readFileSync, writeFileSync } = require('node:fs');",
  "const [status, log, script, ...args] = process.argv.slice(1);",
  "const done = (exitCode) => {",
  "  let s = {};",
  "  try { s = JSON.parse(readFileSync(status, 'utf8')); } catch {}",
  "  try { writeFileSync(status, JSON.stringify({ ...s, pid: process.pid, exitCode })); } catch {}",
  "  process.exit(0);",
  "};",
  "const fd = openSync(log, 'a');",
  "const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', fd, fd], windowsHide: true });",
  "child.on('error', (err) => { try { appendFileSync(log, String(err) + '\\n'); } catch {} done(1); });",
  "child.on('exit', (code) => done(code ?? 1));",
].join("\n");

export interface InstallFiles {
  status: string;
  log: string;
}

interface Status {
  pid: number;
  startedAt: number;
  exitCode?: number;
}

export type InstallState =
  | { kind: "installed" }
  | { kind: "installing"; startedAt: number }
  | { kind: "failed"; tail: string }
  | { kind: "missing" };

export interface InstallOptions {
  /** Script run with node, and its args. Default: Playwright's CLI with `install chromium`. Tests pass a fake. */
  script?: string;
  args?: string[];
  installed?: () => boolean;
  files?: InstallFiles;
}

/** In the temp folder, one pair per browser folder, so a `PLAYWRIGHT_BROWSERS_PATH` install has its own. */
export function installFiles(): InstallFiles {
  const key = createHash("sha1").update(chromium.executablePath()).digest("hex").slice(0, 12);
  const base = join(tmpdir(), `uitest-chromium-${key}`);
  return { status: `${base}.json`, log: `${base}.log` };
}

function readStatus(file: string): Status | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Status;
  } catch {
    return undefined;
  }
}

function tailOf(log: string): string {
  try {
    return readFileSync(log, "utf8").trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" / ");
  } catch {
    return "";
  }
}

/** Where the install stands, from any process: the status file is shared, so another uitest server sees it too. */
export function installState(opts: InstallOptions = {}): InstallState {
  const files = opts.files ?? installFiles();
  const s = readStatus(files.status);
  // pid > 0: to `kill`, 0 means our own process group, which is always alive.
  if (s && s.exitCode === undefined && s.pid > 0 && isAlive(s.pid) && Date.now() - s.startedAt < STALE_MS) {
    return { kind: "installing", startedAt: s.startedAt };
  }
  if ((opts.installed ?? chromiumInstalled)()) return { kind: "installed" };
  // Never tried, or it worked and the browser was removed since.
  if (!s || s.exitCode === 0) return { kind: "missing" };
  return { kind: "failed", tail: tailOf(files.log) || (s.exitCode === undefined ? "it stopped before it finished" : `exit code ${s.exitCode}`) };
}

/** Start the install in the background. Returns right away. */
export function startInstall(opts: InstallOptions = {}): void {
  const files = opts.files ?? installFiles();
  const script = opts.script ?? join(dirname(require.resolve("playwright/package.json")), "cli.js");
  const args = opts.args ?? ["install", "chromium"];
  rmSync(files.log, { force: true });
  const worker = spawn(process.execPath, ["-e", WORKER, files.status, files.log, script, ...args], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  worker.unref();
  // Written before the worker can finish: it has to start node, then run the whole install.
  // No pid = the spawn failed; the status then reads as "stopped before it finished".
  writeFileSync(files.status, JSON.stringify({ pid: worker.pid ?? 0, startedAt: Date.now() } satisfies Status));
}

export type EnsureResult =
  | { kind: "installed"; ms?: number }
  | { kind: "installing"; startedAt: number; already: boolean }
  | { kind: "failed"; tail: string };

/**
 * Make sure Chromium is there: start an install unless one is running, then wait up to `waitMs`. Past that it says
 * "installing" and the install carries on by itself. `ms` (on "installed") = how long the install took.
 */
export async function ensureChromium(opts: InstallOptions & { waitMs?: number } = {}): Promise<EnsureResult> {
  const first = installState(opts);
  if (first.kind === "installed") return { kind: "installed" };
  const already = first.kind === "installing";
  if (!already) startInstall(opts);
  const waitUntil = Date.now() + (opts.waitMs ?? 40_000);
  let startedAt = already ? first.startedAt : Date.now();
  for (;;) {
    const s = installState(opts);
    if (s.kind === "installed") return { kind: "installed", ms: Date.now() - startedAt };
    if (s.kind === "failed") return s;
    if (s.kind === "missing") return { kind: "failed", tail: `the install ended, but chromium still isn't there. ${tailOf((opts.files ?? installFiles()).log)}`.trim() };
    startedAt = s.startedAt;
    if (Date.now() >= waitUntil) return { kind: "installing", startedAt, already };
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}
