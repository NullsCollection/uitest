import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { DEFAULT_PORTS, dynamicSegments, routesOf, viewportsOf } from "./defaults.js";
import { displayPath, type ResolvedProject } from "./load.js";
import { stateDir } from "./paths.js";

/** Short text summary of a resolved project, for project_info. */
export function summarizeProject(p: ResolvedProject, cwd = process.cwd()): string[] {
  const c = p.config;
  const lines: string[] = [];

  lines.push(`project: ${p.name} (${p.root})`);
  lines.push(`config: ${displayPath(p.configPath, cwd)}`);
  if (p.monorepoRoot) lines.push(`monorepo root: ${p.monorepoRoot}`);
  lines.push(`mode: ${c.local ? "work (local: nothing committed)" : "personal"}`);

  if (c.app) {
    const port = c.app.port ?? DEFAULT_PORTS[c.app.type];
    const cmd = c.app.command ? `, command "${c.app.command}"` : "";
    const dir = c.app.dir ? `, dir ${c.app.dir}` : "";
    lines.push(`app: ${c.app.type} on port ${port}${cmd}${dir}`);
  } else {
    lines.push("app: not set (start_app won't work)");
  }

  lines.push(`browser: ${c.browser ?? "chromium"}${c.watch ? " (watch: headed, slowed down)" : ""}`);
  const vps = Object.entries(viewportsOf(c)).map(([n, v]) => `${n} ${v.width}x${v.height}${v.mobile ? " (mobile)" : ""}`);
  lines.push(`viewports: ${vps.join(", ")}`);

  const routes = routesOf(c);
  if (routes.length) {
    const shown = routes.slice(0, 8).map((r) => r.path + (r.role ? ` [${r.role}]` : ""));
    const more = routes.length > 8 ? `, +${routes.length - 8} more` : "";
    lines.push(`routes (${routes.length}): ${shown.join(", ")}${more}`);
    const missing = routes.filter((r) => dynamicSegments(r.path).some((s) => !r.params?.[s]));
    if (missing.length) lines.push(`  needs params: ${missing.map((r) => r.path).join(", ")}`);
  } else {
    lines.push("routes: none");
  }

  const roles = Object.entries(c.roles ?? {}).map(([n, r]) => (r.steps?.length ? n : `${n} (guest)`));
  lines.push(`roles: ${roles.length ? roles.join(", ") : "none"}`);
  if (c.basicAuth) {
    const user = typeof c.basicAuth.username === "string" ? c.basicAuth.username : `$${c.basicAuth.username.env}`;
    lines.push(`basic auth: on (user ${user})`);
  }

  const flows = Object.entries(c.flows ?? {}).map(([n, f]) => `${n} (${(Array.isArray(f) ? f : f.steps).length} steps)`);
  lines.push(`flows: ${flows.length ? flows.join(", ") : "none"}`);

  // Same place as `baselineDir` in src/visual/run.ts (not imported: that pulls in the whole check runner).
  const baselines = c.local ? join(stateDir(p.root), "baselines") : join(p.root, "uitest", "baselines");
  let count = 0;
  try {
    count = readdirSync(baselines).filter((f) => f.endsWith(".png")).length;
  } catch {
    /* none yet */
  }
  const vv = c.visual?.viewports?.join(", ") ?? "desktop";
  const threshold = c.visual?.threshold ? `, threshold ${c.visual.threshold}%` : "";
  const own = routes.filter((r) => r.visual).map((r) => r.path);
  const perRoute = own.length ? `, own settings on ${own.join(", ")}` : "";
  const where = relative(p.root, baselines).split("\\").join("/");
  lines.push(`visual: ${vv}${threshold}${perRoute} · ${count} baseline${count === 1 ? "" : "s"} in ${where}/`);

  return lines;
}
