import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { BrowserContext } from "playwright";
import { log } from "../log.js";

/**
 * Apps with rotating refresh tokens (e.g. an httpOnly cookie, swapped on every use, reuse = theft → the whole login is
 * revoked) break when two browser contexts load with the same saved cookie. So for a logged-in role:
 * - page loads go one at a time (`withRoleLock`), across viewports and tools;
 * - the saved login file is the shared cookie jar: a load starts from its cookies (`syncIn`) and writes the new ones back (`syncOut`).
 * Cookies only: localStorage is per check (`storage`) and isn't copied between contexts.
 */

type StateFile = { cookies: Parameters<BrowserContext["addCookies"]>[0]; origins: unknown[] };

const locks = new Map<string, Promise<unknown>>();

/** Run `fn` with no other page load of this role running. Not re-entrant: never call it from inside `fn`. */
export function withRoleLock<T>(root: string, role: string, fn: () => Promise<T>): Promise<T> {
  const k = `${root}|${role}`;
  const next = (locks.get(k) ?? Promise.resolve()).catch(() => {}).then(fn);
  const tail = next.catch(() => {});
  locks.set(k, tail);
  void tail.then(() => {
    if (locks.get(k) === tail) locks.delete(k);
  });
  return next;
}

function readState(path: string): StateFile | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as StateFile;
  } catch {
    return undefined;
  }
}

/** Give the context the role's newest cookies (another viewport may have rotated them since this context was made). */
export async function syncIn(context: BrowserContext, statePath: string): Promise<void> {
  const state = readState(statePath);
  if (!state) return;
  await context.clearCookies();
  if (state.cookies.length) await context.addCookies(state.cookies);
}

/** Save the context's cookies as the role's newest. No-op when they didn't change or the login was thrown out meanwhile. */
export async function syncOut(context: BrowserContext, statePath: string): Promise<void> {
  const state = readState(statePath);
  if (!state) return;
  const cookies = await context.cookies().catch(() => undefined);
  if (!cookies || JSON.stringify(cookies) === JSON.stringify(state.cookies)) return;
  try {
    writeFileSync(statePath, JSON.stringify({ ...state, cookies }, null, 2));
  } catch (err) {
    log(`couldn't save the new login cookies: ${String(err)}`);
  }
}

/** `fn` as one page load of a logged-in role: locked, starting from the newest cookies, saving the new ones after. */
export function asRole<T>(root: string, role: string, statePath: string, context: BrowserContext, fn: () => Promise<T>): Promise<T> {
  return withRoleLock(root, role, async () => {
    await syncIn(context, statePath);
    try {
      return await fn();
    } finally {
      await syncOut(context, statePath);
    }
  });
}
