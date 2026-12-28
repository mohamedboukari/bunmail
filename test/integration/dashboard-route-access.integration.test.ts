/**
 * Deny-by-default route table for the dashboard (#222), through the real
 * `pagesPlugin` over HTTP against real Postgres.
 *
 * Reads every route from the plugin itself and requires an entry in
 * `ROUTES` for each, with its access level: a new route without one
 * fails, and so does an entry for a route that no longer exists. Then:
 *
 * - statically: a public route never runs the session guard; every other
 *   route runs it and carries exactly the role guard its level names
 *   (`memberGuard`, `adminGuard`, `instanceGuard`, `ownerGuard`), so a
 *   forgotten wrapper fails even where the behaviour would not show it;
 * - over HTTP, for every protected route: no cookie → 302 to the login
 *   page; a member, an admin and the owner → 403 when their role is too
 *   low, and neither 403 nor a bounce to the login page when it is not.
 *
 * The session guard runs before validation (#553), the role guards after
 * it, so write routes get a minimal valid body: otherwise a signed-in
 * request would stop at 422 and never reach its role guard. Path params are dummy ids, so most actions answer
 * "not found" and change nothing.
 *
 * The same table then runs with accounts that hold a different role in each
 * of two workspaces (#532): a role counts only where it is held.
 *
 * Also covers `requireAssurance` on a test-only route (no production
 * route uses it: 2FA, #220, is enforced by the `REQUIRE_2FA` policy in
 * the guard), that `auth` costs one lookup, and over the same table that
 * a `pending` session (#220) opens no protected route and that
 * `REQUIRE_2FA` holds an account without a second factor on its
 * Two-factor page.
 */
import { describe, test, expect, beforeAll, spyOn } from "bun:test";
import { sql } from "drizzle-orm";
import { Elysia } from "elysia";
import { html } from "@elysiajs/html";
import { seed, truncateAll } from "./_helpers.ts";
import { pagesPlugin } from "../../src/pages/pages.plugin.tsx";
import { apiPlugins } from "../../src/modules/api-plugins.ts";
import { landingPlugin } from "../../src/pages/landing.plugin.tsx";
import { faviconPlugin } from "../../src/pages/favicon.ts";
import { withRequestContext } from "../../src/middleware/request-context.ts";
import { getLogContext } from "../../src/utils/log-context.ts";
import {
  instanceGuard,
  adminGuard,
  memberGuard,
  ownerGuard,
  requireAssurance,
  toDashboardAuth,
} from "../../src/pages/guards.tsx";
import { readSessionCookie } from "../../src/pages/session.ts";
import * as sessionService from "../../src/modules/users/services/session.service.ts";
import type { UserRole } from "../../src/modules/users/types/user.types.ts";
import { logger } from "../../src/utils/logger.ts";
import { config } from "../../src/config.ts";
import {
  TWO_FACTOR_PAGE,
  isTwoFactorEnrolmentPath,
} from "../../src/modules/users/services/two-factor-policy.service.ts";

const app = new Elysia().use(pagesPlugin);

/**
 * `instance`: the instance owner, whatever its role in the workspace (#533).
 */
type Access = "public" | "instance" | UserRole;

interface RouteSpec {
  /** `public`: no session. Otherwise the lowest role that may open it. */
  access: Access;
  /**
   * Minimal valid form body for write routes. A function gets the caller
   * (`anonymous` or the role) for values that must be unique per request.
   */
  body?: Record<string, string> | ((caller: string) => Record<string, string>);
}

const DUMMY_ID = "x_route_access";
/** Ends the caller's membership (#533): the tests give it back afterwards. */
const LEAVE_PATH = "/dashboard/members/leave";
const HOOK_URL = "https://93.184.216.34/hook";

