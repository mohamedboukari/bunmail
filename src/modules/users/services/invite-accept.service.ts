import { and, eq, sql } from "drizzle-orm";
import { db } from "../../../db/index.ts";
import { generateId } from "../../../utils/id.ts";
import { UserStoreError, withSanitizedErrors } from "../errors.ts";
import { users } from "../models/user.schema.ts";
import { userCredentials } from "../models/user-credential.schema.ts";
import { userTokens } from "../models/user-token.schema.ts";
import {
  isInviteRole,
  type InviteRole,
  type Tx,
  type AcceptInvitationResult,
  type InviteAcceptance,
  type InviteTarget,
  type JoinWorkspaceResult,
  type JoiningAccount,
  type SessionClient,
} from "../types/user.types.ts";
import { hashPassword } from "./password.service.ts";
import { createSession } from "./session.service.ts";
import { locateSession } from "./session-location.service.ts";
import { sessionIp } from "./session-policy.service.ts";
import { hashToken } from "./token.service.ts";
import { recordAuditEvent } from "../../audit/services/audit.service.ts";
import {
  PASSWORD_CREDENTIAL,
  UNIQUE_VIOLATION,
  acceptableInvite,
  emailHasAccount,
  emailIsMember,
  revokeOpenInvites,
  withInviteLock,
} from "./invite-store.service.ts";
import { logger } from "../../../utils/logger.ts";
import {
  addMembership,
  setMembership,
} from "../../workspaces/services/membership.service.ts";
import { memberLimitReached } from "../../workspaces/services/workspace-limits.service.ts";
import { workspaces } from "../../workspaces/models/workspace.schema.ts";
import { sessions } from "../models/session.schema.ts";

/**
 * Accepting an invitation (#217): the read-only token lookup for the form,
 * then either a new account (`acceptInvitation`) or an existing one that
 * signed in (`joinWorkspace`, #533). The public surface is
 * `invite.service.ts`.
 */

/**
 * Looks up an acceptable invitation token: live, and its inviter still
 * an enabled account that may grant its role. Read-only: `GET
 * /dashboard/invite` uses it to render the form without spending the
 * token, so link scanners and prefetchers cannot burn it. Returns `null`
 * for every invalid case (unknown, expired, used, revoked, inviter gone,
 * disabled or demoted) so callers cannot tell them apart.
 */
export async function findLiveInvitation(token: string): Promise<InviteTarget | null> {
  const [row] = await withSanitizedErrors(() =>
    db
      .select({
        id: userTokens.id,
        email: userTokens.email,
        role: userTokens.role,
        workspaceId: workspaces.id,
        workspaceName: workspaces.name,
      })
      .from(userTokens)
      .innerJoin(workspaces, eq(workspaces.id, userTokens.workspaceId))
      .where(and(acceptableInvite(), eq(userTokens.tokenHash, hashToken(token))))
      .limit(1),
  );
  if (!row?.email || !row.role || !isInviteRole(row.role)) return null;
  return {
    invitationId: row.id,
    email: row.email,
    role: row.role,
    workspaceId: row.workspaceId,
    workspaceName: row.workspaceName,
  };
}

/**
 * Whether the workspace has no place left (#559), which takes a limit
 * lowered after the invitation was sent. Asked before the invitation is
 * spent, so the link works again once there is a place.
 */
async function workspaceIsFull(tx: Tx, target: InviteTarget): Promise<boolean> {
  const limit = await memberLimitReached(tx, target.workspaceId);
  if (limit === null) return false;
  logger.warn("Invitation not accepted: workspace member limit reached", {
    invitationId: target.invitationId,
    workspaceId: target.workspaceId,
    limit,
  });
  return true;
}

/** A spent invitation: whom it was for, and what it grants. */
interface SpentInvitation {
  invitationId: string;
  email: string;
  role: InviteRole;
  invitedBy: string | null;
  workspaceId: string;
}

