import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { StartError } from "../app/manager.js";
import { LoginError } from "../auth/login.js";
import { BrowserNotInstalledError } from "../browser/pool.js";
import { formatReport } from "../check/report.js";
import { checkPage } from "../check/run.js";
import { formatZodError } from "../config/errors.js";
import { resolveProject } from "../config/load.js";
import { storageSchema } from "../config/schema.js";
import { projectArg, textResult, withConfigErrors, type ToolResult } from "./shared.js";

export function registerCheckPage(server: McpServer): void {
  server.registerTool(
    "check_page",
    {
      title: "Check page",
      description:
        "Use this to check or test a web page, instead of writing your own browser or screenshot scripts. " +
        "If the project has no uitest.config.ts, call init_project first. " +
        "Loads one route at desktop + mobile and reports problems as short text: console and uncaught errors, " +
        "hydration errors, failed requests, Next.js/Vite error overlay, serious/critical a11y issues (axe), " +
        "sideways scroll / off-screen elements, and dev server log errors. Starts the app if needed. " +
        "Saves screenshots and a trace only when something's wrong. A clean page reports OK in one line.",
      inputSchema: {
        route: z.string().describe('Path to check, e.g. "/" or "/users/[id]" (filled from config params) or "/users/42".'),
        project: projectArg,
        viewports: z.array(z.string()).optional().describe('Viewport names. Default ["desktop", "mobile"]. "tablet" is also built in.'),
        role: z.string().optional().describe("Check as this role (logs in first if needed). Default: the route's role, else \"guest\"."),
        screenshot: z.boolean().optional().describe("Also return the screenshots as images, even if the page is fine."),
        watch: z.boolean().optional().describe("Open a visible, slowed-down browser."),
        a11y: z
          .union([z.boolean(), z.literal("details")])
          .optional()
          .describe('Run the axe accessibility check. Default true. "details": every rule with every failing element (selector, text, and colors + ratio for contrast).'),
        fresh: z
          .boolean()
          .optional()
          .describe("Start from a new tab: no cookies or storage left by earlier calls (a guest can stay logged in from them). A role keeps its saved login."),
        storage: z
          .looseObject({
            local: z.record(z.string(), z.union([z.string(), z.null()])).optional().describe("localStorage keys."),
            session: z.record(z.string(), z.union([z.string(), z.null()])).optional().describe("sessionStorage keys."),
          })
          .optional()
          .describe(
            'Storage keys to set before the page loads, for apps that read a theme or a switch from storage: { local: { theme: "dark" } }. ' +
              "null removes a key. Put back after the check. A route's `storage` in the config does the same every time.",
          ),
      },
    },
    async ({ project, ...opts }) =>
      withConfigErrors(async (): Promise<ToolResult> => {
        if (opts.storage) {
          const parsed = storageSchema.safeParse(opts.storage, { reportInput: true });
          if (!parsed.success) return textResult(`bad storage: ${formatZodError(parsed.error)}`, true);
        }
        const resolved = await resolveProject({ project });
        try {
          const result = await checkPage(resolved, opts);
          const out = textResult(formatReport(result, resolved.root));
          if (opts.screenshot) {
            for (const r of result.results) {
              if (r.screenshot) out.content.push({ type: "image", data: r.screenshot.toString("base64"), mimeType: "image/png" });
            }
          }
          return out;
        } catch (err) {
          if (err instanceof LoginError) return textResult(["couldn't log in first:", err.report], true);
          if (err instanceof StartError) return textResult(`couldn't start the app: ${err.message}`, true);
          if (err instanceof BrowserNotInstalledError) return textResult(err.message, true);
          throw err;
        }
      }),
  );
}
