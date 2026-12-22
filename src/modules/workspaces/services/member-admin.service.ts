import { and, asc, eq, sql } from "drizzle-orm";
import { db } from "../../../db/index.ts";
import { logger } from "../../../utils/logger.ts";
import { recordAuditEvent } from "../../audit/services/audit.service.ts";
import { withSanitizedErrors } from "../../users/errors.ts";
import { users } from "../../users/models/user.schema.ts";
import { revokeInvitesIssuedBy } from "../../users/services/invite.service.ts";
import { withOwnerLock } from "../../users/services/owner.service.ts";
import { ownPasswordRefusal } from "../../users/services/password-check.service.ts";
import {
  disableKeysCreatedBy,
  downgradeAdminKeysCreatedBy,
} from "../../users/services/record-ownership.service.ts";
import { ssoLinkWithoutSecondFactor } from "../../users/services/sso-owner-rule.service.ts";
import {
  isInviteRole,
  isUserRole,
  type AttemptLimiter,
  type DbExecutor,
  type SessionClient,
  type Tx,
  type UserRole,
} from "../../users/types/user.types.ts";
import { workspaceMembers, workspaces } from "../models/workspace.schema.ts";
import type {
  MemberAction,
  MemberActionResult,
  MemberRefusal,
  MemberSummary,
  OwnerlessWorkspace,
} from "../types/member.types.ts";
import { memberActionRefusal, type MemberParty } from "./member-policy.service.ts";
import {
  hasActiveOwner,
  hasOtherActiveOwner,
  setMembership,
} from "./membership.service.ts";

/**
 * The members of one workspace (#533): list them, change a role, make
 * another owner, remove one, leave; and, for the instance owner, name the
 * owner of a workspace left without an active one. Who may do what lives
 * in `member-policy.service.ts`.
 *
 * Only the membership changes. The account, its password and its other
 * workspaces belong to nobody here: an admin of one workspace never
 * reaches them (the Users page, for the instance owner, does).
 *
 * Every action runs in one transaction under the `bunmail:owner` advisory
 * lock, like the account actions, so two of them never interleave: each
 * is checked against what the previous one committed. That is what keeps
 * "a workspace always has an active owner" true when two owners leave, or
 * remove each other, at the same moment.
 *
 * What goes with a role, in that workspace only: leaving or being removed
 * revokes the open invitations the member issued and disables the API keys
 * it created (`member_removed`); becoming a `member` revokes the
 * invitations and makes its admin keys restricted; going from owner to
 * admin revokes the `admin` invitations an admin could not have issued.
 *
 * Logs every outcome once, with IDs and roles only. Database errors leave
 * this module as `UserStoreError` (SQLSTATE only).
 */

/** Longest member list the page shows; a backstop, not paging. */
const MEMBER_LIST_LIMIT = 1000;

/** No request metadata (a script, a test): the event is still recorded. */
const NO_CLIENT: SessionClient = { ip: null, userAgent: null };

/** Who acts, and in which workspace. */
export interface MemberActor {
  /** The workspace the request works in: every action stays inside it. */
  workspaceId: string;
  /** `users.id` of the signed-in account. */
  userId: string;
  client?: SessionClient;
}

/** A member row, with the email its audit label needs. */
interface MemberRow extends MemberParty {
  /** PII: log it redacted. */
  email: string;
}

/** What an applied action changed, for its log line. */
interface MemberChange {
  oldRole: UserRole | null;
  newRole: UserRole | null;
  invitesRevoked?: number;
  keysDisabled?: number;
  adminKeysDowngraded?: number;
}

/** The log message of each applied action. */
const APPLIED_MESSAGE: Record<MemberAction, string> = {
  change_role: "Member role changed",
  make_owner: "Member made owner",
  remove: "Member removed from the workspace",
  leave: "Member left the workspace",
  name_owner: "Workspace owner named",
};

/** Every member of `workspaceId`, first joined first. */
export async function listMembers(workspaceId: string): Promise<MemberSummary[]> {
  const rows = await withSanitizedErrors(() =>
    db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        role: workspaceMembers.role,
        isInstanceOwner: users.isInstanceOwner,
        disabledAt: users.disabledAt,
        joinedAt: workspaceMembers.createdAt,
      })
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(eq(workspaceMembers.workspaceId, workspaceId))
      .orderBy(asc(workspaceMembers.createdAt), asc(users.id))
      .limit(MEMBER_LIST_LIMIT),
  );
  const members: MemberSummary[] = [];
  for (const { disabledAt, role, ...row } of rows) {
    /** Unreachable while `workspace_members_role_check` holds: skipped, never guessed. */
    if (!isUserRole(role)) continue;
    members.push({ ...row, role, disabled: disabledAt !== null });
  }
  return members;
}

