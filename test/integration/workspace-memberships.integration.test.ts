/**
 * Every account belongs to a workspace (#526), on a real Postgres: creating
 * an account or changing its role writes its membership in the same
 * transaction, migration `0050` repairs the accounts and invitations made
 * since `0049`, and an account that belongs to no workspace cannot open
 * the dashboard.
 */
import { describe, test, expect, beforeEach } from "bun:test";
import { join } from "path";
import { eq, sql } from "drizzle-orm";
import { Elysia } from "elysia";
import { pagesPlugin } from "../../src/pages/pages.plugin.tsx";
import { workspaceMembers } from "../../src/modules/workspaces/models/workspace.schema.ts";
import { userTokens } from "../../src/modules/users/models/user-token.schema.ts";
import { users } from "../../src/modules/users/models/user.schema.ts";
import { bootstrapOwner } from "../../src/modules/users/services/owner.service.ts";
import { createInvitation } from "../../src/modules/users/services/invite-issue.service.ts";
import { acceptInvitation } from "../../src/modules/users/services/invite-accept.service.ts";
import { changeAccountRole } from "../../src/modules/users/services/user-admin.service.ts";
import { transferOwnership } from "../../src/modules/users/services/user-admin-transfer.service.ts";
import { findActiveSession } from "../../src/modules/users/services/session.service.ts";
import type { AttemptLimiter } from "../../src/modules/users/types/user.types.ts";
import { truncateAll, seed, db } from "./_helpers.ts";

const PASSWORD = "correct horse battery staple";
const WS_B = "ws_test_b";

/** Never rate limited: limits are tested elsewhere. */
const NO_LIMIT: AttemptLimiter = {
  take: () => Promise.resolve(false),
  isLimited: () => Promise.resolve(false),
  clear: () => Promise.resolve(),
};

/** Memberships as `workspace:role`, by user id. */
async function memberships(): Promise<Record<string, string[]>> {
  const rows = await db.select().from(workspaceMembers);
  const byUser: Record<string, string[]> = {};
  for (const row of rows) {
    (byUser[row.userId] ??= []).push(`${row.workspaceId}:${row.role}`);
  }
  return byUser;
}

beforeEach(async () => {
  await truncateAll();
  await seed.workspace({ id: WS_B, slug: "test-b" });
});

describe("an account and its membership are created together (#526)", () => {
  test("the owner, at bootstrap", async () => {
    await bootstrapOwner("owner@example.com");
    const [owner] = await db.select({ id: users.id }).from(users);
    expect(await memberships()).toEqual({ [owner!.id]: ["ws_default:owner"] });

    /** Every later boot runs it again: still one membership. */
    await bootstrapOwner("owner@example.com");
    expect(await memberships()).toEqual({ [owner!.id]: ["ws_default:owner"] });
  });

  test("an invited account, in the workspace of its invitation", async () => {
    const owner = await seed.owner({ email: "owner@example.com" });
    const issued = await createInvitation(
      { id: owner.id, role: "owner" },
      "new@example.org",
      "admin",
    );
    if (!issued.ok) throw new Error(issued.reason);
    const [invite] = await db
      .select({ workspaceId: userTokens.workspaceId })
      .from(userTokens);
    expect(invite?.workspaceId).toBe("ws_default");

    /** Moved to another workspace, to prove the invitation decides. */
    await db.update(userTokens).set({ workspaceId: WS_B });
    const accepted = await acceptInvitation(issued.invitation.token, {
      name: "New",
      password: PASSWORD,
    });
    if (!accepted.ok) throw new Error(accepted.reason);
    expect((await memberships())[accepted.userId]).toEqual([`${WS_B}:admin`]);
    expect((await findActiveSession(accepted.sessionToken))?.workspaceId).toBe(WS_B);
  });

  test("an invitation that names no workspace is refused, and creates no account", async () => {
    const owner = await seed.owner({ email: "owner@example.com" });
    const issued = await createInvitation(
      { id: owner.id, role: "owner" },
      "new@example.org",
      "member",
    );
    if (!issued.ok) throw new Error(issued.reason);
    await db.update(userTokens).set({ workspaceId: null });

    expect(
      await acceptInvitation(issued.invitation.token, {
        name: "New",
        password: PASSWORD,
      }),
    ).toEqual({ ok: false, reason: "invalid" });
    expect(await db.select().from(users)).toHaveLength(1);
  });
});

