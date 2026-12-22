/**
 * Members of a workspace (#533), through the real dashboard and services
 * on a real Postgres:
 *
 * - An admin of one workspace cannot see, change or remove a member of
 *   another, on any route; the answer is the one an unknown id gets.
 * - What goes with a membership (keys, invitations, admin keys) changes in
 *   that workspace only.
 * - A workspace always keeps an active owner, whatever runs at once; when
 *   its owners were deactivated, the instance owner names a new one.
 * - Migration `0054` files past role changes under their workspace and
 *   leaves the audit log append-only.
 */
import { describe, test, expect, beforeEach } from "bun:test";
import { join } from "path";
import { Elysia } from "elysia";
import { and, eq, isNull, sql } from "drizzle-orm";
import { withRequestContext } from "../../src/middleware/request-context.ts";
import { loginAttemptMap } from "../../src/middleware/login-rate-limit.ts";
import { pagesPlugin } from "../../src/pages/pages.plugin.tsx";
import { exportBudgetMap, resetExportSlots } from "../../src/pages/lib/export-limiter.ts";
import { apiKeys } from "../../src/modules/api-keys/models/api-key.schema.ts";
import { createApiKey } from "../../src/modules/api-keys/services/api-key.service.ts";
import { auditEvents } from "../../src/modules/audit/models/audit-event.schema.ts";
import { users } from "../../src/modules/users/models/user.schema.ts";
import { userCredentials } from "../../src/modules/users/models/user-credential.schema.ts";
import { userTokens } from "../../src/modules/users/models/user-token.schema.ts";
import { mintToken } from "../../src/modules/users/services/token.service.ts";
import {
  deactivateAccount,
  removeAccount,
} from "../../src/modules/users/services/user-admin.service.ts";
import type { AttemptLimiter } from "../../src/modules/users/types/user.types.ts";
import { workspaceMembers } from "../../src/modules/workspaces/models/workspace.schema.ts";
import {
  changeMemberRole,
  leaveWorkspace,
  listOwnerlessWorkspaces,
  makeOwner,
  nameWorkspaceOwner,
  removeMember,
} from "../../src/modules/workspaces/services/member-admin.service.ts";
import { generateId } from "../../src/utils/id.ts";
import { flashOfResponse } from "../flash-of.ts";
import { truncateAll, seed, db } from "./_helpers.ts";

const app = new Elysia().wrap(withRequestContext).use(pagesPlugin);

const WS_A = "ws_default";
const WS_B = "ws_test_b";
const PASSWORD = "correct horse battery staple";

/** Never rate limited, and counts what it is asked. */
const NO_LIMIT: AttemptLimiter = {
  take: () => Promise.resolve(false),
  isLimited: () => Promise.resolve(false),
  clear: () => Promise.resolve(),
};

/** Workspace B's people, and two in the default workspace. */
const NAMES = ["instance", "adminA", "ownerB", "adminB", "memberB"] as const;
type Name = (typeof NAMES)[number];
const ids: Record<Name, string> = {
  instance: "",
  adminA: "",
  ownerB: "",
  adminB: "",
  memberB: "",
};
const tokens: Record<Name, string> = { ...ids };

beforeEach(async () => {
  loginAttemptMap.clear();
  exportBudgetMap.clear();
  resetExportSlots();
  await truncateAll();
  await seed.workspace({ id: WS_B, slug: "test-b" });
  ids.instance = (
    await seed.owner({ email: "instance@example.com", password: PASSWORD })
  ).id;
  ids.adminA = (await seed.user({ email: "admin-a@example.com", role: "admin" })).id;
  for (const [name, role] of [
    ["ownerB", "owner"],
    ["adminB", "admin"],
    ["memberB", "member"],
  ] as const) {
    const { id } = await seed.user({
      email: `${name.toLowerCase()}@example.com`,
      role,
      workspaceId: WS_B,
      ...(role === "owner" ? { password: PASSWORD } : {}),
    });
    ids[name] = id;
  }
  for (const name of NAMES) {
    tokens[name] = (await seed.session({ userId: ids[name] })).token;
  }
});