/** One member, or `null` when the account is not in the workspace. */
async function readMember(
  executor: DbExecutor,
  workspaceId: string,
  userId: string,
): Promise<MemberRow | null> {
  const [row] = await executor
    .select({
      id: users.id,
      email: users.email,
      role: workspaceMembers.role,
      isInstanceOwner: users.isInstanceOwner,
      disabledAt: users.disabledAt,
    })
    .from(workspaceMembers)
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, userId),
      ),
    )
    .limit(1);
  if (!row || !isUserRole(row.role)) return null;
  const { disabledAt, role, ...rest } = row;
  return { ...rest, role, disabled: disabledAt !== null };
}

/**
 * {@link readMember} with the membership row locked. The lock is a
 * statement of its own: creating an API key holds a share lock on the
 * creator's membership, so this waits for it, and the statements after it
 * see (and disable) the key it created.
 */
async function lockMember(
  tx: Tx,
  workspaceId: string,
  userId: string,
): Promise<MemberRow | null> {
  await tx
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, userId),
      ),
    )
    .for("update");
  return readMember(tx, workspaceId, userId);
}

/** Logs a refused action at `warn`, IDs and the reason only, and answers it. */
function refuse(
  action: MemberAction,
  actor: { workspaceId: string; userId: string },
  targetUserId: string,
  reason: MemberRefusal,
): MemberActionResult {
  logger.warn("Member action refused", {
    action,
    workspaceId: actor.workspaceId,
    actorId: actor.userId,
    targetUserId,
    reason,
  });
  return { ok: false, reason };
}

/** Logs an applied action at `info`, after its transaction committed. */
function applied(
  action: MemberAction,
  actor: { workspaceId: string; userId: string },
  targetUserId: string,
  change: MemberChange,
): MemberActionResult {
  logger.info(APPLIED_MESSAGE[action], {
    action,
    workspaceId: actor.workspaceId,
    actorId: actor.userId,
    targetUserId,
    ...change,
  });
  return { ok: true };
}

/** The fields every membership event shares. */
function auditParties(
  actor: MemberActor,
  acting: { id: string; email: string },
  target: { id: string; email: string },
) {
  return {
    workspaceId: actor.workspaceId,
    actor: { type: "user" as const, id: acting.id, label: acting.email },
    ...(actor.client ?? NO_CLIENT),
    target: { type: "user" as const, id: target.id, label: target.email },
  };
}

/**
 * Runs one action: under the owner lock, locks both memberships, checks
 * the rules against them, then lets `mutate` check its own input, write
 * and record its audit event. `mutate` returns the change for the log
 * line, or a refusal, which must come before any write.
 */
async function runMemberAction(
  action: Exclude<MemberAction, "name_owner">,
  actor: MemberActor,
  targetId: string,
  mutate: (
    tx: Tx,
    acting: MemberRow,
    target: MemberRow,
  ) => Promise<MemberChange | MemberRefusal>,
): Promise<MemberActionResult> {
  const { workspaceId } = actor;
  const outcome = await withOwnerLock(
    async (tx): Promise<MemberChange | MemberRefusal> => {
      const acting = await lockMember(tx, workspaceId, actor.userId);
      if (!acting || acting.disabled) return "actor_inactive";
      const target = await lockMember(tx, workspaceId, targetId);
      if (!target) return "not_found";
      return (
        memberActionRefusal(action, workspaceId, acting, target) ??
        mutate(tx, acting, target)
      );
    },
  );
  return typeof outcome === "string"
    ? refuse(action, actor, targetId, outcome)
    : applied(action, actor, targetId, outcome);
}

/**
 * Changes a member's role to `admin` or `member` (owners only, another
 * owner included). `rawRole` is the submitted value: `owner` has its own
 * action ({@link makeOwner}), so it is `invalid_role` here like anything
 * unknown. The new role applies on the target's next request.
 */
export async function changeMemberRole(
  actor: MemberActor,
  targetId: string,
  rawRole: string,
): Promise<MemberActionResult> {
  if (!isInviteRole(rawRole)) {
    return refuse("change_role", actor, targetId, "invalid_role");
  }
  const newRole = rawRole;
  const { workspaceId } = actor;
  return runMemberAction(
    "change_role",
    actor,
    targetId,
    async (tx, acting, target): Promise<MemberChange | MemberRefusal> => {
      if (target.role === newRole) return "unchanged";
      if (
        target.role === "owner" &&
        !(await hasOtherActiveOwner(tx, workspaceId, target.id))
      ) {
        return "last_owner";
      }
      await setMembership(tx, { workspaceId, userId: target.id, role: newRole });
      await recordAuditEvent(
        {
          ...auditParties(actor, acting, target),
          action: "user.role.changed",
          metadata: { from: target.role, to: newRole },
        },
        tx,
      );
      const change = { oldRole: target.role, newRole };
      if (newRole === "admin") {
        const invitesRevoked = await revokeInvitesIssuedBy(tx, target.id, {
          role: "admin",
          workspaceId,
        });
        return { ...change, invitesRevoked };
      }
      return {
        ...change,
        invitesRevoked: await revokeInvitesIssuedBy(tx, target.id, { workspaceId }),
        adminKeysDowngraded: await downgradeAdminKeysCreatedBy(
          tx,
          target.id,
          workspaceId,
        ),
      };
    },
  );
}

