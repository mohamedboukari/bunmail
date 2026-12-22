/**
 * Invitations of a workspace (#533), through the real dashboard and
 * services on a real Postgres:
 *
 * - They belong to the inviter's workspace: another workspace's admin can
 *   neither see, export, resend nor revoke them, and gets the answer an
 *   unknown id gets.
 * - Inviting an address that has an account looks exactly like inviting an
 *   unknown one: response, email, page and audit event.
 * - An existing account accepts with the link AND a sign-in as the invited
 *   address; it keeps a role it has, and is moved to the joined workspace.
 * - Whatever runs at once, one invitation gives one membership.
 * - Migration `0055` files past invitation events under their workspace and
 *   leaves the audit log append-only.
 */
import { describe, test, expect, afterEach, beforeEach, spyOn } from "bun:test";
import { join } from "path";
import { Elysia } from "elysia";
import { and, desc, eq, sql } from "drizzle-orm";
import { config } from "../../src/config.ts";
import { withRequestContext } from "../../src/middleware/request-context.ts";
import { loginAttemptMap } from "../../src/middleware/login-rate-limit.ts";
import { pagesPlugin } from "../../src/pages/pages.plugin.tsx";
import {
  INVITE_COOKIE,
  readInviteCookie,
  readSessionCookie,
} from "../../src/pages/session.ts";
import { exportBudgetMap, resetExportSlots } from "../../src/pages/lib/export-limiter.ts";
import { auditEvents } from "../../src/modules/audit/models/audit-event.schema.ts";
import { users } from "../../src/modules/users/models/user.schema.ts";
import { userTokens } from "../../src/modules/users/models/user-token.schema.ts";
import * as inviteEmail from "../../src/modules/users/services/invite-email.service.ts";
import {
  acceptInvitation,
  createInvitation,
  findLiveInvitation,
  joinWorkspace,
  revokeInvitation,
} from "../../src/modules/users/services/invite.service.ts";
import { findActiveSession } from "../../src/modules/users/services/session.service.ts";
import { mintToken } from "../../src/modules/users/services/token.service.ts";
import type {
  InviteActor,
  InviteRole,
} from "../../src/modules/users/types/user.types.ts";
import { workspaceMembers } from "../../src/modules/workspaces/models/workspace.schema.ts";
import { removeMember } from "../../src/modules/workspaces/services/member-admin.service.ts";
import { flashOfResponse } from "../flash-of.ts";
import { truncateAll, seed, db } from "./_helpers.ts";

const app = new Elysia().wrap(withRequestContext).use(pagesPlugin);

const WS_A = "ws_default";
const WS_B = "ws_test_b";
const PASSWORD = "correct horse battery staple";
const CONFIRM = "/dashboard/invite/accept";
const BASE_URL = "https://mail.example.com";
const originalBaseUrl = config.appBaseUrl;

/** A member of the default workspace only; nobody in B knows about it. */
const EXISTING = "existing@example.com";
const UNKNOWN = "unknown@example.org";

const NAMES = ["adminA", "ownerB", "adminB", "existing"] as const;
type Name = (typeof NAMES)[number];
const ids: Record<Name, string> = { adminA: "", ownerB: "", adminB: "", existing: "" };
const tokens: Record<Name, string> = { ...ids };

beforeEach(async () => {
  loginAttemptMap.clear();
  exportBudgetMap.clear();
  resetExportSlots();
  await truncateAll();
  await seed.workspace({ id: WS_B, slug: "test-b" });
  await seed.owner({ email: "instance@example.com" });
  ids.adminA = (await seed.user({ email: "admin-a@example.com", role: "admin" })).id;
  ids.ownerB = (
    await seed.user({ email: "owner-b@example.com", role: "owner", workspaceId: WS_B })
  ).id;
  ids.adminB = (
    await seed.user({ email: "admin-b@example.com", role: "admin", workspaceId: WS_B })
  ).id;
  ids.existing = (await seed.user({ email: EXISTING, password: PASSWORD })).id;
  for (const name of NAMES) {
    tokens[name] = (await seed.session({ userId: ids[name] })).token;
  }
});

afterEach(() => {
  expect(Reflect.set(config, "appBaseUrl", originalBaseUrl)).toBe(true);
});