/* ─── Helpers ─── */

/** A same-origin dashboard request as `name`. */
function call(
  method: "GET" | "POST",
  path: string,
  name: Name,
  body: Record<string, string> = {},
): Promise<Response> {
  const headers: Record<string, string> = { cookie: `bm_session=${tokens[name]}` };
  if (method === "GET") {
    return app.handle(new Request(`http://localhost${path}`, { headers }));
  }
  headers["origin"] = "http://localhost";
  headers["content-type"] = "application/x-www-form-urlencoded";
  return app.handle(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers,
      body: new URLSearchParams(body).toString(),
    }),
  );
}

/** An account acting in a workspace. */
const as = (name: Name, workspaceId: string = WS_B) => ({
  workspaceId,
  userId: ids[name],
});

/** Every membership as `workspace:role`, by account name. */
async function memberships(): Promise<Partial<Record<Name, string[]>>> {
  const rows = await db.select().from(workspaceMembers);
  const result: Partial<Record<Name, string[]>> = {};
  for (const name of NAMES) {
    result[name] = rows
      .filter((row) => row.userId === ids[name])
      .map((row) => `${row.workspaceId}:${row.role}`)
      .toSorted();
  }
  return result;
}

/** How many active owners a workspace has. */
async function activeOwners(workspaceId: string): Promise<number> {
  const rows = await db
    .select({ id: users.id })
    .from(workspaceMembers)
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.role, "owner"),
        isNull(users.disabledAt),
      ),
    );
  return rows.length;
}

