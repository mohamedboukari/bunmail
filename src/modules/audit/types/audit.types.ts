/**
 * Types of the audit log (#221): who did what, when, from where, to what.
 *
 * Every action is a code-level string with its own metadata shape
 * (`AuditMetadataByAction`), so a call site cannot attach a field the
 * action does not declare. Metadata carries identifiers, counts, roles and
 * reasons only: never a password, token, hash, key, code or message
 * content (`recordAuditEvent` drops a secret-looking key as a last line
 * of defence).
 */

import type { WorkspaceLimitChanges } from "../../workspaces/types/workspace-limits.types.ts";

/** Who performed an action: a dashboard user, an API key, or BunMail itself. */
export const AUDIT_ACTOR_TYPES = ["user", "api_key", "system"] as const;

/** Whether the action took effect. */
export const AUDIT_OUTCOMES = ["success", "failure"] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

/** Narrows a query value to an outcome. */
export function isAuditOutcome(value: string | undefined): value is AuditOutcome {
  return AUDIT_OUTCOMES.some((outcome) => outcome === value);
}

/**
 * The actor of an event. A `label` left `undefined` is filled in from the
 * live row when the event is written (the user's email, the key's name),
 * so it survives a later deletion; `null` stores no label.
 *
 * A `user` actor without an id is an unidentified sign-in attempt (an
 * email that matches no account): the typed address is never stored.
 */
export type AuditActor =
  | { type: "user"; id: string | null; label?: string | null }
  | { type: "api_key"; id: string; label?: string | null }
  | { type: "system"; label: string };

/** What an event acted on. */
export type AuditTargetType =
  | "user"
  | "session"
  | "passkey"
  /** An SSO identity linked to an account (#224): the `user_credentials` row id. */
  | "sso_link"
  | "invitation"
  | "password_reset"
  | "owner_setup"
  | "api_key"
  | "domain"
  | "webhook"
  | "suppression"
  | "audit_log"
  | "workspace"
  /** A user of the mailbox server (#574): the server's id, its address as label. */
  | "mailbox"
  | "mailbox_device";

/**
 * The target of an event. As for the actor, a `label` left `undefined`
 * is read from the live row for users, API keys, domains and webhooks.
 */
export interface AuditTarget {
  type: AuditTargetType;
  id: string | null;
  label?: string | null;
}

/** Request metadata stored with an event. */
export interface AuditClient {
  /** Resolved client IP; anything that is not an IP literal is stored as null. */
  ip: string | null;
  /** Raw `User-Agent` header; cut to 256 characters before it is stored. */
  userAgent: string | null;
}

/** Who acts, and from where: what a route hands a service to record with. */
export interface AuditContext extends AuditClient {
  actor: AuditActor;
}

/** An {@link AuditContext} with the workspace the request works in (#528). */
export interface WorkspaceAuditContext extends AuditContext {
  workspaceId: string;
}

/** Why a sign-in step failed, as the audit log records it. */
export type AuditLoginFailureReason =
  | "unknown_account"
  | "no_password"
  | "deactivated"
  | "wrong_password"
  | "input_too_long"
  | "credential_replaced"
  | "wrong_code"
  | "passkey_rejected"
  | "unknown_passkey"
  | "passkey_counter_regressed"
  | AuditSsoLoginFailureReason;

/**
 * Why a sign-in with SSO failed (#224), recorded as the `reason` of
 * `auth.login.failed` with `step: "sso"`. The flow's own checks
 * (`SsoFailureReason` in the users module): `discovery_failed`,
 * `flow_missing`, `flow_invalid`, `flow_expired`, `provider_mismatch`,
 * `state_mismatch`, `flow_replayed`, `issuer_mismatch`, `provider_error`,
 * `id_token_invalid`. Then the account (`SsoSignInRefusal`):
 * `unknown_identity` (no account linked to the identity), `deactivated`
 * (shared with the other steps) and `owner_second_factor_required` (the
 * owner has no BunMail second factor: SSO never opens a one-factor
 * session for the owner). With `SSO_<ID>_AUTO_LINK=true`, an unknown
 * identity that could not be linked by its email records why instead of
 * `unknown_identity` (`SsoAutoLinkRefusal`, part 4): `email_unverified`,
 * `domain_not_allowed`, `hosted_domain_not_allowed`,
 * `no_account_for_email`, `deactivated`, `owner_not_auto_linked`,
 * `admin_not_auto_linked`, `second_factor_enrolled`,
 * `provider_already_linked`, `already_linked`.
 */
