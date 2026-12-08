import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { initProject } from "../init/init.js";
import { textResult } from "./shared.js";

export function registerInitProject(server: McpServer): void {
  server.registerTool(
    "init_project",
    {
      title: "Set up uitest in a project",
      description:
        "Detect the app (Next.js App/Pages Router, Vite, static HTML), scan its routes, and write a starter " +
        "uitest.config.ts. Needs `mode`: call it without one first; it writes nothing and returns what it found plus " +
        "the question to ask the user (personal = config committed, .uitest/ git-ignored; work = nothing committed, " +
        "config and saved files kept in the git folder, away from lint and tsc). Also installs Chromium if it's missing. " +
        'Never overwrites a config unless told. On a project already set up in its own folder, mode "work" moves it there.',
      inputSchema: {
        project: z.string().optional().describe("The app's folder (path). Default: the working folder."),
        mode: z.enum(["personal", "work"]).optional().describe("Leave out on the first call; ask the user, then pass their answer."),
        overwrite: z.boolean().optional().describe("Replace an existing uitest.config.ts (the user's edits in it are lost)."),
        installBrowser: z.boolean().optional().describe("Install Chromium if missing (about 150 MB). Default true."),
      },
    },
    async ({ project, ...opts }) => {
      const r = await initProject({ ...opts, ...(project ? { dir: project } : {}) });
      return textResult(r.lines, r.isError);
    },
  );
}
