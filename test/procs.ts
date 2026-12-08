import { execFileSync } from "node:child_process";

/** All processes as [pid, parentPid]. */
function processTable(): [number, number][] {
  if (process.platform === "win32") {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }"],
      { encoding: "utf8", windowsHide: true },
    );
    return out
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => l.trim().split(/\s+/).map(Number) as [number, number]);
  }
  // Zombies (stat Z) are dead: a killed child stays listed until its parent reaps it, and a sync kill gives
  // node's event loop no chance to do that before the check runs.
  const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,stat="], { encoding: "utf8" });
  return out
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter(([pid, , stat]) => pid && !stat?.startsWith("Z"))
    .map(([pid, ppid]) => [Number(pid), Number(ppid)] as [number, number]);
}

/** pid plus every descendant still alive. */
export function processTree(pid: number): number[] {
  const table = processTable();
  const alive = new Set(table.map(([p]) => p));
  const tree = alive.has(pid) ? [pid] : [];
  for (let i = 0; i < tree.length; i++) {
    for (const [p, parent] of table) if (parent === tree[i] && !tree.includes(p)) tree.push(p);
  }
  return tree;
}

/** Of these pids, which are still running. */
export function stillAlive(pids: number[]): number[] {
  const alive = new Set(processTable().map(([p]) => p));
  return pids.filter((p) => alive.has(p));
}