/* ─── Helpers ─── */

/** A same-origin dashboard request with optional session and invitation cookies. */
function call(
  method: "GET" | "POST",
  path: string,
  opts: {
    session?: string;
    invite?: string;
    body?: Record<string, string>;
    origin?: string;
  } = {},
): Promise<Response> {
  const cookies: string[] = [];
  if (opts.session) cookies.push(`bm_session=${opts.session}`);
  if (opts.invite) cookies.push(`${INVITE_COOKIE}=${opts.invite}`);
  const headers: Record<string, string> = { cookie: cookies.join("; ") };
  const url = `http://localhost${path}`;
  if (method === "GET") return app.handle(new Request(url, { headers }));
  headers["origin"] = opts.origin ?? "http://localhost";
  headers["content-type"] = "application/x-www-form-urlencoded";
  return app.handle(
    new Request(url, {
      method: "POST",
      headers,
      body: new URLSearchParams(opts.body ?? {}).toString(),
    }),
  );
}

const actor = (
  name: Name,
  role: InviteActor["role"] = "owner",
  workspaceId: string = WS_B,
): InviteActor => ({ id: ids[name], role, workspaceId });

/** An invitation into workspace B by its owner. */
async function invite(
  email: string,
  role: InviteRole = "member",
  by: InviteActor = actor("ownerB"),
): Promise<{ id: string; token: string }> {
  const result = await createInvitation(by, email, role);
  if (!result.ok) throw new Error(`expected an invitation, got ${result.reason}`);
  return { id: result.invitation.invitationId, token: result.invitation.token };
}

/** The account's memberships as `workspace:role`. */
async function membershipsOf(userId: string): Promise<string[]> {
  const rows = await db
    .select()
    .from(workspaceMembers)
    .where(eq(workspaceMembers.userId, userId))
    .orderBy(workspaceMembers.workspaceId);
  return rows.map((row) => `${row.workspaceId}:${row.role}`);
}

/** The value a response gives the invitation cookie; `""` when it clears it. */
function inviteCookieOf(response: Response): string | undefined {
  const cookie = response.headers
    .getSetCookie()
    .find((c) => c.startsWith(`${INVITE_COOKIE}=`));
  if (cookie?.includes("Max-Age=0")) return "";
  return readInviteCookie(cookie ?? null);
}

function sessionCookieOf(response: Response): string {
  const cookie = response.headers.getSetCookie().find((c) => c.startsWith("bm_session="));
  const token = readSessionCookie(cookie ?? null);
  if (!token) throw new Error("no session cookie set");
  return token;
}

/* ─── Isolation ─── */

describe("an invitation belongs to its workspace (#533)", () => {
  test("another workspace's admin cannot see, export, resend or revoke it", async () => {
    const { id, token } = await invite("secret@example.org");

    for (const path of ["/dashboard/invitations", "/dashboard/invitations/export.csv"]) {
      const own = await (await call("GET", path, { session: tokens.adminB })).text();
      expect(own).toContain("secret@example.org");
      const other = await call("GET", path, { session: tokens.adminA });
      expect(other.status).toBe(200);
      expect(await other.text()).not.toContain("secret@example.org");
    }

    for (const action of ["resend", "revoke"]) {
      const answers = [];
      for (const target of [id, "utk_does_not_exist"]) {
        const response = await call(
          "POST",
          `/dashboard/invitations/${target}/${action}`,
          {
            session: tokens.adminA,
          },
        );
        answers.push({ status: response.status, flash: flashOfResponse(response) });
      }
      expect(answers[0]).toEqual(answers[1]);
    }
    expect(await findLiveInvitation(token)).not.toBeNull();
  });

  test("the inviter's workspace decides, whatever it is in others", async () => {
    await seed.role(ids.adminB, "member", WS_A);
    const working = await seed.session({ userId: ids.adminB, workspaceId: WS_B });
    const send = spyOn(inviteEmail, "sendInviteEmail");
    try {
      await call("POST", "/dashboard/invitations", {
        session: working.token,
        body: { email: UNKNOWN, role: "member" },
      });
    } finally {
      send.mockRestore();
    }
    const [row] = await db.select().from(userTokens).where(eq(userTokens.email, UNKNOWN));
    expect(row?.workspaceId).toBe(WS_B);
  });

  test("two workspaces invite one address: inviting, resending and accepting leave the other's alone", async () => {
    const fromA = await invite(UNKNOWN, "member", actor("adminA", "admin", WS_A));
    const fromB = await invite(UNKNOWN);
    const again = await invite(UNKNOWN);
    expect(await findLiveInvitation(fromB.token)).toBeNull();
    expect(await findLiveInvitation(fromA.token)).not.toBeNull();

    const accepted = await acceptInvitation(again.token, {
      name: "New",
      password: PASSWORD,
    });
    if (!accepted.ok) throw new Error(accepted.reason);
    expect(await findLiveInvitation(fromA.token)).not.toBeNull();

    /** The new account takes the other one by signing in. */
    const joined = await joinWorkspace(fromA.token, accepted);
    expect(joined.ok).toBe(true);
    expect(await membershipsOf(accepted.userId)).toEqual([
      `${WS_A}:member`,
      `${WS_B}:member`,
    ]);
  });

  test("an admin of one workspace is not stopped by an owner's admin invitation in another", async () => {
    await invite(UNKNOWN, "admin");
    const fromA = await createInvitation(
      actor("adminA", "admin", WS_A),
      UNKNOWN,
      "member",
    );
    expect(fromA.ok).toBe(true);
  });
});

