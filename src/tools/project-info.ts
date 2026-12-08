import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { appManager } from "../app/manager.js";
import { resolveProject } from "../config/load.js";
import { summarizeProject } from "../config/summary.js";
import { leakLine } from "../init/git.js";
import { VERSION } from "../version.js";
import { projectArg, textResult, withConfigErrors } from "./shared.js";

export function registerProjectInfo(server: McpServer): void {
  server.registerTool(
    "project_info",
    {
      title: "Project info",
      description:
        "Show which project uitest is working on and a summary of its uitest.config.ts " +
        "(app, routes, roles, flows). Call this first to confirm uitest is pointed at the right app.",
      inputSchema: { project: projectArg },
    },
    async ({ project }) => {
      const head = `uitest ${VERSION} · working folder: ${process.cwd()}`;
      const result = await withConfigErrors(async () => {
        const resolved = await resolveProject({ project });
        const lines = summarizeProject(resolved);
        if (resolved.config.app) lines.push(`status: ${await appManager.describe(resolved)}`);
        if (resolved.config.local) lines.push(leakLine(resolved.root)); // work mode: nothing may show up in git
        return textResult(lines);
      });
      result.content[0]!.text = `${head}\n${result.content[0]!.text}`;
      return result;
    },
  );
}