/** Every dashboard route, keyed by `METHOD path` exactly as the plugin reports it. */
const ROUTES: Record<string, RouteSpec> = {
  "GET /dashboard/login": { access: "public" },
  "POST /dashboard/login": { access: "public" },
  "POST /dashboard/logout": { access: "public" },
  "GET /dashboard/setup": { access: "public" },
  "POST /dashboard/setup": { access: "public" },
  "GET /dashboard/invite": { access: "public" },
  "POST /dashboard/invite": { access: "public" },
  /** They look the session up themselves (workspace-invitations integration test). */
  "POST /dashboard/invite/sign-in": { access: "public" },
  "GET /dashboard/invite/accept": { access: "public" },
  "POST /dashboard/invite/accept": { access: "public" },
  "GET /dashboard/reset": { access: "public" },
  "POST /dashboard/reset": { access: "public" },
  /** The second login step (#220): authorized by a `pending` session, checked in the handler. */
  "GET /dashboard/login/two-factor": { access: "public" },
  "POST /dashboard/login/two-factor": { access: "public" },
  /** Passkeys (#223): the passwordless sign-in (bound to the `bm_wa` cookie) and the passkey second step (a `pending` session). */
  "POST /dashboard/login/passkey/options": { access: "public" },
  "POST /dashboard/login/passkey": { access: "public" },
  "POST /dashboard/login/two-factor/passkey/options": { access: "public" },
  "POST /dashboard/login/two-factor/passkey": { access: "public" },
  /** Starts an SSO sign-in (#224): same-origin and the per-IP limiter, checked in the handler. */
  "POST /dashboard/login/sso/:provider": { access: "public" },
  /** The SSO callback (#224): authorized by the `bm_sso` flow cookie, and for a link by the live session, checked in the handler. */
  "GET /dashboard/login/sso/:provider/callback": { access: "public" },
  /** The self-hosted stylesheet and script every page loads, login included (#255). */
  "GET /dashboard/assets/dashboard.css": { access: "public" },
  "GET /dashboard/assets/dashboard.js": { access: "public" },
  "GET /dashboard/assets/html-editor.js": { access: "public" },

  "GET /dashboard/": { access: "member" },
  /** Every role changes its own password (#279); a policy failure changes nothing. */
  "GET /dashboard/account/password": { access: "member" },
  "POST /dashboard/account/password": {
    access: "member",
    body: { current: "x", password: "x", confirm: "x" },
  },
  /** Every role sees and signs out only its own sessions (#281); a dummy id is not found. */
  "GET /dashboard/account/profile": { access: "member" },
  "POST /dashboard/account/profile": { access: "member", body: { name: "Ann" } },
  "GET /dashboard/account/sessions": { access: "member" },
  "POST /dashboard/account/sessions/revoke-others": { access: "member" },
  "POST /dashboard/account/sessions/:id/revoke": { access: "member" },
  /** Every role manages its own second factor (#220); a dummy code changes nothing. */
  "GET /dashboard/account/two-factor": { access: "member" },
  "POST /dashboard/account/two-factor/start": {
    access: "member",
    body: { password: "x" },
  },
  "POST /dashboard/account/two-factor/confirm": { access: "member", body: { code: "x" } },
  "POST /dashboard/account/two-factor/recovery-codes": {
    access: "member",
    body: { code: "x" },
  },
  "POST /dashboard/account/two-factor/disable": {
    access: "member",
    body: { password: "x", code: "x" },
  },
  /** Every role manages its own passkeys (#223), like its second factor; dummy values change nothing. */
  "GET /dashboard/account/passkeys": { access: "member" },
  "POST /dashboard/account/passkeys/options": {
    access: "member",
    body: { name: "x", password: "x" },
  },
  "POST /dashboard/account/passkeys": { access: "member", body: { credential: "x" } },
  "POST /dashboard/account/passkeys/:id/rename": {
    access: "member",
    body: { name: "x" },
  },
  "POST /dashboard/account/passkeys/:id/delete": {
    access: "member",
    body: { password: "x" },
  },
  /** Every role manages its own SSO links (#224); a dummy provider or link id changes nothing. */
  "GET /dashboard/account/sso": { access: "member" },
  "POST /dashboard/account/sso/:id/link": { access: "member", body: { password: "x" } },
  "POST /dashboard/account/sso/:id/unlink": { access: "member", body: { password: "x" } },
  "GET /dashboard/send": { access: "member" },
  "POST /dashboard/send": {
    access: "member",
    body: {
      apiKeyId: "key_route_access",
      from: "hello@example.com",
      to: "user@example.org",
      subject: "x",
    },
  },

  "GET /dashboard/emails": { access: "member" },
  "GET /dashboard/emails/tombstones": { access: "member" },
  "GET /dashboard/emails/trash": { access: "member" },
  "GET /dashboard/emails/:id": { access: "member" },
  /** Same guard as the email page (#181). */
  "GET /dashboard/emails/:id/attachments/:position": { access: "member" },
  "POST /dashboard/emails/:id/trash": { access: "admin" },
  /** Scheduled emails (#539): members too, for their own API keys' emails. */
  "POST /dashboard/emails/:id/schedule": {
    access: "member",
    body: { scheduledAt: "2027-01-31T08:00:00Z" },
  },
  "POST /dashboard/emails/:id/send-now": { access: "member" },
  "POST /dashboard/emails/:id/cancel": { access: "member" },
  "POST /dashboard/emails/:id/restore": { access: "member" },
  "POST /dashboard/emails/:id/permanent": { access: "admin" },
  "POST /dashboard/emails/bulk-trash": { access: "admin", body: { ids: DUMMY_ID } },
  "POST /dashboard/emails/trash/bulk-restore": {
    access: "admin",
    body: { ids: DUMMY_ID },
  },
  "POST /dashboard/emails/trash/bulk-permanent": {
    access: "admin",
    body: { ids: DUMMY_ID },
  },
  "POST /dashboard/emails/trash/empty": { access: "admin" },

  /** A member sees and manages its own keys, scoped in the service (#219). */
  "GET /dashboard/api-keys": { access: "member" },
  "POST /dashboard/api-keys": { access: "member", body: { name: "route-access" } },
  "POST /dashboard/api-keys/:id/admin": { access: "admin", body: { isAdmin: "false" } },
  "POST /dashboard/api-keys/:id/senders": {
    access: "member",
    body: { allowedSenders: "" },
  },
  "POST /dashboard/api-keys/:id/revoke": { access: "member" },

  "GET /dashboard/invitations": { access: "admin" },
  "POST /dashboard/invitations": {
    access: "admin",
    body: (caller) => ({ email: `${caller}.invitee@example.com`, role: "member" }),
  },
  "POST /dashboard/invitations/:id/revoke": { access: "admin" },
  "POST /dashboard/invitations/:id/resend": { access: "admin" },

  /** Which members an admin or owner may act on is in the service (workspace-members integration test). */
  "GET /dashboard/members": { access: "admin" },
  "POST /dashboard/members/:id/role": { access: "admin", body: { role: "member" } },
  "POST /dashboard/members/:id/owner": { access: "admin", body: { password: "x" } },
  "POST /dashboard/members/:id/remove": { access: "admin" },
  /** Any role may leave; the caller is put back after the call (`LEAVE_PATH`). */
  "POST /dashboard/members/leave": { access: "member" },

  /** The instance owner's (#533); its own rules are in the service (users-admin integration test). */
  "GET /dashboard/users": { access: "instance" },
  /** Workspaces (#534). The blank name is refused by the service, so no run leaves one behind. */
  "GET /dashboard/workspaces": { access: "instance" },
  "POST /dashboard/workspaces": { access: "instance", body: { name: " " } },
  "POST /dashboard/workspaces/:id/rename": { access: "instance", body: { name: "x" } },
  "POST /dashboard/workspaces/:id/suspend": { access: "instance" },
  "POST /dashboard/workspaces/:id/reactivate": { access: "instance" },
  "POST /dashboard/workspaces/:id/limits": {
    access: "instance",
    body: {
      limitDailyRecipients: "",
      limitMonthlyRecipients: "",
      limitDomains: "",
      limitApiKeys: "",
      limitMembers: "",
      limitAttachmentMb: "",
    },
  },
  /** Every role switches, among its own workspaces only (workspace-switch integration test). */
  "POST /dashboard/workspaces/switch": {
    access: "member",
    body: { workspaceId: DUMMY_ID },
  },
  "POST /dashboard/workspaces/:id/owner": {
    access: "instance",
    body: { userId: "x", password: "x" },
  },
  /** Read-only security history (#221): the owner and admins, never members. */
  "GET /dashboard/audit-log": { access: "admin" },
  "POST /dashboard/users/:id/deactivate": { access: "instance" },
  "POST /dashboard/users/:id/reactivate": { access: "instance" },
  "POST /dashboard/users/:id/remove": { access: "instance", body: { confirm: "x" } },
  "POST /dashboard/users/:id/transfer": { access: "instance", body: { password: "x" } },
  "POST /dashboard/users/:id/reset-password": { access: "instance" },

  "GET /dashboard/domains": { access: "member" },
  "GET /dashboard/domains/:id": { access: "member" },
  "POST /dashboard/domains": {
    access: "admin",
    body: (caller) => ({ name: `${caller}.route-access.example.com` }),
  },
  "POST /dashboard/domains/:id/delete": { access: "admin" },
  "POST /dashboard/domains/:id/verify": { access: "admin" },
  "POST /dashboard/domains/:id/dkim/rotate": { access: "admin" },
  "POST /dashboard/domains/:id/dkim/rotate/complete": { access: "admin" },
  "POST /dashboard/domains/:id/dkim/rotate/cancel": { access: "admin" },
  "POST /dashboard/domains/:id/notify-email": {
    access: "admin",
    body: { notifyEmail: "" },
  },
  "POST /dashboard/domains/:id/unsubscribe": {
    access: "admin",
    body: { unsubscribeEmail: "" },
  },
  /** Open and click tracking opt-in (#187). */
  "POST /dashboard/domains/:id/tracking": {
    access: "admin",
    body: { trackOpens: "true" },
  },
  /** Revoke the domain's click tracking links (#424). */
  "POST /dashboard/domains/:id/tracking-revoke": { access: "admin" },
  /** The domain's MTA-STS mode (#472). */
  "POST /dashboard/domains/:id/mta-sts": { access: "admin", body: { mode: "none" } },
  /** The BIMI check (#415): fetches a URL from the domain's DNS, so admins only. */
  "POST /dashboard/domains/:id/bimi": { access: "admin" },

  "GET /dashboard/templates": { access: "member" },
  "GET /dashboard/templates/:id": { access: "member" },
  "POST /dashboard/templates": { access: "member", body: { name: "t", subject: "s" } },
  /** A member may change its own templates; the service checks the creator (#219). */
  "POST /dashboard/templates/:id/edit": { access: "member", body: { name: "t" } },
  "POST /dashboard/templates/:id/delete": { access: "member" },

  "GET /dashboard/webhooks": { access: "member" },
  "GET /dashboard/webhooks/:id/deliveries": { access: "member" },
  "GET /dashboard/webhooks/deliveries/:deliveryId": { access: "member" },
  "POST /dashboard/webhooks": {
    access: "admin",
    body: { url: HOOK_URL, events: "email.sent" },
  },
  "POST /dashboard/webhooks/:id/delete": { access: "admin" },
  "POST /dashboard/webhooks/deliveries/:deliveryId/replay": { access: "admin" },

  "GET /dashboard/inbound": { access: "member" },
  "GET /dashboard/inbound/trash": { access: "member" },
  "GET /dashboard/inbound/:id": { access: "member" },
  "GET /dashboard/inbound/:id/attachments/:position": { access: "member" },
  "GET /dashboard/inbound/:id/reply": { access: "member" },
  "POST /dashboard/inbound/:id/trash": { access: "admin" },
  "POST /dashboard/inbound/:id/restore": { access: "member" },
  "POST /dashboard/inbound/:id/permanent": { access: "admin" },
  "POST /dashboard/inbound/bulk-trash": { access: "admin", body: { ids: DUMMY_ID } },
  "POST /dashboard/inbound/trash/bulk-restore": {
    access: "admin",
    body: { ids: DUMMY_ID },
  },
  "POST /dashboard/inbound/trash/bulk-permanent": {
    access: "admin",
    body: { ids: DUMMY_ID },
  },
  "POST /dashboard/inbound/trash/empty": { access: "admin" },

  /** 404 for an admin here: no mailbox server is configured (mailboxes-page integration test, #574). */
  "GET /dashboard/mailboxes": { access: "admin" },
  "POST /dashboard/mailboxes": { access: "admin", body: { address: "x@example.com" } },
  "GET /dashboard/mailboxes/:id": { access: "admin" },
  "POST /dashboard/mailboxes/:id/disable": { access: "admin" },
  "POST /dashboard/mailboxes/:id/enable": { access: "admin" },
  "POST /dashboard/mailboxes/:id/delete": { access: "admin", body: { confirm: "x" } },
  "POST /dashboard/mailboxes/:id/setup-link": { access: "admin" },
  "POST /dashboard/mailboxes/:id/setup-link/revoke": { access: "admin" },
  "POST /dashboard/mailboxes/:id/devices/:deviceId/revoke": { access: "admin" },

  "GET /dashboard/dmarc-reports": { access: "member" },
  "GET /dashboard/dmarc-reports/:id": { access: "member" },

  "GET /dashboard/suppressions": { access: "member" },
  "POST /dashboard/suppressions/:id/delete": { access: "admin" },

  /** CSV exports (#430): admins and the owner only; members get 403 and see no link. */
  "GET /dashboard/emails/export.csv": { access: "admin" },
  "GET /dashboard/emails/trash/export.csv": { access: "admin" },
  "GET /dashboard/emails/tombstones/export.csv": { access: "admin" },
  "GET /dashboard/inbound/export.csv": { access: "admin" },
  "GET /dashboard/inbound/trash/export.csv": { access: "admin" },
  "GET /dashboard/suppressions/export.csv": { access: "admin" },
  "GET /dashboard/audit-log/export.csv": { access: "admin" },
  "GET /dashboard/dmarc-reports/export.csv": { access: "admin" },
  "GET /dashboard/webhooks/:id/deliveries/export.csv": { access: "admin" },
  "GET /dashboard/api-keys/export.csv": { access: "admin" },
  "GET /dashboard/domains/export.csv": { access: "admin" },
  "GET /dashboard/templates/export.csv": { access: "admin" },
  "GET /dashboard/webhooks/export.csv": { access: "admin" },
  "GET /dashboard/members/export.csv": { access: "admin" },
  "GET /dashboard/users/export.csv": { access: "instance" },
  "GET /dashboard/invitations/export.csv": { access: "admin" },
};

