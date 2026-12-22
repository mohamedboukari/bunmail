import { t, type Context } from "elysia";
import { config } from "../../config.ts";
import { logger } from "../../utils/logger.ts";
import { consumeRevealSecret, stashRevealSecret } from "../reveal-store.ts";
import type {
  AccountActionResult,
  AccountRefusal,
  DashboardAuth,
  IssuePasswordResetResult,
} from "../../modules/users/types/user.types.ts";
import { resolveClientIp } from "../../middleware/login-rate-limit.ts";
import { ownershipLimiter } from "../lib/password-limiter.ts";
import { UsersPage } from "../routes/users.tsx";
import { ForbiddenPage } from "../routes/forbidden.tsx";
import { instanceGuard } from "../guards.tsx";
import * as userAdminService from "../../modules/users/services/user-admin.service.ts";
import * as memberAdminService from "../../modules/workspaces/services/member-admin.service.ts";
import { MEMBER_REFUSAL_FLASH } from "./members.plugin.tsx";
import { redirect, setNoStore } from "../lib/responses.ts";
import { errorMessage } from "../lib/error-message.ts";
import { revealOwnerOf } from "../lib/reveal-owner.ts";
import type { GuardedDashboard } from "../lib/session-guard.ts";
import { dashboardClient } from "../lib/audit.ts";
import { FLASH_QUERY, flashMessage, flashUrl, toFlash } from "../lib/flash.ts";
import type { FlashCode } from "../lib/flash-codes.ts";

/* ─── Account management helpers (#218) ─── */

/**
 * Flash code for a refused account action (#421: the message is looked up
 * by code). The first group can only come from a crafted request (the
 * Users page never offers the button), so it is answered with the 403
 * page, showing the code's message; the rest are races or typos and go
 * back to the page as an error flash.
 */
const ACCOUNT_REFUSAL_FLASH: Record<AccountRefusal, FlashCode> = {
  actor_inactive: "account_actor_inactive",
  self: "account_self",
  role_not_allowed: "account_role_not_allowed",
  not_found: "account_not_found",
  unchanged: "account_unchanged",
  last_owner: "account_last_owner",
  confirm_mismatch: "account_confirm_mismatch",
  wrong_password: "account_wrong_password",
  not_eligible: "account_not_eligible",
  sso_link_without_second_factor: "account_sso_link_without_second_factor",
  rate_limited: "account_rate_limited",
  account_disabled: "account_disabled",
};

/** Refusals answered with the 403 page: no button on the page leads to them. */
const ACCOUNT_REFUSAL_FORBIDDEN: ReadonlySet<AccountRefusal> = new Set<AccountRefusal>([
  "actor_inactive",
  "self",
  "role_not_allowed",
]);

/** 302 back to the Users page with a flash code (never a link or token). */
function usersRedirect(set: Context["set"], code: FlashCode, reveal?: string): string {
  const location = flashUrl("/dashboard/users", code);
  return redirect(set, `${location}${reveal ? `&reveal=${reveal}` : ""}`);
}

/**
 * Answers an account action: a success flash, the 403 page for a
 * refusal only a crafted request can reach, or an error flash. The
 * service already logged the outcome.
 */
function answerAccountAction(
  set: Context["set"],
  result: AccountActionResult,
  success: FlashCode,
): string | Promise<string> {
  if (result.ok) return usersRedirect(set, success);
  if (ACCOUNT_REFUSAL_FORBIDDEN.has(result.reason)) {
    set.status = 403;
    return <ForbiddenPage message={flashMessage(ACCOUNT_REFUSAL_FLASH[result.reason])} />;
  }
  return usersRedirect(set, ACCOUNT_REFUSAL_FLASH[result.reason]);
}

/**
 * Answers an issued password reset link (#277): the link is stashed for a
 * one-time reveal bound to this user and session (#280) and only the
 * reveal token goes in the redirect, so the link never appears in a URL,
 * a flash message or a log. A refusal is answered like any account action.
 */
async function answerPasswordReset(
  set: Context["set"],
  auth: DashboardAuth,
  result: IssuePasswordResetResult,
): Promise<string> {
  /** `success` is unused on a refusal. */
  if (!result.ok) return answerAccountAction(set, result, "reset_link_created");
  const reveal = await stashRevealSecret(
    result.url,
    "password_reset_link",
    revealOwnerOf(auth),
  );
  return usersRedirect(
    set,
    result.usedFallback ? "reset_link_created_localhost" : "reset_link_created",
    reveal,
  );
}

/**
 * Account management pages (#291), for the instance owner only (#533): the
 * Users list and its status, removal, transfer and password reset actions,
 * and naming the owner of a workspace left without an active one.
 */
