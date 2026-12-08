import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { StartError } from "../app/manager.js";
import { LoginError } from "../auth/login.js";
import { BrowserNotInstalledError } from "../browser/pool.js";
import { resolveProject } from "../config/load.js";
import { formatVisualReport } from "../visual/report.js";
import { visualDiff } from "../visual/run.js";
import { projectArg, textResult, withConfigErrors, type ToolResult } from "./shared.js";

const args = {
  route: z.string().describe('Path to compare, e.g. "/" or "/users/[id]" (filled from config params).'),
  project: projectArg,
  viewports: z
    .array(z.string())
    .optional()
    .describe('Viewport names. Default: the route\'s `visual.viewports` in the config, else ["desktop"].'),
  role: z.string().optional().describe("Look at the page as this role (logs in first if needed). Default: the route's role, else \"guest\"."),
  watch: z.boolean().optional().describe("Open a visible, slowed-down browser."),
};

async function run(opts: { project?: string; route: string; viewports?: string[]; role?: string; watch?: boolean }, approve: boolean): Promise<ToolResult> {
  const { project, ...rest } = opts;
  const resolved = await resolveProject({ project });
  try {
    const result = await visualDiff(resolved, { ...rest, approve });
    const out = textResult(formatVisualReport(result, resolved.root, approve));
    for (const r of result.results) {
      if (r.outcome.kind === "changed") out.content.push({ type: "image", data: r.outcome.image.toString("base64"), mimeType: "image/png" });
    }
    return out;
  } catch (err) {
    if (err instanceof LoginError) return textResult(["couldn't log in first:", err.report], true);
    if (err instanceof StartError) return textResult(`couldn't start the app: ${err.message}`, true);
    if (err instanceof BrowserNotInstalledError) return textResult(err.message, true);
    throw err;
  }
}

export function registerVisualTools(server: McpServer): void {
  server.registerTool(
    "visual_diff",
    {
      title: "Visual diff",
      description:
        "Compare how a page looks now with its saved baseline: a full-page screenshot, pixel by pixel. Reports the percent " +
        "changed and where, and returns the changed area as an image (changes in magenta). The first run for a page saves its " +
        "baseline. Uses the config's `stable` settings (frozen clock, seed, masks) so unchanged pages compare equal. " +
        "Desktop by default; a route's `visual.viewports` in the config adds mobile. If a change is wanted, call approve_baseline.",
      inputSchema: args,
    },
    async (opts) => withConfigErrors(() => run(opts, false)),
  );

  server.registerTool(
    "approve_baseline",
    {
      title: "Approve baseline",
      description:
        "Save how a page looks now as its new baseline for visual_diff (full page, same viewports and role rules). " +
        "Use it after visual_diff showed a change that's wanted. Personal projects keep baselines in uitest/baselines/ " +
        "(commit them); work projects keep them in the git folder.",
      inputSchema: args,
    },
    async (opts) => withConfigErrors(() => run(opts, true)),
  );
}