/** The role guard each access level must carry. */
const GUARD_FOR: Record<Exclude<Access, "public">, unknown> = {
  member: memberGuard,
  admin: adminGuard,
  instance: instanceGuard,
  owner: ownerGuard,
};

/** Every role guard, to spot a route carrying none, two or the wrong one. */
const ROLE_GUARDS = new Set<unknown>(Object.values(GUARD_FOR));

const RANK: Record<Access, number> = {
  public: 0,
  member: 1,
  admin: 2,
  instance: 3,
  owner: 3,
};
const ROLES: UserRole[] = ["member", "admin", "owner"];

/** The entries Elysia stored for a route at a lifecycle stage (`{ fn, subType? }`). */
function hooksAt(
  stage: "transform" | "beforeHandle",
  hooks: unknown,
): Array<{ fn: unknown; subType: unknown }> {
  if (typeof hooks !== "object" || hooks === null) return [];
  const list: unknown = Reflect.get(hooks, stage);
  if (!Array.isArray(list)) return [];
  const result: Array<{ fn: unknown; subType: unknown }> = [];
  for (const entry of list) {
    if (typeof entry === "object" && entry !== null && "fn" in entry) {
      result.push({
        fn: entry.fn,
        subType: "subType" in entry ? entry.subType : undefined,
      });
    }
  }
  return result;
}

