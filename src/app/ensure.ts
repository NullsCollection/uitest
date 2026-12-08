import type { ResolvedProject } from "../config/load.js";
import { appManager, fmtMs, type RunningApp } from "./manager.js";

/** The project's running app, starting it first if needed. `note` says what happened, if anything. */
export async function ensureApp(project: ResolvedProject): Promise<{ app: RunningApp; note?: string }> {
  const app = appManager.get(project.root);
  if (app) return { app };
  const started = await appManager.start(project);
  const note = started.status === "started" ? `started the app first, took ${fmtMs(started.ms ?? 0)}` : `using ${started.app.url}`;
  return { app: started.app, note };
}