/**
 * Makes a member an owner, next to the owners already there (owners
 * only), confirmed with the acting owner's password: an owner can remove
 * the others, so a stolen session alone must not create one. The rules are
 * read first without a lock, so a request that would be refused anyway
 * costs no argon2id work, then checked again under the lock.
 */
export async function makeOwner(
  actor: MemberActor,
  targetId: string,
  password: string,
  limiter: AttemptLimiter,
): Promise<MemberActionResult> {
  const { workspaceId } = actor;
  const action = "make_owner";
  const early = await withSanitizedErrors(async () => {
    const acting = await readMember(db, workspaceId, actor.userId);
    if (!acting || acting.disabled) return "actor_inactive";
    const target = await readMember(db, workspaceId, targetId);
    if (!target) return "not_found";
    const refusal =
      memberActionRefusal(action, workspaceId, acting, target) ??
      ((await ssoLinkWithoutSecondFactor(db, targetId))
        ? "sso_link_without_second_factor"
        : null);
    return refusal ?? { acting, target };
  });
  if (typeof early === "string") return refuse(action, actor, targetId, early);

  const wrong = await ownPasswordRefusal(actor.userId, password, limiter);
  if (wrong === "wrong_password") {
    await recordAuditEvent({
      ...auditParties(actor, early.acting, early.target),
      action: "user.role.changed",
      outcome: "failure",
      metadata: { from: early.target.role, to: "owner", reason: wrong },
    });
  }
  if (wrong) return refuse(action, actor, targetId, wrong);

  const result = await runMemberAction(
    action,
    actor,
    targetId,
    async (tx, acting, target): Promise<MemberChange | MemberRefusal> => {
      if (await ssoLinkWithoutSecondFactor(tx, target.id)) {
        return "sso_link_without_second_factor";
      }
      await setMembership(tx, { workspaceId, userId: target.id, role: "owner" });
      await recordAuditEvent(
        {
          ...auditParties(actor, acting, target),
          action: "user.role.changed",
          metadata: { from: target.role, to: "owner" },
        },
        tx,
      );
      return { oldRole: target.role, newRole: "owner" };
    },
  );
  if (result.ok) await limiter.clear();
  return result;
}

/**
 * Ends a membership and what depends on it in that workspace. Deletes the
 * membership first: a key being created meanwhile either committed before
 * the row was locked, and is disabled here, or finds no membership.
 */
async function endMembership(
  tx: Tx,
  workspaceId: string,
  target: MemberRow,
): Promise<{ keysDisabled: number; invitesRevoked: number } | "last_owner"> {
  if (
    target.role === "owner" &&
    !(await hasOtherActiveOwner(tx, workspaceId, target.id))
  ) {
    return "last_owner";
  }
  await tx
    .delete(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, target.id),
      ),
    );
  return {
    invitesRevoked: await revokeInvitesIssuedBy(tx, target.id, { workspaceId }),
    keysDisabled: await disableKeysCreatedBy(tx, target.id, {
      reason: "member_removed",
      workspaceId,
    }),
  };
}

/**
 * Removes a member from the workspace: an owner anyone else, an admin a
 * member. Its account and its other workspaces are untouched; on its next
 * request it works in another of its workspaces, or in none.
 */
export async function removeMember(
  actor: MemberActor,
  targetId: string,
): Promise<MemberActionResult> {
  return runMemberAction(
    "remove",
    actor,
    targetId,
    async (tx, acting, target): Promise<MemberChange | MemberRefusal> => {
      const ended = await endMembership(tx, actor.workspaceId, target);
      if (typeof ended === "string") return ended;
      await recordAuditEvent(
        {
          ...auditParties(actor, acting, target),
          action: "member.removed",
          metadata: { role: target.role, keysDisabled: ended.keysDisabled },
        },
        tx,
      );
      return { oldRole: target.role, newRole: null, ...ended };
    },
  );
}

