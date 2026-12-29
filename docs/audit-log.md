# Audit log (#221)

A record of security-relevant actions, for the owner and admins: who did what, when, to what, from which IP, and whether it worked. Sign-ins (success and failure), sign-outs, session revocations, two-factor changes, password changes and resets, owner setup links, invitations, role changes, members removed or leaving, deactivations, removals, ownership transfers, and API key, domain, webhook and suppression changes, from the dashboard and from the REST API.

It is read on the **Audit log** page (`GET /dashboard/audit-log`, admins and the owner). There is no REST endpoint.

## Who sees what (#528)

Every event is either a **workspace** event or an **instance** event, decided by its action (`WorkspaceAuditAction`):

| Events | Actions | Read by |
|---|---|---|
| Workspace | `api_key.*`, `domain.*`, `webhook.*`, `suppression.*`, `export.downloaded`, `member.*`, `user.role.changed`, `user.invitation.*` (#533), `workspace.*` (#534), `mailbox.*` (#574) | that workspace's admins, and the owner while it is their current workspace |
| Instance | everything else: `auth.*`, `user.*`, `audit_log.purged` | the instance owner only |

- **The workspace is recorded, not guessed.** `workspaceId` is a required field of a workspace event, so an action that forgets it does not compile. It is the calling key's workspace over REST and the session's current one on the dashboard. Passed with an instance action, it is not stored.
- **One rule for every view.** The page, its actor filter and the CSV export all go through the same `AuditViewer` (`auditViewerOf(auth)`: the workspace, and whether instance events are included), applied in the query.
- **Events from before the upgrade** were filed once by migration `0052`: under the workspace of the API key that acted, else under the default one. Migrations `0054` and `0055` did the same for role changes, under the default one, and for invitations, under the workspace each one was into (#533). Instance events still name none.
- **Admins no longer see sign-ins and account changes.** An account can belong to several workspaces, so where it signed in from is not one workspace's business.

## Module layout

```
src/modules/audit/
  ├── errors.ts                         ← AuditStoreError (SQLSTATE only, never query params)
  ├── models/audit-event.schema.ts      ← the audit_events table
  ├── services/audit.service.ts         ← recordAuditEvent, listAuditEvents, listAuditActors, purgeOldAuditEvents
  ├── services/audit-context.service.ts ← who and from where: requestAuditClient, userAuditContext, restAuditContext
  └── types/audit.types.ts              ← actions, per-action metadata, labels, actor and target types
```

Dashboard side: `src/pages/plugins/audit-log.plugin.tsx` (the route), `src/pages/routes/audit-log.tsx` (the page), `src/pages/lib/audit.ts` (the audit context of a dashboard request). The retention sweep runs in `src/modules/trash/services/purge.service.ts` (`runAuditRetention`).

## Schema: `audit_events`

| Column | Type | Notes |
|---|---|---|
| `id` | varchar(36) PK | `aud_` + 24 hex |
| `workspace_id` | varchar(36), nullable, FK `workspaces` RESTRICT | the workspace of a workspace action; null for instance actions such as sign-ins (#514, #528) |
| `occurred_at` | timestamptz, default `now()` | database clock |
| `actor_type` | varchar(10), CHECK | `user`, `api_key` or `system` |
| `actor_id` | text, nullable | `usr_` or `key_` id; null for `system`, and for a sign-in attempt whose email matched no account |
| `actor_label` | text, nullable | snapshot: the user's email or the key's name at the time; for `system`, what ran (`boot`, `reset-owner`, `session guard`, `retention purge`) |
| `action` | varchar(64) | see [Actions](#actions); a code-level union, not a CHECK, so a new action needs no migration |
| `outcome` | varchar(10), CHECK | `success` or `failure` |
| `target_type`, `target_id`, `target_label` | nullable | what the action touched (`user`, `session`, `passkey`, `sso_link`, `invitation`, `password_reset`, `owner_setup`, `api_key`, `domain`, `webhook`, `suppression`, `audit_log`) and a label snapshot |
| `ip` | text, nullable | the client IP, resolved like the login limiter (`DASHBOARD_TRUSTED_PROXY_HOPS`); stored only when it is an IP literal |
| `user_agent` | text, nullable | the `User-Agent`, cut to 256 characters |
| `metadata` | jsonb, nullable | small typed details per action (below); stored as real JSON (`src/db/jsonb.ts`) |

Indexes: `(occurred_at DESC, id DESC)` (the page and the purge), `(action, occurred_at DESC)`, `(actor_id, occurred_at DESC)`, `(workspace_id, occurred_at DESC, id DESC)` (a workspace's events, #528).

**No foreign keys to users, keys or domains** (only `workspace_id` references `workspaces`, #514). Actor and target are snapshots: deleting a user, an API key or a domain never deletes, blocks or rewrites its history. A label left out by the caller is read from the live row in the same `INSERT` (users: email, API keys: name, domains: name); a deleted row's label is passed explicitly (a removed account keeps its email in `target_label`).

**Append-only.** The application inserts and, for retention only, deletes. Migration `0028` adds a statement-level trigger, `audit_events_no_update`, that raises `audit_events is append-only: UPDATE is not allowed` (SQLSTATE `42501`) on any `UPDATE` of the table, from any connection: a bug or an injected query through the application cannot rewrite an entry. Three migrations did, once each: `0052` (#528), `0054` and `0055` (#533) switch the trigger off to fill in `workspace_id`, and no other column, on past events, and back on in the same transaction, with the table locked against other writes. `DELETE` stays allowed for the retention purge. A database superuser (or the table owner, who can drop the trigger) can still alter or delete rows; nothing is shipped off the host.

## Writing events

```ts
recordAuditEvent(input, tx?)
```

- **With `tx`** (the change already runs in a transaction): the row is inserted in that transaction, so the change and its record commit or roll back together. A failed insert throws `AuditStoreError` and the change rolls back with it. Used by owner setup and `reset-owner`, invitations (create, resend, revoke, accept), every account action of the Users page (role, deactivate, reactivate, remove, transfer, reset link), password reset completion, password change, two-factor enable, disable and recovery code regeneration, and an SSO link, unlink, sign-in and link by verified email (#224: the row commits with the session it opened).
- **Without** (sign-in, sign-out, session revocation, token reuse, API key, domain, webhook and suppression changes, which are single statements): the row is inserted right after the outcome is decided. A failure is logged at `error` (`Audit event not recorded`, with the action, the actor and target ids and the SQLSTATE: never a label or the user agent) and never reaches the user's request.

`input` is typed per action (`AuditEventInput<A>`): `metadata` is required exactly when the action declares a shape, and can only carry that shape's fields; `workspaceId` is required exactly when the action belongs to a workspace (#528). As a last line of defence, a metadata key that looks like a secret (`password`, `secret`, `token`, `hash`, `cookie`, `credential`, `private`, `code`) is dropped with a `warn`. Metadata never carries passwords, tokens or their hashes, API keys, TOTP or recovery codes, webhook secrets or URLs (a webhook is labelled by its origin only: Slack- and Discord-style URLs carry the credential in the path), or message content.

**Unknown accounts.** A failed sign-in whose email matches no account is stored with `actor_type = user`, no `actor_id`, no label, and `metadata.reason = unknown_account`: the typed address is never stored. A failed sign-in on an existing account names that account.

**Floods.** Every counted failed sign-in is recorded (each costs an argon2id verify and is already capped per IP by the login limiter); a refused attempt while an address is locked out is recorded once per address and window (`shouldAuditLockout` in `login-rate-limit.ts`, which reuses the limiter's own entry), so a flood from one address writes at most `DASHBOARD_LOGIN_RATE_LIMIT_MAX + 1` rows per window. Wrong second-factor codes are bounded by the code budget (5 per account per 15 minutes).

## Actions

| Action | Actor | Target | Metadata |
|---|---|---|---|
| `auth.login.succeeded` | user | session | `method` (`password`, `totp`, `recovery_code`, `passkey` #223, `oauth` for an SSO sign-in of an account without a second factor #224), `recoveryCodesLeft`, `provider` (with `oauth`: the provider's id (from `SSO_PROVIDERS`, or a preset such as `google`)) |
| `auth.login.failed` (failure) | user, or no id | | `step` (`password`, `two_factor`, `passkey` for a passwordless sign-in #223, `sso` #224), `reason` (`unknown_account`, `no_password`, `deactivated`, `wrong_password`, `input_too_long`, `credential_replaced`, `wrong_code`; for passkeys `passkey_rejected`, `unknown_passkey`, `passkey_counter_regressed`; for SSO the flow's checks `discovery_failed`, `flow_missing`, `flow_invalid`, `flow_expired`, `provider_mismatch`, `state_mismatch`, `flow_replayed`, `issuer_mismatch`, `provider_error`, `id_token_invalid` with no id, then `unknown_identity` (no id), `deactivated` and `owner_second_factor_required` (the owner has no BunMail second factor, so no one-factor session is opened); with `SSO_<ID>_AUTO_LINK=true`, why an unknown identity was not linked by its email: `email_unverified`, `domain_not_allowed`, `hosted_domain_not_allowed` (no id), `no_account_for_email` (no id), `deactivated`, `owner_not_auto_linked`, `admin_not_auto_linked`, `second_factor_enrolled`, `provider_already_linked`, `already_linked` (against the account the email matched)), `provider` (with `sso`) |
| `auth.login.rate_limited` (failure) | no id | | `retryAfterSec` |
| `auth.login.two_factor_required` | user | session | `method` (`password`, or `oauth` for an SSO sign-in #224), `provider` (with `oauth`) |
| `auth.login.two_factor_locked` (failure) | user | session | |
| `auth.logout` | user | session | |
| `auth.session.revoked` | user | session | `current`, `reason` (`user`, `code_budget_spent`, the latter a failure) |
| `auth.session.others_revoked` | user | user | `sessionsRevoked` |
| `auth.session.token_reuse_detected` (failure) | system (`session guard`) | user | |
| `auth.two_factor.enabled` | user | user | `sessionsRevoked` |
| `auth.two_factor.disabled` | user | user | `method` |
| `auth.two_factor.recovery_codes_regenerated` | user | user | |
| `auth.two_factor.removal_refused` (failure) | user | user | `factor` (`totp`, `passkey`), `reason` (`owner_sso_link`): turning TOTP off or removing a passkey would leave the owner with an SSO link and no second factor (#224) |
| `auth.two_factor.removed` | user | user | `via` (`password_reset`, `owner_setup`), `totp`, `passkeys` (what was removed, #223), `ssoLinks` (how many SSO links went with them, #224; recorded when anything went, links alone included) |
| `auth.passkey.added` | user | passkey (label: its name) | `sessionsRevoked` (#223) |
| `auth.passkey.removed` | user | passkey (label: its name) | (#223) |
| `auth.passkey.counter_regressed` (failure) | user | passkey (label: its name) | `storedCounter`, `receivedCounter`: a possible cloned authenticator, the sign-in was refused (#223) |
| `auth.sso.linked` | user | sso_link (the link's row id; label: the provider's label) | `provider`: the provider's id (from `SSO_PROVIDERS`, or a preset such as `google`) (#224) |
| `auth.sso.auto_linked` | user | sso_link (the new link's row id; label: the provider's label) | `provider`: an unknown identity linked at sign-in by its verified email (`SSO_<ID>_AUTO_LINK=true`, #224), recorded in the transaction that opens its session, before its `auth.login.*` row |
| `auth.sso.unlinked` | user | sso_link (label: the provider's label) | `provider` (the stored `oidc:<issuer>` once the provider is no longer configured), `sessionsRevoked`: the sessions opened with the identity (#224) |
| `auth.sso.link_refused` (failure) | user, or no id when no live session named one | | `provider`, `reason` (`wrong_password`, `second_factor_required`, `provider_already_linked`, `already_linked`, `session_changed`, and `flow_failed` for a failed provider round trip while the browser's session is live) (#224) |
| `auth.sso.unlink_refused` (failure) | user | sso_link (label: the provider's label) | `provider`, `reason` (`wrong_password`) (#224) |
| `auth.password.changed` | user | user | `sessionsRevoked` |
| `auth.password_reset.issued` | user (the issuer) | user | `expiresAt`, `linksReplaced` |
| `auth.password_reset.completed` | user | user | `issuedBy`, `sessionsRevoked` |
| `auth.owner_setup.issued` | system (`boot`, `reset-owner`) | user (the owner) | `via`, `sessionsRevoked` |
| `auth.owner_setup.completed` | user (the owner) | user | |
| `user.invitation.created` / `resent` / `revoked` | user | invitation (label: the invited address) | `role`, `replaced` / `previousInvitationId` |
| `user.invitation.accepted` | user (the account that joined, new or not: the event does not say which) | invitation | `role`, `invitedBy` |
| `user.role.changed` | user | user | `from`, `to`: the role in the event's workspace; making an owner with a wrong password: outcome `failure`, `reason` (#533) |
| `member.removed` / `member.left` (#533) | user | user | `role` (the one held), `keysDisabled` |
| `member.owner_named` (#533) | user (the instance owner) | user (the new owner) | `from` (null when it was not a member); on a wrong password: outcome `failure`, `reason` |
| `workspace.created` (#534) | user (the instance owner) | workspace | none |
| `workspace.renamed` (#534) | user (the instance owner) | workspace (its new name) | `from`: the old name |
| `workspace.switched` (#534) | user | workspace, the one entered | none: it does not say which one was left |
| `workspace.suspended` / `workspace.reactivated` (#558) | user (the instance owner) | workspace | none |
| `workspace.limits_changed` (#559) | user (the instance owner) | workspace | each limit that changed, as `{ from, to }`; `null` is no limit |
| `user.name.changed` (#546) | user (its own account) | user | `removed` (the name was cleared); never the name, old or new |
| `user.deactivated` | user | user | `sessionsRevoked`, `keysDisabled` |
| `user.reactivated` | user | user | |
| `user.removed` | user | user (label kept) | `role`, `keysDisabled` |
| `user.ownership.transferred` | user | user (the new owner) | on a wrong password: outcome `failure`, `reason` |
| `api_key.created` / `updated` / `admin_changed` / `revoked` | user or api_key | api_key | `isAdmin`, `allowedSenders` (a count), `fields` |
| `domain.created` / `updated` / `verified` / `deleted` | user or api_key | domain | `fields`; `spf`, `dkim`, `dmarc` |
| `domain.dkim_rotation_started` / `_completed` / `_cancelled` (#250) | user or api_key | domain | `selector` (the pending selector; on completion, the new active one) |
| `domain.tracking_links_revoked` (#424) | user or api_key | domain | `epoch` (the new tracking epoch; every click link of an older one stops redirecting) |
| `webhook.created` / `deleted` | user or api_key | webhook (label: origin only) | `events` |
| `suppression.created` / `deleted` | api_key or user | suppression (label: the address) | `reason` |
| `mailbox.created` / `disabled` / `enabled` / `deleted` (#574) | user | mailbox (label: its address) | none; when the mailbox server did not say whether it was done: outcome `failure`, `reason` |
| `mailbox.device_revoked` (#574) | user | mailbox_device (label: the address and the device's name) | same |
| `mailbox.setup_link_created` (#574) | user | mailbox (label: its address) | `expiresAt`, `replaced` (whether it ended one still waiting) |
| `mailbox.setup_link_revoked` (#574) | user | mailbox | `reason`: `by_admin`, `mailbox_disabled` or `mailbox_deleted`. A link that expires or is replaced has no event of its own |
| `mailbox.device_added` (#574) | system `setup link` (the person has no account; IP and user agent are theirs) | mailbox_device (label: the address and the device's name) | none; outcome `failure` and `reason` when the mailbox server did not say whether it was made |
| `audit_log.purged` | system (`retention purge`) | audit_log | `deleted`, `retentionDays` |
| `export.downloaded` (#430) | user (an admin or the owner) | none | `table`, `filters` (the names of the page filters it followed, never their values), `rows`, `truncated`: what the server produced, not what the client received (the server runs a few MB ahead); `failure` when the database failed, a cell could not be written or the client went away; a refused export is `failure` with `rows: 0` and `reason` `rate_limited` (the per-user budget) or `busy` (no free export slot); a request started by another site (`Sec-Fetch-Site`) is not recorded |

The human labels the page shows live in `AUDIT_ACTION_LABELS` (a `Record` over every action, so an action without a label does not compile).

SSO rows (#224) never carry the subject (`sub`), the provider email, the code, `state` or any token: some providers use the email as the subject, so a link is named by its row id and its provider. A failed provider round trip while linking (bad `state`, a replay, a refused ID token) is recorded as `flow_failed` only when the browser's live session names the account, without any value of the flow; otherwise it is only logged. An SSO sign-in is recorded like any sign-in: `auth.login.two_factor_required` or `auth.login.succeeded` with `method: "oauth"` and the provider's id, in the transaction that opens the session (target: the session); every refusal as `auth.login.failed` with `step: "sso"`, against the linked account when the identity matched one, else with no id. A link by verified email adds `auth.sso.auto_linked` before the sign-in's row, in the same transaction; a refused one records its own reason against the account the email matched (no id before an account is looked up), never the email itself. Each counts against the per-IP login limiter, so the flood bound above holds.

Not recorded (yet): SMTP submission AUTH failures and REST requests with an invalid API key (high volume, unauthenticated; they are logged), template changes, email sends.

## Service methods

| Function | What it does |
|---|---|
| `recordAuditEvent(input, tx?)` | Writes one event (see above). |
| `listAuditEvents(viewer, { action?, actor?, outcome?, page, limit })` | One page of the events `viewer` may see (#528), newest first (ties broken by id), with the total. |
| `listAuditActors(viewer)` | The users and keys seen as actors in the events `viewer` may see, each with its latest label, for the page's filter (at most 500). |
| `purgeOldAuditEvents(retentionDays, batchSize = 5000)` | Deletes events older than the cutoff (database clock), in batches, at most 100 batches per call. |
| `requestAuditClient(request, socketIp)` / `userAuditContext` / `restAuditContext` | Build the actor, IP and user agent of an HTTP request. |

## Retention

`AUDIT_LOG_RETENTION_DAYS` (default `365`, a whole number from `30` to `3650`; anything else refuses to boot). The purge worker (on boot and every 6 hours) runs `runAuditRetention`: it deletes older events in batches and, when it deleted any, records `audit_log.purged` with the count and the retention, so the log itself shows when history was dropped. Logged at `info` (`Audit log retention sweep completed`).

## The page

`GET /dashboard/audit-log` (`adminGuard`: the owner and admins; a member gets the 403 page; the sidebar link is shown to admins and the owner only). The rows follow [Who sees what](#who-sees-what-528), and the text above the table says which events it covers. `Cache-Control: no-store`. A table of time (UTC, exact), actor (label and id), action (label, code and metadata), target, outcome and client (IP and user agent), 50 per page by default (`?page=`, `?limit=` 25, 50 or 100 from the **Rows per page** select, #429). Filters: `action` (one of the actions), `actor` (`user:<id>`, `api_key:<id>` or `system`) and `outcome`; an unknown value is ignored, never an error. Every value from the log is escaped (`safe`): user agents and key names are chosen by whoever sent the request. Read-only: there is no edit or delete action.

## Tests

- `test/integration/audit-log.integration.test.ts`: labels resolved from the live rows and kept after a delete; IP, user agent and metadata cleaning; an unknown account stored without id or label; a transaction rollback dropping the record with the change; a record refused by the database rolling an account deactivation back; a best-effort failure logged and swallowed; the `UPDATE` trigger (ORM and raw SQL) with `DELETE` still working; retention boundaries across batches and the purge recording itself; a login flood writing `max + 1` rows per address; the page (admins and the owner, a member's 403, the sidebar link, the filters, escaping, paging).
- `test/integration/audit-events.integration.test.ts`: every wired action, table-driven through the real dashboard and REST plugins (or the service for `boot` and `reset-owner`), with its actor, target, outcome, metadata, IP and user agent; and a sweep proving no password, session token, API key, webhook secret or URL path, invitation or reset token, or TOTP code ever lands in a row.
- `test/integration/audit-log-workspaces.integration.test.ts` (#528): what the owner and each workspace's admin see on the page, in the actor filter and in the CSV export; a filter that names another workspace's actor finds nothing; the workspace stored by REST and dashboard actions, and none for instance actions; migration `0052` on past events, with the log append-only again afterwards.
- `test/unit/audit-log.test.ts` (retention bounds, the action list) and `test/unit/login-rate-limit.test.ts` (`shouldAuditLockout`).