/** An open invitation issued by `invitedBy` in a workspace. */
async function invite(
  invitedBy: string,
  role: "admin" | "member",
  workspaceId: string,
): Promise<string> {
  const id = generateId("utk");
  await db.insert(userTokens).values({
    id,
    email: `${id.toLowerCase()}@example.org`,
    purpose: "invite",
    role,
    workspaceId,
    invitedBy,
    tokenHash: mintToken().hash,
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  return id;
}

/** The invitations still open. */
async function openInvites(): Promise<string[]> {
  const rows = await db
    .select({ id: userTokens.id })
    .from(userTokens)
    .where(isNull(userTokens.revokedAt));
  return rows.map((row) => row.id);
}

/** What the row of a key says about its use. */
async function keyState(id: string) {
  const [row] = await db
    .select({
      isActive: apiKeys.isActive,
      isAdmin: apiKeys.isAdmin,
      reason: apiKeys.disabledReason,
    })
    .from(apiKeys)
    .where(eq(apiKeys.id, id));
  return row;
}

/* ─── Isolation ─── */

describe("members of another workspace (#533)", () => {
  /** Every route that names a member, with a body that would work. */
  const ROUTES: ReadonlyArray<[string, Record<string, string>]> = [
    ["role", { role: "member" }],
    ["owner", { password: PASSWORD }],
    ["remove", {}],
  ];

  test("the page and its export list the current workspace only", async () => {
    for (const path of ["/dashboard/members", "/dashboard/members/export.csv"]) {
      const inB = await (await call("GET", path, "adminB")).text();
      expect(inB).toContain("ownerb@example.com");
      expect(inB).not.toContain("instance@example.com");
      expect(inB).not.toContain("admin-a@example.com");
      const inA = await (await call("GET", path, "adminA")).text();
      expect(inA).toContain("instance@example.com");
      expect(inA).not.toContain("ownerb@example.com");
    }
  });

  test.each(ROUTES)(
    "POST /:id/%s: another workspace's member answers like an unknown id, and nothing changes",
    async (action, body) => {
      const before = await memberships();
      const answers: string[] = [];
      for (const target of [ids.adminA, "usr_missing"]) {
        const response = await call(
          "POST",
          `/dashboard/members/${target}/${action}`,
          "ownerB",
          body,
        );
        answers.push(`${response.status} ${response.headers.get("location")}`);
      }
      expect(answers[0]).toBe("302 /dashboard/members?flash=member_not_found");
      expect(answers[1]).toBe(answers[0] ?? "");
      expect(await memberships()).toEqual(before);
    },
  );

  test("an owner or admin of a workspace reaches no account action", async () => {
    for (const name of ["ownerB", "adminB", "adminA"] as const) {
      for (const action of [
        "deactivate",
        "reactivate",
        "remove",
        "reset-password",
        "transfer",
      ]) {
        const response = await call(
          "POST",
          `/dashboard/users/${ids.memberB}/${action}`,
          name,
          { confirm: "memberb@example.com", password: PASSWORD },
        );
        expect(`${name} ${action} ${response.status}`).toBe(`${name} ${action} 403`);
      }
    }
  });

  test("the Users page opens for the instance owner in whatever workspace and role", async () => {
    await seed.role(ids.instance, "member", WS_B);
    tokens.instance = (
      await seed.session({ userId: ids.instance, workspaceId: WS_B })
    ).token;
    expect((await call("GET", "/dashboard/members", "instance")).status).toBe(403);
    const page = await call("GET", "/dashboard/users", "instance");
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("ownerb@example.com");
    expect(html).toContain('href="/dashboard/users/export.csv"');
  });

  test("a creator who left is not named in the workspace", async () => {
    await seed.apiKey({ name: "k", createdByUserId: ids.memberB, workspaceId: WS_B });
    expect(await removeMember(as("ownerB"), ids.memberB)).toEqual({ ok: true });
    const html = await (
      await call("GET", "/dashboard/api-keys?tab=revoked", "ownerB")
    ).text();
    expect(html).toContain("Disabled: creator left the workspace");
    expect(html).toContain("Former member");
    expect(html).not.toContain("memberb@example.com");
  });
});

/* ─── Roles ─── */

describe("changing a role (#533)", () => {
  test("who may: an owner only, through the page", async () => {
    const path = `/dashboard/members/${ids.memberB}/role`;
    expect((await call("POST", path, "adminB", { role: "admin" })).status).toBe(403);
    const response = await call("POST", path, "ownerB", { role: "admin" });
    expect(flashOfResponse(response)?.message).toBe("Role changed to admin.");
    expect((await memberships()).memberB).toEqual([`${WS_B}:admin`]);
  });

  test("owner is not a role this route gives, and a no-op is refused", async () => {
    for (const [role, reason] of [
      ["owner", "invalid_role"],
      ["boss", "invalid_role"],
      ["member", "unchanged"],
    ] as const) {
      expect(await changeMemberRole(as("ownerB"), ids.memberB, role)).toEqual({
        ok: false,
        reason,
      });
    }
  });

  test("it changes one workspace: keys and invitations of the other stay", async () => {
    await seed.role(ids.adminB, "admin", WS_A);
    const seedKey = (workspaceId: string) =>
      seed.apiKey({
        name: workspaceId,
        isAdmin: true,
        createdByUserId: ids.adminB,
        workspaceId,
      });
    const keyB = await seedKey(WS_B);
    const keyA = await seedKey(WS_A);
    await invite(ids.adminB, "member", WS_B);
    const inviteA = await invite(ids.adminB, "member", WS_A);

    expect(await changeMemberRole(as("ownerB"), ids.adminB, "member")).toEqual({
      ok: true,
    });
    expect((await memberships()).adminB).toEqual([`${WS_A}:admin`, `${WS_B}:member`]);
    expect(await keyState(keyB.id)).toEqual({
      isActive: true,
      isAdmin: false,
      reason: null,
    });
    expect(await keyState(keyA.id)).toEqual({
      isActive: true,
      isAdmin: true,
      reason: null,
    });
    expect(await openInvites()).toEqual([inviteA]);
  });

  test("an owner made admin keeps the invitations an admin may issue", async () => {
    await seed.role(ids.adminB, "owner", WS_B);
    await invite(ids.adminB, "admin", WS_B);
    const kept = await invite(ids.adminB, "member", WS_B);
    expect(await changeMemberRole(as("ownerB"), ids.adminB, "admin")).toEqual({
      ok: true,
    });
    expect(await openInvites()).toEqual([kept]);
  });

  test("the instance owner is not demoted or removed in the default workspace, by a co-owner either", async () => {
    await seed.user({ email: "co@example.com", role: "owner", isInstanceOwner: false });
    const [co] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, "co@example.com"));
    const actor = { workspaceId: WS_A, userId: co?.id ?? "" };
    const refused = { ok: false, reason: "instance_owner" } as const;
    expect(await changeMemberRole(actor, ids.instance, "member")).toEqual(refused);
    expect(await removeMember(actor, ids.instance)).toEqual(refused);
    expect(await leaveWorkspace(as("instance", WS_A))).toEqual(refused);
  });
});

