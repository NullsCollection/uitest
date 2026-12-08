import { DEFAULT_PORTS } from "../config/defaults.js";
import { dynamicSegments } from "../config/defaults.js";
import type { DetectedApp } from "./detect.js";

export type Mode = "personal" | "work";

const q = (s: string) => JSON.stringify(s);

/** The starter `uitest.config.ts`. Plain, commented TS the user owns and edits. */
export function configSource(opts: { app: DetectedApp; mode: Mode; routes: string[]; extraRoutes: number; loginPage?: string }): string {
  const { app, mode, routes, loginPage } = opts;
  const appFields = [`type: ${q(app.type)}`, `port: ${app.port ?? DEFAULT_PORTS[app.type]}`];
  const staticDir = app.staticRoot?.serveDir ?? app.staticDir;
  if (app.type === "static" && staticDir && staticDir !== ".") {
    const why = app.staticRoot ? ` /* the pages load files from up here (${app.staticRoot.example}) */` : "";
    appFields.push(`dir: ${q(staticDir)}${why}`);
  }

  // A plain object on purpose: projects don't install uitest, so importing defineConfig would fail their tsc and `next build`.
  const lines = [
    `// Written by uitest's init_project. It's yours now: add routes, roles and flows as you go.`,
    `const config = {`,
  ];
  if (mode === "work") lines.push(`  local: true, // work mode: nothing gets committed`);
  lines.push(`  app: { ${appFields.join(", ")} },`);

  lines.push(`  routes: [`);
  for (const r of routes) {
    const segs = dynamicSegments(r);
    if (segs.length) {
      const params = segs.map((s) => `${s}: "..."`).join(", ");
      lines.push(`    ${q(r)}, // needs a sample value: { path: ${q(r)}, params: { ${params} } }`);
    } else {
      lines.push(`    ${q(r)},`);
    }
  }
  if (opts.extraRoutes) lines.push(`    // +${opts.extraRoutes} more found, not listed`);
  lines.push(`  ],`);

  if (loginPage) {
    lines.push(
      `  // Found a login page. Fill this in to use login_as / role: "user". Passwords never go in here: put`,
      `  // UITEST_USER_PASSWORD=... in ${mode === "work" ? "uitest's env file in the git folder (.git/uitest/.../env)" : ".uitest/env"} (git-ignored, read on every call).`,
      `  // roles: {`,
      `  //   user: {`,
      `  //     steps: [`,
      `  //       { action: "goto", url: ${q(loginPage)} },`,
      `  //       { action: "fill", target: { label: "Email" }, value: { env: "UITEST_USER_EMAIL" } },`,
      `  //       { action: "fill", target: { label: "Password" }, value: { env: "UITEST_USER_PASSWORD" } },`,
      `  //       { action: "click", target: { role: "button", name: "Sign in" } },`,
      `  //     ],`,
      `  //   },`,
      `  // },`,
    );
  }
  lines.push(`};`, ``, `export default config;`, ``);
  return lines.join("\n");
}
