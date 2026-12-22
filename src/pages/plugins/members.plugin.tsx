import { t, type Context } from "elysia";
import type {
  MemberActionResult,
  MemberRefusal,
} from "../../modules/workspaces/types/member.types.ts";
import * as memberAdminService from "../../modules/workspaces/services/member-admin.service.ts";
import { DEFAULT_WORKSPACE_ID } from "../../modules/workspaces/types/workspace.types.ts";
import type { DashboardAuth } from "../../modules/users/types/user.types.ts";
import { adminGuard, memberGuard } from "../guards.tsx";
import { dashboardClient } from "../lib/audit.ts";
import { FLASH_QUERY, flashMessage, flashUrl, toFlash } from "../lib/flash.ts";
import type { FlashCode } from "../lib/flash-codes.ts";
import { ownershipLimiter } from "../lib/password-limiter.ts";
import { redirect, setNoStore } from "../lib/responses.ts";
import type { GuardedDashboard } from "../lib/session-guard.ts";
import { ForbiddenPage } from "../routes/forbidden.tsx";
import { MembersPage } from "../routes/members.tsx";

/** Flash code of each refused membership action (#533, #421). */
export const MEMBER_REFUSAL_FLASH: Record<MemberRefusal, FlashCode> = {
  actor_inactive: "member_actor_inactive",
  not_found: "member_not_found",
  self: "member_self",
  role_not_allowed: "member_role_not_allowed",
  invalid_role: "member_invalid_role",
  unchanged: "member_unchanged",
  instance_owner: "member_instance_owner",
  last_owner: "member_last_owner",
  has_active_owner: "member_has_active_owner",
  account_disabled: "member_account_disabled",
  sso_link_without_second_factor: "member_sso_link_without_second_factor",
  wrong_password: "member_wrong_password",
  rate_limited: "member_rate_limited",
};

/** Refusals answered with the 403 page: no button on the page leads to them. */
const MEMBER_REFUSAL_FORBIDDEN: ReadonlySet<MemberRefusal> = new Set<MemberRefusal>([
  "actor_inactive",
  "self",
  "role_not_allowed",
  "invalid_role",
]);

/** The signed-in account acting in its current workspace. */
function memberActor(
  auth: DashboardAuth,
  request: Request,
  server: Context["server"],
): memberAdminService.MemberActor {
  return {
    workspaceId: auth.workspaceId,
    userId: auth.user.id,
    client: dashboardClient(request, server),
  };
}

/** A success flash, the 403 page for a crafted request, or an error flash. */
function answerMemberAction(
  set: Context["set"],
  result: MemberActionResult,
  success: FlashCode,
): string | Promise<string> {
  if (result.ok) return redirect(set, flashUrl("/dashboard/members", success));
  const code = MEMBER_REFUSAL_FLASH[result.reason];
  if (MEMBER_REFUSAL_FORBIDDEN.has(result.reason)) {
    set.status = 403;
    return <ForbiddenPage message={flashMessage(code)} />;
  }
  return redirect(set, flashUrl("/dashboard/members", code));
}

/** A member's id in the path. */
const MEMBER_PARAMS = t.Object({ id: t.String({ maxLength: 64 }) });

/**
 * The Members page of the current workspace (#533): list, change a role,
 * make another owner, remove, leave. Every action names its workspace from
 * the session, never from the request, so a member of another workspace is
 * answered like an account that does not exist.
 */
export function memberPages(app: GuardedDashboard) {
  return (
    app
      /** GET /dashboard/members: the members of the current workspace (admins and owners). */
      .get(
        "/members",
        async ({ query, auth, set }) => {
          setNoStore(set);
          return (
            <MembersPage
              members={await memberAdminService.listMembers(auth.workspaceId)}
              workspaceId={auth.workspaceId}
              viewer={{
                id: auth.user.id,
                role: auth.user.role,
                isInstanceOwner: auth.user.isInstanceOwner,
                disabled: false,
              }}
              canInvite={auth.workspaceId === DEFAULT_WORKSPACE_ID}
              flash={toFlash(query.flash, query.flashN)}
            />
          );
        },
        { beforeHandle: adminGuard, query: t.Object(FLASH_QUERY) },
      )

      /** POST /dashboard/members/:id/role: to admin or member (owners only, checked in the service). */
      .post(
        "/members/:id/role",
        async ({ params, body, set, auth, request, server }) => {
          const result = await memberAdminService.changeMemberRole(
            memberActor(auth, request, server),
            params.id,
            body.role,
          );
          /** A success means the role was `admin` or `member` (else `invalid_role`). */
          return answerMemberAction(
            set,
            result,
            body.role === "admin" ? "member_role_admin" : "member_role_member",
          );
        },
        {
          beforeHandle: adminGuard,
          params: MEMBER_PARAMS,
          body: t.Object({ role: t.String({ maxLength: 20 }) }),
        },
      )

      /**
       * POST /dashboard/members/:id/owner
       * Makes a member another owner (owners only, checked in the service),
       * confirmed with the acting owner's password, throttled like a login.
       */
      .post(
        "/members/:id/owner",
        async ({ params, body, set, auth, request, server }) => {
          const actor = memberActor(auth, request, server);
          const result = await memberAdminService.makeOwner(
            actor,
            params.id,
            body.password,
            ownershipLimiter(auth.user.id, actor.client?.ip ?? "unknown"),
          );
          return answerMemberAction(set, result, "member_role_owner");
        },
        {
          beforeHandle: adminGuard,
          params: MEMBER_PARAMS,
          body: t.Object({ password: t.String({ maxLength: 1024 }) }),
        },
      )

      /** POST /dashboard/members/:id/remove: ends that membership only. */
      .post(
        "/members/:id/remove",
        async ({ params, set, auth, request, server }) =>
          answerMemberAction(
            set,
            await memberAdminService.removeMember(
              memberActor(auth, request, server),
              params.id,
            ),
            "member_removed",
          ),
        { beforeHandle: adminGuard, params: MEMBER_PARAMS },
      )

      /**
       * POST /dashboard/members/leave
       * Ends the signed-in account's own membership (any role). The home page
       * then shows another of its workspaces, or says it belongs to none.
       */
      .post(
        "/members/leave",
        async ({ set, auth, request, server }) => {
          const result = await memberAdminService.leaveWorkspace(
            memberActor(auth, request, server),
          );
          if (result.ok) return redirect(set, "/dashboard");
          return answerMemberAction(set, result, "member_removed");
        },
        { beforeHandle: memberGuard },
      )
  );
}
