import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { StartError } from "../app/manager.js";
import { LoginError } from "../auth/login.js";
import { BrowserNotInstalledError } from "../browser/pool.js";
import { formatZodError } from "../config/errors.js";
import { resolveProject, type ResolvedProject } from "../config/load.js";
import { stepSchema } from "../config/schema.js";
import type { Step } from "../config/types.js";
import { flowFromConfig, FlowSetupError, runFlow, type FlowOptions } from "../steps/flow.js";
import { formatFlowReport } from "../steps/report.js";
import { projectArg, textResult, withConfigErrors, type ToolResult } from "./shared.js";

// JSON shape of a step, for the tool's input schema. The config's `stepSchema` (with its
// "exactly one locator" rules) re-checks it before running, so errors read like config errors.
// Loose on purpose: a plain object would drop fields it doesn't know without a word, and the step would
// run as something else. Loose keeps them, so `stepSchema` (strict) can name the unknown field.
const target = z
  .looseObject({
    role: z.string().optional().describe('ARIA role: "button", "link", "textbox", "heading", "checkbox", …'),
    name: z.string().optional().describe("Accessible name, with `role`. Substring, case-insensitive unless exact."),
    level: z.number().int().min(1).max(6).optional().describe('Heading level 1–6, with role "heading".'),
    exact: z.boolean().optional(),
    label: z.string().optional().describe("Form field by its label text."),
    testId: z.string().optional().describe("data-testid value."),
    text: z.string().optional().describe("Element by its visible text."),
    placeholder: z.string().optional(),
    css: z.string().optional().describe("Last resort. Prefer role/label/testId."),
    nth: z.number().int().min(0).optional().describe("0-based pick when several match."),
  })
  .describe("Exactly one of role, label, testId, text, placeholder, css.");

const value = z.union([z.string(), z.object({ env: z.string() }).describe("Read from this env var (never shown).")]);
const url = z
  .string()
  .describe('URL or path. "*" = anything but "/", "**" = anything, "**/app" also matches "/app". A trailing "/" is optional.');
const storageKeys = z.record(z.string(), z.union([z.string(), z.null()]));

const jsonStep = z.discriminatedUnion("action", [
  z.looseObject({ action: z.literal("goto"), url: value.describe('Path like "/login", or a full URL. Use { env } when the URL holds a token.') }),
  z.looseObject({ action: z.literal("back") }).describe("The browser's Back button."),
  z.looseObject({ action: z.literal("forward") }).describe("The browser's Forward button."),
  z
    .looseObject({ action: z.literal("storage"), local: storageKeys.optional().describe("localStorage keys."), session: storageKeys.optional().describe("sessionStorage keys.") })
    .describe("Set storage keys the app reads on load (a theme, a feature switch). Put it before the goto. null removes a key. Stays set for the session."),
  z.looseObject({ action: z.literal("click"), target }),
  z.looseObject({ action: z.literal("fill"), target, value }),
  z.looseObject({ action: z.literal("select"), target, value: z.union([z.string(), z.array(z.string())]) }),
  z.looseObject({ action: z.literal("press"), key: z.string().describe('"Enter", "Tab", "Control+A", …'), target: target.optional() }),
  z.looseObject({
    action: z.literal("scroll"),
    to: z.enum(["top", "bottom"]).optional().describe("Scroll the page, or inside `target` if there is one."),
    y: z.number().min(0).optional().describe("Scroll to this position in px. Use instead of `to`."),
    target: target.optional().describe("Alone: bring this element into view. With to or y: scroll inside this element."),
  }),
  z.looseObject({
    action: z.literal("expect"),
    target: target.optional(),
    state: z.enum(["visible", "hidden", "enabled", "disabled", "checked"]).optional().describe("Default visible."),
    text: z.string().optional().describe("Target's text contains this."),
    count: z.number().int().min(0).optional(),
    inViewport: z
      .boolean()
      .optional()
      .describe('true: some of the target is inside the viewport. false: none of it is. "visible" passes for off-screen elements, this doesn\'t. It can still be covered: see uncovered.'),
    uncovered: z
      .boolean()
      .optional()
      .describe("true: the target itself is on top at the center of what's on screen of it, so a user can see and tap it. false: something is painted over it (a drawer, a modal), or it's off-screen."),
    scrollY: z.number().min(0).optional().describe("Scroll position in px: the page's, or the target's if there is one. 0 = at the top."),
    url: url.optional(),
    title: z.string().optional().describe("Exact page title."),
  }),
  z.looseObject({
    action: z.literal("wait"),
    ms: z.number().min(0).optional(),
    target: target.optional().describe("Until visible."),
    url: url.optional(),
    networkIdle: z.boolean().optional(),
  }),
]);