/** Fills `:id` / `:deliveryId` with a dummy id that matches no row. */
function concretePath(path: string): string {
  return path.replace(/:[A-Za-z]+/g, DUMMY_ID);
}

/** A request to `METHOD path`, same-origin, with an optional session cookie. */
function call(
  method: string,
  path: string,
  token: string | null,
  body?: Record<string, string>,
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (token) headers["cookie"] = `bm_session=${token}`;
  if (method === "POST") {
    headers["origin"] = "http://localhost";
    headers["content-type"] = "application/x-www-form-urlencoded";
  }
  return app.handle(
    new Request(`http://localhost${concretePath(path)}`, {
      method,
      headers,
      body: method === "POST" ? new URLSearchParams(body ?? {}).toString() : undefined,
    }),
  );
}

/** Live session tokens per role; replaced whenever a response rotates one. */
const tokens: Record<UserRole, string> = { member: "", admin: "", owner: "" };
const userIds: Record<UserRole, string> = { member: "", admin: "", owner: "" };

/** Keeps the role's token current if the guard rotated it. */
function track(role: UserRole, response: Response): void {
  const value = readSessionCookie(response.headers.get("set-cookie"));
  if (value) tokens[role] = value;
}

beforeAll(async () => {
  await truncateAll();
  for (const role of ROLES) {
    const { id } = await seed.user({ email: `${role}@example.com`, role });
    userIds[role] = id;
    tokens[role] = (await seed.session({ userId: id })).token;
  }
});

