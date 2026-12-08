import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PNG } from "pngjs";
import { afterAll, describe, expect, it } from "vitest";
import { appManager } from "../src/app/manager.js";
import { browserPool } from "../src/browser/pool.js";
import { resolveProject, type ResolvedProject } from "../src/config/load.js";
import { stateDir } from "../src/config/paths.js";
import { diffImages, fmtPercent } from "../src/visual/diff.js";
import { formatVisualReport } from "../src/visual/report.js";
import { baselineName, visualDiff, type VisualOptions } from "../src/visual/run.js";
import { tempTree } from "./helpers.js";

const STATIC = resolve(import.meta.dirname, "..", "fixtures", "static").split("\\").join("/");

afterAll(async () => {
  await browserPool.closeAll();
  appManager.stopAllSync();
});

const page = (css: string) =>
  `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>v</title>` +
  `<style>body { margin: 0; font-family: sans-serif } .box { margin: 20px; height: 60px; background: #234; ${css} }</style></head>` +
  `<body><main><h1>Visual</h1><div class="box"></div><p>Footer</p></main></body></html>`;

async function run(project: ResolvedProject, opts: Omit<VisualOptions, "route"> & { route?: string } = {}) {
  const result = await visualDiff(project, { route: "/", ...opts });
  const report = formatVisualReport(result, project.root, !!opts.approve)
    .split("\n")
    .filter((l) => !l.startsWith("(started the app"))
    .join("\n");
  return { result, report };
}

function png(width: number, height: number, paint?: (x: number, y: number) => [number, number, number] | undefined): Buffer {
  const p = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = paint?.(x, y) ?? [255, 255, 255];
      p.data.set([r, g, b, 255], (y * width + x) * 4);
    }
  }
  return PNG.sync.write(p);
}

describe("diffImages", () => {
  it("counts changed pixels and boxes them", () => {
    const d = diffImages(png(100, 50), png(100, 50, (x, y) => (x >= 10 && x < 20 && y >= 5 && y < 8 ? [0, 0, 0] : undefined)));
    expect(d.changed).toBe(30);
    expect(d.box).toEqual({ x: 10, y: 5, width: 10, height: 3 });
    expect(d.percent).toBeCloseTo(0.6);
  });

  it("a page that grew counts the new part as changed and says so", () => {
    const d = diffImages(png(100, 50), png(100, 60));
    expect(d.size).toEqual({ baseline: { width: 100, height: 50 }, current: { width: 100, height: 60 } });
    expect(d.changed).toBe(1000);
    expect(d.box).toEqual({ x: 0, y: 50, width: 100, height: 10 });
  });

  it("percent never reads 0% when something changed", () => {
    expect(fmtPercent(0)).toBe("0%");
    expect(fmtPercent(0.004)).toBe("<0.01%");
    expect(fmtPercent(1.5)).toBe("1.5%");
  });

  it("names baselines by route, role and viewport", () => {
    expect(baselineName("/", "guest", "desktop")).toBe("home-desktop");
    expect(baselineName("/users/7", "admin", "mobile")).toBe("users_7@admin-mobile");
  });
});

