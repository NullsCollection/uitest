import type { Step, StorageValues } from "../config/types.js";

/** A `check_page` call, logged per viewport so `save_as_test` can turn it into checks. */
export interface PageCheck {
  action: "check";
  /** The path asked for, with route params filled in. */
  path: string;
  /** Storage keys set before the page loaded. */
  storage?: StorageValues;
  /** The page's clock was frozen at this time. */
  clock?: string;
  /** `Math.random` was seeded with this. */
  seed?: number;
}

/** One thing that ran, kept for `save_as_test`. Env values stay as `{ env }` refs; secrets are never stored. */
export interface LoggedStep<S extends Step | PageCheck = Step | PageCheck> {
  /** `s1`, `s2`, … unique for this server's lifetime. */
  id: string;
  root: string;
  role: string;
  viewport: string;
  /** Ran with animations and smooth scrolling left on. */
  motion?: boolean;
  /** `run_steps`, `flow:<name>`, `check_page`, … */
  source: string;
  step: S;
  ok: boolean;
  error?: string;
  ms: number;
  /** Page URL after the step. Can hold a secret from a `goto` env value, so never write it out as it is. */
  url: string;
  /** The app's address when this ran. */
  baseURL: string;
  at: number;
}

const MAX_ENTRIES = 2000;

const idNumber = (id: string) => Number(id.slice(1));

export class StepLog {
  private next = 1;
  private entries: LoggedStep[] = [];
  /** Per project: the highest step number saved so far. */
  private savedUpTo = new Map<string, number>();

  add<S extends Step | PageCheck>(entry: Omit<LoggedStep<S>, "id" | "at">): LoggedStep<S> {
    const full: LoggedStep<S> = { ...entry, id: `s${this.next++}`, at: Date.now() };
    this.entries.push(full as LoggedStep);
    if (this.entries.length > MAX_ENTRIES) this.entries.splice(0, this.entries.length - MAX_ENTRIES);
    return full;
  }

  /** Forget steps that were re-run (e.g. after logging in again), so they aren't saved twice. */
  drop(ids: string[]): void {
    const gone = new Set(ids);
    this.entries = this.entries.filter((e) => !gone.has(e.id));
  }

  /** Steps for one project, oldest first. */
  forProject(root: string): LoggedStep[] {
    return this.entries.filter((e) => e.root === root);
  }

  /** Steps for one project since the last save, oldest first. */
  sinceLastSave(root: string): LoggedStep[] {
    const after = this.savedUpTo.get(root) ?? 0;
    return this.forProject(root).filter((e) => idNumber(e.id) > after);
  }

  /** The next save starts after these steps. */
  markSaved(root: string, ids: string[]): void {
    this.savedUpTo.set(root, Math.max(this.savedUpTo.get(root) ?? 0, ...ids.map(idNumber)));
  }

  clear(): void {
    this.entries = [];
    this.savedUpTo.clear();
  }
}

/** One log per MCP server process. */
export const stepLog = new StepLog();