describe("Dashboard route table (#222)", () => {
  const actual = pagesPlugin.routes.map((r) => `${r.method} ${r.path}`);

  test("every plugin route is in the table, and every table entry is a route", () => {
    const missing = actual.filter((key) => !(key in ROUTES));
    const stale = Object.keys(ROUTES).filter((key) => !actual.includes(key));
    expect(missing).toEqual([]);
    expect(stale).toEqual([]);
  });

  /**
   * The session guard is a local hook of `pagesPlugin`: a `/dashboard`
   * route defined in any other plugin would get neither the guard nor a
   * role check, and the table above would never see it.
   */
  test("no other plugin defines a /dashboard route", () => {
    const others = [...apiPlugins, landingPlugin, faviconPlugin].flatMap((plugin) =>
      plugin.routes.map((r) => `${r.method} ${r.path}`),
    );
    expect(others.filter((key) => key.split(" ")[1]?.startsWith("/dashboard"))).toEqual(
      [],
    );
  });

  test("public routes skip the session guard; protected ones carry the right role guard", () => {
    const wrong: string[] = [];
    for (const route of pagesPlugin.routes) {
      const key = `${route.method} ${route.path}`;
      const spec = ROUTES[key];
      if (!spec) continue;
      /** Before validation, not after it (#553). */
      const hasSessionGuard = hooksAt("transform", route.hooks).some(
        ({ fn, subType }) =>
          subType === "derive" && typeof fn === "function" && fn.name === "sessionGuard",
      );
      const roleGuards = hooksAt("beforeHandle", route.hooks)
        .map((h) => h.fn)
        .filter((fn) => ROLE_GUARDS.has(fn));
      if (spec.access === "public") {
        if (hasSessionGuard || roleGuards.length > 0) wrong.push(`${key}: guarded`);
      } else if (!hasSessionGuard) {
        wrong.push(`${key}: no session guard`);
      } else if (roleGuards.length !== 1 || roleGuards[0] !== GUARD_FOR[spec.access]) {
        wrong.push(`${key}: role guard is not ${spec.access}Guard`);
      }
    }
    expect(wrong).toEqual([]);
  });

  const protectedRoutes = Object.entries(ROUTES).filter(([, s]) => s.access !== "public");

  for (const [key, spec] of protectedRoutes) {
    const [method = "", path = ""] = key.split(" ");

    test(`${key} (${spec.access})`, async () => {
      const bodyFor = (caller: string): Record<string, string> | undefined =>
        typeof spec.body === "function" ? spec.body(caller) : spec.body;

      const anonymous = await call(method, path, null, bodyFor("anonymous"));
      expect(anonymous.status).toBe(302);
      expect(anonymous.headers.get("location")).toBe("/dashboard/login");

      for (const role of ROLES) {
        const response = await call(method, path, tokens[role], bodyFor(role));
        if (path === LEAVE_PATH) await seed.role(userIds[role], role);
        track(role, response);
        const outcome = `${role}: ${response.status} ${response.headers.get("location") ?? ""}`;
        if (RANK[role] >= RANK[spec.access]) {
          expect(outcome).not.toMatch(/^\w+: (403|5\d\d) /);
          expect(outcome).not.toContain("/dashboard/login");
        } else {
          expect(outcome).toBe(`${role}: 403 `);
          expect(await response.text()).toContain("Forbidden");
        }
      }
    });
  }
});

