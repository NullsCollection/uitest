#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { appManager } from "./app/manager.js";
import { browserPool } from "./browser/pool.js";
import { createServer } from "./server.js";
import { log } from "./log.js";

/** Kill dev servers we started when this process goes away, however that happens. */
function installCleanup() {
  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    appManager.stopAllSync();
  };
  const exitNow = () => {
    cleanup();
    // Close browsers politely if we can; Playwright also kills them on process exit as a fallback.
    const timer = setTimeout(() => process.exit(0), 2000);
    browserPool.closeAll().finally(() => {
      clearTimeout(timer);
      process.exit(0);
    });
  };
  process.on("exit", cleanup);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) process.on(sig, exitNow);
  // The MCP client closes our stdin when the session ends. Without this, the dev server's open pipes would
  // keep this process (and the dev server) alive forever.
  process.stdin.on("end", exitNow);
  process.stdin.on("close", exitNow);
}

async function main() {
  installCleanup();
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log(`ready (cwd: ${process.cwd()})`);
}

main().catch((err) => {
  log(`fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
});