describe("making another owner (#533)", () => {
  const path = () => `/dashboard/members/${ids.adminB}/owner`;

  test("with the acting owner's password; both own the workspace, neither the instance", async () => {
    const wrong = await call("POST", path(), "ownerB", { password: "nope" });
    expect(flashOfResponse(wrong)?.message).toContain("Wrong password");
    expect((await memberships()).adminB).toEqual([`${WS_B}:admin`]);

    const response = await call("POST", path(), "ownerB", { password: PASSWORD });
    expect(flashOfResponse(response)?.message).toBe("Role changed to owner.");
    expect(await activeOwners(WS_B)).toBe(2);
    const flagged = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.isInstanceOwner, true));
    expect(flagged).toEqual([{ id: ids.instance }]);
  });

  test("an admin cannot, even with a right password", async () => {
    expect((await call("POST", path(), "adminB", { password: PASSWORD })).status).toBe(
      403,
    );
    expect(await activeOwners(WS_B)).toBe(1);
  });

  test("the guesses are limited like a login's", async () => {
    let calls = 0;
    const limited: AttemptLimiter = {
      ...NO_LIMIT,
      take: () => Promise.resolve(++calls > 1),
    };
    expect(await makeOwner(as("ownerB"), ids.adminB, "nope", limited)).toEqual({
      ok: false,
      reason: "wrong_password",
    });
    expect(await makeOwner(as("ownerB"), ids.adminB, PASSWORD, limited)).toEqual({
      ok: false,
      reason: "rate_limited",
    });
  });

  test("not an account with an SSO link and no second factor", async () => {
    await db.insert(userCredentials).values({
      id: generateId("crd"),
      userId: ids.adminB,
      type: "oauth",
      provider: "oidc:https://idp.example.com",
      providerAccountId: "sub",
    });
    const refused = { ok: false, reason: "sso_link_without_second_factor" } as const;
    expect(await makeOwner(as("ownerB"), ids.adminB, PASSWORD, NO_LIMIT)).toEqual(
      refused,
    );
    await deactivateAccount(ids.instance, ids.ownerB);
    expect(
      await nameWorkspaceOwner(as("instance"), ids.adminB, PASSWORD, NO_LIMIT),
    ).toEqual(refused);
  });
});

/* ─── Leaving and removing ─── */

