import { relative } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ensureApp } from "../app/ensure.js";
import { fmtMs, StartError } from "../app/manager.js";
import { checkSavedLogin, logIn, LoginError } from "../auth/login.js";
import { needsLogin, roleOf } from "../auth/roles.js";
import { authStatePath, forgetLogin, savedLogin } from "../auth/state.js";
import { BrowserNotInstalledError } from "../browser/pool.js";
import { resolveProject, type ResolvedProject } from "../config/load.js";
import { projectArg, textResult, withConfigErrors, type ToolResult } from "./shared.js";

function age(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

export async function loginAs(
  project: ResolvedProject,
  opts: { role: string; force?: boolean; watch?: boolean; timeout?: number },
): Promise<ToolResult> {
  const role = roleOf(project, opts.role);
  if (!needsLogin(role)) {
    const why = role.name === "guest" ? "guest is logged out by definition" : `${role.name} has no login steps, so it's a guest role`;
    return textResult(`${role.name} · no login needed (${why})`);
  }

  const { app, note } = await ensureApp(project);
  const head: string[] = note ? [`(${note})`] : [];
  const rel = (p: string) => relative(project.root, p).split("\\").join("/");
  const saved = savedLogin(project.root, role);
  let why = "";

  if (opts.force) {
    forgetLogin(project.root, role.name);
    why = " (forced)";
  } else if (saved.status === "ok") {
    const check = await checkSavedLogin(project, app, role, opts);
    if (check.ok) {
      return textResult([
        `${role.name} · saved login still works · checked ${check.home} (${fmtMs(check.ms)})`,
        ...head,
        `state: ${rel(saved.path)} (saved ${age(Date.now() - saved.meta.savedAt)})`,
      ]);
    }
    why = check.status === 401 || check.status === 403 ? ` (saved one stopped working: ${check.home} responded ${check.status})` : ` (saved one stopped working: ${check.home} went to ${check.landed})`;
    forgetLogin(project.root, role.name);
  } else if (saved.status === "stale") {
    why = ` (${saved.why})`;
    forgetLogin(project.root, role.name);
  }

  const r = await logIn(project, app, role, opts);
  return textResult([
    `${role.name} · logged in${why} · ${r.steps} step${r.steps === 1 ? "" : "s"} · ${fmtMs(r.ms)} · now on ${r.landed}`,
    ...head,
    `saved ${rel(authStatePath(project.root, role.name))} (check_page, run_steps and run_flow reuse it)`,
  ]);
}

export function registerLoginAs(server: McpServer): void {
  server.registerTool(
    "login_as",
    {
      title: "Log in as",
      description:
        "Log in as a role from the config's `roles` (form login via its steps, passwords from env vars or the project's .uitest/env file) and save the " +
        "session to .uitest/auth/<role>.json. If a saved login exists it's checked by opening the role's home page and " +
        "reused when it still works (fast). check_page / run_steps / run_flow with `role` log in by themselves when " +
        "needed and log in again once if a page bounces to the login page, so you rarely need this directly.",
      inputSchema: {
        role: z.string().describe('Role name from the config. "guest" = logged out.'),
        project: projectArg,
        force: z.boolean().optional().describe("Throw away the saved login and log in again."),
        watch: z.boolean().optional().describe("Open a visible, slowed-down browser."),
        timeout: z.number().int().positive().optional().describe("Max wait per login step in ms. Default 10000."),
      },
    },
    async ({ project, ...opts }) =>
      withConfigErrors(async () => {
        const resolved = await resolveProject({ project });
        try {
          return await loginAs(resolved, opts);
        } catch (err) {
          if (err instanceof LoginError) return textResult(err.report, true);
          if (err instanceof StartError) return textResult(`couldn't start the app: ${err.message}`, true);
          if (err instanceof BrowserNotInstalledError) return textResult(err.message, true);
          throw err;
        }
      }),
  );
}