/**
 * Spends an acceptable invitation under the address lock: the conditional
 * `UPDATE` re-checks everything on the live rows, the inviter included, so
 * a second submission, or one racing a revoke, gets `null`.
 */
async function spendInvitation(
  tx: Tx,
  tokenHash: string,
): Promise<SpentInvitation | null> {
  const [spent] = await tx
    .update(userTokens)
    .set({ usedAt: sql`now()` })
    .where(and(acceptableInvite(), eq(userTokens.tokenHash, tokenHash)))
    .returning({
      invitationId: userTokens.id,
      email: userTokens.email,
      role: userTokens.role,
      invitedBy: userTokens.invitedBy,
      workspaceId: userTokens.workspaceId,
    });
  if (!spent?.email || !spent.role || !isInviteRole(spent.role)) return null;
  /**
   * Every invitation names its workspace since #526 (older ones were
   * backfilled by migration `0050`). One without is refused rather than
   * guessed: the guess would grant access to someone's data.
   */
  if (spent.workspaceId === null) {
    logger.warn("Invitation refused: it names no workspace", {
      invitationId: spent.invitationId,
    });
    return null;
  }
  const { invitationId, email, role, invitedBy, workspaceId } = spent;
  return { invitationId, email, role, invitedBy, workspaceId };
}

/**
 * Accepts an invitation: creates the account and signs it in (#217).
 * Order matters on this unauthenticated path:
 *
 * 1. A cheap indexed lookup first: a dead token never reaches argon2id.
 * 2. `hashPassword` outside the transaction, so the address lock is never
 *    held during argon2id.
 * 3. Under the address lock, in one transaction: refuse if an account
 *    holds the address (the invitation stays open: its holder signs in to
 *    accept it, `joinWorkspace`, #533) or the workspace is at its limit of
 *    members (#559, the invitation stays open too); spend the token with a conditional
 *    `UPDATE ... SET used_at = now()` on the live predicate plus the
 *    inviter re-check (`inviterStillGrants`: an inviter deleted, disabled
 *    or demoted since sending makes the token invalid; a concurrent
 *    second submission gets no row); insert the user with the invited
 *    role and the name; insert the `password` credential; revoke every
 *    other open invitation for the address into that workspace; open the
 *    session.
 *
 * `email_verified_at` stays null: the link may have been shared by hand
 * (when no system sender is configured), which proves nothing about the
 * mailbox.
 *
 * All or nothing: a failure rolls back every step. A unique violation on
 * `users.email` (an account created outside the invitation lock, e.g. the
 * owner bootstrap) is reported as `account_exists`.
 *
 * @param acceptance - Name (trimmed here again) and password, both
 *                     already checked against the policy by the caller.
 * @param client     - Request metadata stored with the new session.
 */
