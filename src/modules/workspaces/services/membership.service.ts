import { sql, type AnyColumn, type SQL } from "drizzle-orm";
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
 * Mirrors an account's instance role onto its membership of the default
 * workspace (#526), in the transaction that changes the role. `users.role`
 * is still what the dashboard checks until #516 moves roles to the
 * workspace, so the two must not drift apart before then.
 */
export async function setInstanceRoleMembership(
  tx: Tx,
  userId: string,
  role: UserRole,
): Promise<void> {
  await setMembership(tx, { workspaceId: DEFAULT_WORKSPACE_ID, userId, role });
}

/**
 * The workspace the dashboard shows an account, as a subquery on its id
 * (#526): the one it joined first. `null` when it belongs to none; the
 * session guard then refuses it, it never falls back to the default
 * workspace. Until the switcher (#516) stores a choice on the session, an
 * account has a single membership, so there is nothing to choose.
 */
export function currentWorkspaceOf(userId: AnyColumn): SQL<string | null> {
  return sql<string | null>`(
    select ${workspaceMembers.workspaceId} from ${workspaceMembers}
    where ${workspaceMembers.userId} = ${userId}
    order by ${workspaceMembers.createdAt}, ${workspaceMembers.workspaceId}
    limit 1
  )`;
}
