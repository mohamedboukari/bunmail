import { t, type Context } from "elysia";
import { logger } from "../../utils/logger.ts";
import { setLogContextUser } from "../../utils/log-context.ts";
import { redactEmail } from "../../utils/redact.ts";
import {
  InviteConfirmPage,
  InviteInvalidPage,
  InviteWorkspaceFullPage,
  InviteWrongAccountPage,
} from "../routes/invite.tsx";
import { readInviteCookie, readSessionCookie } from "../session.ts";
import * as sessionService from "../../modules/users/services/session.service.ts";
import * as inviteService from "../../modules/users/services/invite.service.ts";
import { isWellFormedToken } from "../../modules/users/services/token.service.ts";
import type {
  ActiveSession,
  InviteTarget,
} from "../../modules/users/types/user.types.ts";
import {
  SESSION_STORE_DOWN,
  clearInvite,
  issueInviteCookie,
} from "../lib/session-helpers.ts";
import { redirect } from "../lib/responses.ts";
import { errorMessage } from "../lib/error-message.ts";
import { isSameOrigin } from "../lib/same-origin.ts";
import { INVITE_CONFIRM_PAGE, requestIp, setAuthPageHeaders } from "../lib/sign-in.tsx";
import type { PublicDashboard } from "../lib/session-guard.ts";

/** The invitation of a presented token, or `null` for every unusable one. */
async function invitationOf(token: string | undefined): Promise<InviteTarget | null> {
  return token !== undefined && isWellFormedToken(token)
    ? inviteService.findLiveInvitation(token)
    : null;
}

/**
 * The signed-in session of a request, or `null`. The session guard's
 * lookup, so a pending second factor or a disabled account is no session;
 * a token rotated away from is none either, and signing in again deals
 * with it (`replacePresentedSession`).
 */
async function signedIn(request: Request): Promise<ActiveSession | null> {
  const token = readSessionCookie(request.headers.get("cookie"));
  if (!token || !isWellFormedToken(token)) return null;
  const session = await sessionService.findActiveSession(token);
  if (!session || (session.matched === "previous" && session.graceOver)) return null;
  return session;
}

/** True for a same-origin POST; else logs it and sets the 403. */
function sameOriginPost(
  request: Request,
  set: Context["set"],
  ip: string,
  route: string,
): boolean {
  if (isSameOrigin(request)) return true;
  logger.warn("Invitation POST rejected: cross-origin (possible CSRF)", {
    route,
    ip,
    origin: request.headers.get("origin") ?? request.headers.get("referer") ?? null,
  });
  set.status = 403;
  return false;
}

const CROSS_ORIGIN = "Forbidden: cross-origin request rejected";

/**
 * Accepting an invitation with an existing account (#533). Public routes,
 * before the session guard: an account that belongs to no workspace yet
 * must reach them, and the guard answers it 403. They look the session up
 * themselves and open nothing but the invitation.
 *
 * `REQUIRE_2FA` does not hold a join back: it gives a membership, no page,
 * and the guard asks for the second factor on the next request.
 */
export function inviteJoinPages(app: PublicDashboard) {
  return (
    app
      /**
       * POST /dashboard/invite/sign-in
       * "I already have an account": keeps the token in a short-lived cookie
       * and goes to the confirmation, which asks for a sign-in first when
       * there is none. Says nothing about whether the address has an account.
       */
      .post(
        "/invite/sign-in",
        async ({ body, set, request, server }) => {
          setAuthPageHeaders(set);
          const ip = requestIp(request, server?.requestIP(request)?.address);
          if (!sameOriginPost(request, set, ip, "sign-in")) return CROSS_ORIGIN;

          if (!(await invitationOf(body.token))) {
            set.status = 400;
            return <InviteInvalidPage />;
          }
          issueInviteCookie(set, body.token);
          return redirect(set, INVITE_CONFIRM_PAGE);
        },
        { body: t.Object({ token: t.String({ maxLength: 128 }) }) },
      )

      /**
       * GET /dashboard/invite/accept
       * The confirmation: read-only, so a page that makes the browser load it
       * joins nothing. No session: to the login page, with the cookie kept.
       */
      .get("/invite/accept", async ({ set, request }) => {
        setAuthPageHeaders(set);
        const token = readInviteCookie(request.headers.get("cookie"));
        const target = await invitationOf(token);
        if (!target || token === undefined) {
          clearInvite(set);
          set.status = 400;
          return <InviteInvalidPage />;
        }

        let session: ActiveSession | null;
        try {
          session = await signedIn(request);
        } catch (error: unknown) {
          logger.error("Invitation page: session lookup failed", {
            invitationId: target.invitationId,
            error: errorMessage(error),
          });
          set.status = 503;
          return SESSION_STORE_DOWN;
        }
        if (!session) return redirect(set, "/dashboard/login");
        if (session.email !== target.email) {
          return (
            <InviteWrongAccountPage invitedEmail={target.email} email={session.email} />
          );
        }
        return (
          <InviteConfirmPage
            token={token}
            workspaceName={target.workspaceName}
            email={target.email}
            role={target.role}
          />
        );
      })

      /**
       * POST /dashboard/invite/accept
       * Joins the workspace (`joinWorkspace`) and opens the dashboard in it.
       * Same-origin first, then a live session, then the token of the form:
       * the account must hold the invited address.
       */
      .post(
        "/invite/accept",
        async ({ body, set, request, server }) => {
          setAuthPageHeaders(set);
          const ip = requestIp(request, server?.requestIP(request)?.address);
          if (!sameOriginPost(request, set, ip, "accept")) return CROSS_ORIGIN;

          let session: ActiveSession | null;
          try {
            session = await signedIn(request);
          } catch (error: unknown) {
            logger.error("Invitation accept: session lookup failed", {
              ip,
              error: errorMessage(error),
            });
            set.status = 503;
            return SESSION_STORE_DOWN;
          }
          if (!session) return redirect(set, "/dashboard/login");
          setLogContextUser(session.userId);

          const target = await invitationOf(body.token);
          if (!target) {
            clearInvite(set);
            set.status = 400;
            return <InviteInvalidPage />;
          }

          const result = await inviteService.joinWorkspace(
            body.token,
            { userId: session.userId, sessionId: session.sessionId },
            { ip, userAgent: request.headers.get("user-agent") },
          );
          if (!result.ok && result.reason === "wrong_account") {
            logger.warn("Invitation not accepted: it is for another account", {
              invitationId: target.invitationId,
              userId: session.userId,
              ip,
            });
            set.status = 403;
            return (
              <InviteWrongAccountPage invitedEmail={target.email} email={session.email} />
            );
          }
          clearInvite(set);
          if (!result.ok && result.reason === "invalid") {
            set.status = 400;
            return <InviteInvalidPage />;
          }
          /** The service logged it (#559). */
          if (!result.ok && result.reason === "workspace_full") {
            set.status = 409;
            return <InviteWorkspaceFullPage />;
          }

          logger.warn(
            result.ok
              ? "Invitation accepted by an existing account"
              : "Invitation spent: the account was a member already, role unchanged",
            {
              invitationId: target.invitationId,
              userId: session.userId,
              email: redactEmail(target.email),
              ...(result.ok
                ? {
                    workspaceId: result.workspaceId,
                    invitedBy: result.invitedBy,
                    role: result.role,
                  }
                : {}),
              sessionId: session.sessionId,
              ip,
            },
          );
          return redirect(set, "/dashboard");
        },
        { body: t.Object({ token: t.String({ maxLength: 128 }) }) },
      )
  );
}
