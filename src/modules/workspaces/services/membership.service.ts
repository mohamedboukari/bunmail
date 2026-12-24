import {
  and,
  eq,
  getTableName,
  inArray,
  isNull,
  ne,
  sql,
  type AnyColumn,
  type SQL,
} from "drizzle-orm";
import { db } from "../../../db/index.ts";
import { users } from "../../users/models/user.schema.ts";
import { workspaceMembers } from "../models/workspace.schema.ts";
import type { DbExecutor, Tx, UserRole } from "../../users/types/user.types.ts";
import { DEFAULT_WORKSPACE_ID, type WorkspaceChoice } from "../types/workspace.types.ts";

/**
 * Makes `userId` a member of a workspace with `role`, or changes the role
 * of the membership it already has (#526). Always runs in the transaction
 * that creates the account or changes its role: an account and its
 * membership commit together, so no account is left without one and the
 * two roles never disagree.
 */
export async function setMembership(
  tx: Tx,
  membership: { workspaceId: string; userId: string; role: UserRole },
): Promise<void> {
  await tx
    .insert(workspaceMembers)
    .values(membership)
    .onConflictDoUpdate({
      target: [workspaceMembers.workspaceId, workspaceMembers.userId],
      set: { role: membership.role },
    });
}

/**
 * Makes `userId` a member of a workspace unless it is one already (#533):
 * accepting an invitation must never change a role, least of all an
 * owner's.
 *
 * @returns whether the membership is new.
 */
export async function addMembership(
  tx: Tx,
  membership: { workspaceId: string; userId: string; role: UserRole },
): Promise<boolean> {
  const rows = await tx
    .insert(workspaceMembers)
    .values(membership)
    .onConflictDoNothing()
    .returning({ userId: workspaceMembers.userId });
  return rows.length > 0;
}

/**
 * Sets an account's role in the default workspace (#526): the instance
 * owner always owns it, so it changes with the owner setup and with a
 * transfer of the instance. Every other role change goes through the
 * Members page (`member-admin.service.ts`, #533).
 */
export async function setDefaultWorkspaceRole(
  tx: Tx,
  userId: string,
  role: UserRole,
): Promise<void> {
  await setMembership(tx, { workspaceId: DEFAULT_WORKSPACE_ID, userId, role });
}

/** `table.column` of an outer query, so a subquery never binds it to its own table. */
function qualified(column: AnyColumn): SQL {
  return sql`${sql.identifier(getTableName(column.table))}.${sql.identifier(column.name)}`;
}

/**
 * The workspace a session works in, as a subquery (#526, #532): the one
 * stored on the session while the account is still a member of it, else
 * the one it joined first. `null` when it belongs to none; the session
 * guard then refuses it, it never falls back to the default workspace.
 */
export function currentWorkspaceOf(
  userId: AnyColumn,
  preferred: AnyColumn,
): SQL<string | null> {
  return sql<string | null>`(
    select "own"."workspace_id" from "workspace_members" as "own"
    where "own"."user_id" = ${qualified(userId)}
    order by ("own"."workspace_id" = ${qualified(preferred)}) desc nulls last,
      "own"."created_at", "own"."workspace_id"
    limit 1
  )`;
}

/**
 * The workspaces an account belongs to, by name, as a subquery (#534), so
 * the sidebar's switcher costs no query of its own. JSON text, for
 * {@link parseWorkspaceChoices}.
 */
export function workspaceChoicesOf(userId: AnyColumn): SQL<string> {
  return sql<string>`(
    select coalesce(
      json_agg(json_build_object('id', "one"."id", 'name', "one"."name",
          'suspended', "one"."status" = 'suspended')
        order by lower("one"."name"), "one"."id"),
      '[]'
    )::text
    from "workspace_members" as "mine"
    join "workspaces" as "one" on "one"."id" = "mine"."workspace_id"
    where "mine"."user_id" = ${qualified(userId)}
  )`;
}

/** Reads what {@link workspaceChoicesOf} built, without trusting its shape. */
export function parseWorkspaceChoices(json: string): WorkspaceChoice[] {
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return [];
    if (!("id" in entry) || !("name" in entry)) return [];
    const { id, name } = entry;
    if (typeof id !== "string" || typeof name !== "string") return [];
    return [{ id, name, suspended: "suspended" in entry && entry.suspended === true }];
  });
}

/**
 * An account's role in the default workspace, as a subquery (#532), or
 * `null` when it is not a member of it: the instance goes only to an
 * admin or owner of that workspace.
 */
export function defaultWorkspaceRoleOf(userId: AnyColumn): SQL<string | null> {
  return sql<string | null>`(
    select "base"."role" from "workspace_members" as "base"
    where "base"."user_id" = ${qualified(userId)}
      and "base"."workspace_id" = ${DEFAULT_WORKSPACE_ID}
  )`;
}

/**
 * The highest role an account holds in any workspace, as a subquery
 * (#532); `owner` for the instance owner, `member` without a membership.
 * For the rules that protect the account itself rather than one
 * workspace's data: `REQUIRE_2FA` and SSO linking.
 */
export function highestRoleOf(userId: AnyColumn): SQL<string> {
  return sql<string>`(
    select case
      when "who"."is_instance_owner" or bool_or("held"."role" = 'owner') then 'owner'
      when bool_or("held"."role" = 'admin') then 'admin'
      else 'member'
    end
    from "users" as "who"
    left join "workspace_members" as "held" on "held"."user_id" = "who"."id"
    where "who"."id" = ${qualified(userId)}
    group by "who"."id"
  )`;
}

/**
 * The active accounts that are admin or owner of a workspace (#532): only
 * their keys there may be admin keys.
 */
export async function workspaceAdminIds(workspaceId: string): Promise<Set<string>> {
  const rows = await db
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        inArray(workspaceMembers.role, ["admin", "owner"]),
        isNull(users.disabledAt),
      ),
    );
  return new Set(rows.map((row) => row.userId));
}

/** The memberships, joined to accounts, that make a workspace owned: an active owner. */
const activeOwner = and(eq(workspaceMembers.role, "owner"), isNull(users.disabledAt));

/** Whether a workspace has an active owner (#533). */
export function hasActiveOwner(
  executor: DbExecutor,
  workspaceId: string,
): Promise<boolean> {
  return hasOtherActiveOwner(executor, workspaceId, null);
}

/**
 * Whether a workspace keeps an active owner without `userId` (#533).
 * Checked, under the owner lock, before an owner leaves, is removed or is
 * demoted: an owner whose account is deactivated does not count, since
 * nobody could then manage the workspace.
 */
export async function hasOtherActiveOwner(
  executor: DbExecutor,
  workspaceId: string,
  userId: string | null,
): Promise<boolean> {
  const [row] = await executor
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        userId === null ? undefined : ne(workspaceMembers.userId, userId),
        activeOwner,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Whether deleting `userId` would leave a workspace it owns without an
 * active owner (#533). Deactivating it never asks: a stolen account must
 * be stoppable at once, and the instance owner can then name another owner.
 */
export async function isOnlyActiveOwnerSomewhere(
  executor: DbExecutor,
  userId: string,
): Promise<boolean> {
  const owned = await executor
    .select({ workspaceId: workspaceMembers.workspaceId })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.userId, userId), eq(workspaceMembers.role, "owner")));
  for (const { workspaceId } of owned) {
    if (!(await hasOtherActiveOwner(executor, workspaceId, userId))) return true;
  }
  return false;
}
