# Workspaces (#508)

One BunMail instance serves several isolated **workspaces**. A workspace owns its domains, API keys and every piece of data they produce; nothing crosses from one workspace to another. One account can belong to several workspaces, with its own role in each.

The epic ships in four parts:

| Part | Issue | What it does |
|---|---|---|
| 1 | #514 | The schema and the default workspace. **No behaviour change.** |
| 2 | #515 | Every query scoped by the workspace of the API key or session; inbound mail filed by recipient domain |
| 3 | #516 | Dashboard: workspace switcher, members and invitations per workspace, instance owner pages |
| 4 | #517 | Per-workspace limits, bounce and complaint rates, suspension |

**Status: parts 1, 2 and 3A.** Every query, page, export and audit event is limited to one workspace, no row can be written without naming its own, and an account's role is the one it holds in the workspace it is working in. Nothing creates a second workspace yet: that comes with part 3C. Part 2 is split in three (#520, #521, #522):

- **2A (#520), done:** the sending boundary. A send's sender domain must belong to the sending key's workspace, at send time and in the delivery-time name fallback, so mail is never signed with another workspace's DKIM key. The domains API lists, shows, changes and registers only the key's workspace's domains (another's is `404`; a name another workspace owns is `409`). The auth middleware injects `apiKeyWorkspaceId`.
- **2B (#521), done:** the API and background work.
  - **Admin keys** manage only their own workspace: API keys, inbound mail and DMARC reports of another one are `404`.
  - **Received mail** is filed by the workspace that owns the recipient's domain. A message for two workspaces is one row in each, with only that workspace's recipients.
  - **Admin-only events** (`email.received`, `domain.verified`, `domain.verification_failed`) reach only that workspace's admin webhooks.
  - **DMARC reports** go to the reported domain's workspace, else to the one whose address received them, else to the default one.
  - **Rows a key causes** (emails, templates, webhooks, suppressions, tombstones) carry the key's workspace explicitly. A key never changes workspace, so inserts read it from the key (`keyWorkspace(apiKeyId)`).
- **2C (#522), done:** the dashboard, in three parts:
  - **#526, done:** every account has a membership, and the session guard puts the account's workspace on `auth.workspaceId`.
  - **#527, done:** every dashboard read, write and export is limited to that workspace. `workspaceId` is a required parameter of the services the dashboard and the REST API share, applied in the query itself. The Users page and invitations stay instance-wide until #533.
  - **#528, done:** the audit log by workspace (an admin sees its workspace's events, the owner also the instance's; see [audit-log.md](audit-log.md#who-sees-what-528)), and migration `0051`, which drops the column defaults.

Part 3 is split in three as well (#532, #533, #534):

- **3A (#532), done:** roles per workspace, see [below](#roles-per-workspace-532).
- **3B (#533):** members and invitations per workspace, one or more owners each; the Users page becomes the instance owner's.
- **3C (#534):** creating workspaces and switching between them.

With only the default workspace, an instance behaves as before, with one difference (#528): admins no longer see sign-ins and account changes in the audit log. Only the owner does.

## Module layout

```
src/modules/workspaces/
  ├── models/workspace.schema.ts   ← workspaces, workspace_members, the workspace_id column helpers
  ├── services/key-workspace.service.ts ← keyWorkspace(apiKeyId): a key's workspace as a subquery (#520)
  ├── services/membership.service.ts ← setMembership, currentWorkspaceOf (#526), highestRoleOf, defaultWorkspaceRoleOf, workspaceAdminIds (#532)
  └── types/workspace.types.ts     ← DEFAULT_WORKSPACE_ID, statuses, roles
```

Routes and pages arrive with parts 3B and 3C.

## Schema

### `workspaces`

| Column | Type | Constraints |
|---|---|---|
| `id` | varchar(36) | PK, `ws_` prefix; the default workspace is `ws_default` |
| `name` | varchar(100) | NOT NULL |
| `slug` | varchar(63) | NOT NULL, UNIQUE, `^[a-z0-9][a-z0-9-]*$` |
| `status` | varchar(10) | NOT NULL, default `active`, CHECK IN `active`, `suspended` |
| `created_at` | timestamptz | NOT NULL, default `now()` |

### `workspace_members`

| Column | Type | Constraints |
|---|---|---|
| `workspace_id` | varchar(36) | FK `workspaces` RESTRICT; PK with `user_id` |
| `user_id` | varchar(36) | FK `users` CASCADE (removing an account removes its memberships) |
| `role` | varchar(10) | NOT NULL, default `member`, CHECK IN `owner`, `admin`, `member` |
| `created_at` | timestamptz | NOT NULL, default `now()` |

Index on `user_id` (the switcher's "which workspaces am I in", #516). A workspace that still has members or data cannot be deleted (`RESTRICT`): it is suspended instead.

### `workspace_id` on the tables that own data

| Table | Column |
|---|---|
| `api_keys`, `domains`, `emails`, `templates`, `suppressions`, `webhooks`, `inbound_emails`, `dmarc_reports`, `email_tombstones` | NOT NULL, FK `workspaces` RESTRICT, no default (`workspaceIdColumn()`) |
| `audit_events` | nullable (`optionalWorkspaceIdColumn()`): a workspace action has one, an instance action (a sign-in, an account change) none |
| `user_tokens` | nullable: invitations invite into a workspace; setup and password-reset tokens have none |

Child rows (attachments, events, idempotency keys, webhook deliveries, DMARC records, SMTP submission usage) inherit the workspace through their parent's foreign key. The TLS report tables stay instance-level: they describe BunMail's own outbound TLS sessions to other servers, across every workspace.

`emails`, `templates`, `suppressions` and `webhooks` carry the column directly, even though their API key already names the workspace: every scoped query then filters on its own column, which is faster and a second line of defence against a query that forgets the join.

## Memberships and the current workspace (#526)

- **Every account has one.** The owner bootstrap and accepting an invitation write the membership in the transaction that creates the account. An invitation names the workspace it invites into (`user_tokens.workspace_id`, the default one until #533); one that names none is refused, never guessed.
- **The Users page edits the default workspace's roles** until #533: changing a role and transferring ownership write that membership.
- **The current workspace** comes back with the session (`currentWorkspaceOf`, a subquery of the single session lookup): the one stored on the session (`sessions.workspace_id`, #532) while the account is still a member of it, else the one it joined first. Exposed as `auth.workspaceId`.
- **No workspace, no dashboard.** An account without a membership gets `403` on every protected route. It never falls back to the default workspace, which would show it data nobody gave it access to.
- **Migration `0050`** repairs what was created between `0049` and #526: missing memberships, roles changed since, and invitations without a workspace. Running it twice changes nothing.

## Roles per workspace (#532)

`users.role` is gone. An account has one role per workspace, on its membership, and one account owns the instance (`users.is_instance_owner`, a partial unique index allows a single one).

| Question | What answers it |
|---|---|
| What may this account open, change or see here? | Its role in the current workspace (`auth.user.role`), read with the session on every request |
| May its API key be an admin key? | Its role in the key's workspace (`createApiKey`, `setApiKeyAdmin`, `workspaceAdminIds`) |
| Does an invitation still count? | The inviter's role in the invitation's workspace |
| Must it have a second factor (`REQUIRE_2FA`)? May it link an SSO identity? | The highest role it holds in any workspace (`highestRoleOf`): these protect the account, not one workspace's data |
| May it manage accounts (Users page, reset links)? | Its role in the default workspace (`defaultWorkspaceRoleOf`), against the target's highest role. The Users and Invitations pages answer only in the default workspace (`accountsGuard`) until #533 |
| Does it see the instance's audit events? | `is_instance_owner` |

Two rules for code that reads a role:

- **Never the highest role for access to a workspace's data**, nor for authority over an account: the owner of one workspace is nobody in another.
- **Lock first, then read.** These roles are subqueries. Under `READ COMMITTED`, a statement that waited for a row lock still evaluates its subqueries on its old snapshot, so the lock is a statement of its own.

## Migration `0049` (part 1)

- Creates `workspaces` and `workspace_members`, then the default workspace (`ws_default`, slug `default`), before any foreign key is added so each one validates.
- Adds `workspace_id` with the constant default `ws_default` and `NOT NULL`. PostgreSQL 11+ stores a constant default in the catalog, so existing rows read it **without a table rewrite**: checked on 200,000 emails (73 ms, the table's file node unchanged).
- Makes every existing account a member of the default workspace with the role it has at that moment (`users.role` until migration `0053`).
- Files every invitation (used and expired ones included) under the default workspace; other tokens and every existing audit event stay null.

The column defaults were temporary: no insert path had to change in part 1.

## Migration `0051` (#528)

- Drops the nine column defaults. `workspace_id` is now required on every insert, in TypeScript and in PostgreSQL, so nothing can silently fall into the default workspace.
- Adds the index `(workspace_id, occurred_at DESC, id DESC)` on `audit_events`.
- **Rolling back to 0.14.0 or earlier needs the defaults restored first:** the inserts of those versions name no workspace, so PostgreSQL would refuse them.

## Migration `0052` (#528)

Files the workspace events recorded before #528 under the workspace of the API key that acted, else under the default one, so admins keep their history. The audit log's append-only trigger is off for that one update only, in one transaction. Running it twice changes nothing.

## Migration `0053` (#532)

- Adds `users.is_instance_owner`, set on the account whose role was `owner`, and `sessions.workspace_id`.
- Makes sure each membership holds the account's role (the two statements of `0050` again), then drops `users.role` with its index and check. Every account keeps the access it had.
- **Rolling back past it means restoring a backup:** older versions read `users.role`, which no longer exists.

## Decisions (#508)

- `workspace_id` directly on emails, templates, suppressions and webhooks, not only on the owning tables.
- The dashboard's current workspace is stored on the session (part 3), not in the URL.
- Only the instance owner creates workspaces, for now.
- `SUPPRESSIONS_SHARED_HARD` stays instance-wide: it protects the sending IP every workspace shares, and a refusal never says whose suppression it was.
- One account owns the instance; it sees only the workspaces it belongs to, and becomes the owner of each one it creates (#516).
- A workspace has one or more owners, never none (#533).

## Tests

- `test/integration/workspaces-schema.integration.test.ts`: the default workspace exists; every owning table's column is NOT NULL without a default and with a RESTRICT foreign key; the mixed tables' columns are nullable; the TLS tables have none; a row that names no workspace is refused.
- `test/integration/workspace-memberships.integration.test.ts` (#526): the membership of every created account and changed role, and the `403` without one.
- `test/integration/workspace-roles.integration.test.ts` (#532): the workspace a session works in, authority over accounts, admin keys, reset links, and migration `0053` replayed from the previous schema. `dashboard-route-access.integration.test.ts` runs every guarded route with accounts that hold a different role in each of two workspaces.
- `test/integration/dashboard-workspace-isolation.integration.test.ts` (#527): every dashboard route with an id answers for another workspace's resource exactly as for a missing one; no list, page or export shows it; a new route that is not covered fails.
- `test/integration/audit-log-workspaces.integration.test.ts` (#528): who sees which audit events, and the workspace stored with each.
- The integration helper's `truncateAll` leaves `workspaces` alone, so the default workspace survives between tests; truncating `users` cascades to `workspace_members`.