type AuditSsoLoginFailureReason =
  | "discovery_failed"
  | "flow_missing"
  | "flow_invalid"
  | "flow_expired"
  | "provider_mismatch"
  | "state_mismatch"
  | "flow_replayed"
  | "issuer_mismatch"
  | "provider_error"
  | "id_token_invalid"
  | "unknown_identity"
  | "owner_second_factor_required"
  | "email_unverified"
  | "domain_not_allowed"
  | "hosted_domain_not_allowed"
  | "no_account_for_email"
  | "owner_not_auto_linked"
  | "admin_not_auto_linked"
  | "second_factor_enrolled"
  | "provider_already_linked"
  | "already_linked";

/**
 * Why linking an SSO identity was refused (#224), recorded as the `reason`
 * of `auth.sso.link_refused`:
 *
 * - `wrong_password`: the current password asked before the redirect to
 *   the provider was wrong;
 * - `second_factor_required`: the owner has no BunMail second factor,
 *   which linking needs (SSO must never become a one-factor path to the
 *   owner);
 * - `provider_already_linked`: the account already has an identity at
 *   this provider (one per provider);
 * - `already_linked`: the identity proven at the provider is linked to
 *   another account;
 * - `session_changed`: the session that started the link is gone or is
 *   not the browser's session any more at the callback;
 * - `flow_failed`: the provider round trip failed a check (cookie,
 *   `state`, replay, `iss`, the code exchange, the ID token), recorded
 *   when the browser's live session names the account; no value of the
 *   flow is kept.
 */
export type AuditSsoLinkRefusal =
  | "wrong_password"
  | "second_factor_required"
  | "provider_already_linked"
  | "already_linked"
  | "session_changed"
  | "flow_failed";

/**
 * How a sign-in was completed (`passkey`: WebAuthn, alone or as the second
 * step, #223; `oauth`: an SSO provider, for an account without a second
 * factor, #224).
 */
type AuditSignInMethod = "password" | "totp" | "recovery_code" | "passkey" | "oauth";

/** The role an account or invitation carries. */
type AuditRole = "owner" | "admin" | "member";

/** What a change on the mailbox server stores (#574). */
interface MailboxAuditMetadata {
  reason?: "no_answer" | "unexpected_answer";
}

/**
 * The metadata each action stores (`null`: none). Keys are deliberately
 * plain: no field may hold a secret, and none is named like one.
 */
