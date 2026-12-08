import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ensureChromium, installState, type InstallOptions } from "../src/browser/install.js";
import { BrowserNotInstalledError } from "../src/browser/pool.js";
import { tempTree } from "./helpers.js";

// Stands in for `playwright install chromium`: waits `ms`, then makes the "browser" (code 0) or fails (code 1).
const FAKE_INSTALL = `
const fs = require("node:fs");
const [ms, browser, code, runs] = process.argv.slice(2);
fs.appendFileSync(runs, "x");
console.log("downloading chromium");
setTimeout(() => {
  if (code === "0") fs.writeFileSync(browser, "ok");
  else console.error("boom: no network");
  process.exit(Number(code));
}, Number(ms));
`;

function fake(ms: number, code = 0) {
  const dir = tempTree({ "fake-install.cjs": FAKE_INSTALL });
  const browser = join(dir, "browser");
  const runs = join(dir, "runs");
  const opts: InstallOptions = {
    script: join(dir, "fake-install.cjs"),
    args: [String(ms), browser, String(code), runs],
    installed: () => existsSync(browser),
    files: { status: join(dir, "install.json"), log: join(dir, "install.log") },
  };
  const runCount = () => (existsSync(runs) ? readFileSync(runs, "utf8").length : 0);
  return { dir, opts, runCount };
}

describe("chromium install in the background", () => {
  it("waits for a quick install and says how long it took", async () => {
    const { opts, runCount } = fake(300);
    const r = await ensureChromium({ ...opts, waitMs: 15_000 });
    expect(r.kind).toBe("installed");
    expect(r.kind === "installed" && r.ms).toBeGreaterThanOrEqual(300);
    // Already there: no second install, no time.
    expect(await ensureChromium({ ...opts, waitMs: 0 })).toEqual({ kind: "installed" });
    expect(runCount()).toBe(1);
  });

  it("a slow install carries on after the wait, and the next call joins it instead of starting another", async () => {
    const { opts, runCount } = fake(3000);
    expect(await ensureChromium({ ...opts, waitMs: 300 })).toMatchObject({ kind: "installing", already: false });
    expect(installState(opts).kind).toBe("installing");
    expect(await ensureChromium({ ...opts, waitMs: 300 })).toMatchObject({ kind: "installing", already: true });
    expect((await ensureChromium({ ...opts, waitMs: 15_000 })).kind).toBe("installed");
    expect(runCount()).toBe(1);
  });

  it("a failed install says what it printed, and the next call tries again", async () => {
    const { opts, runCount } = fake(100, 1);
    expect(await ensureChromium({ ...opts, waitMs: 15_000 })).toEqual({ kind: "failed", tail: expect.stringContaining("boom: no network") });
    expect(installState(opts)).toMatchObject({ kind: "failed" });
    await ensureChromium({ ...opts, waitMs: 15_000 });
    expect(runCount()).toBe(2);
  });

  it("the install outlives the process that started it (a client that gives up ends the server)", async () => {
    const { dir, opts } = fake(4000);
    // A separate node process starts the install and exits right away, like a server whose client went away.
    const driver = join(dir, "driver.cjs");
    const jiti = createRequire(import.meta.url).resolve("jiti");
    const source = fileURLToPath(new URL("../src/browser/install.ts", import.meta.url));
    writeFileSync(
      driver,
      [
        `const { createJiti } = require(${JSON.stringify(jiti)});`,
        `createJiti(__filename).import(${JSON.stringify(source)}).then((m) => {`,
        `  m.startInstall(JSON.parse(process.argv[2]));`,
        `  process.exit(0);`,
        `});`,
      ].join("\n"),
    );
    const code = await new Promise<number | null>((res) => spawn(process.execPath, [driver, JSON.stringify(opts)], { stdio: "ignore" }).on("exit", res));
    expect(code).toBe(0);
    expect(installState(opts).kind).toBe("installing");
    expect((await ensureChromium({ ...opts, waitMs: 15_000 })).kind).toBe("installed");
  });

  it("other tools say it's still installing, not that it's missing", () => {
    const err = new BrowserNotInstalledError("chromium", Date.now() - 5_000);
    expect(err.message).toBe("chromium is still installing (started 5s ago). Try again in a minute");
  });
});