describe("a role change reaches the membership (#526)", () => {
  test("promoting and demoting", async () => {
    const owner = await seed.owner({ email: "owner@example.com" });
    const member = await seed.user({ email: "member@example.com" });
    await changeAccountRole(owner.id, member.id, "admin");
    expect((await memberships())[member.id]).toEqual(["ws_default:admin"]);
    await changeAccountRole(owner.id, member.id, "member");
    expect((await memberships())[member.id]).toEqual(["ws_default:member"]);
  });

  test("transferring ownership changes both accounts", async () => {
    const owner = await seed.owner({ email: "owner@example.com", password: PASSWORD });
    const admin = await seed.user({
      email: "admin@example.com",
      role: "admin",
      password: PASSWORD,
    });
    const result = await transferOwnership(owner.id, admin.id, PASSWORD, NO_LIMIT);
    expect(result.ok).toBe(true);
    expect(await memberships()).toEqual({
      [owner.id]: ["ws_default:admin"],
      [admin.id]: ["ws_default:owner"],
    });
  });
});

describe("the dashboard needs a workspace (#526)", () => {
  const app = new Elysia().use(pagesPlugin);
  const get = (path: string, token: string): Promise<Response> =>
    app.handle(
      new Request(`http://localhost${path}`, {
        headers: { cookie: `bm_session=${token}` },
      }),
    );

  test("an account without one gets 403, not the default workspace and not a login loop", async () => {
    const { id } = await seed.user({
      email: "lost@example.com",
      role: "admin",
      workspaceId: null,
    });
    const { token } = await seed.session({ userId: id });

    for (const path of ["/dashboard", "/dashboard/emails", "/dashboard/api-keys"]) {
      const res = await get(path, token);
      expect({ path, status: res.status }).toEqual({ path, status: 403 });
      expect(await res.text()).toContain("does not belong to a workspace");
    }
  });

  test("an account with one still opens it", async () => {
    const { id } = await seed.user({ email: "ok@example.com", role: "admin" });
    const { token } = await seed.session({ userId: id });
    expect((await get("/dashboard", token)).status).toBe(200);
  });
});

describe("migration 0050 (#526)", () => {
  /** Runs the migration file the way the runner does: split at breakpoints. */
  async function runMigration(): Promise<void> {
    const file = join(
      import.meta.dir,
      "../../drizzle/0050_workspace_memberships_backfill.sql",
    );
    for (const statement of (await Bun.file(file).text()).split(
      "--> statement-breakpoint",
    )) {
      if (statement.trim()) await db.execute(sql.raw(statement));
    }
  }

  test("adds missing memberships, fixes stale roles, files invitations; twice is once", async () => {
    const missing = await seed.user({
      email: "missing@example.com",
      role: "admin",
      workspaceId: null,
    });
    const stale = await seed.user({ email: "stale@example.com", role: "member" });
    await db.update(users).set({ role: "admin" }).where(eq(users.id, stale.id));
    const elsewhere = await seed.user({ email: "b@example.com", workspaceId: WS_B });
    const token = {
      tokenHash: "x",
      expiresAt: new Date(Date.now() + 86_400_000),
    };
    await db.insert(userTokens).values([
      {
        ...token,
        id: "utk_invite",
        purpose: "invite",
        email: "i@example.org",
        role: "member",
      },
      {
        ...token,
        tokenHash: "y",
        id: "utk_reset",
        purpose: "password_reset",
        userId: stale.id,
      },
    ]);

    await runMigration();
    await runMigration();

    expect(await memberships()).toEqual({
      [missing.id]: ["ws_default:admin"],
      [stale.id]: ["ws_default:admin"],
      [elsewhere.id]: [`${WS_B}:member`],
    });
    const tokens = await db
      .select({ id: userTokens.id, workspaceId: userTokens.workspaceId })
      .from(userTokens)
      .orderBy(userTokens.id);
    expect(tokens).toEqual([
      { id: "utk_invite", workspaceId: "ws_default" },
      { id: "utk_reset", workspaceId: null },
    ]);
  });
});