export interface AuditMetadataByAction {
  "auth.login.succeeded": {
    method: AuditSignInMethod;
    recoveryCodesLeft?: number;
    /** With `method: "oauth"`: the provider's id in `SSO_PROVIDERS` (#224). */
    provider?: string;
  };
  "auth.login.failed": {
    /** `passkey`: a passwordless sign-in with a passkey (#223); `sso`: with an SSO provider (#224). */
    step: "password" | "two_factor" | "passkey" | "sso";
    reason: AuditLoginFailureReason;
    /** With `step: "sso"`: the provider's id in `SSO_PROVIDERS` (#224). */
    provider?: string;
  };
  "auth.login.rate_limited": { retryAfterSec: number };
  /**
   * The first factor passed and the second step follows: `password`, or
   * `oauth` with the provider's id for an SSO sign-in (#224).
   */
  "auth.login.two_factor_required": { method: "password" | "oauth"; provider?: string };
  "auth.login.two_factor_locked": null;
  "auth.logout": null;
  "auth.session.revoked": { current: boolean; reason: "user" | "code_budget_spent" };
  "auth.session.others_revoked": { sessionsRevoked: number };
  "auth.session.token_reuse_detected": null;
  "auth.two_factor.enabled": { sessionsRevoked: number };
  "auth.two_factor.disabled": { method: "totp" | "recovery_code" };
  "auth.two_factor.recovery_codes_regenerated": null;
  /**
   * Turning TOTP off or removing a passkey, refused because it would leave
   * the owner with an SSO link and no second factor (#224).
   */
  "auth.two_factor.removal_refused": {
    factor: "totp" | "passkey";
    reason: "owner_sso_link";
  };
  "auth.two_factor.removed": {
    via: "password_reset" | "owner_setup";
    /** Whether the TOTP credential went, and how many passkeys (#223). */
    totp: boolean;
    passkeys: number;
    /** How many SSO links went with them (#224); recorded even when only links went. */
    ssoLinks: number;
  };
  "auth.passkey.added": { sessionsRevoked: number };
  "auth.passkey.removed": null;
  "auth.passkey.counter_regressed": { storedCounter: number; receivedCounter: number };
  /**
   * SSO links (#224). `provider` is the provider's id in `SSO_PROVIDERS`
   * (for an unlink whose provider is no longer configured, the stored
   * `oidc:<issuer>`); never the subject or the provider email, which some
   * providers use as the subject: the target carries the link's row id.
   */
  "auth.sso.linked": { provider: string };
  /** Linked at sign-in by the identity's verified email (`SSO_<ID>_AUTO_LINK`, part 4). */
  "auth.sso.auto_linked": { provider: string };
  "auth.sso.unlinked": { provider: string; sessionsRevoked: number };
  "auth.sso.link_refused": { provider: string; reason: AuditSsoLinkRefusal };
  "auth.sso.unlink_refused": { provider: string; reason: "wrong_password" };
  "auth.password.changed": { sessionsRevoked: number };
  "auth.password_reset.issued": { expiresAt: string; linksReplaced: number };
  "auth.password_reset.completed": { issuedBy: string; sessionsRevoked: number };
  "auth.owner_setup.issued": { via: "boot" | "reset_owner"; sessionsRevoked: number };
  "auth.owner_setup.completed": null;
  "user.invitation.created": { role: AuditRole; replaced: number };
  "user.invitation.resent": { role: AuditRole; previousInvitationId: string };
  "user.invitation.revoked": { role: AuditRole };
  "user.invitation.accepted": { role: AuditRole; invitedBy: string | null };
  /** A role in one workspace. `reason` with a refused password (`to: "owner"` asks for it, #533). */
  "user.role.changed": { from: AuditRole; to: AuditRole; reason?: "wrong_password" };
  /** An account changed its own display name (#546): never the name itself. */
  "user.name.changed": { removed: boolean };
  "user.deactivated": { sessionsRevoked: number; keysDisabled: number };
  "user.reactivated": null;
  "user.removed": { role: AuditRole; keysDisabled: number };
  "user.ownership.transferred": { reason?: "wrong_password" };
  /** Removed from the workspace by another member (#533): its keys there are disabled. */
  "member.removed": { role: AuditRole; keysDisabled: number };
  "member.left": { role: AuditRole; keysDisabled: number };
  /** The instance owner named an owner for a workspace without an active one (#533). */
  "member.owner_named": { from: AuditRole | null; reason?: "wrong_password" };
  "workspace.created": null;
  "workspace.renamed": { from: string };
  /** Recorded in the workspace entered; never says which one was left (#534). */
  "workspace.switched": null;
  /** Suspended or reactivated by the instance owner (#558). */
  "workspace.suspended": null;
  "workspace.reactivated": null;
  /** Limits set by the instance owner (#559): only those that changed. */
  "workspace.limits_changed": WorkspaceLimitChanges;
  "api_key.created": { isAdmin: boolean; allowedSenders: number };
  "api_key.updated": { fields: string[]; allowedSenders?: number };
  "api_key.admin_changed": { isAdmin: boolean };
  "api_key.revoked": null;
  "domain.created": null;
  "domain.updated": { fields: string[] };
  "domain.verified": { spf: boolean; dkim: boolean; dmarc: boolean };
  "domain.deleted": null;
  "domain.dkim_rotation_started": { selector: string };
  "domain.dkim_rotation_completed": { selector: string };
  "domain.dkim_rotation_cancelled": { selector: string };
  /** Click tracking links of the domain revoked (#424): the new tracking epoch. */
  "domain.tracking_links_revoked": { epoch: number };
  "webhook.created": { events: string[] };
  "webhook.deleted": null;
  "suppression.created": { reason: string };
  "suppression.deleted": null;
  /**
   * Changes on the mailbox server (#574), a separate service. `failure`
   * with `no_answer` or `unexpected_answer`: it did not say whether the
   * change was made, so it may have been.
   */
  "mailbox.created": MailboxAuditMetadata;
  "mailbox.disabled": MailboxAuditMetadata;
  "mailbox.enabled": MailboxAuditMetadata;
  "mailbox.deleted": MailboxAuditMetadata;
  "mailbox.device_revoked": MailboxAuditMetadata;
  /** A person used a setup link and named this device. */
  "mailbox.device_added": MailboxAuditMetadata;
  /** Never the link. `replaced`: an unused one stopped working. */
  "mailbox.setup_link_created": { expiresAt: string; replaced: boolean };
  "mailbox.setup_link_revoked": {
    reason: "by_admin" | "mailbox_disabled" | "mailbox_deleted";
  };
  "audit_log.purged": { deleted: number; retentionDays: number };
  /**
   * A dashboard table downloaded as CSV (#430): which table (an
   * `ExportTable`), the names of the page filters it followed (never their
   * values: an email substring is personal data), how many rows it wrote
   * and whether it stopped at the row cap. `rows` and the outcome
   * describe what the server produced, not what the client received (Bun
   * buffers the response). `failure` when the database failed, the client
   * went away, or the export was refused before it started: `reason`
   * `rate_limited` (the per-user budget) or `busy` (no free export slot),
   * with `rows: 0`.
   */
  "export.downloaded": {
    table: string;
    filters: string[];
    rows: number;
    truncated: boolean;
    reason?: "rate_limited" | "busy";
  };
}