/* ─── No telling whether an account exists ─── */

describe("inviting an address that has an account (#533)", () => {
  /** Blanks out what differs between any two invitations. */
  const blank = (text: string, email: string): string =>
    text
      .replaceAll(email, "<email>")
      .replaceAll(encodeURIComponent(email), "<email>")
      .replace(/reveal=[^&"]+/g, "reveal=<id>")
      .replace(/[A-Za-z0-9_-]{43}/g, "<token>")
      .replace(/utk_[A-Za-z0-9]+/g, "<id>")
      .replace(/\d{1,2} [A-Z][a-z]{2} \d{4}[^<]*|\d{4}-\d\d-\d\d[^<]*/g, "<date>");

  test("looks the same as inviting an unknown one: answer, page shown, email, audit event, invitation page", async () => {
    const seen = [];
    /** A public base URL, or the email is never tried. */
    expect(Reflect.set(config, "appBaseUrl", BASE_URL)).toBe(true);
    for (const email of [EXISTING, UNKNOWN]) {
      const send = spyOn(inviteEmail, "sendInviteEmail").mockResolvedValue({
        sent: false,
        reason: "not_configured",
      });
      try {
        const response = await call("POST", "/dashboard/invitations", {
          session: tokens.adminB,
          body: { email, role: "member" },
          origin: BASE_URL,
        });
        const location = response.headers.get("location") ?? "";
        const page = await call("GET", location, { session: tokens.adminB });
        const html = await page.text();
        const link = html.match(/\/dashboard\/invite\?token=([A-Za-z0-9_-]{43})/)?.[1];
        expect(link).toBeDefined();
        const [mail] = send.mock.calls[0] ?? [];
        const [event] = await db
          .select()
          .from(auditEvents)
          .where(eq(auditEvents.action, "user.invitation.created"))
          .orderBy(desc(auditEvents.occurredAt))
          .limit(1);
        const form = await call("GET", `/dashboard/invite?token=${link}`);
        seen.push({
          status: response.status,
          location: blank(location, email),
          html: blank(html, email),
          mail: {
            workspaceName: mail?.workspaceName,
            role: mail?.role,
            inviter: mail?.inviter,
          },
          event: [event?.workspaceId, event?.actorId, event?.metadata, event?.outcome],
          form: [form.status, blank(await form.text(), email)],
        });
        /** One row on the page at a time, so the two lists compare. */
        const [row] = await db
          .select({ id: userTokens.id })
          .from(userTokens)
          .where(eq(userTokens.email, email));
        await revokeInvitation(actor("adminB", "admin"), row?.id ?? "");
      } finally {
        send.mockRestore();
      }
    }
    expect(seen[0]).toEqual(seen[1]!);
    expect(seen[0]?.status).toBe(302);
    expect(seen[0]?.mail.workspaceName).toBeTruthy();
  });

  test("a deactivated account is invited like any other", async () => {
    await db
      .update(users)
      .set({ disabledAt: sql`now()` })
      .where(eq(users.id, ids.existing));
    expect((await createInvitation(actor("ownerB"), EXISTING, "member")).ok).toBe(true);
  });

  test("a member of this workspace is refused, and says so", async () => {
    const response = await call("POST", "/dashboard/invitations", {
      session: tokens.adminB,
      body: { email: "Owner-B@example.com", role: "member" },
    });
    expect(flashOfResponse(response)?.message).toContain("already a member");
    expect(await db.select().from(userTokens)).toHaveLength(0);
  });

  test("creating the account instead: 409 with the way to sign in, the invitation still good", async () => {
    const { token } = await invite(EXISTING);
    const response = await call("POST", "/dashboard/invite", {
      body: { token, name: "X", password: PASSWORD, confirm: PASSWORD },
    });
    expect(response.status).toBe(409);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await response.text()).toContain('action="/dashboard/invite/sign-in"');
    expect(await findLiveInvitation(token)).not.toBeNull();
    expect(await membershipsOf(ids.existing)).toEqual([`${WS_A}:member`]);
  });
});

/* ─── Accepting with an existing account ─── */

describe("accepting with an existing account (#533)", () => {
  test("link, sign in with the password, confirm: a member, working in the joined workspace", async () => {
    const { id, token } = await invite(EXISTING, "admin");

    const kept = await call("POST", "/dashboard/invite/sign-in", { body: { token } });
    expect(kept.status).toBe(302);
    expect(kept.headers.get("location")).toBe(CONFIRM);
    expect(kept.headers.get("cache-control")).toBe("no-store");
    expect(inviteCookieOf(kept)).toBe(token);
    const [cookie] = kept.headers.getSetCookie();
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Max-Age=900");

    const bounced = await call("GET", CONFIRM, { invite: token });
    expect(bounced.headers.get("location")).toBe("/dashboard/login");

    const login = await call("POST", "/dashboard/login", {
      invite: token,
      body: { email: EXISTING, password: PASSWORD },
    });
    expect(login.headers.get("location")).toBe(CONFIRM);
    const session = sessionCookieOf(login);

    const page = await call("GET", CONFIRM, { session, invite: token });
    expect(page.status).toBe(200);
    expect(page.headers.get("referrer-policy")).toBe("strict-origin");
    expect(await page.text()).toContain("Join this workspace");
    /** Looking at it joins nothing. */
    expect(await membershipsOf(ids.existing)).toEqual([`${WS_A}:member`]);

    const joined = await call("POST", CONFIRM, {
      session,
      invite: token,
      body: { token },
    });
    expect(joined.headers.get("location")).toBe("/dashboard");
    expect(inviteCookieOf(joined)).toBe("");
    expect(await membershipsOf(ids.existing)).toEqual([
      `${WS_A}:member`,
      `${WS_B}:admin`,
    ]);
    expect(await findActiveSession(session)).toMatchObject({
      workspaceId: WS_B,
      role: "admin",
    });
    expect(await findLiveInvitation(token)).toBeNull();

    const [event] = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "user.invitation.accepted"));
    expect(event).toMatchObject({
      workspaceId: WS_B,
      actorId: ids.existing,
      targetId: id,
      metadata: { role: "admin", invitedBy: ids.ownerB },
    });
  });

  test("the acceptance is recorded the same way for a new account", async () => {
    for (const [email, accept] of [
      [
        UNKNOWN,
        (token: string) => acceptInvitation(token, { name: "New", password: PASSWORD }),
      ],
      [
        EXISTING,
        (token: string) =>
          joinWorkspace(token, { userId: ids.existing, sessionId: "ses_none" }),
      ],
    ] as const) {
      expect((await accept((await invite(email)).token)).ok).toBe(true);
    }
    const events = await db
      .select({
        workspaceId: auditEvents.workspaceId,
        actorType: auditEvents.actorType,
        targetType: auditEvents.targetType,
        metadata: auditEvents.metadata,
      })
      .from(auditEvents)
      .where(eq(auditEvents.action, "user.invitation.accepted"));
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual(events[1]!);
  });

  test("an account that belongs to no workspace can accept", async () => {
    const { id: userId } = await seed.user({
      email: "alone@example.com",
      workspaceId: null,
    });
    const session = (await seed.session({ userId })).token;
    expect((await call("GET", "/dashboard", { session })).status).toBe(403);
    const { token } = await invite("alone@example.com");
    expect((await call("GET", CONFIRM, { session, invite: token })).status).toBe(200);
    await call("POST", CONFIRM, { session, body: { token } });
    expect(await membershipsOf(userId)).toEqual([`${WS_B}:member`]);
    expect((await call("GET", "/dashboard", { session })).status).toBe(200);
  });

  test("signed in as someone else: the link is not enough", async () => {
    const { token } = await invite(EXISTING);
    const page = await call("GET", CONFIRM, { session: tokens.adminA, invite: token });
    const html = await page.text();
    expect(html).toContain("This invitation is for another account");
    expect(html).toContain('action="/dashboard/logout"');
    expect(html).not.toContain(token);

    const post = await call("POST", CONFIRM, {
      session: tokens.adminA,
      invite: token,
      body: { token },
    });
    expect(post.status).toBe(403);
    expect(await membershipsOf(ids.adminA)).toEqual([`${WS_A}:admin`]);
    expect(await findLiveInvitation(token)).not.toBeNull();
  });

  test("signed in as the invited address without the link: nothing to accept", async () => {
    await invite(EXISTING);
    for (const invitation of [undefined, "not-a-token", mintToken().token]) {
      const page = await call("GET", CONFIRM, {
        session: tokens.existing,
        invite: invitation,
      });
      expect(page.status).toBe(400);
      const post = await call("POST", CONFIRM, {
        session: tokens.existing,
        body: { token: invitation ?? "" },
      });
      expect(post.status).toBe(400);
      expect(inviteCookieOf(post)).toBe("");
    }
    expect(await membershipsOf(ids.existing)).toEqual([`${WS_A}:member`]);
  });

  test("the link without a full session joins nothing: none, pending second step, disabled account", async () => {
    const { token } = await invite(EXISTING);
    const pending = await seed.session({ userId: ids.existing, assurance: "pending" });
    const sessions = [undefined, "not-a-token", pending.token];
    for (const session of sessions) {
      const post = await call("POST", CONFIRM, { session, body: { token } });
      expect(post.headers.get("location")).toBe("/dashboard/login");
    }
    await db
      .update(users)
      .set({ disabledAt: sql`now()` })
      .where(eq(users.id, ids.existing));
    const disabled = await call("POST", CONFIRM, {
      session: tokens.existing,
      body: { token },
    });
    expect(disabled.headers.get("location")).toBe("/dashboard/login");
    /** The service refuses it too, should it be disabled after the lookup. */
    expect(
      await joinWorkspace(token, { userId: ids.existing, sessionId: "ses_none" }),
    ).toEqual({ ok: false, reason: "wrong_account" });
    expect(await membershipsOf(ids.existing)).toEqual([`${WS_A}:member`]);
  });

  test("a token the session rotated away from is no sign-in", async () => {
    const { token } = await invite(EXISTING);
    const old = mintToken().token;
    await seed.session({
      userId: ids.existing,
      previousToken: old,
      rotatedAt: sql`now() - interval '10 minutes'`,
    });
    const post = await call("POST", CONFIRM, { session: old, body: { token } });
    expect(post.headers.get("location")).toBe("/dashboard/login");
    expect(await membershipsOf(ids.existing)).toEqual([`${WS_A}:member`]);
  });

  test("a member already: its role is kept and the invitation spent", async () => {
    const { token } = await invite(EXISTING, "member");
    await seed.role(ids.existing, "owner", WS_B);
    const post = await call("POST", CONFIRM, {
      session: tokens.existing,
      body: { token },
    });
    expect(post.headers.get("location")).toBe("/dashboard");
    expect(await membershipsOf(ids.existing)).toEqual([
      `${WS_A}:member`,
      `${WS_B}:owner`,
    ]);
    expect(await findLiveInvitation(token)).toBeNull();
  });

  test("a cross-origin POST is refused on both routes", async () => {
    const { token } = await invite(EXISTING);
    for (const path of ["/dashboard/invite/sign-in", CONFIRM]) {
      const response = await call("POST", path, {
        session: tokens.existing,
        invite: token,
        body: { token },
        origin: "https://evil.example.com",
      });
      expect(response.status).toBe(403);
      expect(response.headers.getSetCookie()).toEqual([]);
    }
    expect(await membershipsOf(ids.existing)).toEqual([`${WS_A}:member`]);
  });

  test("a dead link gets the same page as everywhere, and sets no cookie", async () => {
    const { id, token } = await invite(EXISTING);
    await revokeInvitation(actor("ownerB"), id);
    const response = await call("POST", "/dashboard/invite/sign-in", { body: { token } });
    expect(response.status).toBe(400);
    expect(inviteCookieOf(response)).toBeUndefined();
    expect(await response.text()).toContain("This invitation link is not valid");
  });

  test("a malformed invitation cookie does not change where a sign-in goes", async () => {
    const login = await call("POST", "/dashboard/login", {
      invite: "https://evil.example.com",
      body: { email: EXISTING, password: PASSWORD },
    });
    expect(login.headers.get("location")).toBe("/dashboard");
  });
});

