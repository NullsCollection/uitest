import type { RunningApp } from "../app/manager.js";
import { basicAuthFor, needsLogin, type Role } from "../auth/roles.js";
import { authStatePath } from "../auth/state.js";
import type { ResolvedProject } from "../config/load.js";
import { browserPool, type Session } from "./pool.js";
import type { StableContext } from "./stable.js";
import type { NamedViewport } from "./viewports.js";

/**
 * The browser session for a project + role + viewport, pointed at the running app (with basic auth, if set).
 * `fresh`: start from a new tab with nothing carried over from earlier calls (a role still gets its saved login).
 */
export function projectSession(
  project: ResolvedProject,
  app: RunningApp,
  opts: { role: Role; viewport: NamedViewport; watch?: boolean; stable?: StableContext; fresh?: boolean },
): Promise<Session> {
  const credentials = basicAuthFor(project.config, app.url, project.root);
  return browserPool.session(
    {
      root: project.root,
      baseURL: app.url,
      viewport: opts.viewport,
      role: opts.role.name,
      engine: project.config.browser ?? "chromium",
      watch: opts.watch ?? project.config.watch ?? false,
      ...(needsLogin(opts.role) ? { storageState: authStatePath(project.root, opts.role.name) } : {}),
      ...(credentials ? { httpCredentials: credentials } : {}),
      ...(opts.stable ? { stable: opts.stable } : {}),
    },
    opts.fresh,
  );
}

const MAX_NAMES = 6;
const names = (list: string[]) => (list.length > MAX_NAMES ? `${list.slice(0, MAX_NAMES).join(", ")} +${list.length - MAX_NAMES} more` : list.join(", "));

/**
 * What a guest tab still has from earlier calls, as one line: `cookies app_session, theme; localStorage cart`.
 * Undefined when it has nothing, and for a logged-in role (its cookies are the point).
 * A guest tab is shared across calls on purpose (steps carry on), but a guest flow that logs in, or a reset-password
 * page that sets a session cookie, leaves every later guest call logged in. Names only: values can be tokens.
 */
export async function carriedOver(session: Session, role: Role, appUrl: string): Promise<string | undefined> {
  if (needsLogin(role)) return undefined;
  try {
    const cookies = [...new Set((await session.context.cookies(appUrl)).map((c) => c.name))];
    const origin = new URL(appUrl).origin;
    const state = await session.context.storageState();
    const local = [...new Set(state.origins.filter((o) => o.origin === origin).flatMap((o) => o.localStorage.map((e) => e.name)))];
    const parts = [cookies.length ? `cookies ${names(cookies)}` : "", local.length ? `localStorage ${names(local)}` : ""].filter(Boolean);
    return parts.length ? parts.join("; ") : undefined;
  } catch {
    return undefined; // the browser closed: the run itself will say so
  }
}

/** The report line for `carriedOver`. */
export const carriedLine = (role: string, what: string) =>
  `${role} tab still has ${what} from earlier calls. Pass fresh: true to start clean`;