describe("The session guard runs before validation (#553)", () => {
  const forms = Object.entries(ROUTES)
    .filter(([key, spec]) => key.startsWith("POST ") && spec.access !== "public")
    .map(([key]) => key.slice("POST ".length));

  /** A guard that reached them would redirect the login page to itself. */
  test.each(["login", "setup?token=x", "invite?token=x", "reset?token=x"])(
    "the public page /%s opens without a session",
    async (page) => {
      const response = await app.handle(
        new Request(`http://localhost/dashboard/${page}`, {
          headers: { accept: "text/html" },
        }),
      );
      expect(response.headers.get("location")).toBeNull();
      expect(await response.text()).toContain("<!doctype html>");
    },
  );

  /** An empty form: 422 from every route that requires a field, once signed in. */
  test("a signed-out empty form goes to the login page, on every route", async () => {
    const wrong: string[] = [];
    for (const path of forms) {
      const response = await call("POST", path, null, {});
      const location = response.headers.get("location");
      if (response.status !== 302 || location !== "/dashboard/login") {
        wrong.push(`${path}: ${response.status} ${location ?? ""}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  test("a cross-origin empty form gets the 403, on every route", async () => {
    const { token } = await seed.session({ userId: userIds.owner });
    const wrong: string[] = [];
    for (const path of forms) {
      const response = await app.handle(
        new Request(`http://localhost${concretePath(path)}`, {
          method: "POST",
          headers: {
            cookie: `bm_session=${token}`,
            origin: "https://evil.example",
            "content-type": "application/x-www-form-urlencoded",
          },
        }),
      );
      if (response.status !== 403) wrong.push(`${path}: ${response.status}`);
    }
    expect(wrong).toEqual([]);
  });

  /**
   * The guard may renew the token on a request that validation then
   * refuses. If the 422 lost the new cookie, the browser would keep the
   * replaced one, and using it after its grace period signs the account
   * out everywhere as a stolen session.
   */
  test("a signed-in 422 still carries the renewed session cookie", async () => {
    const { token } = await seed.session({
      userId: userIds.owner,
      rotatedAt: sql`now() - interval '5 minutes'`,
    });
    const response = await call("POST", "/dashboard/templates", token, {});
    expect(response.status).toBe(422);
    const renewed = readSessionCookie(response.headers.get("set-cookie")) ?? null;
    expect(renewed).toBeTruthy();
    expect(renewed).not.toBe(token);
    expect((await call("GET", "/dashboard/templates", renewed)).status).toBe(200);
  });
});

