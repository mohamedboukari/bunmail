/**
 * Roles per workspace (#532), on a real Postgres: a session works in a
 * workspace only while its account is a member of it; authority over
 * accounts, admin keys and the 2FA policy read the right role when an
 * account holds different ones; migration `0053` keeps every account's
 * access. The role guards themselves run over every route in
 * `dashboard-route-access`.
 */
import { describe, test, expect, beforeEach } from "bun:test";
import { join } from "path";
import { and, eq, sql } from "drizzle-orm";
import { workspaceMembers } from "../../src/modules/workspaces/models/workspace.schema.ts";
import { users } from "../../src/modules/users/models/user.schema.ts";
import { findActiveSession } from "../../src/modules/users/services/session.service.ts";
import {
  deactivateAccount,
  issuePasswordReset,
  reactivateAccount,
  removeAccount,
  transferOwnership,
} from "../../src/modules/users/services/user-admin.service.ts";
import {
  createApiKey,
  setApiKeyAdmin,
} from "../../src/modules/api-keys/services/api-key.service.ts";
import { ApiKeyCreatorInactiveError } from "../../src/modules/api-keys/errors.ts";
import type { AttemptLimiter } from "../../src/modules/users/types/user.types.ts";
import { truncateAll, seed, db } from "./_helpers.ts";

const WS_A = "ws_default";
const WS_B = "ws_test_b";
const PASSWORD = "correct horse battery staple";

/** Never rate limited: limits are tested elsewhere. */
const NO_LIMIT: AttemptLimiter = {
  take: () => Promise.resolve(false),
  isLimited: () => Promise.resolve(false),
  clear: () => Promise.resolve(),
};

/** Ends one membership, as removing a member will (#533). */
async function leave(userId: string, workspaceId: string): Promise<void> {
  await db
    .delete(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.userId, userId),
        eq(workspaceMembers.workspaceId, workspaceId),
      ),
    );
}

beforeEach(async () => {
  await truncateAll();
  await seed.workspace({ id: WS_B, slug: "test-b" });
});

describe("the workspace a session works in (#532)", () => {
  /** Someone else is in the other workspace: its rows must never be picked instead. */
  beforeEach(async () => {
    await seed.user({ email: "other@example.com", role: "admin", workspaceId: WS_B });
  });

  test("the one stored on it, with the role held there", async () => {
    const { id } = await seed.user({ email: "two@example.com", role: "admin" });
    await seed.role(id, "member", WS_B);
    const inB = await seed.session({ userId: id, workspaceId: WS_B });
    const unset = await seed.session({ userId: id });

    expect(await findActiveSession(inB.token)).toMatchObject({
      workspaceId: WS_B,
      role: "member",
      highestRole: "admin",
      isInstanceOwner: false,
    });
    /** Nothing stored: the workspace it joined first. */
    expect(await findActiveSession(unset.token)).toMatchObject({
      workspaceId: WS_A,
      role: "admin",
    });
  });

  test("never one its account no longer belongs to", async () => {
    const { id } = await seed.user({ email: "two@example.com", role: "member" });
    await seed.role(id, "owner", WS_B);
    const { token } = await seed.session({ userId: id, workspaceId: WS_B });

    await leave(id, WS_B);
    expect(await findActiveSession(token)).toMatchObject({
      workspaceId: WS_A,
      role: "member",
      highestRole: "member",
    });

    await leave(id, WS_A);
    expect(await findActiveSession(token)).toMatchObject({
      workspaceId: null,
      role: null,
    });
  });

  test("never one it was never a member of", async () => {
    const { id } = await seed.user({ email: "one@example.com", role: "admin" });
    const { token } = await seed.session({ userId: id, workspaceId: WS_B });
    expect((await findActiveSession(token))?.workspaceId).toBe(WS_A);
  });

  test("owning a workspace does not make an account the instance owner", async () => {
    const { id } = await seed.user({
      email: "b@example.com",
      role: "owner",
      workspaceId: WS_B,
    });
    const { token } = await seed.session({ userId: id });
    expect(await findActiveSession(token)).toMatchObject({
      workspaceId: WS_B,
      role: "owner",
      highestRole: "owner",
      isInstanceOwner: false,
    });
  });
});

