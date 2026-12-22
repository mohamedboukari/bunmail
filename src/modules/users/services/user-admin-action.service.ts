import { eq } from "drizzle-orm";
import { logger } from "../../../utils/logger.ts";
import { recordAuditEvent } from "../../audit/services/audit.service.ts";
import { users } from "../models/user.schema.ts";
import {
  defaultWorkspaceRoleOf,
  highestRoleOf,
} from "../../workspaces/services/membership.service.ts";
import {
  isUserRole,
  type AccountAction,
  type AccountActionResult,
  type AccountRefusal,
  type ContentRecordCounts,
  type SessionClient,
  type Tx,
  type UserRole,
} from "../types/user.types.ts";
import { withOwnerLock } from "./owner.service.ts";
import { accountActionRefusal, type AccountParty } from "./user-admin-policy.service.ts";

/**
 * How an account action runs (#218): under the owner lock, on the locked
 * live rows, with its audit row and its one log line. The public surface
 * is `user-admin.service.ts`.
 */

/** Longest account list the Users page shows; a backstop, not paging. */
export const ACCOUNT_LIST_LIMIT = 1000;

/** No request metadata (a script, a test): the event is still recorded. */
export const NO_CLIENT: SessionClient = { ip: null, userAgent: null };

/** Status of an account in a log line; `removed` once it is deleted. */
type AccountStatus = "active" | "disabled" | "removed";

/** An account row as the rules and the log lines need it. */
export interface AccountRow extends AccountParty {
  /** Stored (lower-cased) email. PII: log it redacted. */
  email: string;
  /** The highest role it holds in any workspace (#532). */
  highestRole: UserRole;
}

/** What an applied action changed, for its log line. */
interface AccountChange {
  oldRole?: UserRole;
  newRole?: UserRole;
  oldStatus?: AccountStatus;
  newStatus?: AccountStatus;
  sessionsRevoked?: number;
  invitesRevoked?: number;
  /** The previous owner's new role (ownership transfer). */
  previousOwnerRole?: UserRole;
  /** Open owner setup links revoked (ownership transfer). */
  setupLinksRevoked?: number;
  /** The target's email, redacted: only for a removal, whose row is gone. */
  email?: string;
  /** Open password reset links revoked (#277). */
  resetLinksRevoked?: number;
  /** `user_tokens.id` of a new password reset link (#277); never the token. */
  resetId?: string;
  /** API keys of the target disabled (#219, deactivation and removal). */
  keysDisabled?: number;
  /** Templates, domains and webhooks moved to the new owner (#219, ownership transfer; keys never move). */
  recordsMoved?: ContentRecordCounts;
  /** When that link expires, ISO 8601. */
  expiresAt?: string;
}

/** Outcome of the locked part of an action. */
type LockedOutcome =
  { ok: true; change: AccountChange } | { ok: false; reason: AccountRefusal };

/** The log message of each applied action. */
const APPLIED_MESSAGE: Record<AccountAction, string> = {
  deactivate: "Account deactivated",
  reactivate: "Account reactivated",
  remove: "Account removed",
  transfer_ownership: "Ownership transferred",
  reset_password: "Password reset link issued",
};

/** `active` or `disabled`, from the row. */
export function statusOf(account: AccountParty): AccountStatus {
  return account.disabled ? "disabled" : "active";
}

/**
 * The columns an account is built from (#533): the instance owner flag
 * and the role in the default workspace, which decide what may be done,
 * and the highest role anywhere, for the record of a removal. Every role
 * change runs under the owner lock, taken before these are read.
 */
export const ACCOUNT_COLUMNS = {
  id: users.id,
  email: users.email,
  isInstanceOwner: users.isInstanceOwner,
  defaultRole: defaultWorkspaceRoleOf(users.id),
  highestRole: highestRoleOf(users.id),
  disabledAt: users.disabledAt,
};

/**
 * Builds an `AccountRow` from a selected row; `null` when there is no
 * row, or when a role is unknown (unreachable while
 * `workspace_members_role_check` holds): fail closed, never guess.
 */
export function toAccountRow(
  row:
    | {
        id: string;
        email: string;
        isInstanceOwner: boolean;
        defaultRole: string | null;
        highestRole: string;
        disabledAt: Date | null;
      }
    | undefined,
): AccountRow | null {
  if (!row || !isUserRole(row.highestRole)) return null;
  const { defaultRole } = row;
  if (defaultRole !== null && !isUserRole(defaultRole)) return null;
  return {
    id: row.id,
    email: row.email,
    isInstanceOwner: row.isInstanceOwner,
    defaultRole,
    highestRole: row.highestRole,
    disabled: row.disabledAt !== null,
  };
}

