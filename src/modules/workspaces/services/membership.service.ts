import {
  and,
  eq,
  getTableName,
  inArray,
  isNull,
  sql,
  type AnyColumn,
  type SQL,
} from "drizzle-orm";
import { db } from "../../../db/index.ts";
import { users } from "../../users/models/user.schema.ts";
import { workspaceMembers } from "../models/workspace.schema.ts";
import type { Tx, UserRole } from "../../users/types/user.types.ts";
import { DEFAULT_WORKSPACE_ID } from "../types/workspace.types.ts";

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
 * Sets an account's role in the default workspace (#526), in the
 * transaction that changes it. The Users page manages that workspace's
 * roles until members are managed per workspace (#533).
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
 * An account's role in the default workspace, as a subquery (#532), or
 * `null` when it is not a member of it. The Users page manages accounts
 * from that workspace until #533, so this is what an account may do there:
 * a role held in another workspace gives no authority over it.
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
 * workspace's data: `REQUIRE_2FA`, SSO linking, who may manage an account.
 */
export function highestRoleOf(userId: AnyColumn): SQL<string> {
  return highestRoleOfId(qualified(userId));
}

/** {@link highestRoleOf} for a raw SQL expression, such as an aliased table's id. */
export function highestRoleOfId(userId: SQL): SQL<string> {
  return sql<string>`(
    select case
      when "who"."is_instance_owner" or bool_or("held"."role" = 'owner') then 'owner'
      when bool_or("held"."role" = 'admin') then 'admin'
      else 'member'
    end
    from "users" as "who"
    left join "workspace_members" as "held" on "held"."user_id" = "who"."id"
    where "who"."id" = ${userId}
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
