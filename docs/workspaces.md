# Workspaces (#508)

One BunMail instance serves several isolated **workspaces**. A workspace owns its domains, API keys and every piece of data they produce; nothing crosses from one workspace to another. One account can belong to several workspaces, with its own role in each.

The epic ships in four parts:

| Part | Issue | What it does |
|---|---|---|
| 1 | #514 | The schema and the default workspace. **No behaviour change.** |
| 2 | #515 | Every query scoped by the workspace of the API key or session; inbound mail filed by recipient domain |
| 3 | #516 | Dashboard: workspace switcher, members and invitations per workspace, instance owner pages |
| 4 | #517 | Per-workspace limits, bounce and complaint rates, suspension |

**Status: parts 1, 2 and 3, and suspension and limits from part 4.** Every query, page, export and audit event is limited to one workspace, no row can be written without naming its own, and an account's role is the one it holds in the workspace it is working in. The instance owner creates workspaces, and every account switches between its own. Part 2 is split in three (#520, #521, #522):

- **2A (#520), done:** the sending boundary. A send's sender domain must belong to the sending key's workspace, at send time and in the delivery-time name fallback, so mail is never signed with another workspace's DKIM key. The domains API lists, shows, changes and registers only the key's workspace's domains (another's is `404`; a name another workspace owns is `409`). The auth middleware injects `apiKeyWorkspaceId`.
- **2B (#521), done:** the API and background work.
  - **Admin keys** manage only their own workspace: API keys, inbound mail and DMARC reports of another one are `404`.
  - **Received mail** is filed by the workspace that owns the recipient's domain. A message for two workspaces is one row in each, with only that workspace's recipients.
  - **Admin-only events** (`email.received`, `domain.verified`, `domain.verification_failed`) reach only that workspace's admin webhooks.
  - **DMARC reports** go to the reported domain's workspace, else to the one whose address received them, else to the default one.
  - **Rows a key causes** (emails, templates, webhooks, suppressions, tombstones) carry the key's workspace explicitly. A key never changes workspace, so inserts read it from the key (`keyWorkspace(apiKeyId)`).
- **2C (#522), done:** the dashboard, in three parts:
  - **#526, done:** every account has a membership, and the session guard puts the account's workspace on `auth.workspaceId`.
  - **#527, done:** every dashboard read, write and export is limited to that workspace. `workspaceId` is a required parameter of the services the dashboard and the REST API share, applied in the query itself. The Users page is the instance owner's (#533).
  - **#528, done:** the audit log by workspace (an admin sees its workspace's events, the owner also the instance's; see [audit-log.md](audit-log.md#who-sees-what-528)), and migration `0051`, which drops the column defaults.

Part 3 is split in three as well (#532, #533, #534):

- **3A (#532), done:** roles per workspace, see [below](#roles-per-workspace-532).
- **3B (#533), done:** in two parts.
  - **Members:** the Members page, one or more owners per workspace, the Users page for the instance owner only. See [below](#members-533).
  - **Invitations:** into the inviter's current workspace, existing accounts included. See [below](#invitations-533).
- **3C (#534), done:** creating, renaming and switching workspaces. See [below](#creating-and-renaming-534).

Part 4 is split in three (#558, #559, #560):

- **4A (#558), done:** suspending and reactivating a workspace. See [below](#suspending-558).
- **4B (#559), done:** limits per workspace. See [below](#limits-559).
- **4C (#560), done:** bounce and complaint rates, usage and metrics per workspace. See [below](#usage-and-rates-560).

With only the default workspace, an instance behaves as before, with two differences. Admins no longer see sign-ins and account changes in the audit log, only the owner does (#528). Admins also no longer deactivate, delete or reset accounts: they remove members from the workspace (#533).

## Module layout

```
src/modules/workspaces/
  ├── errors.ts                    ← WorkspaceLimitReachedError: domains and API keys (#559)
  ├── models/workspace.schema.ts   ← workspaces, workspace_members, the workspace_id column helpers
  ├── models/workspace-usage.schema.ts ← workspace_usage: recipients (#559), bounces and complaints (#560) per UTC day
  ├── services/key-workspace.service.ts ← keyWorkspace(apiKeyId): a key's workspace as a subquery (#520)
  ├── services/membership.service.ts ← setMembership, currentWorkspaceOf (#526), highestRoleOf, defaultWorkspaceRoleOf, workspaceAdminIds (#532), workspaceChoicesOf (#534), hasOtherActiveOwner, isOnlyActiveOwnerSomewhere (#533)
  ├── services/member-admin.service.ts ← list, change role, make owner, remove, leave, name an owner (#533)
  ├── services/workspace-admin.service.ts ← list, create, rename (#534), suspend and reactivate (#558), set the limits (#559), for the instance owner
  ├── services/workspace-limits.service.ts ← the limits of domains, API keys and members (#559)
  ├── services/workspace-limit-values.ts ← pure: reading the limits form, what changed (#559)
  ├── services/workspace-usage.service.ts ← the daily counters: write, read per workspace, totals for the metrics (#560)
  ├── services/sending-rates.ts    ← pure: bounce and complaint rates, when they warn (#560)
  ├── services/workspace-switch.service.ts ← the workspace a session works in (#534)
  ├── services/workspace-name.service.ts ← pure: names and slugs (#534)
  ├── services/member-policy.service.ts ← pure: who may act on which member, which buttons (#533)
  ├── types/workspace-limits.types.ts ← WorkspaceLimits, the form, the recorded changes (#559)
  ├── types/workspace-sending.types.ts ← WorkspaceSending: usage, bounces, complaints (#560)
  ├── types/member.types.ts        ← MemberSummary, the actions and refusals (#533)
  └── types/workspace.types.ts     ← DEFAULT_WORKSPACE_ID, statuses, roles, WorkspaceSummary, the refusals (#534)
```

The Members page is `src/pages/plugins/members.plugin.tsx` and `src/pages/routes/members.tsx`. The Workspaces page and the switch are `src/pages/plugins/workspaces.plugin.tsx` and `src/pages/routes/workspaces.tsx`; the sidebar menu is `src/pages/components/workspace-switcher.tsx`.

## Schema

### `workspaces`

| Column | Type | Constraints |
|---|---|---|
| `id` | varchar(36) | PK, `ws_` prefix; the default workspace is `ws_default` |
| `name` | varchar(100) | NOT NULL |
| `slug` | varchar(63) | NOT NULL, UNIQUE, `^[a-z0-9][a-z0-9-]*$` |
| `status` | varchar(10) | NOT NULL, default `active`, CHECK IN `active`, `suspended` |
| `status_changed_at` | timestamptz | nullable: the last suspension or reactivation (#558, migration `0057`), null when there was none |
| `limit_daily_recipients`, `limit_monthly_recipients`, `limit_domains`, `limit_api_keys`, `limit_members`, `limit_attachment_mb` | integer | nullable, null is no limit; CHECK each is at least 1 (#559, migration `0058`) |
| `created_at` | timestamptz | NOT NULL, default `now()` |

### `workspace_members`

| Column | Type | Constraints |
|---|---|---|
| `workspace_id` | varchar(36) | FK `workspaces` RESTRICT; PK with `user_id` |
| `user_id` | varchar(36) | FK `users` CASCADE (removing an account removes its memberships) |
| `role` | varchar(10) | NOT NULL, default `member`, CHECK IN `owner`, `admin`, `member` |
| `created_at` | timestamptz | NOT NULL, default `now()` |

Index on `user_id` (the switcher's "which workspaces am I in", #516). A workspace that still has members or data cannot be deleted (`RESTRICT`): it is suspended instead.

### `workspace_usage` (#559, #560)

| Column | Type | Constraints |
|---|---|---|
| `workspace_id` | varchar(36) | FK `workspaces` RESTRICT; PK with `day` and `shard` |
| `day` | date | UTC day, on the database clock |
| `shard` | smallint | NOT NULL: 0 for a workspace with a send limit, else 1 to 16 at random |
| `recipients` | integer | NOT NULL, default 0, CHECK not negative: recipients of the emails accepted that day, in this shard |
| `bounces`, `complaints` | integer | NOT NULL, default 0, CHECK not negative: those that arrived that day, whenever the email was sent; never in shard 0 (#560) |

A day's count is the sum of its rows, at most 17 per workspace and day, never purged. With a single row, every send would wait for the commit of the one before.

### `workspace_id` on the tables that own data

| Table | Column |
|---|---|
| `api_keys`, `domains`, `emails`, `templates`, `suppressions`, `webhooks`, `inbound_emails`, `dmarc_reports`, `email_tombstones`, `workspace_usage` | NOT NULL, FK `workspaces` RESTRICT, no default (`workspaceIdColumn()`) |
| `audit_events` | nullable (`optionalWorkspaceIdColumn()`): a workspace action has one, an instance action (a sign-in, an account change) none |
| `user_tokens` | nullable: invitations invite into a workspace; setup and password-reset tokens have none |

Child rows (attachments, events, idempotency keys, webhook deliveries, DMARC records, SMTP submission usage) inherit the workspace through their parent's foreign key. The TLS report tables stay instance-level: they describe BunMail's own outbound TLS sessions to other servers, across every workspace.

`emails`, `templates`, `suppressions` and `webhooks` carry the column directly, even though their API key already names the workspace: every scoped query then filters on its own column, which is faster and a second line of defence against a query that forgets the join.

## Memberships and the current workspace (#526)

- **Every account has one.** The owner bootstrap and accepting an invitation write the membership in the transaction that creates the account. An invitation names the workspace it invites into (`user_tokens.workspace_id`: its inviter's current one); one that names none is refused, never guessed.
- **Roles change on the Members page**, one workspace at a time (#533). Transferring the instance also writes the two memberships of the default workspace.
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
| May it see or change the members of a workspace? | Its role in that workspace, on the live rows (`member-admin.service.ts`) |
| May it manage accounts (Users page, reset links)? | `is_instance_owner` (`instanceGuard`), from any workspace (#533) |
| Does it see the instance's audit events? | `is_instance_owner` |

Two rules for code that reads a role:

- **Never the highest role for access to a workspace's data**, nor for authority over an account: the owner of one workspace is nobody in another.
- **Lock first, then read.** These roles are subqueries. Under `READ COMMITTED`, a statement that waited for a row lock still evaluates its subqueries on its old snapshot, so the lock is a statement of its own.

## Members (#533)

Admins and owners see who belongs to the current workspace at **Members** (`/dashboard/members`): name, email, role, joined date, and only the buttons the viewer may use (`allowedMemberActions`).

| Action | Owner | Admin | Member |
|---|---|---|---|
| Make admin / make member | anyone else, other owners included | no | no |
| Make owner (their own password confirms it) | an active member or admin | no | no |
| Remove from the workspace | anyone else | plain members | no |
| Leave | yes, unless the last active owner | yes | yes |

- **Only the membership changes.** The account, its password and its other workspaces are out of reach: deactivating, removing or resetting an account is the instance owner's ([users.md](users.md#account-management-218)).
- **A member of another workspace does not exist here.** The workspace comes from the session, never from the request, and such an id gets the same "not found" as an unknown one.
- **What goes with a role, in that workspace only.** Leaving or being removed disables the API keys the member created there (`member_removed`) and revokes the invitations it issued there. Becoming a member restricts its admin keys and revokes its invitations. Going from owner to admin revokes its `admin` invitations.
- **The instance owner always owns the default workspace:** it cannot leave it, or be demoted in or removed from it (`instance_owner`).

**Always an active owner.** An owner whose account is deactivated does not count. The last active one cannot leave, be removed or be demoted (`last_owner`), and its account cannot be deleted. Every member and account action runs under one advisory lock (`bunmail:owner`), so two owners who leave, or remove each other, at the same moment are applied one after the other, and one of them is refused.

**When the last owner's account is deactivated,** the Users page lists the workspace, and the instance owner names one of the active accounts its owner, confirmed with their password. This is the only way they reach a workspace they do not belong to, it works only while it has no active owner, and it is recorded in that workspace's audit log (`member.owner_named`).

**Making an owner needs a password** because an owner can remove the others: a stolen session alone must not create one. It shares the budget of the instance transfer (`transfer:user:<id>`, `transfer:ip:<ip>`). An account with an SSO link and no second factor is refused, as for the instance owner (#224).

**Refusals.** `MemberRefusal`: `actor_inactive`, `self`, `role_not_allowed` and `invalid_role` get the `403` page (no button leads there); `not_found`, `unchanged`, `instance_owner`, `last_owner`, `has_active_owner`, `account_disabled`, `sso_link_without_second_factor`, `wrong_password` and `rate_limited` go back to the page with an error flash.

**Logs.** One line per action: `info` `Member role changed` / `Member made owner` / `Member removed from the workspace` / `Member left the workspace` / `Workspace owner named`, or `warn` `Member action refused` with the `reason`. All carry `workspaceId`, `actorId` and `targetUserId`, never an email or a password.

## Invitations (#533)

An invitation is into the inviter's current workspace. Its admins see, resend, revoke and export it; another workspace's get "not found", as for an unknown id. Each workspace has at most one live invitation per address, and nothing one workspace does touches another's.

- **Accounts stay private.** Inviting an address that has an account elsewhere on the instance looks exactly like inviting an unknown one. Only a member of the same workspace is refused, and the inviter already sees those on the Members page.
- **Existing accounts sign in to accept.** It takes the link and a session of the invited address. The account gets the membership and works in the joined workspace at once. An invitation never changes the role of someone who is a member already.
- **An account without a workspace** can accept one this way: it is the way back in after being removed.

The rules and the flow: [users.md](users.md#invitations-217).

## Creating and renaming (#534)

The instance owner has a **Workspaces** page (`/dashboard/workspaces`, `instanceGuard`): every workspace with its name, number of members and creation date, never what is in it.

- **Creating** makes the instance owner the owner and first member of the new workspace. The session stays where it is; **Open** switches to it.
- **Renaming** works on every workspace, one the instance owner does not belong to included. Its members see it in their audit log.
- **Names** are 1 to 100 characters without control or invisible characters, stored in one Unicode form without extra spaces. Two workspaces never have the same name, whatever the case: the switcher could not tell them apart.
- **The slug** is made from the first name (`Équipe Produit` gives `equipe-produit`, with a random suffix when it is taken or empty) and never changes. Nothing shows it yet.
- **No deleting.** A workspace created by mistake can be renamed, or used later.

Both run under the `bunmail:owner` advisory lock, so two requests never take the same name, and check there that the account still owns the instance. `WorkspaceRefusal`: `not_instance_owner` gets the `403` page; `invalid_name`, `name_taken`, `not_found` and `unchanged` go back to the page with an error flash.

## Switching (#534)

Every page shows the current workspace under the logo. For an account in several workspaces it is a menu that lists the others, by name, and offers **Leave this workspace** (not to the instance owner in the default one). With a single workspace there is no menu: leaving it would lock the account out of the dashboard. The names come with the session lookup (`workspaceChoicesOf`), so no page costs an extra query.

`POST /dashboard/workspaces/switch` writes `sessions.workspace_id` and goes to the home page.

- **One session.** The account's other browsers stay where they are. A new sign-in starts in the workspace the account joined first.
- **Only its own.** A workspace the account does not belong to and one that does not exist get the same answer, and only the refusal is logged.
- **The audit log of the workspace entered** gets `workspace.switched`. It does not say which workspace was left: its admins must not learn where else the account belongs.

**Two tabs.** The workspace belongs to the session, so after a switch in one tab, a form still open in another would act in the new workspace: an invitation sent to the wrong team. `dashboard.js` therefore sends the workspace a page was shown for with every form (`?ws=<id>`), and the session guard answers `409` when it is not the current one: nothing is done. The switch itself and the account pages (`/dashboard/account/*`) mean the same everywhere and are not checked. Without JavaScript nothing is sent and nothing is checked. This prevents a mistake; what a request may reach is still decided by the session alone (`src/pages/lib/page-workspace.tsx`).

**Logs.** `info` `Workspace created` / `Workspace renamed` / `Workspace suspended` / `Workspace reactivated` / `Workspace limits changed` (`workspaceId`, `actorId`), `Workspace switched` (`from`, `workspaceId`, `userId`, `sessionId`) and `Dashboard POST refused: the page was shown for another workspace`; `warn` `Workspace action refused` and `Workspace switch refused` with the `reason`. Never a name.

## Suspending (#558)

The instance owner suspends a workspace, or reactivates it, on the Workspaces page, one they do not belong to included. The default workspace cannot be suspended. Both are recorded in that workspace's audit log (`workspace.suspended`, `workspace.reactivated`).

| While suspended | What happens |
|---|---|
| A new send: REST, each item of a batch, a scheduled email, the dashboard | `403 WORKSPACE_SUSPENDED`; nothing is stored |
| A new send over SMTP submission | `550`, permanent |
| Moving a scheduled email or sending it now | `403 WORKSPACE_SUSPENDED`; cancelling still works |
| Emails already accepted: queued, retrying, scheduled | held as they are: the queue does not claim them |
| Reading, inbound mail, webhooks, sign-in, members, keys and domains | unchanged |

- **One check.** Every channel creates its emails through `prepareEmail`, which calls `assertWorkspaceMaySend` (`src/modules/emails/services/workspace-suspension.service.ts`). A repeated request with the same `Idempotency-Key` still gets its first answer: it sends nothing.
- **Held, not failed.** The claim leaves out suspended workspaces (`fairDueEmailIds`), so a send that races the suspension is stored but not delivered. Emails a worker had already claimed at that moment, at most `QUEUE_MAX_CONCURRENT_SENDS` per process, are finished.
- **After the reactivation** they go out. One that was due during the suspension and is older than `MAIL_RETRY_MAX_AGE_HOURS` by then is not sent: a password reset from three weeks ago helps nobody. It becomes `failed` with the reason and `email.failed`. An email already delivered to some of its recipients ends as `sent`, and only the others fail.
- **The dashboard** shows a banner on every page of a suspended workspace.
- **Metrics:** held emails are counted as `held`, not as due, so a suspension does not look like a stuck queue ([metrics.md](metrics.md)).

`WorkspaceRefusal`: `default_workspace`, `not_found` and `status_unchanged` go back to the page with an error flash.

## Limits (#559)

The instance owner limits a workspace on the Workspaces page (**Limits**), one they do not belong to and the default one included. Every limit is empty by default, which means no limit: an instance that sets none behaves as before.

| Limit | Counts | At the limit |
|---|---|---|
| Recipients per day | recipients of the emails accepted since 00:00 UTC | `429 DAILY_SEND_LIMIT_REACHED` with `Retry-After`; SMTP submission `452` |
| Recipients per month | the same since the 1st, 00:00 UTC | `429 MONTHLY_SEND_LIMIT_REACHED` with `Retry-After`; SMTP submission `452` |
| Domains | every domain of the workspace, verified or not | `403 DOMAIN_LIMIT_REACHED` |
| Active API keys | keys that are not revoked or disabled | `403 API_KEY_LIMIT_REACHED` |
| Members | memberships, of deactivated accounts too, and pending invitations | the invitation is refused with a banner |
| Attachments per email | decoded size, in MB of 1,000,000 bytes | `422 ATTACHMENTS_TOO_LARGE`; SMTP submission `552` |

Every refusal names the limit. Nothing is dropped or queued for later: the sender is told.

- **Recipients, not messages.** An email to 3 addresses counts 3; `cc` and `bcc` count, an address given twice counts once. An email that does not fit is refused whole, and a smaller one may still fit.
- **Counted once, when the email is accepted.** A replay under an `Idempotency-Key`, a delivery retry and mail BunMail sends itself (invitations, alerts) do not count. A scheduled email counts on the day it is accepted, and cancelling it gives nothing back.
- **Always counted**, with or without a limit, so a limit set in the middle of a month knows what was sent. Counting starts with the upgrade to migration `0058`: emails accepted before it are not in it.
- **Exact under load.** The count is the last statement of the transaction that stores the email (`countSend`, `src/modules/emails/services/workspace-send-limit.service.ts`). With a send limit it locks one row, so sends of that workspace that race each other are counted one after the other; without one, sends do not wait for each other. The limit is never exceeded (only emails being accepted at the very moment a first send limit is set may not see it), and a refusal rolls back the count with the email. Domains, keys and members lock the workspace's own row instead (`workspace-limits.service.ts`), which does not hold up sends.
- **With both send limits reached**, the answer is the monthly one: it restarts later.
- **Lowering a limit removes nothing.** A workspace over a new limit keeps what it has and is refused the next one.
- **Members:** inviting an address that already has a pending invitation, or resending it, takes no second place. If the limit was lowered since the invitation was sent, accepting it answers `409` with a page that says the workspace is full; the link stays valid and works once there is a place. An account that is a member already is not affected.
- **Not limited:** the instance owner becoming the owner of a workspace it creates, naming an owner for a workspace without one, transferring the instance, and the keys made by the seed script on the server.
- **Attachments** can only be lowered: the smaller of this limit and `ATTACHMENTS_MAX_TOTAL_MB` applies. The Send page shows it.
- **`SMTP_SUBMISSION_DAILY_QUOTA` still applies**, next to these: it counts messages per API key, over SMTP only.

**Setting them.** One form sets all six, each a whole number of at least 1 (0 is refused: elsewhere in BunMail it means "no limit"; to stop a workspace, suspend it). It runs under the owner lock like every workspace action. The audit log of the workspace gets `workspace.limits_changed` with the old and new value of each limit that changed. `WorkspaceRefusal`: `invalid_limits`, `limits_unchanged` and `not_found` go back to the page with an error flash.

**Logs.** `warn` `Send blocked: workspace send limit reached` (`id`, `apiKeyId`, `workspaceId`, `period`, `limit`, `remaining`, `recipients`), `Workspace limit reached` (`workspaceId`, `resource`, `limit`), `Invitation refused` with `reason: member_limit` and `Invitation not accepted: workspace member limit reached`; `info` `Workspace limits changed` with the new limits.

## Usage and rates (#560)

Every workspace shares the sending IPs, so mailbox providers judge them together. Each workspace sees its own figures on its home page (**Usage and reputation**, any role), and the instance owner sees those of every workspace on the Workspaces page: counts and rates only, never an email or an address.

| Figure | Meaning |
|---|---|
| Recipients today, this month | what the [limits](#limits-559) count, with the limit next to it |
| Recipients (30 days) | recipients accepted today and on the 29 UTC days before it |
| Bounce rate | bounced recipients ÷ recipients, over the same 30 days. Warns above 2% |
| Complaint rate | spam complaints ÷ recipients, over the same 30 days. Warns from 0.1%, the level Gmail asks senders to stay below |

- **A warning is only a warning.** Nothing is limited or suspended automatically: the workspace cleans its lists, or the instance owner acts. No warning below 100 recipients, where a single bounce is already past the threshold.
- **Independent of the data.** The counts live in `workspace_usage`, so purging an email or removing a suppression changes no rate. This is what sets the bounce rate apart from the one in the **Outbound** section, which is computed from the emails still stored, all of them, per email.
- **On the day it arrives.** A bounce or a complaint can come days after the email, so it counts on its own day; a rate never shows more than 100%. A scheduled email counts as sent on the day it is accepted.
- **Bounces:** every recipient an `email.bounced` is raised for, hard or soft. One found while sending counts with the outcome of the attempt, once. A DSN counts once per recipient of an email: whoever received the email can send its DSN again, and a repeat counts nothing, even after its suppression was removed or expired (`counted_bounces`, #564). A refusal of the sender (policy) is not a bounce.
- **Complaints:** one per address and API key, when the complaint suppression is filed. A report that names no recipient of an email with several is not counted: nothing tells it from a repeat. Complaints arrive only from the providers whose [feedback loop](feedback-loops.md) you joined; Gmail has none, so a low rate is not proof that Gmail users do not complain.
- **If a count cannot be written** while the outcome of a sent email is stored, the outcome is stored without it (`uncountedBounces` on the `error` line `Webhook events not recorded for a sent email`): a statistic must never make an email go out twice.
- **Metrics:** `bunmail_workspace_recipients_total`, `bunmail_workspace_bounces_total` and `bunmail_workspace_complaints_total`, labelled by workspace id ([metrics.md](metrics.md#metrics)).

Counting starts with the upgrade: recipients with migration `0058`, bounces and complaints with `0059`.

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

## Migration `0054` (#533)

- Allows `member_removed` as an API key's `disabled_reason`.
- Files past `user.role.changed` events under the default workspace, the only one they could be about. The append-only trigger is off for that update only, in one transaction.
- **After upgrading,** open password reset links issued by an admin stop working: only the instance owner issues them now.

## Migration `0055` (#533)

Files past `user.invitation.*` events under the workspace of their invitation, or the default one when the invitation is gone. Same precautions as `0052`; running it twice changes nothing.

## Migration `0057` (#558)

Adds `workspaces.status_changed_at`, nullable. Nothing else changes.

## Migration `0058` (#559)

Adds the six limit columns, all empty, and the table `workspace_usage`. Nothing is limited until the instance owner sets a limit.

## Migration `0059` (#560)

Adds `bounces` and `complaints` to `workspace_usage`, 0 for the days before it.

## Migration `0060` (#564)

Creates `counted_bounces`, empty: a bounce message that arrived before it and is sent again counts once more, then never again.

## Migration `0061` (#566)

Adds `counted_bounces.hard`, false for the rows before it: whether a permanent bounce was reported. See [bounces.md](bounces.md#a-bounce-that-is-sent-again-566).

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
- `test/integration/workspace-members.integration.test.ts` (#533): members of another workspace on every route, the side effects of each action limited to one workspace, an active owner kept through five races, naming an owner, and migration `0054`. The pure rules: `test/unit/member-policy.test.ts`. The page: `test/e2e/dashboard-members.test.ts`.
- `test/integration/workspace-invitations.integration.test.ts` (#533): invitations of another workspace, no telling whether an address has an account, joining with an existing account, races, and migration `0055`.
- `test/integration/workspace-switch.integration.test.ts` (#534): one account with a different role in two workspaces sees each one's data and pages after a switch, the same answer for a foreign and an unknown workspace, a form from the workspace that was left, creating and renaming, names taken at the same moment. The pure rules: `test/unit/workspace-name.test.ts`. The browser's part: `test/browser/html-editor.test.ts`.
- `test/integration/workspace-suspension.integration.test.ts` (#558): every way to send refused while everything can be read, the queue holding and releasing each kind of email, the retry window, and who may suspend what.
- `test/integration/workspace-limits.integration.test.ts` (#559): each limit at its boundary and with parallel requests, what counts and what does not, lowering a limit, and who may set one. The pure rules: `test/unit/workspace-limits.test.ts`.
- `test/integration/workspace-rates.integration.test.ts` (#560): known sends, bounces and complaints give the expected rates, before and after a purge; what is sent again is not counted again; who sees which numbers; the metrics. The pure rules and the cards: `test/unit/sending-rates.test.ts`.
- `test/integration/dashboard-workspace-isolation.integration.test.ts` (#527): every dashboard route with an id answers for another workspace's resource exactly as for a missing one; no list, page or export shows it; a new route that is not covered fails.
- `test/integration/audit-log-workspaces.integration.test.ts` (#528): who sees which audit events, and the workspace stored with each.
- The integration helper's `truncateAll` leaves `workspaces` alone, so the default workspace survives between tests; truncating `users` cascades to `workspace_members`.