/**
 * Reads one account and locks its row (`FOR NO KEY UPDATE`: blocks other
 * writers of the row, not an invitation insert that references it).
 */
async function lockAccount(tx: Tx, id: string): Promise<AccountRow | null> {
  const [row] = await tx
    .select(ACCOUNT_COLUMNS)
    .from(users)
    .where(eq(users.id, id))
    .limit(1)
    .for("no key update");
  return toAccountRow(row);
}

/**
 * Writes an applied action to the audit log (#221), inside its
 * transaction: the change and its record commit together. The actor and
 * the target come from the locked rows, so the labels are the live
 * emails (the target's is passed explicitly: a removal deletes the row).
 */
async function recordAccountAction(
  tx: Tx,
  action: AccountAction,
  parties: { actor: AccountRow; target: AccountRow; change: AccountChange },
  client: SessionClient,
): Promise<void> {
  const { actor, target, change } = parties;
  const common = {
    actor: { type: "user" as const, id: actor.id, label: actor.email },
    ...client,
    target: { type: "user" as const, id: target.id, label: target.email },
  };
  switch (action) {
    case "deactivate":
      await recordAuditEvent(
        {
          ...common,
          action: "user.deactivated",
          metadata: {
            sessionsRevoked: change.sessionsRevoked ?? 0,
            keysDisabled: change.keysDisabled ?? 0,
          },
        },
        tx,
      );
      return;
    case "reactivate":
      await recordAuditEvent({ ...common, action: "user.reactivated" }, tx);
      return;
    case "remove":
      await recordAuditEvent(
        {
          ...common,
          action: "user.removed",
          metadata: { role: target.highestRole, keysDisabled: change.keysDisabled ?? 0 },
        },
        tx,
      );
      return;
    case "transfer_ownership":
      await recordAuditEvent(
        { ...common, action: "user.ownership.transferred", metadata: {} },
        tx,
      );
      return;
    case "reset_password":
      await recordAuditEvent(
        {
          ...common,
          action: "auth.password_reset.issued",
          metadata: {
            expiresAt: change.expiresAt ?? "",
            linksReplaced: change.resetLinksRevoked ?? 0,
          },
        },
        tx,
      );
      return;
  }
}

/** Logs a refused action at `warn`: IDs and the reason only. */
export function logRefusal(
  action: AccountAction,
  actorId: string,
  targetUserId: string,
  reason: AccountRefusal,
): void {
  logger.warn("Account action refused", { action, actorId, targetUserId, reason });
}

/**
 * Runs one action: under the owner lock, reads and locks the actor and the
 * target, checks the rules (`accountActionRefusal`) against those live
 * rows, then lets `mutate` check its own input and write. `mutate`
 * returns the change for the log line, or a refusal (nothing written).
 * Logs the outcome after the transaction, so a rolled-back change is
 * never logged as applied.
 */
export async function runAccountAction(
  action: AccountAction,
  actorId: string,
  targetId: string,
  mutate: (
    tx: Tx,
    actor: AccountRow,
    target: AccountRow,
  ) => Promise<AccountChange | AccountRefusal>,
  client: SessionClient,
): Promise<AccountActionResult> {
  const outcome = await withOwnerLock(async (tx): Promise<LockedOutcome> => {
    const actor = await lockAccount(tx, actorId);
    if (!actor || actor.disabled) return { ok: false, reason: "actor_inactive" };
    const target = await lockAccount(tx, targetId);
    if (!target) return { ok: false, reason: "not_found" };

    const refusal = accountActionRefusal(action, actor, target);
    if (refusal) return { ok: false, reason: refusal };

    const result = await mutate(tx, actor, target);
    if (typeof result === "string") return { ok: false, reason: result };
    await recordAccountAction(tx, action, { actor, target, change: result }, client);
    return { ok: true, change: result };
  });

  if (!outcome.ok) {
    logRefusal(action, actorId, targetId, outcome.reason);
    return { ok: false, reason: outcome.reason };
  }
  logger.info(APPLIED_MESSAGE[action], {
    action,
    actorId,
    targetUserId: targetId,
    ...outcome.change,
  });
  return { ok: true };
}