/* ─── Races ─── */

describe("at the same time (#533)", () => {
  const existing = () => ({ userId: ids.existing, sessionId: "ses_none" });

  test("accepted twice: one membership, one event", async () => {
    const { token } = await invite(EXISTING);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => joinWorkspace(token, existing())),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await membershipsOf(ids.existing)).toEqual([
      `${WS_A}:member`,
      `${WS_B}:member`,
    ]);
    const events = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "user.invitation.accepted"));
    expect(events).toHaveLength(1);
  });

  test("accepted while revoked: one of the two wins, never both", async () => {
    for (let i = 0; i < 10; i++) {
      const { id, token } = await invite(EXISTING);
      const [joined, revoked] = await Promise.all([
        joinWorkspace(token, existing()),
        revokeInvitation(actor("ownerB"), id),
      ]);
      expect([joined.ok, revoked.ok].filter(Boolean)).toHaveLength(1);
      const isMember = (await membershipsOf(ids.existing)).includes(`${WS_B}:member`);
      expect(isMember).toBe(joined.ok);
      await db
        .delete(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.userId, ids.existing),
            eq(workspaceMembers.workspaceId, WS_B),
          ),
        );
    }
  });

  test("an inviter removed from the workspace: its invitation is dead for an existing account too", async () => {
    const { token } = await invite(EXISTING, "member", actor("adminB", "admin"));
    const removed = await removeMember(
      { workspaceId: WS_B, userId: ids.ownerB },
      ids.adminB,
    );
    expect(removed.ok).toBe(true);
    expect(await joinWorkspace(token, existing())).toEqual({
      ok: false,
      reason: "invalid",
    });
  });
});