export function userPages(app: GuardedDashboard) {
  return (
    app
      /**
       * GET /dashboard/users
       * Every account with its workspaces and status (#218). Each row shows
       * only the actions the viewer may take, and every action route checks
       * the rules again in the service.
       */
      .get(
        "/users",
        async ({ query, auth, set }) => {
          setNoStore(set);
          const [accounts, ownerless] = await Promise.all([
            userAdminService.listAccounts(),
            memberAdminService.listOwnerlessWorkspaces(),
          ]);
          const flash = toFlash(query.flash, query.flashN);
          /** One-time reveal of a reset link (#277), bound to this user and session (#280). */
          const revealedResetLink = await consumeRevealSecret(
            query.reveal,
            "password_reset_link",
            revealOwnerOf(auth),
          );
          return (
            <UsersPage
              accounts={accounts}
              viewerId={auth.user.id}
              ownerless={ownerless}
              flash={flash}
              revealedResetLink={revealedResetLink}
            />
          );
        },
        {
          beforeHandle: instanceGuard,
          query: t.Object({
            ...FLASH_QUERY,
            reveal: t.Optional(t.String()),
          }),
        },
      )

      /**
       * POST /dashboard/users/:id/deactivate
       * Deactivates an account (#218): no login, every session revoked, its
       * open invitations revoked, its API keys disabled, in every workspace.
       */
      .post(
        "/users/:id/deactivate",
        async ({ params, set, auth, request, server }) => {
          const result = await userAdminService.deactivateAccount(
            auth.user.id,
            params.id,
            dashboardClient(request, server),
          );
          return answerAccountAction(set, result, "account_deactivated");
        },
        {
          beforeHandle: instanceGuard,
          params: t.Object({ id: t.String({ maxLength: 64 }) }),
        },
      )

      /**
       * POST /dashboard/users/:id/reactivate
       * Lets a deactivated account sign in again (#218). Same rules as
       * deactivation.
       */
      .post(
        "/users/:id/reactivate",
        async ({ params, set, auth, request, server }) => {
          const result = await userAdminService.reactivateAccount(
            auth.user.id,
            params.id,
            dashboardClient(request, server),
          );
          return answerAccountAction(set, result, "account_reactivated");
        },
        {
          beforeHandle: instanceGuard,
          params: t.Object({ id: t.String({ maxLength: 64 }) }),
        },
      )

      /**
       * POST /dashboard/users/:id/remove
       * Deletes an account for good (#218), confirmed by typing its email.
       * Refused while it is the only active owner of a workspace (#533).
       * Sessions and credentials go with it.
       */
      .post(
        "/users/:id/remove",
        async ({ params, body, set, auth, request, server }) => {
          const result = await userAdminService.removeAccount(
            auth.user.id,
            params.id,
            body.confirm,
            dashboardClient(request, server),
          );
          return answerAccountAction(set, result, "account_removed");
        },
        {
          beforeHandle: instanceGuard,
          params: t.Object({ id: t.String({ maxLength: 64 }) }),
          body: t.Object({ confirm: t.String({ maxLength: 320 }) }),
        },
      )

      /**
       * POST /dashboard/users/:id/transfer
       * Hands the instance to an active admin or owner of the default
       * workspace (#218), confirmed with the owner's current password. The password
       * check is throttled per actor and per client IP with the login limits
       * (`ownershipLimiter`). The owner becomes an admin there; both stay signed in.
       */
      .post(
        "/users/:id/transfer",
        async ({ params, body, set, auth, request, server }) => {
          const ip = resolveClientIp({
            socketIp: server?.requestIP(request)?.address,
            forwardedFor: request.headers.get("x-forwarded-for"),
            trustedProxyHops: config.dashboard.trustedProxyHops,
          });
          const result = await userAdminService.transferOwnership(
            auth.user.id,
            params.id,
            body.password,
            ownershipLimiter(auth.user.id, ip),
            { ip, userAgent: request.headers.get("user-agent") },
          );
          return answerAccountAction(set, result, "ownership_transferred");
        },
        {
          beforeHandle: instanceGuard,
          params: t.Object({ id: t.String({ maxLength: 64 }) }),
          body: t.Object({ password: t.String({ maxLength: 1024 }) }),
        },
      )

      /**
       * POST /dashboard/users/:id/reset-password
       * Issues a one-time password reset link for an account (#277): never the
       * actor's own (who uses `reset-owner`), never a deactivated one. Checked by the service against the live rows.
       * The link is revealed once to this user and session on the Users page;
       * it is never emailed, and never in a URL, a flash message or a log.
       */
      .post(
        "/users/:id/reset-password",
        async ({ params, set, auth, request, server }) => {
          try {
            const result = await userAdminService.issuePasswordReset(
              auth.user.id,
              params.id,
              dashboardClient(request, server),
            );
            return await answerPasswordReset(set, auth, result);
          } catch (error: unknown) {
            logger.error("Failed to issue a password reset link via dashboard", {
              targetUserId: params.id,
              error: errorMessage(error),
            });
            return usersRedirect(set, "reset_link_failed");
          }
        },
        {
          beforeHandle: instanceGuard,
          params: t.Object({ id: t.String({ maxLength: 64 }) }),
        },
      )

      /**
       * POST /dashboard/workspaces/:id/owner
       * Names an active account the owner of a workspace that has no active
       * one (#533), confirmed with the instance owner's password.
       */
      .post(
        "/workspaces/:id/owner",
        async ({ params, body, set, auth, request, server }) => {
          const client = dashboardClient(request, server);
          const result = await memberAdminService.nameWorkspaceOwner(
            { workspaceId: params.id, userId: auth.user.id, client },
            body.userId,
            body.password,
            ownershipLimiter(auth.user.id, client.ip ?? "unknown"),
          );
          return usersRedirect(
            set,
            result.ok ? "workspace_owner_named" : MEMBER_REFUSAL_FLASH[result.reason],
          );
        },
        {
          beforeHandle: instanceGuard,
          params: t.Object({ id: t.String({ maxLength: 36 }) }),
          body: t.Object({
            userId: t.String({ maxLength: 64 }),
            password: t.String({ maxLength: 1024 }),
          }),
        },
      )
  );
}
