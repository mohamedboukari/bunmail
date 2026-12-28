import { Elysia } from "elysia";
import { html } from "@elysiajs/html";
import { assetResponse } from "./static-assets.tsx";
import { withSessionGuard } from "./lib/session-guard.ts";
import { authPages } from "./plugins/auth.plugin.tsx";
import { homePages } from "./plugins/home.plugin.tsx";
import { accountPages } from "./plugins/account.plugin.tsx";
import { inviteJoinPages } from "./plugins/invite-join.plugin.tsx";
import { passkeyAccountPages, passkeyLoginPages } from "./plugins/passkeys.plugin.tsx";
import { ssoAccountPages } from "./plugins/sso.plugin.tsx";
import { ssoLoginPages } from "./plugins/sso-login.plugin.tsx";
import { emailPages } from "./plugins/emails.plugin.tsx";
import { apiKeyPages } from "./plugins/api-keys.plugin.tsx";
import { invitationPages } from "./plugins/invitations.plugin.tsx";
import { mailboxPages } from "./plugins/mailboxes.plugin.tsx";
import { memberPages } from "./plugins/members.plugin.tsx";
import { userPages } from "./plugins/users.plugin.tsx";
import { workspacePages } from "./plugins/workspaces.plugin.tsx";
import { auditLogPages } from "./plugins/audit-log.plugin.tsx";
import { domainPages } from "./plugins/domains.plugin.tsx";
import { templatePages } from "./plugins/templates.plugin.tsx";
import { webhookPages } from "./plugins/webhooks.plugin.tsx";
import { inboundPages } from "./plugins/inbound.plugin.tsx";
import { dmarcPages } from "./plugins/dmarc.plugin.tsx";
import { suppressionPages } from "./plugins/suppressions.plugin.tsx";
import { exportPages } from "./plugins/exports.plugin.tsx";

/** A `/dashboard` instance that renders JSX (`@elysiajs/html`), hidden from the API reference. */
const dashboard = () =>
  new Elysia({ prefix: "/dashboard", normalize: true, detail: { hide: true } }).use(
    html(),
  );

/* ─── Public Routes (no session required) ─── */

const publicPages = dashboard()
  /**
   * GET /dashboard/assets/dashboard.css, GET /dashboard/assets/dashboard.js,
   * GET /dashboard/assets/html-editor.js
   * The stylesheet and script every page loads (#255, part 2) and the
   * visual editor of the send and template pages (#540), public so
   * the login and setup pages can use them. Cached for a year: the pages
   * link them with a content-hash `?v=` (see `static-assets.tsx`).
   */
  .get("/assets/dashboard.css", () => assetResponse("dashboard.css"))
  .get("/assets/dashboard.js", () => assetResponse("dashboard.js"))
  .get("/assets/html-editor.js", () => assetResponse("html-editor.js"))

  /** Login, logout, owner setup, invitation accept, password reset. */
  .use(authPages)

  /** Accepting an invitation with an existing account (#533). */
  .use(inviteJoinPages)

  /** Passwordless passkey sign-in and the passkey second step (#223). */
  .use(passkeyLoginPages)

  /** The SSO sign-in start and the callback the provider sends the browser back to (#224). */
  .use(ssoLoginPages);

/* ─── Protected Routes (each with its own role guard) ─── */

const protectedPages = dashboard()
  /** Before every route: each needs a live session (#216). */
  .use(withSessionGuard)
  .use(homePages)
  .use(accountPages)
  .use(passkeyAccountPages)
  .use(ssoAccountPages)
  .use(emailPages)
  .use(apiKeyPages)
  .use(invitationPages)
  .use(memberPages)
  .use(userPages)
  .use(workspacePages)
  .use(auditLogPages)
  .use(domainPages)
  .use(templatePages)
  .use(webhookPages)
  .use(inboundPages)
  .use(mailboxPages)
  .use(dmarcPages)
  .use(suppressionPages)
  .use(exportPages);

/* ─── Dashboard Plugin ─── */