export async function acceptInvitation(
  token: string,
  acceptance: InviteAcceptance,
  client: SessionClient = { ip: null, userAgent: null },
): Promise<AcceptInvitationResult> {
  const target = await findLiveInvitation(token);
  if (!target) return { ok: false, reason: "invalid" };

  const secretHash = await hashPassword(acceptance.password);
  const tokenHash = hashToken(token);
  const name = acceptance.name.trim();

  let result: AcceptInvitationResult;
  try {
    result = await withInviteLock(
      target.email,
      async (tx): Promise<AcceptInvitationResult> => {
        if (await emailHasAccount(tx, target.email)) {
          return { ok: false, reason: "account_exists" };
        }
        if (await workspaceIsFull(tx, target)) {
          return { ok: false, reason: "workspace_full" };
        }

        const spent = await spendInvitation(tx, tokenHash);
        if (!spent) return { ok: false, reason: "invalid" };
        const { email, role, workspaceId } = spent;

        const userId = generateId("usr");
        await tx.insert(users).values({ id: userId, email, name });
        /** A member of the workspace it was invited into (#526). */
        await setMembership(tx, { workspaceId, userId, role });
        const credentialId = generateId("crd");
        await tx.insert(userCredentials).values({
          id: credentialId,
          userId,
          type: PASSWORD_CREDENTIAL,
          secretHash,
        });
        await revokeOpenInvites(tx, email, workspaceId);

        const session = await createSession(
          {
            userId,
            assurance: "password",
            authMethod: PASSWORD_CREDENTIAL,
            credentialId,
            ...client,
          },
          tx,
        );
        /** Recorded with the new account (#221): both commit, or neither. */
        await recordAuditEvent(
          {
            workspaceId,
            action: "user.invitation.accepted",
            actor: { type: "user", id: userId, label: email },
            ...client,
            target: { type: "invitation", id: spent.invitationId, label: email },
            metadata: { role, invitedBy: spent.invitedBy },
          },
          tx,
        );
        return {
          ok: true,
          userId,
          email,
          role,
          invitedBy: spent.invitedBy,
          sessionId: session.sessionId,
          sessionToken: session.token,
        };
      },
    );
  } catch (error: unknown) {
    if (error instanceof UserStoreError && error.sqlState === UNIQUE_VIOLATION) {
      return { ok: false, reason: "account_exists" };
    }
    throw error;
  }
  /** Committed: look the new session's location up in the background (#281). */
  if (result.ok) void locateSession(result.sessionId, sessionIp(client.ip));
  return result;
}

/**
 * Accepts an invitation with an existing account (#533): the signed-in
 * holder of the invited address becomes a member of the workspace, and its
 * session works in it from the next request. Needs both the link and the
 * sign-in: neither the address nor the link alone is enough, since account
 * addresses are not verified and a link can be passed on.
 *
 * In one transaction under the address lock: the account must be enabled
 * and hold the invited address (its row is locked, so a deactivation waits
 * or wins), the workspace must have a place (#559), the token is spent like in {@link acceptInvitation}, the
 * membership inserted. An account that is a member already keeps its role:
 * an invitation never changes one.
 */
export async function joinWorkspace(
  token: string,
  account: JoiningAccount,
  client: SessionClient = { ip: null, userAgent: null },
): Promise<JoinWorkspaceResult> {
  const target = await findLiveInvitation(token);
  if (!target) return { ok: false, reason: "invalid" };

  return withInviteLock(target.email, async (tx): Promise<JoinWorkspaceResult> => {
    const [holder] = await tx
      .select({ email: users.email, disabledAt: users.disabledAt })
      .from(users)
      .where(eq(users.id, account.userId))
      .for("share");
    if (!holder || holder.disabledAt !== null || holder.email !== target.email) {
      return { ok: false, reason: "wrong_account" };
    }
    /** A member already takes no new place, whatever the limit. */
    if (
      !(await emailIsMember(tx, target.email, target.workspaceId)) &&
      (await workspaceIsFull(tx, target))
    ) {
      return { ok: false, reason: "workspace_full" };
    }
    const spent = await spendInvitation(tx, hashToken(token));
    if (!spent) return { ok: false, reason: "invalid" };
    const { invitationId, email, role, invitedBy, workspaceId } = spent;

    const joined = await addMembership(tx, {
      workspaceId,
      userId: account.userId,
      role,
    });
    await tx
      .update(sessions)
      .set({ workspaceId })
      .where(
        and(eq(sessions.id, account.sessionId), eq(sessions.userId, account.userId)),
      );
    if (!joined) return { ok: false, reason: "already_member" };
    await revokeOpenInvites(tx, email, workspaceId);
    /** Recorded with the membership (#221): both commit, or neither. */
    await recordAuditEvent(
      {
        workspaceId,
        action: "user.invitation.accepted",
        actor: { type: "user", id: account.userId, label: email },
        ...client,
        target: { type: "invitation", id: invitationId, label: email },
        metadata: { role, invitedBy },
      },
      tx,
    );
    return { ok: true, invitationId, workspaceId, role, invitedBy };
  });
}
