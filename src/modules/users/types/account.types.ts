import type { UserRole } from "./user-value-sets.types.ts";

/** Account management types (#218). Re-exported by `user.types.ts`. */

/** One workspace an account belongs to, on the Users page (#533). */
export interface AccountMembership {
  workspaceId: string;
  workspaceName: string;
  role: UserRole;
}

/** An account as the Users page lists it (#218). */
export interface AccountSummary {
  /** `users.id`. */
  id: string;
  /** Stored (lower-cased) email. PII: log it redacted. */
  email: string;
  /** Display name, or `null` when none was set (the owner). */
  name: string | null;
  /** The one account that owns the BunMail instance (#532). */
  isInstanceOwner: boolean;
  /** The workspaces it belongs to (#533), by name. */
  memberships: AccountMembership[];
  /** True when the account is deactivated (`disabled_at` set). */
  disabled: boolean;
  createdAt: Date;
}

/**
 * What the instance owner can do to another account on the Users page
 * (#218, #533). Roles belong to a workspace: they change on its Members page.
 *
 * - `deactivate` / `reactivate`: set or clear `disabled_at`.
 * - `remove`: delete the account for good.
 * - `transfer_ownership`: hand the instance to an active admin or owner of
 *   the default workspace.
 * - `reset_password`: issue a one-time password reset link (#277), shown
 *   once to the issuer; never for a disabled account.
 */
export type AccountAction =
  "deactivate" | "reactivate" | "remove" | "transfer_ownership" | "reset_password";

/**
 * Why an account action was refused (#218):
 *
 * - `actor_inactive`: the acting account is gone or deactivated (a
 *   request that raced its own deactivation).
 * - `not_found`: no account has the target id.
 * - `self`: nobody changes the status of their own account.
 * - `role_not_allowed`: the actor does not own the instance.
 * - `unchanged`: the target already has that status.
 * - `last_owner`: removing the account would leave a workspace it owns
 *   without an active owner (#533).
 * - `confirm_mismatch`: the removal confirmation is not the target's email.
 * - `wrong_password`: the ownership transfer password is wrong.
 * - `not_eligible`: the transfer target is not an active admin or owner of
 *   the default workspace.
 * - `sso_link_without_second_factor`: the transfer target has an SSO link
 *   and no BunMail second factor, which the owner may not (#224).
 * - `rate_limited`: too many failed ownership transfer password checks.
 * - `account_disabled`: a password reset for a deactivated account (#277):
 *   reactivate it first.
 */
export type AccountRefusal =
  | "actor_inactive"
  | "not_found"
  | "self"
  | "role_not_allowed"
  | "unchanged"
  | "last_owner"
  | "confirm_mismatch"
  | "wrong_password"
  | "not_eligible"
  | "sso_link_without_second_factor"
  | "rate_limited"
  | "account_disabled";

/**
 * Failed-attempt budget for the ownership transfer password check (#218).
 * The route builds it from the login limiter (`login-rate-limit.ts`) with
 * its own keys (per actor and per client IP); the service calls `take`
 * before any argon2id work (the check and the count are one atomic step
 * in the shared store, #185, so a parallel burst cannot outrun it, even
 * across replicas) and `clear` after a completed transfer.
 */
export interface AttemptLimiter {
  /**
   * Refuses when any key is over its budget (true, nothing counted), else
   * counts one attempt against every key (false). Atomic.
   */
  take(): Promise<boolean>;
  /** True when any key is over its budget; counts nothing. */
  isLimited(): Promise<boolean>;
  /** Forgets every key's attempts. */
  clear(): Promise<void>;
}

/** Outcome of an account action (#218); the service has already logged it. */
export type AccountActionResult = { ok: true } | { ok: false; reason: AccountRefusal };
