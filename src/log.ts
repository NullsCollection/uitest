import { maskSecrets } from "./secrets.js";

// stdout is the MCP protocol channel. Anything we print for humans goes to stderr.
export function log(message: string): void {
  process.stderr.write(`[uitest] ${maskSecrets(message)}\n`);
}