/**
 * Pages plugin: server-rendered dashboard under /dashboard.
 *
 * Routes:
 * - GET  /dashboard/login           → login form (email + password)
 * - POST /dashboard/login           → check email + password, open a session, set cookie
 *                                    (`pending`, then the second step, for a 2FA account, #220)
 * - GET  /dashboard/login/two-factor → second step form (public, needs a pending session, #220)
 * - POST /dashboard/login/two-factor → check the TOTP or recovery code, mfa session (public, #220)
 * - POST /dashboard/login/passkey/options → passwordless passkey options, bm_wa cookie (public, #223)
 * - POST /dashboard/login/passkey   → verify the passkey, open an mfa session (public, #223)
 * - POST /dashboard/login/two-factor/passkey/options → second-step passkey options (public, pending session, #223)
 * - POST /dashboard/login/two-factor/passkey → second step with a passkey, mfa session (public, #223)
 * - POST /dashboard/login/sso/:provider → start an SSO sign-in: bm_sso cookie, to the provider (public, #224)
 * - GET  /dashboard/login/sso/:provider/callback → the SSO provider's answer: signs in (`pending` with a second
 *                                    factor, then the second step) or finishes a link (public, bm_sso cookie, #224)
 * - POST /dashboard/logout          → revoke the session, clear cookie, redirect
 * - GET  /dashboard/setup?token=    → owner setup form (public, #215)
 * - POST /dashboard/setup           → set the owner password, sign in (public, #215)
 * - GET  /dashboard/invite?token=   → invitation accept form (public, #217)
 * - POST /dashboard/invite          → create the invited account, sign in (public, #217)
 * - POST /dashboard/invite/sign-in → keep the invitation and sign in with an existing account (public, #533)
 * - GET  /dashboard/invite/accept  → confirm joining the workspace (public, needs a session, #533)
 * - POST /dashboard/invite/accept  → join it with the signed-in account (public, needs a session, #533)
 * - GET  /dashboard/reset?token=    → password reset form (public, #277)
 * - POST /dashboard/reset           → set the new password, sign out everywhere, sign in (public, #277)
 * - GET  /dashboard/assets/dashboard.css → the self-hosted stylesheet (public, #255)
 * - GET  /dashboard/assets/dashboard.js  → the dashboard script (public, #255)
 * - GET  /dashboard/assets/html-editor.js → the visual editor script (public, #540)
 * - GET  /dashboard                 → home (stats overview)
 * - GET  /dashboard/account/password → change password form (any role, #279)
 * - POST /dashboard/account/password → change own password, sign out everywhere else (any role, #279)
 * - GET  /dashboard/account/sessions → own live sessions, this device marked (any role, #281)
 * - POST /dashboard/account/sessions/:id/revoke → sign out one own session (any role, #281)
 * - POST /dashboard/account/sessions/revoke-others → sign out every other own session (any role, #281)
 * - GET  /dashboard/account/two-factor → 2FA status, enrolment QR code, recovery codes once (any role, #220)
 * - POST /dashboard/account/two-factor/start → new pending TOTP secret on this session (any role, #220)
 * - POST /dashboard/account/two-factor/confirm → first code: 2FA on, recovery codes, other sessions out (any role, #220)
 * - POST /dashboard/account/two-factor/recovery-codes → ten new recovery codes, app code needed (any role, #220)
 * - POST /dashboard/account/two-factor/disable → 2FA off, password and code needed (any role, #220)
 * - GET  /dashboard/account/passkeys → own passkeys, add / rename / remove forms (any role, #223)
 * - POST /dashboard/account/passkeys/options → password, then creation options (any role, #223)
 * - POST /dashboard/account/passkeys → verify and store the new passkey (any role, #223)
 * - POST /dashboard/account/passkeys/:id/rename → rename an own passkey (any role, #223)
 * - POST /dashboard/account/passkeys/:id/delete → remove an own passkey, password needed (any role, #223)
 * - GET  /dashboard/account/sso      → own SSO links, link / unlink forms (any role, #224)
 * - POST /dashboard/account/sso/:id/link → password, then to the provider `:id` to link (any role, #224)
 * - POST /dashboard/account/sso/:id/unlink → remove an own SSO link, password needed (any role, #224)
 * - GET  /dashboard/send            → send form (members: own keys only, #219)
 * - GET  /dashboard/emails          → email list with filters
 * - GET  /dashboard/emails/:id      → email detail
 * - GET  /dashboard/api-keys        → API keys list + create form (members: their own keys, #219)
 * - POST /dashboard/api-keys        → create API key (members: restricted only, #219)
 * - POST /dashboard/api-keys/:id/admin → promote/demote a key (admin)
 * - POST /dashboard/api-keys/:id/senders → set allowed senders (members: own keys, #219)
 * - POST /dashboard/api-keys/:id/revoke → revoke API key (members: own keys, #219)
 * - GET  /dashboard/invitations     → the current workspace's pending invitations + invite form (admin, #217, #533)
 * - POST /dashboard/invitations     → invite an address (admin, #217)
 * - POST /dashboard/invitations/:id/revoke → revoke an invitation (admin, #217)
 * - POST /dashboard/invitations/:id/resend → new link, sent again (admin, #217)
 * - GET  /dashboard/members         → the current workspace's members + allowed actions (admin, #533)
 * - POST /dashboard/members/:id/role → to admin or member (owner, checked in the service)
 * - POST /dashboard/members/:id/owner → another owner, password needed (owner, checked in the service)
 * - POST /dashboard/members/:id/remove → end that membership, disable its keys here (admin)
 * - POST /dashboard/members/leave   → end one's own membership (any role)
 * - GET  /dashboard/users           → every account + allowed actions (instance owner, #218, #533)
 * - POST /dashboard/users/:id/deactivate → disable + sign out (instance owner)
 * - POST /dashboard/users/:id/reactivate → enable again (instance owner)
 * - POST /dashboard/users/:id/remove → delete, confirmed by email (instance owner)
 * - POST /dashboard/users/:id/transfer → hand the instance over, password needed (instance owner)
 * - POST /dashboard/users/:id/reset-password → one-time reset link, revealed once (instance owner, #277)
 * - GET  /dashboard/workspaces      → every workspace, create and rename forms (instance owner, #534)
 * - POST /dashboard/workspaces      → create one, owned by the instance owner (instance owner)
 * - POST /dashboard/workspaces/:id/rename → rename one (instance owner)
 * - POST /dashboard/workspaces/switch → the workspace this session works in (any role, own workspaces only)
 * - POST /dashboard/workspaces/:id/owner → name the owner of a workspace without an active one (instance owner)
 * - GET  /dashboard/audit-log       → security-relevant actions, filterable, read-only (admin, #221)
 * - GET  /dashboard/domains         → domains list + add form
 * - POST /dashboard/domains         → add domain (form action)
 * - POST /dashboard/domains/:id/delete → delete domain (form action)
 * - GET  /dashboard/domains/:id     → domain detail
 * - POST /dashboard/domains/:id/dkim/rotate          → start a DKIM key rotation (admin, #250)
 * - POST /dashboard/domains/:id/dkim/rotate/complete → switch to the pending key once published (admin, #250)
 * - POST /dashboard/domains/:id/dkim/rotate/cancel   → drop the pending key (admin, #250)
 * - POST /dashboard/domains/:id/mta-sts              → set the MTA-STS mode (admin, #472)
 * - GET  /dashboard/mailboxes       → the mailbox server's users + add form (admin, #574; the
 *                                    whole group is a 404 outside its workspace or without a server)
 * - POST /dashboard/mailboxes       → add one on a domain of the workspace (admin)
 * - GET  /dashboard/mailboxes/:id   → one mailbox: devices, disable, enable, delete (admin)
 * - POST /dashboard/mailboxes/:id/disable → no login, no sending; mail is kept (admin)
 * - POST /dashboard/mailboxes/:id/enable  → may log in again (admin)
 * - POST /dashboard/mailboxes/:id/delete  → delete it and its mail, confirmed by address (admin)
 * - POST /dashboard/mailboxes/:id/devices/:deviceId/revoke → cut off one device (admin)
 * - GET  /dashboard/<table>/export.csv → the table as a streamed CSV download, with the page's
 *                                    filters: emails, emails/trash, emails/tombstones, inbound,
 *                                    inbound/trash, suppressions, audit-log, dmarc-reports,
 *                                    webhooks/:id/deliveries, api-keys, domains, templates,
 *                                    webhooks, members, invitations (admin), users (instance
 *                                    owner), rate limited, audited (#430)
 *
 * Auth (#216): account login with email and password against
 * `user_credentials`, then a server-side session in the `sessions` table
 * whose opaque token rides in the `bm_session` cookie and rotates every
 * minute. An account with a second factor (#220: TOTP; #223: a passkey)
 * gets a `pending` session that only the second step opens; a passkey
 * also signs in on its own (passwordless, #223); a linked SSO identity is
 * a first factor like the password (#224); `REQUIRE_2FA` holds accounts that must
 * enrol on their Two-factor page. The owner setup, invitation accept and password reset routes
 * are authorized by their one-time token.
 *
 * Roles (#222): the session guard puts the signed-in account on `auth`,
 * and every protected route carries a role check from `guards.tsx` as its
 * own `beforeHandle`: `memberGuard` (any signed-in account), `adminGuard`,
 * `instanceGuard` or `ownerGuard`. A new route needs one of them and an entry in the
 * route table of `dashboard-route-access.integration.test.ts`.
 *
 * Layout (#291): the routes live in one functional plugin per area under
 * `plugins/`, shared helpers under `lib/`. A functional plugin
 * (`(app) => app.get(...)`) is called with the instance itself, so its
 * routes are registered on it exactly as if they were written inline.
 * There are two instances: `publicPages`, and `protectedPages`, which
 * starts with the session guard (`lib/session-guard.ts`, a local
 * `derive`), so every protected area runs behind it. They must stay two
 * (#553): once a plugin has added a `derive` (`html()` does), Elysia
 * 1.4.31 also gives a later local `derive` to the routes registered before
 * it on the same instance, and the login page would redirect to itself.
 * A separate `new Elysia()` per area would also inherit the guard at runtime, but its
 * handlers would not see the type of `auth`; the protected areas take
 * `GuardedDashboard`, the type the guard returns, so they do, with no
 * cast. That type does not prove a plugin is mounted after the guard: the
 * order in `protectedPages` does, and `dashboard-route-access.integration.test.ts`
 * checks every route for the session guard and its role guard. The
 * larger areas (`auth`, `account`, `passkeys`) are composed the same way
 * from one group per concern (#387), called in order on the instance
 * they are given.
 */
export const pagesPlugin = new Elysia().use(publicPages).use(protectedPages);
