import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolveProject } from "../config/load.js";
import { saveAsTest } from "../save/save.js";
import { projectArg, textResult, withConfigErrors } from "./shared.js";

export function registerSaveAsTest(server: McpServer): void {
  server.registerTool(
    "save_as_test",
    {
      title: "Save as test",
      description:
        "Turn what just ran into a plain @playwright/test spec that needs nothing from uitest. Default: every step and " +
        "check_page since the last save, with failed ones left out. Each role + viewport becomes its own test. " +
        "Personal projects save to tests/e2e/; work projects save to the git folder. Passwords stay as process.env refs.",
      inputSchema: {
        name: z.string().min(1).describe('Test name, e.g. "sign up". Also the file name.'),
        steps: z.array(z.string()).optional().describe('Exact step ids to save, like ["s3", "s4"]. Leave out to save everything since the last save.'),
        overwrite: z.boolean().optional().describe("Replace a spec with this name."),
        project: projectArg,
      },
    },
    async ({ project, ...opts }) =>
      withConfigErrors(async () => {
        const resolved = await resolveProject({ project });
        const result = saveAsTest(resolved, opts);
        return textResult(result.lines, !result.ok);
      }),
  );
}
