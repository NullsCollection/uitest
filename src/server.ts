import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAppTools } from "./tools/app.js";
import { registerCheckPage } from "./tools/check-page.js";
import { registerInitProject } from "./tools/init.js";
import { registerLoginAs } from "./tools/login.js";
import { registerProjectInfo } from "./tools/project-info.js";
import { registerSaveAsTest } from "./tools/save-test.js";
import { registerStepTools } from "./tools/steps.js";
import { registerVisualTools } from "./tools/visual.js";
import { VERSION } from "./version.js";

/** Shown to the AI up front, even when it hasn't loaded the tool descriptions yet. */
export const INSTRUCTIONS = [
  "Use uitest to check or test a web app in a real browser: is a page broken, does a flow work, does it work on mobile.",
  "Use these tools instead of writing your own Playwright, Puppeteer or screenshot scripts.",
  "One page: check_page. Clicking through something: run_steps, or run_flow for flows saved in the config.",
  "To keep what just ran as a real test: save_as_test.",
  "Did a page's look change? visual_diff (approve_baseline when the change is wanted).",
  "No uitest.config.ts yet: call init_project first. Call it without mode, ask the user personal or work, then call it again with their answer.",
].join(" ");

export function createServer(): McpServer {
  const server = new McpServer({ name: "uitest", version: VERSION }, { instructions: INSTRUCTIONS });
  registerProjectInfo(server);
  registerAppTools(server);
  registerCheckPage(server);
  registerStepTools(server);
  registerLoginAs(server);
  registerInitProject(server);
  registerSaveAsTest(server);
  registerVisualTools(server);
  return server;
}
