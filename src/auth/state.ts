import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Step } from "../config/types.js";
import type { Role } from "./roles.js";
import { stateDir } from "../config/paths.js";

/** Where a role's saved login (Playwright storage state) lives. Never committed. */
export function authStatePath(root: string, role: string): string {
  return join(stateDir(root), "auth", `${role}.json`);
}

const metaPath = (root: string, role: string) => join(stateDir(root), "auth", `${role}.meta.json`);

/** Saved next to the state file, so we know what it's for. */
export interface LoginMeta {
  savedAt: number;
  /** Page to open to check the login still works. */
  home: string;
  /** Hash of the login steps that made it. Different steps → the saved login is thrown out. */
  stepsHash: string;
}

/** Stable hash of login steps (functions and regexes by their source). */
export function hashSteps(steps: Step[]): string {
  const json = JSON.stringify(steps, (_k, v: unknown) => (typeof v === "function" || v instanceof RegExp ? String(v) : v));
  return createHash("sha1").update(json).digest("hex").slice(0, 12);
}

export type SavedLogin =
  | { status: "ok"; path: string; meta: LoginMeta }
  | { status: "missing" }
  /** There is one, but it's not usable (steps changed, meta missing or broken). */
  | { status: "stale"; why: string };

export function savedLogin(root: string, role: Role): SavedLogin {
  const path = authStatePath(root, role.name);
  if (!existsSync(path)) return { status: "missing" };
  let meta: LoginMeta;
  try {
    meta = JSON.parse(readFileSync(metaPath(root, role.name), "utf8")) as LoginMeta;
  } catch {
    return { status: "stale", why: "saved login has no info file" };
  }
  if (meta.stepsHash !== hashSteps(role.steps)) return { status: "stale", why: "login steps changed since it was saved" };
  return { status: "ok", path, meta };
}

export function writeMeta(root: string, role: string, meta: LoginMeta): void {
  const p = metaPath(root, role);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(meta, null, 2));
}

export function forgetLogin(root: string, role: string): void {
  rmSync(authStatePath(root, role), { force: true });
  rmSync(metaPath(root, role), { force: true });
}
