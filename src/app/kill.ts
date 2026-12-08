import { spawn, spawnSync } from "node:child_process";

const isWindows = process.platform === "win32";

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means it exists but we can't signal it.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Kill a process and all its children.
 * Windows: `taskkill /T /F`. POSIX: the child was spawned detached, so signal its process group.
 */
export async function killTree(pid: number, timeoutMs = 5000): Promise<void> {
  if (!isAlive(pid)) return;
  if (isWindows) {
    await new Promise<void>((resolve) => {
      const p = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      p.on("exit", () => resolve());
      p.on("error", () => resolve());
    });
  } else {
    signalGroup(pid, "SIGTERM");
    const deadline = Date.now() + timeoutMs;
    while (isAlive(pid) && Date.now() < deadline) await sleep(100);
    if (isAlive(pid)) signalGroup(pid, "SIGKILL");
  }
  const deadline = Date.now() + timeoutMs;
  while (isAlive(pid) && Date.now() < deadline) await sleep(50);
}

/** Same as killTree but blocking — for process exit handlers, where async work never runs. */
export function killTreeSync(pid: number): void {
  if (!isAlive(pid)) return;
  if (isWindows) {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  } else {
    signalGroup(pid, "SIGKILL");
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
