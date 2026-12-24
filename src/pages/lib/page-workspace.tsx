import { WorkspaceChangedPage } from "../routes/workspace-changed.tsx";

/**
 * Two tabs, one session (#534). The workspace is the session's, so after a
 * switch in one tab, a form still open in another would act in the new
 * workspace: an invitation sent into the wrong team. `dashboard.js` adds
 * the workspace a page was shown for to every form it submits
 * (`?ws=<id>`), and the session guard refuses one that no longer matches.
 *
 * It protects people from a mistake, not data from an attacker: what a
 * request may reach is still decided by the session alone. A request
 * without the parameter (JavaScript off) goes through as before.
 */

/** Query parameter `dashboard.js` adds. */
const PAGE_WORKSPACE_PARAM = "ws";

/** Forms that mean the same in every workspace: the switch itself, one's own account. */
const ANY_WORKSPACE = /^\/dashboard\/(?:workspaces\/switch$|account\/)/;

/** Whether a POST comes from a page shown for another workspace than `workspaceId`. */
export function isFromAnotherWorkspace(
  request: Request,
  path: string,
  workspaceId: string,
): boolean {
  if (request.method !== "POST" || ANY_WORKSPACE.test(path)) return false;
  const shownFor = new URL(request.url).searchParams.get(PAGE_WORKSPACE_PARAM);
  return shownFor !== null && shownFor !== workspaceId;
}

/** The 409 page. */
export function workspaceChangedPage(): string | Promise<string> {
  return <WorkspaceChangedPage />;
}
