// Phase 2 "done when" check: start / restart / stop N times through the real MCP server,
// with no orphan processes left behind. Also checks that closing the session kills the dev server.
//
//   pnpm build && node scripts/stress-app.mjs [projectDir] [rounds]
//
// projectDir defaults to fixtures/vite. It must contain (or sit under) a uitest.config.ts.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const repo = resolve(fileURLToPath(import.meta.url), "..", "..");
const projectDir = resolve(process.argv[2] ?? resolve(repo, "fixtures", "vite"));
const rounds = Number(process.argv[3] ?? 10);

function table() {
  const out = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-Command", 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'],
    { encoding: "utf8", windowsHide: true },
  );
  return out.split(/\r?\n/).filter(Boolean).map((l) => l.trim().split(/\s+/).map(Number));
}
function tree(pid) {
  const t = table();
  const out = t.some(([p]) => p === pid) ? [pid] : [];
  for (let i = 0; i < out.length; i++) for (const [p, pp] of t) if (pp === out[i] && !out.includes(p)) out.push(p);
  return out;
}
const alive = (pids) => {
  const s = new Set(table().map(([p]) => p));
  return pids.filter((p) => s.has(p));
};

async function connect() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(repo, "dist", "index.js")],
    cwd: projectDir,
    stderr: "ignore",
  });
  const client = new Client({ name: "stress", version: "0" });
  await client.connect(transport);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content[0].text;
    if (r.isError) throw new Error(`${name} failed:\n${text}`);
    return text;
  };
  return { client, call };
}

const pidOf = (text) => Number(/pid (\d+)/.exec(text)?.[1]);
let failures = 0;
const fail = (msg) => {
  failures++;
  console.log(`  FAIL ${msg}`);
};

console.log(`project: ${projectDir}, rounds: ${rounds}`);
const { client, call } = await connect();
await call("stop_app"); // clean slate

for (let i = 1; i <= rounds; i++) {
  const t = Date.now();
  const started = await call("start_app");
  const tree1 = tree(pidOf(started));
  const restarted = await call("start_app", { restart: true });
  const tree2 = tree(pidOf(restarted));
  const left1 = alive(tree1);
  const stopped = await call("stop_app");
  const left2 = alive(tree2);
  const ok = left1.length === 0 && left2.length === 0 && stopped.includes("is free");
  console.log(
    `round ${i}: ${ok ? "ok" : "FAIL"} in ${((Date.now() - t) / 1000).toFixed(1)}s ` +
      `(tree sizes ${tree1.length}/${tree2.length})`,
  );
  if (left1.length) fail(`orphans after restart: ${left1.join(", ")}`);
  if (left2.length) fail(`orphans after stop: ${left2.join(", ")}`);
  if (!stopped.includes("is free")) fail(`stop: ${stopped}`);
}

// Session end: start the app, then close the client (closes the server's stdin).
const started = await call("start_app");
const lastTree = tree(pidOf(started));
await client.close();
const deadline = Date.now() + 10_000;
while (alive(lastTree).length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
const leftovers = alive(lastTree);
console.log(`session close: ${leftovers.length ? `FAIL, still alive: ${leftovers.join(", ")}` : "ok, dev server tree is gone"}`);
if (leftovers.length) failures++;

console.log(failures ? `\n${failures} failure(s)` : "\nall good");
process.exit(failures ? 1 : 0);
