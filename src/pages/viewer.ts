import { getLogContext } from "../utils/log-context.ts";
import type { UserRole } from "../modules/users/types/user.types.ts";
import type { WorkspaceChoice } from "../modules/workspaces/types/workspace.types.ts";

/**
 * The role of the signed-in account viewing a dashboard page (#218), so
 * the sidebar can leave out links to pages the viewer cannot open,
 * without passing the role through every page component.
 *
 * Request-scoped: the value is keyed on the request's log context object
 * (`src/utils/log-context.ts`), which `withRequestContext` creates fresh
 * for every HTTP request, so it can never be seen by another request and
 * is collected with it. It lives beside that object, not on it, so it
 * never reaches a log line. `AsyncLocalStorage.enterWith` is never used:
 * only `run`, which scopes a context to its callback (see `log-context.ts`).
 *
 * Only for display: every route checks the role itself (`guards.tsx`).
 * Fail closed: outside a request context, or before the session guard
 * ran, the role is unknown and admin-only links are hidden.
 */

const viewerRoles = new WeakMap<object, UserRole>();

/**
 * Records the viewer's role for the rest of the request. Called by the
 * session guard with the role it just read. No-op outside a context.
 */
export function setViewerRole(role: UserRole): void {
  const store = getLogContext();
  if (store) viewerRoles.set(store, role);
}

/** Viewers known to own the instance (#533), by request context. */
const instanceOwners = new WeakSet<object>();

/**
 * Records that the viewer owns the instance (#533), so the sidebar shows
 * the Users page. Called by the session guard. No-op outside a context.
 */
export function setViewerIsInstanceOwner(isInstanceOwner: boolean): void {
  const store = getLogContext();
  if (store && isInstanceOwner) instanceOwners.add(store);
}

/** True when the viewer is known to own the instance (#533). */
export function viewerIsInstanceOwner(): boolean {
  const store = getLogContext();
  return store !== undefined && instanceOwners.has(store);
}

/** What the sidebar's workspace switcher shows (#534). */
export interface ViewerWorkspace {
  /** The one this request works in. */
  current: WorkspaceChoice;
  /** Every one the account belongs to, by name. */
  workspaces: WorkspaceChoice[];
  /** Whether the account may leave the current one. */
  canLeave: boolean;
}

const viewerWorkspaces = new WeakMap<object, ViewerWorkspace>();

/** Records the viewer's workspaces (#534). Called by the session guard. No-op outside a context. */
export function setViewerWorkspace(workspace: ViewerWorkspace): void {
  const store = getLogContext();
  if (store) viewerWorkspaces.set(store, workspace);
}

/** The viewer's workspaces, or `undefined` when unknown: the sidebar then shows none. */
export function viewerWorkspace(): ViewerWorkspace | undefined {
  const store = getLogContext();
  return store && viewerWorkspaces.get(store);
}

/** Viewers known to hold an SSO link (#224), by request context. */
const viewersWithSsoLink = new WeakSet<object>();

/**
 * Records that the viewer holds an SSO link (#224), so the sidebar shows
 * Sign-in methods even when no provider is configured any more (the link
 * can still be removed). Called by the session guard. No-op outside a
 * context.
 */
export function setViewerHasSsoLink(linked: boolean): void {
  const store = getLogContext();
  if (store && linked) viewersWithSsoLink.add(store);
}

/** True when the viewer is known to hold an SSO link (#224). */
export function viewerHasSsoLink(): boolean {
  const store = getLogContext();
  return store !== undefined && viewersWithSsoLink.has(store);
}

/** True when the viewer is known to be an admin or owner of its current workspace. */
export function viewerIsAdmin(): boolean {
  const store = getLogContext();
  const role = store ? viewerRoles.get(store) : undefined;
  return role === "admin" || role === "owner";
}
