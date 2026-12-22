# Suppressions Module

The suppression list is the gate between an API request and the email queue. Addresses on the list are rejected at `POST /api/v1/emails/send` with HTTP 422 and never reach the queue, the SMTP path, or the recipient's mailbox.

The list exists because **repeated sends to bouncing addresses are the fastest way to kill IP reputation**. Receivers (Gmail, Yahoo, Outlook) track sender reputation per-IP and per-domain; once you've sent to a few hundred non-existent mailboxes, your messages start landing in spam, even for legitimate recipients.

## Scoping

Suppressions are **per `api_key_id`**, not global. Different API keys often represent different customer environments (transactional / marketing / dev), so one key's bounces should never gate another's sends. Mirrors what SES, SendGrid, and Resend do.

Revoking a key (`DELETE /api/v1/api-keys/:id`) only disables it, so its suppression list stays in place; the rows go only if the key's row itself is deleted (`ON DELETE CASCADE`). A new key starts with an empty list: if you rotate a key and want its suppressions to carry over, copy them to the new key via the API.

### Shared hard suppressions (`SUPPRESSIONS_SHARED_HARD`, #250)

Every key sends from the same IP and signs with DKIM domains on the same server, so one key mailing a bad list damages delivery for all of them. With `SUPPRESSIONS_SHARED_HARD=true` (default `false`, strictly `true` or `false`) the send gate also refuses an address that **any** key holds one of these for: It is shared across workspaces too (#521), since they all send from that IP.

- a permanent hard bounce written by the bounce paths (`reason = 'bounce'`, `bounce_type = 'hard'`, `expires_at IS NULL`: the inline 5xx, or a DSN);
- a permanent complaint from a **verified** feedback-loop report (`reason = 'complaint'`, `complaint_verified = true`, `expires_at IS NULL`): the report came from one of the operator's `FEEDBACK_LOOP_SENDERS` and carried a passing DKIM signature of one of `FEEDBACK_LOOP_DOMAINS` aligned with its `From` (see [feedback-loops.md](feedback-loops.md#3-optional-list-the-providers-feedback-loop-signers-and-senders-feedback_loop_domains-feedback_loop_senders)).

Everything else stays per key: unsubscribes, manual entries (whatever `reason` they were given through `POST /api/v1/suppressions`: a manual row never has a `bounce_type` and is never verified, so one key cannot block another key's recipients), complaints from unverified reports (they still suppress under the key that sent the email), and every temporary row (soft bounces, entries with an expiry). A tenant knows the Message-ID of the emails it sent, so a report that merely names one proves nothing beyond that tenant's own key; only a report signed by a listed provider domain counts for everyone. With `FEEDBACK_LOOP_DOMAINS` empty (the default), no complaint is shared.

The flag applies to every send gate: `POST /api/v1/emails/send` and the dashboard send (via `createEmail`), SMTP submission (`550`), and the queue's re-check before a retry (#262). The key's own row is checked first and wins: its refusal is unchanged. A shared refusal is the same `422 RECIPIENT_SUPPRESSED` (SMTP `550`) with the same message, and `suppressionId: null`: the error never names the other key or its row, and the logs do not either (`Shared suppression applied` at `info` with the requesting `apiKeyId` and the redacted address, then the usual `Send blocked by suppression list` with `shared: true` and no id or reason). Nothing is copied: lists, `GET /api/v1/suppressions` and the dashboard page are unchanged, each key still sees only its own rows, and deleting the other key's row (from the dashboard) lifts the shared block.

The cross-key lookup is served by the partial index `suppressions_shared_hard_email_idx` (migration `0034`).

Upgrading: complaints stored before `complaint_verified` existed (migration `0043`) are unverified, so they stop being shared and keep blocking their own key. A later verified report about the same address and key upgrades the row.

## Module Layout

```
src/modules/suppressions/
├── suppressions.plugin.ts          ← REST: POST /, GET /, GET /:id, DELETE /:id
├── errors.ts                       ← SuppressedRecipientError (422 RECIPIENT_SUPPRESSED)
├── services/
│   ├── suppression.service.ts      ← Send gate (isSuppressed), CRUD, addFromBounce / addFromUnsubscribe / addFromComplaint
│   ├── suppression-workspace.service.ts ← Dashboard-only reads and deletes across the workspace's keys (#89, #527)
│   ├── unsubscribe-token.ts        ← Per-recipient unsubscribe token: HMAC mint, parse, verify (#249)
│   └── unsubscribe.service.ts      ← Verify a token against its email, suppress, fire email.unsubscribed (#249)
├── dtos/
│   ├── create-suppression.dto.ts   ← POST body validation
│   └── list-suppressions.dto.ts    ← GET / pagination + email filter
├── models/
│   └── suppression.schema.ts       ← Drizzle pgTable definition
├── serializations/
│   └── suppression.serialization.ts ← Response mapper
└── types/
    └── suppression.types.ts        ← Suppression, SUPPRESSION_REASONS, BOUNCE_TYPES
```

## Lookup behaviour

The gate normalises the recipient address before the lookup: `Alice@Example.COM` and `alice@example.com` resolve to the same suppression. RFC 5321 says the local part is technically case-sensitive, but every real receiver folds case, and matching that behaviour at the gate avoids surprise bypasses.

A suppression is **active** when:
- the row exists for `(api_key_id, normalised_email)`, AND
- `expires_at IS NULL` (permanent), OR `expires_at > now()` (not yet expired)

Expired rows stay in the table: they're not auto-purged today. If you need cleanup, schedule a background job; for typical usage the table stays small.

## Reasons

| Value | When |
|---|---|
| `bounce` | Auto-set through `addFromBounce()`, with `bounce_type` + `diagnostic_code` from the SMTP enhanced status code: by the queue on an inline hard `5xx` at send time (#68), and on a `4.2.2` still failing when the retry window ends (soft, 24 h, #250); and by the bounce module (#24) when a Delivery Status Notification arrives at a signed return path (#236). See [docs/bounces.md](bounces.md). |
| `complaint` | Set by feedback-loop processing (#191): a mailbox provider sent an ARF report saying the recipient marked an email as spam. Permanent; `source_email_id` is the email complained about. The strongest reason: see [Complaints](#complaints-feedback-loops). Can also be set manually. |
| `manual` | Operator/customer added the address themselves (e.g. "I know this address bounces, just block it"). |
| `unsubscribe` | Set by the one-click unsubscribe flow (#249): a recipient used the per-recipient `List-Unsubscribe` link or mailto. Permanent; `source_email_id` is the email whose link was used. See [One-click unsubscribe](#one-click-unsubscribe). Can also be set manually. |

The DB column is plain `text` for forward compatibility: a finer split (e.g. `bounce.hard.no_user`) can land later without a migration. The API DTO restricts incoming reasons to the four values above.

## Schema

| Column | Type | Notes |
|---|---|---|
| `id` | `varchar(36)` PK | `sup_<24 hex>` |
| `workspace_id` | `varchar(36)` | NOT NULL, FK → `workspaces.id` `RESTRICT`, default `ws_default` until #515: The owning workspace (#514) |
| `api_key_id` | `varchar(36)` FK → `api_keys(id)` | `ON DELETE CASCADE` |
| `email` | `varchar(255)` | Stored lower-case, trimmed |
| `reason` | `text` | One of `bounce | complaint | manual | unsubscribe` (validated at API boundary) |
| `bounce_type` | `varchar(20)` | `hard | soft | null` |
| `diagnostic_code` | `text` | SMTP enhanced status code, e.g. `5.1.1` |
| `source_email_id` | `varchar(36)` FK → `emails(id)` | `ON DELETE SET NULL` |
| `expires_at` | `timestamptz` | Null = permanent |
| `complaint_verified` | `boolean` | NOT NULL, default `false`. For `complaint`: the report was a verified feedback-loop report (only those are shared by `SUPPRESSIONS_SHARED_HARD`); never downgraded once `true`. Migration `0043` |
| `created_at` | `timestamptz` | Default `now()` |

Indexes:
- `UNIQUE (api_key_id, email)`: service uses this for `ON CONFLICT DO UPDATE`
- `(api_key_id, email)`: composite btree, serves the gate's hot lookup
- `suppressions_shared_hard_email_idx`: `(email) WHERE expires_at IS NULL AND reason IN ('bounce', 'complaint')`, serves the cross-key lookup of `SUPPRESSIONS_SHARED_HARD` (#250)
- `suppressions_created_id_idx`: `(created_at DESC, id DESC)`, the CSV export's keyset walk and the dashboard list (migration `0044`, #430)

## API surface

All endpoints are scoped to the calling key's `apiKeyId` (read from the auth middleware). Full request/response shapes live in [`docs/api.md`](api.md#suppressions).

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/v1/suppressions` | Manual add (idempotent: re-suppressing upserts, except over a permanent complaint, see [Precedence](#precedence)) |
| `GET` | `/api/v1/suppressions` | Paginated list, optional `?email=` exact-match filter |
| `GET` | `/api/v1/suppressions/:id` | Read one |
| `DELETE` | `/api/v1/suppressions/:id` | Remove (recipient becomes eligible immediately) |

## Dashboard surface (admin-scoped, #89)

The API surface is per-key, but auto-suppressions are filed under whichever key happened to be sending when the bounce arrived, which is almost never the same as the operator's Bearer-token key. Without an unscoped view, a stuck auto-suppression meant SSH-ing into Postgres and writing SQL. The dashboard fixes that:

| Path | Purpose |
|---|---|
| `GET /dashboard/suppressions` | List across **all** API keys. Filters: `?email=<substring>` (case-insensitive ILIKE) and `?apiKeyId=<id>`. |
| `POST /dashboard/suppressions/:id/delete` | Hard delete by id, no api-key check (the dashboard session already authenticated). |

The page renders the owning key's name + truncated id beside each row so the operator can see which key trapped the recipient. The `/dashboard/send` page now has an explicit "Sending as" key picker so future auto-suppressions get filed under a key the operator chose, not whichever happened to be first in the list.

Underneath these are two new service methods that mirror the workspace-wide pattern used elsewhere in the codebase:

```ts
import {
  listWorkspaceSuppressions,
  deleteWorkspaceSuppression,
} from "src/modules/suppressions/services/suppression-workspace.service.ts";
```

Both reach every API key **of one workspace**: `workspaceId` is required (#527), the dashboard passes the session's (`auth.workspaceId`), and another workspace's suppression reads as missing.

## Behaviour at `POST /api/v1/emails/send`

When the recipient is on the list, the response is:

```http
HTTP/1.1 422 Unprocessable Entity
Content-Type: application/json

{
  "success": false,
  "error": "Recipient is on the suppression list. Remove the suppression first if this is intentional.",
  "code": "RECIPIENT_SUPPRESSED",
  "suppressionId": "sup_a1b2c3..."
}
```

The `suppressionId` lets clients pivot directly to `DELETE /api/v1/suppressions/:id` if the block was a mistake. It is `null` when a [shared hard suppression](#shared-hard-suppressions-suppressions_shared_hard-250) of another key applied: that row is not the caller's to read or lift.

The email is **not** inserted into the `emails` table. There's no row to retry, no queue entry, no SMTP attempt: the gate is hard-fail before any side effect.

## Auto-suppression on bounces (#24)

The bounce module (#24) closes the loop: when the inbound SMTP receives a Delivery Status Notification, the parser pulls out the SMTP enhanced status code, the signed return path the DSN was delivered to (#236) names the original `emails` row and the one recipient it bounced for, and `addFromBounce()` persists the suppression for that recipient under that email's `api_key_id`. A DSN sent to any other address has no effect. See [docs/bounces.md](bounces.md) for the full chain.

Hard bounces (5.x.x) become permanent suppressions. Soft bounces (4.x.x) become 24-hour windowed suppressions; a second soft bounce while the previous one is still active escalates to permanent.

A sender policy block never suppresses, inline (#246) or in a DSN (#250): a DSN with a `5.7.x` status (`5.7.1`, `5.7.26`), or a `5.x.x` whose diagnostic names a blocklist, reputation or SPF/DKIM/DMARC, is classified by the same rules as an inline reply and is about the sender, not the recipient. No suppression is written or changed; a `sent` email is marked `failed` and `email.failed` fires with `blocked: true`. See [bounces.md](bounces.md#policy-dsns-250).

When the queue's retry window runs out (#180, `MAIL_RETRY_MAX_AGE_HOURS`), only one temporary failure files a suppression (#250): a recipient whose **last** failure was an SMTP reply with the enhanced code exactly `4.2.2` (mailbox full) gets a soft bounce through `addFromBounce` (`bounce_type = 'soft'`, `diagnostic_code = '4.2.2'`, `expires_at` 24 h later, `source_email_id` the email), with a soft `email.bounced`, in the email's outcome transaction. `addFromBounce`'s precedence applies: it refreshes a temporary row and leaves a permanent one (complaint, unsubscribe, manual, hard bounce) exactly as it is. There is no soft-to-hard escalation on this path. Every other temporary failure (`4.2.0`, `4.7.x`, any other 4xx, and failures with no SMTP reply: DNS, network, TLS, MTA-STS) ends `failed` with no suppression and no bounce event, since it says nothing reliable about the mailbox. See [bounces.md](bounces.md#inline-5xx-flow-68).

## One-click unsubscribe

Unsubscribe requests become suppressions (#249). Outgoing mail with exactly one recipient (no cc, no bcc) carries a per-recipient `List-Unsubscribe` header when `APP_BASE_URL` is `https://` (header rules: [emails.md](emails.md#list-unsubscribe)). Its token names that email, its recipient and the sending key, so any of the three ways in below suppresses exactly that address under exactly that key.

**Token** (`services/unsubscribe-token.ts`): `<email id hex>.<MAC>`, stateless (no table).

- MAC: HMAC-SHA256 over `unsubscribe:v1:<email id>:<lowercased recipient>`, truncated to 128 bits. The sending API key is not part of it: the token verifies only against its own email row, which fixes the key.
- Key: HKDF-SHA256 from `DKIM_ENCRYPTION_KEY` with a fixed label, so there is no new secret to configure. **Rotating `DKIM_ENCRYPTION_KEY` invalidates every unsubscribe link already sent** (SECURITY.md, Rotation).
- Lowercase hex, 57 characters; `unsub+<token>` is 63, inside RFC 5321's 64-character local part. Verification is case-insensitive (an MTA may fold the case of a local part).
- Verification loads the email row by id, recomputes the MAC from the row (recipient and key) and compares in constant time. Malformed, unknown or purged email, an email with cc or bcc, a wrong MAC: all the same "not valid" result. No expiry other than the email row's existence (soft-deleted emails still work until purged).

**Ways in:**

| Path | Source | Behaviour |
|---|---|---|
| `GET /u/:token` | none | Confirmation page ("Stop sending mail to `u***@example.org` from `acme.io`?") with a POST button. **Never suppresses**: link scanners and prefetchers fetch GETs. Invalid token: neutral "not valid" page, `404`. |
| `POST /u/:token` with `List-Unsubscribe=One-Click` | `one_click` | RFC 8058 request from the mailbox provider (form-encoded or multipart). Suppresses, `200`. |
| `POST /u/:token` with `confirm=unsubscribe` | `link` | The confirmation page's button. Suppresses, `200`. Any other body: `400`, nothing written. |
| Mail to `unsub+<token>@<sender domain>` | `mailto` | Inbound SMTP receiver (`SMTP_ENABLED`, MX pointing here). Valid token: accepted, suppressed, never stored as inbound mail, no inbound notification. Invalid token or another domain: refused at `RCPT TO` with `550` (nothing stored, no bounce of ours to a possibly forged sender). |

Both HTTP routes are public (no auth, not under `/api/v1`), rate limited to 30 requests a minute per client IP (IPv6 per /64, resolved like the dashboard login, honouring `DASHBOARD_TRUSTED_PROXY_HOPS`), and answer with `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex, nofollow` and the page CSP with no script. They never show the token or the full address. The POST has no CSRF or same-origin check on purpose: providers POST from their own servers, cross-origin by design, and a forged POST can do no more than the token allows.

**Effect** (`addFromUnsubscribe`): a permanent suppression, `reason = 'unsubscribe'`, under the email's API key. Idempotent: a permanent suppression already on file (bounce, complaint, manual, earlier unsubscribe) is left as it is and the request still succeeds; a temporary one (soft-bounce window) is turned into the permanent unsubscribe. Only when a row is created or upgraded does `email.unsubscribed` fire to that key's webhooks (`{ emailId, recipient, source, unsubscribedAt, tags }`, `tags` being the email's tags or `null`, #189; see [webhooks.md](webhooks.md)). Each request logs `Unsubscribe request processed` at `info` with `emailId`, `apiKeyId`, the redacted address, `source` and `outcome`.

Files: `services/unsubscribe-token.ts` (mint, parse, verify, `soleRecipient`), `services/unsubscribe.service.ts` (`resolveUnsubscribeToken`, `unsubscribe`), `services/suppression.service.ts` (`addFromUnsubscribe`), the pages in `src/pages/unsubscribe.plugin.tsx` and `src/pages/routes/unsubscribe.tsx`, and the inbound branch in `src/modules/inbound/services/smtp-receiver-handlers.service.ts` (RCPT TO) and `smtp-receiver-data.service.ts` (DATA).

### Service methods

#### `addFromUnsubscribe(input, executor = db): Promise<Suppression | undefined>`
`{ apiKeyId, email, emailId, source }`, from a verified token only. Returns the row when it was created or upgraded from a temporary entry, `undefined` when a permanent one was already there.

#### `resolveUnsubscribeToken(token, key?): Promise<UnsubscribeTarget | null>`
Verifies a token against its email row: `{ emailId, apiKeyId, recipient, senderDomain }`, or `null` for every failure.

#### `unsubscribe(target, source): Promise<boolean>`
`addFromUnsubscribe`, then `email.unsubscribed` on first creation, in one transaction (#184): both are stored or neither is. A failure is logged (`Unsubscribe not recorded`) and thrown. `true` when this request created the suppression.

## Complaints (feedback loops)

When a recipient marks an email as spam and their mailbox provider runs a feedback loop, an ARF report (RFC 5965) arrives at the inbound SMTP receiver. The feedback handler (`src/modules/inbound/services/feedback-handler.service.ts`, see [feedback-loops.md](feedback-loops.md)) links it to the email by its Message-ID, chooses the recipient, and calls `addFromComplaint` under the email's API key. An `opt-out` report goes through `unsubscribe(target, "fbl")` instead (reason `unsubscribe`).

**Precedence** (`addFromComplaint`): a complaint is the strongest reason. It creates the row; turns a temporary one (a soft-bounce backoff, or a manual entry with an expiry) into a permanent complaint; and replaces any other permanent reason (`bounce`, `unsubscribe`, `manual`) with `complaint`, clearing `bounce_type` and `diagnostic_code` and setting `source_email_id`. A permanent `complaint` already on file is left exactly as it is, so a repeated report changes and fires nothing. The check and the write are one `INSERT ... ON CONFLICT DO UPDATE ... WHERE` statement, so racing reports change the row once. Nothing else can weaken a complaint afterwards, see [Precedence](#precedence).

#### `addFromComplaint(input, executor = db): Promise<Suppression | undefined>`
`{ apiKeyId, email, emailId, verified }`, built from the linked email row and the report's DKIM check. Returns the row when it was created or changed (the caller then fires `email.complained`), `undefined` when a permanent complaint was already there. `complaint_verified` only goes up: a new row takes `verified`, a replaced row keeps `existing OR new`, and a verified report about an unverified permanent complaint upgrades its flag (no second event). Logs `Complaint suppression processed` at `info` with `emailId`, `apiKeyId`, the redacted address, `verified` and `outcome` (`suppressed`, `verified-upgrade`, `already-complained`).

## Precedence

`complaint` > `unsubscribe` / `manual` / hard `bounce` (all permanent) > soft `bounce` and any other entry with an expiry (temporary). Every automatic write enforces it in its own `INSERT ... ON CONFLICT DO UPDATE ... WHERE`, so it holds under races too:

| Write | Creates | Rewrites on conflict | Leaves as is |
|---|---|---|---|
| `addFromComplaint` (#191) | permanent `complaint` | a temporary row, or a permanent one of another reason | a permanent `complaint` |
| `addFromUnsubscribe` (#249) | permanent `unsubscribe` | a temporary row | any permanent row |
| `addFromBounce` (#24, #68) | `bounce` (hard: permanent, soft: 24 h) | a temporary row only: a soft bounce refreshes the window, a hard bounce makes it a permanent bounce | any permanent row (complaint, unsubscribe, manual, an earlier hard bounce) |
| `createSuppression` (manual `POST`) | the given reason and expiry | any row except a permanent `complaint` | a permanent `complaint` (returned as is) |

A bounce never weakens a suppression (#191): before, `addFromBounce` overwrote whatever was on file, so a late DSN for an email sent before a complaint or an unsubscribe turned that row into a bounce, and a soft one into a 24-hour entry that lapsed. A bounce that leaves a permanent row in place still marks the email `bounced` and still fires `email.bounced`, with `suppressionId` naming the row in effect. A manual entry is the tenant's own decision, so it may still change an unsubscribe or a bounce; lifting a complaint takes a deliberate `DELETE` first.

#### `addFromBounce(apiKeyId, input, executor = db): Promise<{ applied, suppression }>`
`applied` is `true` when the row was created or a temporary one rewritten, `false` when a permanent row was left in place; `suppression` is the row in effect afterwards (the kept one in the second case), `undefined` only if it was deleted between the write and the read-back. Callers enqueue `email.bounced` either way, passing as `executor` the transaction that also enqueues it (#184); `addFromUnsubscribe` and `addFromComplaint` take theirs the same way.

#### `isSuppressed(apiKeyId, email): Promise<SuppressionMatch | undefined>`
The send gate. `{ shared: false, suppression }` for the key's own active row (any reason), `{ shared: true }` for a [shared hard suppression](#shared-hard-suppressions-suppressions_shared_hard-250) of another key (only with `SUPPRESSIONS_SHARED_HARD=true`; it carries nothing of that row), `undefined` when the address may be sent to.

#### `findActiveSuppression(apiKeyId, email): Promise<Suppression | undefined>`
The key's own active row only, never a shared one. The DSN bounce handler uses it to escalate a repeated soft bounce, which is about that key's own history.

#### `createSuppression(apiKeyId, input): Promise<Suppression>`
The manual upsert behind `POST /api/v1/suppressions`. Returns the written row, or the permanent complaint it left in place.

## Out of scope (separate tickets)

- Bulk import (CSV upload)
- Adding suppressions from the dashboard: `/dashboard/suppressions` (#89) lists and removes them; adds go through `POST /api/v1/suppressions`
- Auto-purge of expired rows
