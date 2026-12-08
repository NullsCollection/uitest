import { z } from "zod";
import { ConfigError } from "../config/errors.js";
import { maskSecrets } from "../secrets.js";

/** Optional `project` arg shared by every tool. */
export const projectArg = z
  .string()
  .optional()
  .describe("App name from a monorepo root config's `apps`, or a folder path. Default: walk up from the working folder.");

type TextContent = { type: "text"; text: string };
type ImageContent = { type: "image"; data: string; mimeType: string };
export type ToolResult = { content: [TextContent, ...(TextContent | ImageContent)[]]; isError?: boolean };

/** Every tool's text goes through here, so this is where secrets get hidden. */
export function textResult(lines: string | string[], isError = false): ToolResult {
  const text = maskSecrets(Array.isArray(lines) ? lines.join("\n") : lines);
  return { content: [{ type: "text", text }], ...(isError ? { isError } : {}) };
}

/** Run a tool body; config problems become a short error result instead of a stack trace. */
export async function withConfigErrors(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ConfigError) return textResult(`config error: ${err.message}`, true);
    throw new Error(maskSecrets(err instanceof Error ? err.message : String(err)), { cause: err }); // the SDK sends this message out
  }
}