/** Leaves the workspace: any role, except its last active owner. */
export async function leaveWorkspace(actor: MemberActor): Promise<MemberActionResult> {
  return runMemberAction(
    "leave",
    actor,
    actor.userId,
    async (tx, acting): Promise<MemberChange | MemberRefusal> => {
      const ended = await endMembership(tx, actor.workspaceId, acting);
      if (typeof ended === "string") return ended;
      await recordAuditEvent(
        {
          ...auditParties(actor, acting, acting),
          action: "member.left",
          metadata: { role: acting.role, keysDisabled: ended.keysDisabled },
        },
        tx,
      );
      return { oldRole: acting.role, newRole: null, ...ended };
    },
  );
}

/* ─── Workspaces without an active owner ─── */

/** Workspaces none of whose owners is active, by name, for the Users page. */
export async function listOwnerlessWorkspaces(): Promise<OwnerlessWorkspace[]> {
  return withSanitizedErrors(() =>
    db
      .select({ id: workspaces.id, name: workspaces.name })
      .from(workspaces)
      .where(
        sql`NOT EXISTS (SELECT 1 FROM ${workspaceMembers} AS held JOIN ${users} AS holder ON holder.id = held.user_id WHERE held.workspace_id = ${workspaces.id} AND held.role = 'owner' AND holder.disabled_at IS NULL)`,
      )
      .orderBy(asc(workspaces.name), asc(workspaces.id)),
  );
}

/** What naming an owner needs to know, or why it is refused. */
async function nameOwnerParties(
  executor: DbExecutor,
  actor: MemberActor,
  targetId: string,
): Promise<
  | MemberRefusal
  | {
      acting: { id: string; email: string };
      target: { id: string; email: string };
      oldRole: UserRole | null;
    }
> {
  const account = async (id: string) => {
    const [row] = await executor
      .select({
        id: users.id,
        email: users.email,
        isInstanceOwner: users.isInstanceOwner,
        disabledAt: users.disabledAt,
      })
      .from(users)
      .where(eq(users.id, id))
      .limit(1);
    return row;
  };
  const acting = await account(actor.userId);
  if (!acting || acting.disabledAt !== null) return "actor_inactive";
  if (!acting.isInstanceOwner) return "role_not_allowed";
  const [workspace] = await executor
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.id, actor.workspaceId))
    .limit(1);
  const target = await account(targetId);
  if (!workspace || !target) return "not_found";
  /** An owner of it that is active: its own members take it from there. */
  if (await hasActiveOwner(executor, workspace.id)) return "has_active_owner";
  if (target.disabledAt !== null) return "account_disabled";
  if (await ssoLinkWithoutSecondFactor(executor, target.id)) {
    return "sso_link_without_second_factor";
  }
  const member = await readMember(executor, workspace.id, target.id);
  return { acting, target, oldRole: member?.role ?? null };
}

/**
 * The instance owner names an active account the owner of a workspace that
 * has no active one (its last owner was deactivated), confirmed with its
 * password like every new owner. `actor.workspaceId` is that workspace,
 * which the instance owner need not belong to. The deactivated owners keep
 * their role: the new one can remove them. Recorded in that workspace's
 * audit log, so its members see who was put in charge.
 */
export async function nameWorkspaceOwner(
  actor: MemberActor,
  targetId: string,
  password: string,
  limiter: AttemptLimiter,
): Promise<MemberActionResult> {
  const action = "name_owner";
  const early = await withSanitizedErrors(() => nameOwnerParties(db, actor, targetId));
  if (typeof early === "string") return refuse(action, actor, targetId, early);

  const wrong = await ownPasswordRefusal(actor.userId, password, limiter);
  if (wrong === "wrong_password") {
    await recordAuditEvent({
      ...auditParties(actor, early.acting, early.target),
      action: "member.owner_named",
      outcome: "failure",
      metadata: { from: early.oldRole, reason: wrong },
    });
  }
  if (wrong) return refuse(action, actor, targetId, wrong);

  const outcome = await withOwnerLock(
    async (tx): Promise<MemberChange | MemberRefusal> => {
      const parties = await nameOwnerParties(tx, actor, targetId);
      if (typeof parties === "string") return parties;
      const { acting, target, oldRole } = parties;
      await setMembership(tx, {
        workspaceId: actor.workspaceId,
        userId: target.id,
        role: "owner",
      });
      await recordAuditEvent(
        {
          ...auditParties(actor, acting, target),
          action: "member.owner_named",
          metadata: { from: oldRole },
        },
        tx,
      );
      return { oldRole, newRole: "owner" };
    },
  );
  if (typeof outcome === "string") return refuse(action, actor, targetId, outcome);
  await limiter.clear();
  return applied(action, actor, targetId, outcome);
}