describe("authority over accounts (#532, #533)", () => {
  test("only the instance owner has any: no role in any workspace gives it", async () => {
    await seed.owner({ email: "owner@example.com" });
    const admin = await seed.user({ email: "admin@example.com", role: "admin" });
    const target = await seed.user({ email: "target@example.com" });
    /** Owner of this workspace, and of the other one, but not of the instance. */
    const coOwner = await seed.user({
      email: "co-owner@example.com",
      role: "owner",
      isInstanceOwner: false,
      password: PASSWORD,
    });
    const outsider = await seed.user({
      email: "outsider@example.com",
      role: "owner",
      workspaceId: WS_B,
      password: PASSWORD,
    });

    const refused = { ok: false, reason: "role_not_allowed" } as const;
    for (const { id } of [admin, coOwner, outsider]) {
      expect(await deactivateAccount(id, target.id)).toEqual(refused);
      expect(await reactivateAccount(id, target.id)).toEqual(refused);
      expect(await removeAccount(id, target.id, "target@example.com")).toEqual(refused);
      expect(await issuePasswordReset(id, target.id)).toEqual(refused);
      expect(await transferOwnership(id, admin.id, PASSWORD, NO_LIMIT)).toEqual(refused);
    }
  });

  test("the instance owner manages the owner of a workspace it does not belong to", async () => {
    const owner = await seed.owner({ email: "owner@example.com" });
    const outsider = await seed.user({
      email: "outsider@example.com",
      role: "owner",
      workspaceId: WS_B,
    });
    expect((await issuePasswordReset(owner.id, outsider.id)).ok).toBe(true);
    /** The last owner of its workspace: a stolen account must be stoppable. */
    expect(await deactivateAccount(owner.id, outsider.id)).toEqual({ ok: true });
  });

  test("the instance goes to an admin or owner of the default workspace, not of another", async () => {
    const owner = await seed.owner({ email: "owner@example.com", password: PASSWORD });
    const outsider = await seed.user({
      email: "outsider@example.com",
      role: "owner",
      workspaceId: WS_B,
    });
    const coOwner = await seed.user({
      email: "co-owner@example.com",
      role: "owner",
      isInstanceOwner: false,
    });
    expect(await transferOwnership(owner.id, outsider.id, PASSWORD, NO_LIMIT)).toEqual({
      ok: false,
      reason: "not_eligible",
    });
    expect(await transferOwnership(owner.id, coOwner.id, PASSWORD, NO_LIMIT)).toEqual({
      ok: true,
    });
  });
});

describe("admin keys (#532)", () => {
  test("follow the creator's role in the key's workspace", async () => {
    const { id } = await seed.user({ email: "two@example.com", role: "member" });
    await seed.role(id, "admin", WS_B);
    const input = { name: "k", isAdmin: true };

    const here = await createApiKey(input, { id, role: "member", workspaceId: WS_A });
    const there = await createApiKey(input, { id, role: "admin", workspaceId: WS_B });
    expect(here.apiKey.isAdmin).toBe(false);
    expect(there.apiKey.isAdmin).toBe(true);

    expect(await setApiKeyAdmin(here.apiKey.id, true, WS_A)).toEqual({
      ok: false,
      reason: "creator_not_admin",
    });
  });

  test("an account creates none in a workspace it does not belong to", async () => {
    const { id } = await seed.user({ email: "one@example.com", role: "admin" });
    const error = await createApiKey(
      { name: "k" },
      { id, role: "admin", workspaceId: WS_B },
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiKeyCreatorInactiveError);
  });
});

describe("migration 0053 (#532)", () => {
  /** Thrown to undo the test's schema changes. */
  class Rollback extends Error {}

  test("every account keeps its access; one owner of the instance", async () => {
    const owner = await seed.owner({ email: "owner@example.com" });
    const admin = await seed.user({ email: "admin@example.com", role: "admin" });
    const member = await seed.user({ email: "member@example.com" });
    const stale = await seed.user({ email: "stale@example.com" });
    const missing = await seed.user({ email: "missing@example.com", workspaceId: null });
    const migration = await Bun.file(
      join(import.meta.dir, "../../drizzle/0053_instance_owner_and_workspace_roles.sql"),
    ).text();

    let after: Array<{ id: string; role: string; isInstanceOwner: boolean }> = [];
    try {
      await db.transaction(async (tx) => {
        /** The schema as `0052` left it, with the roles on the accounts. */
        await tx.execute(
          sql.raw(`
          DROP INDEX "users_single_instance_owner";
          ALTER TABLE "users" DROP COLUMN "is_instance_owner";
          ALTER TABLE "sessions" DROP COLUMN "workspace_id";
          ALTER TABLE "users" ADD COLUMN "role" varchar(10) DEFAULT 'member' NOT NULL;
          ALTER TABLE "users" ADD CONSTRAINT "users_role_check"
            CHECK ("role" IN ('owner', 'admin', 'member'));
          CREATE UNIQUE INDEX "users_single_owner" ON "users" ("role") WHERE role = 'owner';
          UPDATE "users" SET "role" = 'owner' WHERE "id" = '${owner.id}';
          UPDATE "users" SET "role" = 'admin'
            WHERE "id" IN ('${admin.id}', '${stale.id}', '${missing.id}');
        `),
        );
        for (const statement of migration.split("--> statement-breakpoint")) {
          await tx.execute(sql.raw(statement));
        }
        after = await tx
          .select({
            id: users.id,
            role: workspaceMembers.role,
            isInstanceOwner: users.isInstanceOwner,
          })
          .from(users)
          .innerJoin(workspaceMembers, eq(workspaceMembers.userId, users.id))
          .where(eq(workspaceMembers.workspaceId, WS_A));
        throw new Rollback();
      });
    } catch (error: unknown) {
      if (!(error instanceof Rollback)) throw error;
    }

    expect(
      new Map(after.map((row) => [row.id, [row.role, row.isInstanceOwner]])),
    ).toEqual(
      new Map([
        [owner.id, ["owner", true]],
        [admin.id, ["admin", false]],
        [member.id, ["member", false]],
        [stale.id, ["admin", false]],
        [missing.id, ["admin", false]],
      ]),
    );
  });
});
