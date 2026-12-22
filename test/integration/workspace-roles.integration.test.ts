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
  changeAccountRole,
  deactivateAccount,
  issuePasswordReset,
  removeAccount,
  transferOwnership,
} from "../../src/modules/users/services/user-admin.service.ts";
import { findLivePasswordReset } from "../../src/modules/users/services/password-reset.service.ts";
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

describe("authority over accounts (#532)", () => {
  test("the owner of another workspace has none here, member or not", async () => {
    await seed.owner({ email: "owner@example.com" });
    const admin = await seed.user({ email: "admin@example.com", role: "admin" });
    const target = await seed.user({ email: "target@example.com" });
    const insider = await seed.user({
      email: "insider@example.com",
      password: PASSWORD,
    });
    await seed.role(insider.id, "owner", WS_B);
    const outsider = await seed.user({
      email: "outsider@example.com",
      role: "owner",
      workspaceId: WS_B,
      password: PASSWORD,
    });

    const actors = [
      { id: insider.id, reason: "role_not_allowed" },
      { id: outsider.id, reason: "actor_inactive" },
    ] as const;
    for (const { id, reason } of actors) {
      const refused = { ok: false, reason } as const;
      expect(await changeAccountRole(id, target.id, "admin")).toEqual(refused);
      expect(await deactivateAccount(id, target.id)).toEqual(refused);
      expect(await removeAccount(id, target.id, "target@example.com")).toEqual(refused);
      expect(await issuePasswordReset(id, target.id)).toEqual(refused);
      expect(await transferOwnership(id, admin.id, PASSWORD, NO_LIMIT)).toEqual(refused);
    }
  });

  test("an admin here does not manage an account that is an owner elsewhere", async () => {
    const admin = await seed.user({ email: "admin@example.com", role: "admin" });
    const target = await seed.user({ email: "target@example.com" });
    await seed.role(target.id, "owner", WS_B);
    const refused = { ok: false, reason: "target_is_owner" } as const;
    expect(await deactivateAccount(admin.id, target.id)).toEqual(refused);
    expect(await issuePasswordReset(admin.id, target.id)).toEqual(refused);
  });

  test("a reset link dies when its issuer keeps a role only elsewhere", async () => {
    const admin = await seed.user({ email: "admin@example.com", role: "admin" });
    await seed.role(admin.id, "owner", WS_B);
    const target = await seed.user({ email: "target@example.com" });
    const issued = await issuePasswordReset(admin.id, target.id);
    if (!issued.ok) throw new Error(issued.reason);
    const token = new URL(issued.url).searchParams.get("token") ?? "";
    expect(await findLivePasswordReset(token)).not.toBeNull();

    await seed.role(admin.id, "member");
    expect(await findLivePasswordReset(token)).toBeNull();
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