const common = {
  project: projectArg,
  viewport: z.string().optional().describe('Viewport name. Default "desktop".'),
  watch: z.boolean().optional().describe("Open a visible, slowed-down browser."),
  timeout: z.number().int().positive().optional().describe("Max wait per step in ms. Default 10000 (goto waits longer)."),
  screenshot: z.boolean().optional().describe("Return a screenshot of where the steps ended. On failure one is always saved."),
  motion: z
    .boolean()
    .optional()
    .describe("Leave animations, transitions and smooth scrolling on. Default false: they're skipped so runs are steady. Pass true to test an animation or a smooth scroll."),
  fresh: z
    .boolean()
    .optional()
    .describe("Start from a new tab instead of carrying on from earlier calls: no cookies, storage or page left by them. A role keeps its saved login."),
  relogin: z
    .boolean()
    .optional()
    .describe(
      "Default true: a role's page that bounces to the login page means the saved login expired, so it logs in again and re-runs. " +
        "false: leave the bounce alone, to test what a user with a dead session sees.",
    ),
};

/** `[1].target: needs one of …` → `step 2 target: needs one of …` (1-based, like the reports). */
export function stepErrors(error: z.ZodError): string {
  return formatZodError(error).replace(/(^|; )\[(\d+)\]\.?/g, (_, sep: string, i: string) => `${sep}step ${Number(i) + 1} `).replace(/ :/g, ":");
}

async function run(resolved: ResolvedProject, opts: FlowOptions & { screenshot?: boolean }): Promise<ToolResult> {
  try {
    const result = await runFlow(resolved, opts);
    const out = textResult(formatFlowReport(result, resolved.root));
    if (opts.screenshot && result.screenshot) {
      out.content.push({ type: "image", data: result.screenshot.toString("base64"), mimeType: "image/png" });
    }
    return out;
  } catch (err) {
    if (err instanceof FlowSetupError) return textResult(`can't run: ${err.message}`, true);
    if (err instanceof LoginError) return textResult(["couldn't log in first:", err.report], true);
    if (err instanceof StartError) return textResult(`couldn't start the app: ${err.message}`, true);
    if (err instanceof BrowserNotInstalledError) return textResult(err.message, true);
    throw err;
  }
}

export function registerStepTools(server: McpServer): void {
  server.registerTool(
    "run_steps",
    {
      title: "Run steps",
      description:
        "Drive the app with a list of steps (goto, back, forward, storage, click, fill, select, press, scroll, expect, wait) in a real browser. " +
        "Uses the same tab as earlier calls (per role and viewport), so you can continue where the last call left off; " +
        "the report says when a guest tab still has cookies from them, and fresh: true starts clean. Stops at the first " +
        "failing step and says which one and why (with what's on the page instead), plus a screenshot and trace. " +
        "Each step gets an id (s1, s2, …) for save_as_test. Starts the app if needed.",
      inputSchema: {
        steps: z.array(jsonStep).min(1),
        role: z.string().optional().describe('Run as this role (logs in first if there is no saved login). Default "guest".'),
        ...common,
      },
    },
    async ({ project, steps, role, ...opts }) =>
      withConfigErrors(async () => {
        const parsed = z.array(stepSchema).safeParse(steps, { reportInput: true });
        if (!parsed.success) return textResult(`bad steps: ${stepErrors(parsed.error)}`, true);
        const resolved = await resolveProject({ project });
        return run(resolved, { ...opts, steps: parsed.data as Step[], role: role ?? "guest" });
      }),
  );

  server.registerTool(
    "run_flow",
    {
      title: "Run flow",
      description:
        "Run a named flow from the config's `flows` (as its role, if it has one). Same report as run_steps: " +
        "OK in one line, or the exact failing step and why.",
      inputSchema: {
        name: z.string().describe("Flow name from the config."),
        role: z.string().optional().describe("Override the flow's role."),
        ...common,
      },
    },
    async ({ project, name, role, ...opts }) =>
      withConfigErrors(async () => {
        const resolved = await resolveProject({ project });
        const flow = flowFromConfig(resolved, name);
        return run(resolved, {
          ...opts,
          name,
          steps: flow.steps,
          role: role ?? flow.role ?? "guest",
          motion: opts.motion ?? flow.motion,
          relogin: opts.relogin ?? flow.relogin,
        });
      }),
  );
}