describe("Roles per workspace (#532) over the route table", () => {
  const WS_B = "ws_test_b";
  /** The role each account holds in the default workspace and in the other one. */
  const accounts = [
    { email: "a-admin@example.com", ws_default: "admin", [WS_B]: "member" },
    { email: "b-owner@example.com", ws_default: "member", [WS_B]: "owner" },
  ] as const;

  beforeAll(() => seed.workspace({ id: WS_B, slug: "test-b" }));

  for (const account of accounts) {
    for (const workspaceId of ["ws_default", WS_B] as const) {
      const role = account[workspaceId];

      test(`${account.email} is ${role} in ${workspaceId}, on every route`, async () => {
        const email = `${workspaceId}-${account.email}`;
        const { id } = await seed.user({ email, role: account.ws_default });
        await seed.role(id, account[WS_B], WS_B);

        const wrong: string[] = [];
        for (const [key, spec] of Object.entries(ROUTES)) {
          if (spec.access === "public") continue;
          const [method = "", path = ""] = key.split(" ");
          const body = typeof spec.body === "function" ? spec.body(email) : spec.body;
          /** A session each: some routes sign the other sessions out. */
          const { token } = await seed.session({ userId: id, workspaceId });
          const { status } = await call(method, path, token, body);
          if (path === LEAVE_PATH) await seed.role(id, role, workspaceId);
          const allowed =
            RANK[role] >= RANK[spec.access] &&
            /** Owning a workspace is not owning the instance (#533). */
            spec.access !== "instance";
          if (status >= 500 || (status === 403) === allowed) {
            wrong.push(`${key}: ${status}`);
          }
        }
        expect(wrong).toEqual([]);
      }, 60_000);
    }
  }
});

describe("Two-factor (#220) over the route table", () => {
  const guardedRoutes = Object.entries(ROUTES).filter(([, s]) => s.access !== "public");

  test("a pending session (password passed, no second factor yet) opens no protected route", async () => {
    const { id } = await seed.user({ email: "pending@example.com", role: "admin" });
    const pending = await seed.session({ userId: id, assurance: "pending" });
    const opened: string[] = [];
    for (const [key, spec] of guardedRoutes) {
      const [method = "", path = ""] = key.split(" ");
      const body = typeof spec.body === "function" ? spec.body("pending") : spec.body;
      const response = await call(method, path, pending.token, body);
      if (
        response.status !== 302 ||
        response.headers.get("location") !== "/dashboard/login"
      ) {
        opened.push(
          `${key}: ${response.status} ${response.headers.get("location") ?? ""}`,
        );
      }
    }
    expect(opened).toEqual([]);
  });

  test("REQUIRE_2FA=admin sends an admin without a second factor to its Two-factor page from every other route", async () => {
    const original = config.dashboard.require2fa;
    expect(Reflect.set(config.dashboard, "require2fa", "admin")).toBe(true);
    try {
      const wrong: string[] = [];
      for (const [key, spec] of guardedRoutes) {
        const [method = "", path = ""] = key.split(" ");
        const body = typeof spec.body === "function" ? spec.body("admin") : spec.body;
        const response = await call(method, path, tokens.admin, body);
        track("admin", response);
        const location = response.headers.get("location") ?? "";
        if (isTwoFactorEnrolmentPath(concretePath(path))) {
          if (
            response.status === 403 ||
            response.status >= 500 ||
            location.includes("/dashboard/login")
          ) {
            wrong.push(`${key}: ${response.status} ${location}`);
          }
        } else if (response.status !== 302 || location !== TWO_FACTOR_PAGE) {
          wrong.push(`${key}: ${response.status} ${location}`);
        }
      }
      expect(wrong).toEqual([]);

      /** A member is outside the policy: unaffected. */
      const member = await call("GET", "/dashboard/emails", tokens.member);
      track("member", member);
      expect(member.status).toBe(200);
    } finally {
      expect(Reflect.set(config.dashboard, "require2fa", original)).toBe(true);
    }
  });
});

describe("Role denial (#222)", () => {
  test("a member on an admin route gets the 403 page and a warn line with IDs only", async () => {
    const warn = spyOn(logger, "warn");
    try {
      const response = await call("GET", "/dashboard/members", tokens.member);
      track("member", response);
      expect(response.status).toBe(403);
      const page = await response.text();
      expect(page).toContain("needs the admin role or higher");
      expect(page).not.toContain("member@example.com");
      expect(warn).toHaveBeenCalledWith("Dashboard access denied: role too low", {
        userId: userIds.member,
        role: "member",
        required: "admin",
        method: "GET",
        path: "/dashboard/members",
      });
    } finally {
      warn.mockRestore();
    }
  });

  test("a role change applies on the next request: the role is read with the session", async () => {
    const { id } = await seed.user({ email: "promoted@example.com", role: "member" });
    const { token } = await seed.session({ userId: id });
    expect((await call("GET", "/dashboard/members", token)).status).toBe(403);
    await seed.role(id, "admin");
    expect((await call("GET", "/dashboard/members", token)).status).toBe(200);
  });

  test("a workspace owner on an instance route gets the 403 page and a warn line (#533)", async () => {
    const { id } = await seed.user({
      email: "co-owner@example.com",
      role: "owner",
      isInstanceOwner: false,
    });
    const { token } = await seed.session({ userId: id });
    const warn = spyOn(logger, "warn");
    try {
      const response = await call("GET", "/dashboard/users", token);
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("the owner of this BunMail instance");
      expect(warn).toHaveBeenCalledWith("Dashboard access denied: instance owner only", {
        userId: id,
        role: "owner",
        method: "GET",
        path: "/dashboard/users",
      });
    } finally {
      warn.mockRestore();
    }
  });
});