describe("visual_diff", () => {
  it("first run saves the baseline, then same, then a 1px CSS change is caught, then approve makes it the new look", async () => {
    const dir = tempTree({ "index.html": page(""), "uitest.config.ts": 'export default { app: { type: "static", port: 4988 } };' });
    const project = await resolveProject({ cwd: dir });
    const baseline = join(dir, "uitest", "baselines", "home-desktop.png");

    expect((await run(project)).report).toBe("/ · visual · OK · desktop\n  - desktop: no baseline yet, saved this as the baseline (uitest/baselines/home-desktop.png)");
    expect(existsSync(baseline)).toBe(true);
    expect((await run(project)).report).toBe("/ · visual · same as baseline · desktop");

    // 1px: the box gets one pixel taller (not a margin: it would merge with the h1's bigger one and move nothing).
    writeFileSync(join(dir, "index.html"), page("height: 61px;"));
    const { result, report } = await run(project);
    expect(report).toMatch(/^\/ · visual · 1 changed · desktop\n {2}- desktop: CHANGED · [\d.<]+% of the page \([\d,]+ px\), around x \d+–\d+, y \d+–\d+/);
    expect(report).toContain("Diff: .uitest/visual/home-desktop-diff.png");
    expect(report).toContain("If the change is wanted, run approve_baseline");
    const o = result.results[0]!.outcome;
    expect(o.kind).toBe("changed");
    if (o.kind === "changed") expect(PNG.sync.read(o.image).width).toBeGreaterThan(0);
    expect(existsSync(join(stateDir(dir), "visual", "home-desktop-diff.png"))).toBe(true);

    expect((await run(project, { approve: true })).report).toBe("/ · visual · approve · desktop\n  - desktop: baseline replaced (uitest/baselines/home-desktop.png)");
    expect((await run(project)).report).toBe("/ · visual · same as baseline · desktop");
    // The old diff is gone once the page matches again.
    expect(existsSync(join(stateDir(dir), "visual", "home-desktop-diff.png"))).toBe(false);
    await appManager.stop(project.root).catch(() => {});
  });

  it("a threshold lets small changes through, and says how much changed", async () => {
    const dir = tempTree({
      "index.html": page(""),
      "uitest.config.ts": 'export default { app: { type: "static", port: 4989 }, routes: [{ path: "/", visual: { threshold: 50 } }] };',
    });
    const project = await resolveProject({ cwd: dir });
    await run(project);
    writeFileSync(join(dir, "index.html"), page("height: 61px;"));
    expect((await run(project)).report).toMatch(/desktop: same as baseline \([\d.<]+% changed, within the 50% threshold\)/);
    await appManager.stop(project.root).catch(() => {});
  });

  it("an error page is never saved or compared, and work mode keeps baselines in the git folder", async () => {
    const dir = tempTree({ "index.html": page(""), "uitest.config.ts": 'export default { local: true, app: { type: "static", port: 4990 } };' });
    const project = await resolveProject({ cwd: dir });
    const { report } = await run(project, { route: "/nope" });
    expect(report).toContain("desktop: not compared, nothing saved: responded 404");
    await run(project);
    expect(existsSync(join(stateDir(dir), "baselines", "home-desktop.png"))).toBe(true);
    expect(existsSync(join(dir, "uitest"))).toBe(false);
    await appManager.stop(project.root).catch(() => {});
  });

  it("mobile only when asked: the route's visual.viewports, or the tool's viewports", async () => {
    const dir = tempTree({
      "index.html": page(""),
      "uitest.config.ts": 'export default { app: { type: "static", port: 4991 }, visual: { viewports: ["desktop", "mobile"] } };',
    });
    const project = await resolveProject({ cwd: dir });
    expect((await run(project)).result.results.map((r) => r.viewport.name)).toEqual(["desktop", "mobile"]);
    expect((await run(project, { viewports: ["mobile"] })).report).toBe("/ · visual · same as baseline · mobile");
    await appManager.stop(project.root).catch(() => {});
  });

  it("an unchanged page with a clock, random data and a live ticker reports 0% across 10 runs", async () => {
    // A config outside the repo that serves the fixture, so the baseline isn't written into fixtures/.
    const dir = tempTree({
      "uitest.config.ts": `export default { app: { type: "static", port: 4992, dir: "${STATIC}" },
        routes: [{ path: "/dynamic", stable: { clock: "2026-01-15T10:00:00Z", seed: 7, mask: [".ticker"] } }] };`,
    });
    const project = await resolveProject({ cwd: dir });
    await run(project, { route: "/dynamic" });
    const first = readFileSync(join(dir, "uitest", "baselines", "dynamic-desktop.png"));
    for (let i = 0; i < 10; i++) {
      const { result, report } = await run(project, { route: "/dynamic" });
      expect(report).toBe("/dynamic · visual · same as baseline · desktop");
      const o = result.results[0]!.outcome;
      expect(o.kind === "same" && o.diff.changed).toBe(0);
    }
    expect(readFileSync(join(dir, "uitest", "baselines", "dynamic-desktop.png")).equals(first)).toBe(true);
    await appManager.stop(project.root).catch(() => {});
  }, 120_000);
});