/* ─── Migration ─── */

test("migration 0055 files the past invitation events, and nothing else", async () => {
  const { id } = await invite(UNKNOWN);
  await db.delete(auditEvents);
  const insert = (
    eventId: string,
    action: string,
    targetId: string,
    workspaceId: string | null = null,
  ) =>
    db.insert(auditEvents).values({
      id: eventId,
      action,
      targetId,
      workspaceId,
      actorType: "system",
      actorLabel: "test",
      outcome: "success",
    });
  await insert("aud_known", "user.invitation.created", id);
  await insert("aud_gone", "user.invitation.accepted", "utk_deleted");
  await insert("aud_filed", "user.invitation.revoked", "utk_deleted", WS_B);
  await insert("aud_other", "user.deactivated", id);

  const file = join(
    import.meta.dir,
    "../../drizzle/0055_invitation_events_workspace.sql",
  );
  const migration = await Bun.file(file).text();
  await db.transaction(async (tx) => {
    for (const statement of migration.split("--> statement-breakpoint")) {
      await tx.execute(sql.raw(statement));
    }
  });

  const rows = await db
    .select({ id: auditEvents.id, workspaceId: auditEvents.workspaceId })
    .from(auditEvents);
  expect(new Map(rows.map((row) => [row.id, row.workspaceId]))).toEqual(
    new Map([
      ["aud_known", WS_B],
      ["aud_gone", WS_A],
      ["aud_filed", WS_B],
      ["aud_other", null],
    ]),
  );
  const refused = await db
    .update(auditEvents)
    .set({ actorLabel: "changed" })
    .catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(Error);
});