/** Every recorded action. */
export type AuditAction = keyof AuditMetadataByAction;

/** The changes on the mailbox server (#574). A setup link is BunMail's own. */
export type MailboxAuditAction = Exclude<
  Extract<AuditAction, `mailbox.${string}`>,
  `mailbox.setup_link_${string}`
>;

/**
 * Human labels for the dashboard (#221). A `Record` over every action, so
 * adding an action without a label does not compile; it is also the
 * runtime list of actions (the page's filter and `isAuditAction`).
 */
export const AUDIT_ACTION_LABELS: { readonly [A in AuditAction]: string } = {
  "auth.login.succeeded": "Signed in",
  "auth.login.failed": "Sign-in failed",
  "auth.login.rate_limited": "Sign-in rate limited",
  "auth.login.two_factor_required": "First factor accepted, second factor required",
  "auth.login.two_factor_locked": "Sign-in locked: too many invalid codes",
  "auth.logout": "Signed out",
  "auth.session.revoked": "Session revoked",
  "auth.session.others_revoked": "Other sessions revoked",
  "auth.session.token_reuse_detected": "Session token reuse: all sessions revoked",
  "auth.two_factor.enabled": "Two-factor authentication enabled",
  "auth.two_factor.disabled": "Two-factor authentication disabled",
  "auth.two_factor.recovery_codes_regenerated": "Recovery codes regenerated",
  "auth.two_factor.removal_refused":
    "Second factor removal refused: the owner has a single sign-on link",
  "auth.two_factor.removed": "Second factors and single sign-on links removed by a reset",
  "auth.passkey.added": "Passkey added",
  "auth.passkey.removed": "Passkey removed",
  "auth.passkey.counter_regressed":
    "Passkey refused: signature counter went back (possible clone)",
  "auth.sso.linked": "Single sign-on identity linked",
  "auth.sso.auto_linked": "Single sign-on identity linked by verified email",
  "auth.sso.unlinked": "Single sign-on identity unlinked",
  "auth.sso.link_refused": "Single sign-on link refused",
  "auth.sso.unlink_refused": "Single sign-on unlink refused",
  "auth.password.changed": "Password changed",
  "auth.password_reset.issued": "Password reset link issued",
  "auth.password_reset.completed": "Password reset completed",
  "auth.owner_setup.issued": "Owner setup link issued",
  "auth.owner_setup.completed": "Owner setup completed",
  "user.invitation.created": "Invitation created",
  "user.invitation.resent": "Invitation resent",
  "user.invitation.revoked": "Invitation revoked",
  "user.invitation.accepted": "Invitation accepted",
  "user.role.changed": "Role changed",
  "user.name.changed": "Name changed",
  "user.deactivated": "Account deactivated",
  "user.reactivated": "Account reactivated",
  "user.removed": "Account removed",
  "user.ownership.transferred": "Ownership transferred",
  "member.removed": "Member removed from the workspace",
  "member.left": "Member left the workspace",
  "member.owner_named": "Workspace owner named by the instance owner",
  "workspace.created": "Workspace created",
  "workspace.renamed": "Workspace renamed",
  "workspace.switched": "Switched to the workspace",
  "workspace.suspended": "Workspace suspended",
  "workspace.reactivated": "Workspace reactivated",
  "workspace.limits_changed": "Workspace limits changed",
  "api_key.created": "API key created",
  "api_key.updated": "API key updated",
  "api_key.admin_changed": "API key admin flag changed",
  "api_key.revoked": "API key revoked",
  "domain.created": "Domain added",
  "domain.updated": "Domain settings changed",
  "domain.verified": "Domain DNS verified",
  "domain.deleted": "Domain deleted",
  "domain.dkim_rotation_started": "DKIM key rotation started",
  "domain.dkim_rotation_completed": "DKIM key rotation completed",
  "domain.dkim_rotation_cancelled": "DKIM key rotation cancelled",
  "domain.tracking_links_revoked": "Tracking links revoked",
  "webhook.created": "Webhook created",
  "webhook.deleted": "Webhook deleted",
  "suppression.created": "Suppression added",
  "suppression.deleted": "Suppression removed",
  "mailbox.created": "Mailbox added",
  "mailbox.disabled": "Mailbox disabled",
  "mailbox.enabled": "Mailbox enabled",
  "mailbox.deleted": "Mailbox deleted with all its mail",
  "mailbox.device_revoked": "Mailbox device revoked",
  "mailbox.device_added": "Mailbox device added with a setup link",
  "mailbox.setup_link_created": "Mailbox setup link created",
  "mailbox.setup_link_revoked": "Mailbox setup link revoked",
  "audit_log.purged": "Old audit entries purged",
  "export.downloaded": "Table exported as CSV",
};

