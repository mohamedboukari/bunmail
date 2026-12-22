import type { AccountAction, AccountRefusal, UserRole } from "../types/user.types.ts";

/**
 * Rules for managing dashboard accounts (#218): who may deactivate,
 * reactivate, remove, hand the instance to or issue a password reset link
 * for whom. The database side lives in `user-admin.service.ts`, which
 * applies these rules to the live rows inside its transaction; the Users
 * page uses them only to decide which buttons to show.
 *
 * - An account reaches every workspace it belongs to, so only the instance
 *   owner manages accounts (#533). A workspace's admins manage its
 *   members instead (`member-policy.service.ts`).
 * - Nobody acts on their own account, so the instance owner is never
 *   deactivated or removed here: ownership moves by transfer first.
 * - The instance goes to an active admin or owner of the default
 *   workspace only.
 * - A password reset link (#277) is never issued for a deactivated
 *   account: reactivate it first. The instance owner's password is reset
 *   with `bun run src/db/reset-owner.ts` only.
 *
 * Pure: no I/O, no config, so it unit-tests without mocks.
 */

/** The account acting, or being acted on, as the rules see it. */
export interface AccountParty {
  /** `users.id`. */
  id: string;
  /** The one account that owns the BunMail instance (#532). */
  isInstanceOwner: boolean;
  /** Its role in the default workspace, or `null` when it is not in it. */
  defaultRole: UserRole | null;
  /** True when the account is deactivated. */
  disabled: boolean;
}

/** Every action, in the order the Users page shows its buttons. */
const ACTIONS: readonly AccountAction[] = [
  "reset_password",
  "deactivate",
  "reactivate",
  "transfer_ownership",
  "remove",
];

/**
 * Why `actor` may not perform `action` on `target`, or `null` when the
 * rules allow it. Covers who may act on whom and the target's state
 * (`unchanged` for a no-op, `not_eligible` for a transfer to anyone but
 * an active admin or owner of the default workspace, `account_disabled`
 * for a reset of a deactivated account). The action's own input (the
 * removal confirmation, the password) and whether a removal would leave a
 * workspace without an owner are checked by the service.
 */
export function accountActionRefusal(
  action: AccountAction,
  actor: AccountParty,
  target: AccountParty,
): AccountRefusal | null {
  if (!actor.isInstanceOwner) return "role_not_allowed";
  if (actor.id === target.id) return "self";
  switch (action) {
    case "deactivate":
      return target.disabled ? "unchanged" : null;
    case "reactivate":
      return target.disabled ? null : "unchanged";
    case "remove":
      return null;
    case "transfer_ownership":
      return !target.disabled &&
        (target.defaultRole === "admin" || target.defaultRole === "owner")
        ? null
        : "not_eligible";
    case "reset_password":
      return target.disabled ? "account_disabled" : null;
  }
}

/**
 * The actions `actor` may use on `target` right now, for the Users page:
 * only these get a button. The service checks everything again on submit.
 */
export function allowedAccountActions(
  actor: AccountParty,
  target: AccountParty,
): AccountAction[] {
  return ACTIONS.filter((action) => accountActionRefusal(action, actor, target) === null);
}

/**
 * True when the removal confirmation names the target: the submitted
 * value, trimmed and lower-cased, equals the stored (lower-cased) email.
 */
export function removalConfirmed(confirm: string, email: string): boolean {
  return confirm.trim().toLowerCase() === email;
}