describe("ending a membership (#533)", () => {
  test("removal: the keys and invitations of that workspace only; the account stays", async () => {
    await seed.role(ids.memberB, "admin", WS_A);
    const keyB = await seed.apiKey({
      name: "b",
      createdByUserId: ids.memberB,
      workspaceId: WS_B,
    });
    const keyA = await seed.apiKey({ name: "a", createdByUserId: ids.memberB });
    await invite(ids.memberB, "member", WS_B);
    const inviteA = await invite(ids.memberB, "member", WS_A);
    tokens.memberB = (
      await seed.session({ userId: ids.memberB, workspaceId: WS_B })
    ).token;

    const response = await call(
      "POST",
      `/dashboard/members/${ids.memberB}/remove`,
      "adminB",
    );
    expect(flashOfResponse(response)?.type).toBe("success");
    expect((await memberships()).memberB).toEqual([`${WS_A}:admin`]);
    expect(await keyState(keyB.id)).toMatchObject({
      isActive: false,
      reason: "member_removed",
    });
    expect(await keyState(keyA.id)).toMatchObject({ isActive: true });
    expect(await openInvites()).toEqual([inviteA]);

    /** Still signed in, now in its other workspace. */
    const page = await call("GET", "/dashboard/members", "memberB");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("admin-a@example.com");
  });

  test("an admin removes a member, not an admin or an owner", async () => {
    for (const target of [ids.ownerB, ids.instance]) {
      const response = await call(
        "POST",
        `/dashboard/members/${target}/remove`,
        "adminB",
      );
      expect([302, 403]).toContain(response.status);
    }
    expect(await removeMember(as("adminB"), ids.ownerB)).toEqual({
      ok: false,
      reason: "role_not_allowed",
    });
    expect((await memberships()).ownerB).toEqual([`${WS_B}:owner`]);
  });

  test("leaving the only workspace: no dashboard, no other account's data", async () => {
    const response = await call("POST", "/dashboard/members/leave", "memberB");
    expect(response.headers.get("location")).toBe("/dashboard");
    expect((await memberships()).memberB).toEqual([]);
    const home = await call("GET", "/dashboard", "memberB");
    expect(home.status).toBe(403);
    expect(await home.text()).toContain("does not belong to a workspace");
  });

  test("a key created while its creator is removed never stays active", async () => {
    const actor = { id: ids.memberB, role: "member", workspaceId: WS_B } as const;
    await Promise.allSettled([
      createApiKey({ name: "k1" }, actor),
      removeMember(as("ownerB"), ids.memberB),
      createApiKey({ name: "k2" }, actor),
      createApiKey({ name: "k3" }, actor),
    ]);
    const live = await db
      .select({ name: apiKeys.name })
      .from(apiKeys)
      .where(and(eq(apiKeys.createdByUserId, ids.memberB), eq(apiKeys.isActive, true)));
    expect(live).toEqual([]);
    expect((await memberships()).memberB).toEqual([]);
  });
});

/* ─── Always an active owner ─── */

