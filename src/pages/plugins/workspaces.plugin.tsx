import { t, type Context } from "elysia";
import type {
  WorkspaceActionResult,
  WorkspaceRefusal,
} from "../../modules/workspaces/types/workspace.types.ts";
import * as workspaceAdminService from "../../modules/workspaces/services/workspace-admin.service.ts";
import { switchWorkspace } from "../../modules/workspaces/services/workspace-switch.service.ts";
import { userAuditContext } from "../../modules/audit/services/audit-context.service.ts";
import type { DashboardAuth } from "../../modules/users/types/user.types.ts";
import { instanceGuard, memberGuard } from "../guards.tsx";
import { dashboardClient } from "../lib/audit.ts";
import { FLASH_QUERY, flashMessage, flashUrl, toFlash } from "../lib/flash.ts";
import type { FlashCode } from "../lib/flash-codes.ts";
import { redirect, setNoStore } from "../lib/responses.ts";
import type { GuardedDashboard } from "../lib/session-guard.ts";
import { ForbiddenPage } from "../routes/forbidden.tsx";
import { WorkspacesPage } from "../routes/workspaces.tsx";

/** Flash code of each refused action. */
const WORKSPACE_REFUSAL_FLASH: Record<WorkspaceRefusal, FlashCode> = {
  not_instance_owner: "workspace_not_instance_owner",
  invalid_name: "workspace_invalid_name",
  name_taken: "workspace_name_taken",
  not_found: "workspace_not_found",
  unchanged: "workspace_unchanged",
  default_workspace: "workspace_default",
  status_unchanged: "workspace_status_unchanged",
  invalid_limits: "workspace_invalid_limits",
  limits_unchanged: "workspace_limits_unchanged",
};

/** The instance owner acting through this request. */
function workspaceAdmin(
  auth: DashboardAuth,
  request: Request,
  server: Context["server"],
): workspaceAdminService.WorkspaceAdmin {
  return {
    userId: auth.user.id,
    ...userAuditContext(auth.user, dashboardClient(request, server)),
  };
}

/** Back to the page with a banner, or the 403 page when the instance changed hands meanwhile. */
function answerWorkspaceAction(
  set: Context["set"],
  result: WorkspaceActionResult,
  success: FlashCode,
): string | Promise<string> {
  const code = result.ok ? success : WORKSPACE_REFUSAL_FLASH[result.reason];
  if (!result.ok && result.reason === "not_instance_owner") {
    set.status = 403;
    return <ForbiddenPage message={flashMessage(code)} />;
  }
  return redirect(set, flashUrl("/dashboard/workspaces", code));
}

/**
 * A workspace's name. The schema only caps the length: a schema failure
 * answers JSON, not a page, so the service judges the rest.
 */
const NAME_BODY = t.Object({ name: t.String({ maxLength: 1024 }) });

/** One limit (#559), empty for none; the service judges it, as it does the name. */
const LIMIT = t.String({ maxLength: 64 });
const LIMITS_BODY = t.Object({
  limitDailyRecipients: LIMIT,
  limitMonthlyRecipients: LIMIT,
  limitDomains: LIMIT,
  limitApiKeys: LIMIT,
  limitMembers: LIMIT,
  limitAttachmentMb: LIMIT,
});

/** The workspace an action is about. */
const WORKSPACE_PARAMS = t.Object({ id: t.String({ maxLength: 36 }) });

/**
 * Workspaces (#534): the instance owner's page to list, create, rename and
 * suspend (#558) them, to limit them (#559), and the switch every account uses from the sidebar.
 */
export function workspacePages(app: GuardedDashboard) {
  return (
    app
      /** GET /dashboard/workspaces: every workspace of the instance, never what is in them. */
      .get(
        "/workspaces",
        async ({ query, auth, set }) => {
          setNoStore(set);
          return (
            <WorkspacesPage
              workspaces={await workspaceAdminService.listWorkspaces(auth.user.id)}
              currentId={auth.workspaceId}
              flash={toFlash(query.flash, query.flashN)}
            />
          );
        },
        { beforeHandle: instanceGuard, query: t.Object(FLASH_QUERY) },
      )

      /** POST /dashboard/workspaces: creates one, owned by the instance owner. */
      .post(
        "/workspaces",
        async ({ body, set, auth, request, server }) =>
          answerWorkspaceAction(
            set,
            await workspaceAdminService.createWorkspace(
              workspaceAdmin(auth, request, server),
              body.name,
            ),
            "workspace_created",
          ),
        { beforeHandle: instanceGuard, body: NAME_BODY },
      )

      /** POST /dashboard/workspaces/:id/rename */
      .post(
        "/workspaces/:id/rename",
        async ({ params, body, set, auth, request, server }) =>
          answerWorkspaceAction(
            set,
            await workspaceAdminService.renameWorkspace(
              workspaceAdmin(auth, request, server),
              params.id,
              body.name,
            ),
            "workspace_renamed",
          ),
        {
          beforeHandle: instanceGuard,
          params: WORKSPACE_PARAMS,
          body: NAME_BODY,
        },
      )

      /** POST /dashboard/workspaces/:id/suspend: refuses its sends, keeps its data (#558). */
      .post(
        "/workspaces/:id/suspend",
        async ({ params, set, auth, request, server }) =>
          answerWorkspaceAction(
            set,
            await workspaceAdminService.setWorkspaceSuspended(
              workspaceAdmin(auth, request, server),
              params.id,
              true,
            ),
            "workspace_suspended",
          ),
        { beforeHandle: instanceGuard, params: WORKSPACE_PARAMS },
      )

      /** POST /dashboard/workspaces/:id/reactivate (#558) */
      .post(
        "/workspaces/:id/reactivate",
        async ({ params, set, auth, request, server }) =>
          answerWorkspaceAction(
            set,
            await workspaceAdminService.setWorkspaceSuspended(
              workspaceAdmin(auth, request, server),
              params.id,
              false,
            ),
            "workspace_reactivated",
          ),
        { beforeHandle: instanceGuard, params: WORKSPACE_PARAMS },
      )

      /** POST /dashboard/workspaces/:id/limits: sets all of them, empty for no limit (#559). */
      .post(
        "/workspaces/:id/limits",
        async ({ params, body, set, auth, request, server }) =>
          answerWorkspaceAction(
            set,
            await workspaceAdminService.setWorkspaceLimits(
              workspaceAdmin(auth, request, server),
              params.id,
              body,
            ),
            "workspace_limits_saved",
          ),
        { beforeHandle: instanceGuard, params: WORKSPACE_PARAMS, body: LIMITS_BODY },
      )

      /**
       * POST /dashboard/workspaces/switch
       * Changes the workspace this session works in. Always lands on the home
       * page: the page it came from may show something the other workspace
       * does not have.
       */
      .post(
        "/workspaces/switch",
        async ({ body, set, auth, request, server }) => {
          const result = await switchWorkspace(
            {
              sessionId: auth.session.id,
              workspaceId: auth.workspaceId,
              ...workspaceAdmin(auth, request, server),
            },
            body.workspaceId,
          );
          return redirect(
            set,
            result === "not_found"
              ? flashUrl("/dashboard", "workspace_not_found")
              : "/dashboard",
          );
        },
        {
          beforeHandle: memberGuard,
          body: t.Object({ workspaceId: t.String({ maxLength: 64 }) }),
        },
      )
  );
}