/* ─── auth context and requireAssurance on a test-only route ─── */

/**
 * A minimal app with the same contract as the session guard: one
 * `findActiveSession` per request, `auth` from `toDashboardAuth`, then a
 * route-level check. The real guard is covered above; this isolates
 * `requireAssurance`, which no production route uses yet.
 */
const probe = new Elysia({ prefix: "/probe" })
  .use(html())
  .resolve(async ({ request, status }) => {
    const token = readSessionCookie(request.headers.get("cookie"));
    const session = token ? await sessionService.findActiveSession(token) : null;
    if (!session?.workspaceId || !session.role) return status(401, "no session");
    const { workspaceId, role } = session;
    return { auth: toDashboardAuth(session, { workspaceId, role }) };
  })
  .get("/mfa", ({ auth }) => `ok ${auth.session.assurance}`, {
    beforeHandle: requireAssurance("mfa"),
  });

function probeMfa(token: string): Promise<Response> {
  return probe.handle(
    new Request("http://localhost/probe/mfa", {
      headers: { cookie: `bm_session=${token}` },
    }),
  );
}

describe("requireAssurance (#222)", () => {
  test("an mfa session passes requireAssurance('mfa')", async () => {
    const { id } = await seed.user({ email: "mfa@example.com", role: "member" });
    const { token } = await seed.session({ userId: id, assurance: "mfa" });
    const response = await probeMfa(token);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok mfa");
  });

  test("a password session gets 403 and a warn line", async () => {
    const { id } = await seed.user({ email: "pw@example.com", role: "admin" });
    const session = await seed.session({ userId: id, assurance: "password" });
    const warn = spyOn(logger, "warn");
    try {
      const response = await probeMfa(session.token);
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("verified with mfa");
      expect(warn).toHaveBeenCalledWith(
        "Dashboard access denied: session assurance too low",
        {
          userId: id,
          sessionId: session.id,
          assurance: "password",
          required: "mfa",
          method: "GET",
          path: "/probe/mfa",
        },
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe("auth context (#222)", () => {
  test("findActiveSession returns the account and session fields in one lookup", async () => {
    const { id } = await seed.user({ email: "Context@Example.com", role: "admin" });
    const session = await seed.session({ userId: id, assurance: "mfa" });
    const found = await sessionService.findActiveSession(session.token);
    expect(found).not.toBeNull();
    expect(found?.workspaceId).toBe("ws_default");
    if (!found?.workspaceId || !found.role) return;
    const { workspaceId, role } = found;
    expect(toDashboardAuth(found, { workspaceId, role })).toEqual({
      workspaceId: "ws_default",
      user: {
        id,
        email: "context@example.com",
        role: "admin",
        highestRole: "admin",
        isInstanceOwner: false,
      },
      session: { id: session.id, assurance: "mfa" },
    });
  });

  test("a protected request runs exactly one session lookup", async () => {
    const lookup = spyOn(sessionService, "findActiveSession");
    const history = spyOn(sessionService, "findSessionBySupersededToken");
    try {
      const response = await call("GET", "/dashboard/api-keys", tokens.owner);
      track("owner", response);
      expect(response.status).toBe(200);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(history).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
      history.mockRestore();
    }
  });
});

describe("Who did what (#222, #284)", () => {
  test("every log line of a dashboard request, including its HTTP request line, names the user", async () => {
    const wrapped = new Elysia().wrap(withRequestContext).use(html()).use(pagesPlugin);
    const contexts: Array<{ message: string; userId: string | undefined }> = [];
    const spy = spyOn(logger, "info").mockImplementation((message: string) => {
      contexts.push({ message, userId: getLogContext()?.userId });
    });
    try {
      const response = await wrapped.handle(
        new Request("http://localhost/dashboard/emails", {
          headers: { cookie: `bm_session=${tokens.member}` },
        }),
      );
      expect(response.status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    const requestLine = contexts.find((c) => c.message === "HTTP request");
    expect(requestLine?.userId).toBe(userIds.member);
  });
});