/** Narrows a string (a stored value, a query value) to a known action. */
export function isAuditAction(value: string | undefined): value is AuditAction {
  return value !== undefined && Object.hasOwn(AUDIT_ACTION_LABELS, value);
}

/** Every action, in label order of declaration, for the page's filter. */
export const AUDIT_ACTIONS: readonly AuditAction[] =
  Object.keys(AUDIT_ACTION_LABELS).filter(isAuditAction);

/**
 * The actions that happen inside one workspace (#528): changes to its keys,
 * domains, webhooks, suppressions, members (#533) and mailboxes (#574), and CSV downloads. Every other
 * action is about an account or the instance (sign-ins, two-factor, SSO,
 * users, retention) and belongs to no workspace.
 */
export type WorkspaceAuditAction = Extract<
  AuditAction,
  | `api_key.${string}`
  | `domain.${string}`
  | `webhook.${string}`
  | `suppression.${string}`
  | `member.${string}`
  | `workspace.${string}`
  | `mailbox.${string}`
  | `user.invitation.${string}`
  | "user.role.changed"
  | "export.downloaded"
>;

const WORKSPACE_ACTION_RE =
  /^(?:api_key|domain|webhook|suppression|member|workspace|mailbox|user\.invitation)\.|^(?:user\.role\.changed|export\.downloaded)$/;

/** Whether `action` belongs to a workspace; the runtime side of {@link WorkspaceAuditAction}. */
export function isWorkspaceAuditAction(
  action: AuditAction,
): action is WorkspaceAuditAction {
  return WORKSPACE_ACTION_RE.test(action);
}

/**
 * Whose events a reader of the log may see (#528): its workspace's, and the
 * instance's own (sign-ins, accounts) only for the instance owner.
 */
export interface AuditViewer {
  workspaceId: string;
  includeInstance: boolean;
}

/**
 * One event to record. `metadata` is required exactly when the action
 * declares a shape, and `workspaceId` exactly when the action belongs to a
 * workspace (#528); given with an instance action, it is not stored.
 * `outcome` defaults to `success`.
 */
export type AuditEventInput<A extends AuditAction = AuditAction> = {
  action: A;
  outcome?: AuditOutcome;
  actor: AuditActor;
  ip?: string | null;
  userAgent?: string | null;
  target?: AuditTarget;
} & (AuditMetadataByAction[A] extends null
  ? { metadata?: null }
  : { metadata: AuditMetadataByAction[A] }) &
  (A extends WorkspaceAuditAction ? { workspaceId: string } : { workspaceId?: string });

/** A stored event, as the dashboard reads it. */
export interface AuditEvent {
  id: string;
  occurredAt: Date;
  actorType: string;
  actorId: string | null;
  actorLabel: string | null;
  action: string;
  outcome: string;
  targetType: string | null;
  targetId: string | null;
  targetLabel: string | null;
  ip: string | null;
  userAgent: string | null;
  metadata: Record<string, unknown> | null;
}

/** Filters of the audit log page. */
export interface AuditEventFilters {
  action?: AuditAction;
  /** `{ type, id }` of one actor, or `{ type: "system" }`. */
  actor?: { type: "user" | "api_key"; id: string } | { type: "system" };
  outcome?: AuditOutcome;
  page: number;
  limit: number;
}

/** An actor that appears in the log, for the page's actor filter. */
export interface AuditActorOption {
  type: "user" | "api_key";
  id: string;
  /** Its most recent label, or null. */
  label: string | null;
}