describe("a workspace always keeps an active owner (#533)", () => {
  const LAST = { ok: false, reason: "last_owner" } as const;

  test("the only one cannot leave; nor when the other's account is deactivated", async () => {
    expect(await leaveWorkspace(as("ownerB"))).toEqual(LAST);
    await seed.role(ids.adminB, "owner", WS_B);
    await deactivateAccount(ids.instance, ids.adminB);
    expect(await leaveWorkspace(as("ownerB"))).toEqual(LAST);
    expect(await activeOwners(WS_B)).toBe(1);
  });

  /** Two owners, and two changes at once that would each be fine alone. */
  const RACES: ReadonlyArray<[string, () => Array<Promise<{ ok: boolean }>>]> = [
    ["both leave", () => [leaveWorkspace(as("ownerB")), leaveWorkspace(as("adminB"))]],
    [
      "each removes the other",
      () => [
        removeMember(as("ownerB"), ids.adminB),
        removeMember(as("adminB"), ids.ownerB),
      ],
    ],
    [
      "each demotes the other",
      () => [
        changeMemberRole(as("ownerB"), ids.adminB, "member"),
        changeMemberRole(as("adminB"), ids.ownerB, "member"),
      ],
    ],
    [
      "one leaves while it is the one left by a removal",
      () => [removeMember(as("ownerB"), ids.adminB), leaveWorkspace(as("ownerB"))],
    ],
    [
      "one leaves while the instance owner deletes the other",
      () => [
        leaveWorkspace(as("ownerB")),
        removeAccount(ids.instance, ids.adminB, "adminb@example.com"),
      ],
    ],
  ];

  test.each(RACES)("%s: exactly one is applied", async (_name, race) => {
    for (let round = 0; round < 5; round += 1) {
      await seed.role(ids.ownerB, "owner", WS_B);
      const [there] = await db.select().from(users).where(eq(users.id, ids.adminB));
      if (!there) {
        ids.adminB = (
          await seed.user({
            email: "adminb@example.com",
            role: "owner",
            workspaceId: WS_B,
          })
        ).id;
      }
      await seed.role(ids.adminB, "owner", WS_B);
      const results = await Promise.all(race());
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(await activeOwners(WS_B)).toBe(1);
    }
  });

  test("a workspace whose owner was deactivated gets one from the instance owner", async () => {
    const name = (target: string, password = PASSWORD) =>
      nameWorkspaceOwner(as("instance"), target, password, NO_LIMIT);
    expect(await name(ids.adminB)).toEqual({ ok: false, reason: "has_active_owner" });
    expect(await listOwnerlessWorkspaces()).toEqual([]);

    expect(await deactivateAccount(ids.instance, ids.ownerB)).toEqual({ ok: true });
    expect((await listOwnerlessWorkspaces()).map((w) => w.id)).toEqual([WS_B]);
    expect(await name(ids.ownerB)).toEqual({ ok: false, reason: "account_disabled" });
    expect(await name("usr_missing")).toEqual({ ok: false, reason: "not_found" });
    expect(await name(ids.adminB, "nope")).toEqual({
      ok: false,
      reason: "wrong_password",
    });
    expect(
      await nameWorkspaceOwner(as("adminB"), ids.adminB, PASSWORD, NO_LIMIT),
    ).toEqual({ ok: false, reason: "role_not_allowed" });

    const response = await call(
      "POST",
      `/dashboard/workspaces/${WS_B}/owner`,
      "instance",
      {
        userId: ids.adminB,
        password: PASSWORD,
      },
    );
    expect(flashOfResponse(response)?.message).toBe("The workspace has an owner again.");
    expect((await memberships()).adminB).toEqual([`${WS_B}:owner`]);
    /** The deactivated owner can now be deleted. */
    expect(await removeAccount(ids.instance, ids.ownerB, "ownerb@example.com")).toEqual({
      ok: true,
    });
  });

  test("two owners named at once: one is", async () => {
    await deactivateAccount(ids.instance, ids.ownerB);
    const results = await Promise.all(
      [ids.adminB, ids.memberB].map((id) =>
        nameWorkspaceOwner(as("instance"), id, PASSWORD, NO_LIMIT),
      ),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(await activeOwners(WS_B)).toBe(1);
  });
});

/* ─── Audit log ─── */

describe("membership events (#533)", () => {
  test("belong to the workspace: its admins read them, others do not", async () => {
    await db.delete(auditEvents);
    await changeMemberRole(as("ownerB"), ids.memberB, "admin");
    await removeMember(as("ownerB"), ids.memberB);
    const rows = await db
      .select({ action: auditEvents.action, workspaceId: auditEvents.workspaceId })
      .from(auditEvents);
    expect(rows.toSorted((a, b) => a.action.localeCompare(b.action))).toEqual([
      { action: "member.removed", workspaceId: WS_B },
      { action: "user.role.changed", workspaceId: WS_B },
    ]);
    const read = async (name: Name) =>
      (await call("GET", "/dashboard/audit-log", name)).text();
    expect(await read("adminB")).toContain("memberb@example.com");
    expect(await read("adminA")).not.toContain("memberb@example.com");
    expect(await read("instance")).not.toContain("memberb@example.com");
  });

  test("migration 0054 files the past role changes, and nothing else", async () => {
    await db.delete(auditEvents);
    const insert = (id: string, action: string, workspaceId: string | null) =>
      db.insert(auditEvents).values({
        id,
        action,
        workspaceId,
        actorType: "system",
        actorLabel: "test",
        outcome: "success",
      });
    await insert("aud_role", "user.role.changed", null);
    await insert("aud_role_b", "user.role.changed", WS_B);
    await insert("aud_deactivated", "user.deactivated", null);
    await insert("aud_invite", "user.invitation.created", null);

    const file = join(import.meta.dir, "../../drizzle/0054_members_and_role_events.sql");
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
        ["aud_role", WS_A],
        ["aud_role_b", WS_B],
        ["aud_deactivated", null],
        ["aud_invite", null],
      ]),
    );
    const refused = await db
      .update(auditEvents)
      .set({ actorLabel: "changed" })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(Error);
  });
});
