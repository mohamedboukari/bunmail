import type { UserRole } from "../../users/types/user.types.ts";

/** One account in one workspace, as its Members page lists it (#533). */
export interface MemberSummary {
  /** `users.id`. */
  id: string;
  /** Stored (lower-cased) email. PII: log it redacted. */
  email: string;
  /** Display name, or `null` when none was set. */
  name: string | null;
  /** Its role in this workspace. */
  role: UserRole;
  /** The one account that owns the BunMail instance (#532). */
  isInstanceOwner: boolean;
  /** True when the account itself is deactivated: it cannot sign in anywhere. */
  disabled: boolean;
  /** When it joined this workspace. */
  joinedAt: Date;
}

/**
 * What can happen to a membership (#533):
 *
 * - `change_role`: to `admin` or `member` (owners only; an owner too).
 * - `make_owner`: to `owner`, next to the owners already there, confirmed
 *   with the acting owner's password.
 * - `remove`: end another account's membership.
 * - `leave`: end one's own.
 * - `name_owner`: the instance owner names the owner of a workspace that
 *   has no active one.
 */
export type MemberAction =
  "change_role" | "make_owner" | "remove" | "leave" | "name_owner";

/**
 * Why a membership action was refused (#533):
 *
 * - `actor_inactive`: the acting account is gone, deactivated or no longer
 *   a member (a request that raced its own removal).
 * - `not_found`: the target is not a member of this workspace. The same
 *   answer whether it is in another one or does not exist.
 * - `self`: nobody changes their own role or removes themselves (they leave).
 * - `role_not_allowed`: the actor's role may not do this to the target's role.
 * - `invalid_role`: the requested role is not `admin` or `member`.
 * - `unchanged`: the target already has that role.
 * - `instance_owner`: the instance owner always owns the default workspace.
 * - `last_owner`: the workspace would be left without an active owner.
 * - `has_active_owner`: only a workspace without one is given an owner.
 * - `account_disabled`: a deactivated account cannot be made an owner.
 * - `sso_link_without_second_factor`: the target has an SSO link and no
 *   BunMail second factor, which an owner may not (#224).
 * - `wrong_password` / `rate_limited`: the password that confirms it.
 */
export type MemberRefusal =
  | "actor_inactive"
  | "not_found"
  | "self"
  | "role_not_allowed"
  | "invalid_role"
  | "unchanged"
  | "instance_owner"
  | "last_owner"
  | "has_active_owner"
  | "account_disabled"
  | "sso_link_without_second_factor"
  | "wrong_password"
  | "rate_limited";

/** Outcome of a membership action (#533); the service has already logged it. */
export type MemberActionResult = { ok: true } | { ok: false; reason: MemberRefusal };

/** A workspace nobody can manage: none of its owners is active (#533). */
export interface OwnerlessWorkspace {
  id: string;
  name: string;
}
