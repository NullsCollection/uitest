import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { appManager, fmtMs, StartError } from "../app/manager.js";
import { resolveProject } from "../config/load.js";
import { projectArg, textResult, withConfigErrors } from "./shared.js";

export function registerAppTools(server: McpServer): void {
  server.registerTool(
    "start_app",
    {
      title: "Start app",
      description:
        "Start the project's dev server (next/vite) or static file server and wait until it responds. " +
        "Reuses a server that's already running. Returns the URL.",
      inputSchema: {
        project: projectArg,
        restart: z.boolean().optional().describe("Stop the running dev server first and start a fresh one."),
      },
    },
    async ({ project, restart }) =>
      withConfigErrors(async () => {
        const resolved = await resolveProject({ project });
        try {
          const r = await appManager.start(resolved, { restart });
          const a = r.app;
          const pid = a.pid ? `, pid ${a.pid}` : "";
          const head = {
            started: `started ${a.display} at ${a.url} in ${fmtMs(r.ms ?? 0)}${pid}`,
            "already-running": `already running at ${a.url} (up ${fmtMs(Date.now() - a.startedAt)}${pid})`,
            "reused-external": `reusing ${a.url}`,
            adopted: `reusing ${a.display} at ${a.url}${pid}`,
          }[r.status];
          return textResult([head, ...r.notes.map((n) => `- ${n}`)]);
        } catch (err) {
          if (!(err instanceof StartError)) throw err;
          const lines = [`start failed: ${err.message}`];
          if (err.logTail.length) {
            lines.push("last log lines:");
            for (const l of err.logTail) lines.push(`  ${l.text.slice(0, 200)}`);
          }
          return textResult(lines, true);
        }
      }),
  );

  server.registerTool(
    "stop_app",
    {
      title: "Stop app",
      description: "Stop the dev server uitest started for this project (kills the whole process tree).",
      inputSchema: { project: projectArg },
    },
    async ({ project }) =>
      withConfigErrors(async () => {
        const resolved = await resolveProject({ project });
        return textResult(await appManager.stop(resolved.root));
      }),
  );
}
