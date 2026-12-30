# Emails Module

Handles email queuing, delivery, and retrieval. Emails are queued via the REST API (or SMTP submission) and delivered asynchronously, straight to each recipient domain's MX on port 25 over a Nodemailer transport per MX session, with DKIM signing.

## Schema

**Table:** `emails`

| Column          | Type           | Constraints             | Description                                 |
|-----------------|----------------|-------------------------|---------------------------------------------|
| `id`            | varchar(36)    | PK                      | Prefixed ID (`msg_<24 hex>`)                |
| `workspace_id` | varchar(36) | NOT NULL, FK → `workspaces.id` `RESTRICT` | The owning workspace (#514) |
| `api_key_id`    | varchar(36)    | NOT NULL, FK → api_keys | Which API key queued this email              |
| `domain_id`     | varchar(36)    | nullable, FK → domains  | Sender domain (auto-linked for DKIM signing) |
| `from_address`  | varchar(255)   | NOT NULL                | Sender email address                        |
| `from_name`     | varchar(100)   | nullable                | Sender display name (#250), sent as `From: "<name>" <from_address>`. 1 to 100 characters, no control, bidi-control or `@ < > "` character. See [From display name](#from-display-name-250). |
| `to_address`    | text           | NOT NULL                | The `to` recipients: one address, or several as a normalized comma-separated list (`a@example.com, b@example.org`), like `cc` and `bcc`. `varchar(255)` until migration `0038` (#178) |
| `cc`            | text           | nullable                | Comma-separated CC recipients               |
| `bcc`           | text           | nullable                | Comma-separated BCC recipients              |
| `reply_to`      | text           | nullable                | Comma-separated Reply-To address(es) (#169). Sets the `Reply-To:` header on every MX group's message; the envelope sender is unaffected (`from_address`, or its signed return path with inbound SMTP on, #236). |
| `headers`       | jsonb          | nullable                | Custom headers set on the send (#177), name to value, stored as a jsonb object. Null when none. See [Custom Headers](#custom-headers). |
| `subject`       | varchar(500)   | NOT NULL                | Email subject line                          |
| `html`          | text           | nullable                | HTML body                                   |
| `text_content`  | text           | nullable                | Plain text body                             |
| `status`        | varchar(20)    | NOT NULL, default queued | `queued` → `sending` → `sent` / `failed`, or `queued` → `cancelled` for a scheduled email (#539). `sent` rows can later transition to `bounced` when a DSN comes back (#24). |
| `source`        | varchar(10)    | NOT NULL, default `api` | Ingress channel: `api` (REST `POST /api/v1/emails/send`) or `smtp` (SMTP submission server, #120). Existing rows backfill to `api` (#137). |
| `category`      | varchar(20)    | nullable                | `transactional` or `marketing`, as set on the send (#250); null keeps the default `List-Unsubscribe` behaviour. See [Category](#category-250). |
| `tags`          | jsonb          | nullable                | Labels set on the send (#189), key to value, stored as a jsonb object; null when none. At most 10, keys `^[A-Za-z0-9_-]{1,40}$` unique ignoring case, values 1 to 256 characters. See [Tags](#tags-189). |
| `track_opens`   | boolean        | NOT NULL, default false | Whether opens of this email are tracked (#187), decided once at create by every gate. See [Open and click tracking](#open-and-click-tracking-187). |
| `track_clicks`  | boolean        | NOT NULL, default false | Whether clicks of this email are tracked (#187), decided like `track_opens`. |
| `first_opened_at` | timestamptz  | nullable                | When the first open was recorded (#187), set once in the event's transaction; null until then. |
| `first_clicked_at` | timestamptz | nullable                | When the first click was recorded (#187), set once in the event's transaction; null until then. |
| `attempts`      | integer        | NOT NULL, default 0     | Number of delivery attempts                 |
| `next_attempt_at` | timestamptz  | NOT NULL, default now   | Earliest time the queue may try the email; the scheduled time of a scheduled email (#539), pushed out by the retry backoff (#180) |
| `scheduled_at`  | timestamptz    | nullable                | The time a scheduled email (#539) was asked to go out at; null for a normal send. See [Scheduled emails](#scheduled-emails-539). |
| `locked_by`     | varchar(64)    | nullable                | Worker holding the row while `sending` (#180) |
| `lease_until`   | timestamptz    | nullable                | Claim expiry while `sending`; renewed by the worker, reclaimable once passed (#180) |
| `last_error`    | text           | nullable                | Error message from last failed attempt (a database error is stored as `Database query failed (SQLSTATE <code>)`, never with its query parameters, #458) |
| `delivery_state` | jsonb         | nullable                | Per-group outcomes: one entry per recipient domain, or per recipient once split (#97, #236, #250). See [Per-group delivery state](#per-group-delivery-state-emailsdelivery_state-97). |
| `message_id`    | varchar(255)   | nullable                | SMTP message ID (set after successful send) |
| `sent_at`       | timestamp      | nullable                | When the email was successfully delivered   |
| `created_at`    | timestamp      | NOT NULL, default now   | When the email was queued                   |
| `updated_at`    | timestamp      | NOT NULL, default now   | Last modification timestamp                 |
| `deleted_at`    | timestamp      | nullable                | Soft-delete marker, when set, the email is in trash and excluded from normal lists. Auto-purged after `TRASH_RETENTION_DAYS`. |

**Foreign keys:**

- `domain_id → domains.id`: `ON DELETE SET NULL`. Deleting a domain detaches its emails instead of blocking, preserving the email history while removing the domain.

**Indexes:**

- `idx_emails_status_created` (`(status, created_at)`) queue processor uses this
- `idx_emails_api_key_id`, `(api_key_id)`, fast filtering by API key
- `idx_emails_api_key_deleted` (`(api_key_id, deleted_at)`) trash list / purge queries
- `idx_emails_due_per_key` (`(api_key_id, next_attempt_at, created_at)` WHERE `status = 'queued' AND deleted_at IS NULL`) fair queue claim of each key's due rows (#258, replaces `idx_emails_due` of #180)
- `idx_emails_lease` (`(lease_until)` WHERE `status = 'sending'`) reclaim of expired leases (#180)
- `idx_emails_scheduled` (`(api_key_id, scheduled_at)` WHERE the email waits for its scheduled time) the scheduled list and the count per key (migration `0056`, #539)
- `idx_emails_message_id` (`(message_id)`) Message-ID lookups: linking an inbound reply to the email it answers (#192), and the bounce and complaint joins
- `idx_emails_tags` (GIN on `tags` with `jsonb_path_ops`) the tag filter's `tags @> jsonb_build_object(key, value)` containment (#189)
- `idx_emails_live_created_id` (`(created_at DESC, id DESC)` WHERE `deleted_at IS NULL`) and `idx_emails_trash_deleted_id` (`(deleted_at DESC, id DESC)` WHERE `deleted_at IS NOT NULL`) the CSV exports' keyset walks of the list and the trash (migration `0044`, #430)

**Table:** `email_attachments` (#181)

One row per attachment of an email, in the order the send listed them. See [Attachments](#attachments-181).

| Column         | Type         | Constraints                        | Description |
|----------------|--------------|------------------------------------|-------------|
| `id`           | varchar(36)  | PK                                 | Prefixed ID (`att_<24 hex>`) |
| `email_id`     | varchar(36)  | NOT NULL, FK → emails (CASCADE)    | The email the file belongs to; its rows go with it |
| `position`     | integer      | NOT NULL                           | 0-based index in the send's `attachments` list |
| `filename`     | varchar(255) | NOT NULL                           | Checked filename (trimmed, 1 to 255 characters) |
| `content_type` | varchar(255) | NOT NULL                           | Type it is sent with, derived from the bytes, never the declared one |
| `size_bytes`   | integer      | NOT NULL                           | Decoded size |
| `content_id`   | varchar(128) | nullable                           | Content-ID of an inline image (without brackets); null for a plain attachment |
| `sha256`       | varchar(64)  | NOT NULL                           | Hex SHA-256 of the content, for dedup and debugging; not a security control |
| `content`      | bytea        | nullable                           | The raw bytes (not base64); `NULL` once the email reached a final state |
| `created_at`   | timestamp    | NOT NULL, default now              | When it was stored |

Indexes: `uq_email_attachments_email_position` (unique `(email_id, position)`; also serves every read by email and the FK cascade).

**Column added to `email_tombstones`** (#181): `attachments` (jsonb, nullable), each file's `filename`, `contentType` and `size`, never the bytes; null when the email had none.

**Table:** `email_events` (#187)

One row per recorded open or click of an email (migration `0042`), written by the tracking endpoints ([tracking.md](tracking.md)). See [Open and click tracking](#open-and-click-tracking-187).

| Column          | Type         | Constraints                        | Description |
|-----------------|--------------|------------------------------------|-------------|
| `id`            | varchar(36)  | PK                                 | Prefixed ID (`evt_<24 hex>`) |
| `email_id`      | varchar(36)  | NOT NULL, FK → emails (CASCADE)    | The email; its events go with it (trash purge, permanent delete) |
| `api_key_id`    | varchar(36)  | NOT NULL, FK → api_keys (CASCADE)  | The email's sending key, copied for key-scoped lists and webhooks |
| `type`          | varchar(10)  | NOT NULL, CHECK IN `open`,`click`  | What happened |
| `link_position` | integer      | nullable                           | A click: index of the rewritten link |
| `url`           | text         | nullable                           | A click: the target without query string and fragment |
| `client_kind`   | varchar(16)  | NOT NULL, CHECK IN `image_proxy`,`unknown` | Coarse kind of client, derived at ingest; the user agent itself is never stored |
| `machine`       | boolean      | NOT NULL                           | A guess that no person caused the event (known proxy, scanner timing) |
| `occurred_at`   | timestamptz  | NOT NULL, default now              | When it happened |

No IP address and no user agent are stored. Indexes: `email_events_email_id_occurred_at_idx` (`(email_id, occurred_at)`, the timeline and the cascade), `email_events_api_key_id_occurred_at_idx` (`(api_key_id, occurred_at DESC)`), `email_events_occurred_at_idx` (the retention sweep). Retention: the purge cycle deletes events older than `EMAIL_EVENTS_RETENTION_DAYS` (default 90, `runEmailEventsRetention` → `purgeOldEmailEvents`, in batches of 5000, logged as `Email events retention sweep completed`).

**Table:** `idempotency_keys` (#188)

One row per (API key, `Idempotency-Key`) used on `POST /api/v1/emails/send` within `IDEMPOTENCY_KEY_TTL_HOURS`. See [Idempotency Keys](#idempotency-keys).

| Column            | Type         | Constraints                          | Description |
|-------------------|--------------|--------------------------------------|-------------|
| `id`              | varchar(36)  | PK                                   | Prefixed ID (`idk_<24 hex>`) |
| `api_key_id`      | varchar(36)  | NOT NULL, FK → api_keys (CASCADE)    | The key the idempotency key belongs to |
| `key`             | text         | NOT NULL                             | The `Idempotency-Key` header value (1 to 255 printable ASCII characters) |
| `request_hash`    | text         | NOT NULL                             | SHA-256 hex of the canonical JSON of the validated body (object keys sorted) |
| `email_id`        | varchar(36)  | nullable, FK → emails (SET NULL)     | The email the first request created; null once that email is purged |
| `response_status` | integer      | nullable                             | HTTP status of the first response (null only inside the creating transaction) |
| `response_body`   | jsonb        | nullable                             | Body of the first response without message content (no `subject`, `html`, `text`, `headers`); attachment metadata only, never a file (#181); null only inside the creating transaction |
| `created_at`      | timestamptz  | NOT NULL, default now                | First use of the key |
| `expires_at`      | timestamptz  | NOT NULL                             | `created_at` plus the TTL; the key is reusable after it |

Indexes: `idempotency_keys_api_key_key_unique` (unique `(api_key_id, key)`, the claim target), `idempotency_keys_expires_at_idx` (the purge), `idempotency_keys_email_id_idx` (backs the `email_id` foreign key on email deletes).

## Module Layout

```
src/modules/emails/
├── emails.plugin.ts                ← Routes: send, batch, list, get, events (#187), trash/restore/permanent/empty
├── emails-schedule.plugin.ts       ← Routes of a waiting scheduled email: change time, send now, cancel (#539)
├── errors.ts                       ← Typed send rejections, each with HTTP status + code (#245, #177)
├── models/
│   ├── email.schema.ts             ← Drizzle pgTable + indexes
│   ├── email-attachment.schema.ts  ← Attachment rows, bytes until the final state (#181)
│   ├── email-tombstone.schema.ts   ← Post-purge audit snapshots (#34)
│   ├── email-event.schema.ts       ← Open and click events, no IP or user agent (#187)
│   └── idempotency-key.schema.ts   ← Idempotency keys of the send API (#188)
├── dtos/
│   ├── send-email.dto.ts           ← Send email validation (direct + template), Idempotency-Key header
│   ├── batch-send-email.dto.ts     ← Batch envelope and per-item validation, per-item idempotencyKey (#178)
│   ├── list-emails.dto.ts          ← List query param validation
│   └── list-email-events.dto.ts    ← Events list pagination (#187)
├── services/
│   ├── email.service.ts            ← CRUD + trash/restore + template resolution + domain linking: the public surface, re-exported from the files below (#380)
│   ├── email-create.service.ts     ← createEmail, the idempotent send (#188) and the insert with attachments and `email.queued`
│   ├── email-prepare.service.ts    ← Every check a send passes before it is inserted (`prepareEmail`)
│   ├── send-policy.service.ts      ← Allowed senders and suppressions: checked when a send is accepted, and again when a scheduled one is due
│   ├── schedule-time.ts            ← Pure `scheduledAt` rules: offset required, future, at most 30 days (#539)
│   ├── email-schedule.service.ts   ← Scheduled emails: limit per key, change time, send now, cancel (#539)
│   ├── scheduled-check.service.ts  ← The checks of a due scheduled email: send, fail or retry (#539)
│   ├── workspace-suspension.service.ts ← Refuses sends of a suspended workspace, tells which emails it held (#558)
│   ├── workspace-send-limit.service.ts ← Counts the recipients of a workspace, refuses a send over its limit, its attachment budget (#559)
│   ├── send-period.ts              ← Pure: when a daily or monthly count restarts (#559)
│   ├── email-query.service.ts      ← Reads and lists, tag filters (#189), attachment metadata and download lookups
│   ├── email-trash.service.ts      ← Trash, restore, permanent delete and empty trash, per API key and per workspace (#527)
│   ├── batch-send.service.ts       ← POST /batch: items in order, each created or refused on its own (#178)
│   ├── recipient-limits.ts         ← Pure `to` list normalization and the 50 / 100 recipient caps (#178)
│   ├── tracking-decision.ts        ← Pure open and click tracking decision: the gates, opt-out, transactional default (#187)
│   ├── email-events.service.ts     ← Open and click events: the list (API, dashboard) and the retention purge (#187)
│   ├── idempotency.service.ts      ← Idempotency keys: request hash, claim, complete, expiry purge (#188)
│   ├── tombstone.service.ts        ← Hard delete with a tombstone, tombstone reads and retention (#34)
│   ├── sender-domain.service.ts    ← Sender-domain gate, warnings, REQUIRE_VERIFIED_DOMAIN re-check (#245)
│   ├── custom-headers.ts           ← Pure custom-header rules shared by REST, SMTP submission and the mailer (#177)
│   ├── from-name.ts                ← Pure display-name rules shared by REST and SMTP submission (#250)
│   ├── tags.ts                     ← Pure tag and tag-filter rules shared by REST, SMTP submission and the dashboard (#189)
│   ├── attachments.ts              ← Attachment rules: filename, Content-ID, strict base64, limits, blocked types, derived type (#181)
│   ├── attachment-storage.ts       ← Storage interface for attachment bytes (Postgres today) and the metadata reads (#181)
│   ├── message-body.ts             ← Send-time body: HTML document wrapper, text alternative (#250), tracking (#187)
│   ├── html-to-text.ts             ← Bounded, linear HTML-to-text converter for the text alternative (#250)
│   ├── mailer.service.ts           ← Direct-to-MX delivery (Nodemailer per MX session) + DKIM signing: `sendMail`, and the rest of the public surface re-exported from the files below (#380)
│   ├── mailer-message.service.ts   ← One transaction's message: headers, List-Unsubscribe, Feedback-ID, attachments; signing it (`signMessage`) and one `mail` per transaction (`buildTransactionMails`, #345)
│   ├── dkim-signer.service.ts      ← BunMail's own DKIM signer: relaxed/relaxed, rsa-sha256 or ed25519-sha256, over-signed headers (#345)
│   ├── mailer-state.service.ts     ← Starting delivery state: entries per domain, pre-#250 entries, signed return paths (#236)
│   ├── mailer-mta-sts.service.ts   ← MTA-STS mode, hosts to try and verified TLS of a domain (#250)
│   ├── mailer-dane.service.ts      ← Route lookup with or without DANE, and a DANE domain's per-host resolver (#345)
│   ├── dane.ts                     ← DANE lookups at the trusted resolver: the MX RRset, then per MX host addresses and TLSA (#345)
│   ├── dane-verify.ts              ← Usable TLSA records and DANE-EE / DANE-TA matching of the server's certificates (#345)
│   ├── dane-resolver-check.service.ts ← Self-check of DANE_RESOLVER: answers and validates, 30 s after boot then daily (#426)
│   ├── mailer-delivery.service.ts  ← MX sessions: failover, throttle, rate budget, `mx.deliver` and `mx.session` spans
│   ├── mailer-outcome.service.ts   ← Each transaction's outcome on its entry: sent, retry, failed, partial rejections
│   ├── mx-route.ts                 ← MX resolution per recipient domain, implicit MX, failover across hosts (#250)
│   ├── mx-address.ts               ← Checked addresses of an MX host: refuses private and special ones, MAIL_IP_FAMILY order
│   ├── provider-bucket.ts          ← Throttle key of an MX host: microsoft, google, yahoo, apple, else its registrable domain (#250)
│   ├── rate-budget.ts              ← MAIL_MX_RATE_PER_MIN token bucket per provider bucket, in memory or shared in Redis (#250, #391)
│   ├── mx-transport.ts             ← One MX session: pooled transport, owned socket, deadline, verified or DANE TLS (#250, #345)
│   ├── mx-tls-recorder.ts          ← STARTTLS recorder: which transactions ran over TLS, from nodemailer's events (#250)
│   ├── mta-sts.ts                  ← Outbound MTA-STS: replaceable deps (`setMtaStsDeps`), pinned policy fetch, process-wide cache, discovery (#250); re-exports the three below (#387)
│   ├── mta-sts-policy.ts           ← TXT record and policy file parsing, MX matching (pure)
│   ├── mta-sts-cache.ts            ← `MtaStsPolicyCache`: bounded per-domain cache, failed fetches remembered
│   ├── mta-sts-fetch.ts            ← `MtaStsDeps`, `MtaStsFetchError`, policy host address check, capped body read
│   ├── list-unsubscribe.ts         ← Per-email List-Unsubscribe: one-click token or static domain settings (#249)
│   ├── queue.service.ts            ← Async queue processor with retries + webhook dispatch: the public surface, re-exported from the files below (#380)
│   ├── queue-worker.service.ts     ← Poll loop, its state (running, timer, sends in flight) and the per-attempt lease renewal
│   ├── queue-claim.service.ts      ← Fair claim, lease, worker id and the fenced row release (drops attachment bytes at a final status)
│   ├── queue-send.service.ts       ← One claimed email's attempt: key check, DKIM, unsubscribe, suppressions, attachments, mailer
│   ├── queue-domain.service.ts     ← Sender domain lookup for DKIM signing and List-Unsubscribe overrides
│   ├── queue-outcome.service.ts    ← Outcome transaction: inline bounces, suppressions, row status and webhook events (#184)
│   ├── queue-decision.service.ts   ← Pure deferred, retry or terminal decision and the `last_error` digests
│   ├── retry-schedule.ts           ← Pure retry backoff of temporary failures (#180)
│   ├── stats.service.ts            ← Dashboard stats aggregation
│   └── delivery-rates.ts           ← Pure success and bounce rate math (#250)
├── serializations/
│   ├── email.serialization.ts      ← Response mapper (hides apiKeyId, domainId); `to` string or array (#178)
│   ├── stored-email.serialization.ts ← Serializes stored emails with their attachment metadata, shared by both plugins
│   ├── email-event.serialization.ts ← Open and click event mapper, no internal ids (#187)
│   ├── send-error.serialization.ts ← Status and body of a refused send, shared by onError and batch items (#178)
│   ├── batch-item.serialization.ts ← One batch result: created, invalid, refused or internal error (#178)
│   ├── email-tombstone.serialization.ts ← Tombstone response mapper (#34)
│   └── delivery-state.serialization.ts ← Public per-MX delivery state, also used by the detail page (#250)
└── types/
    ├── email.types.ts               ← Email, SendEmailInput, TrackingRequest, EmailCategory, ListEmailsFilters, SendWarning, CreatedEmail, IdempotentSendResult
    ├── email-event.types.ts         ← The `email_events` value sets: event types and client kinds (#187)
    └── dane.types.ts                ← SecureMx, DaneHost (#345)
```

The DNSSEC-aware lookups DANE uses live in `src/utils/`: `dns-secure.ts` (the trusted resolver, AD bit), `dns-rdata.ts` (A, AAAA, MX, CNAME and TLSA RDATA), on the wire format of `dns-wire.ts` and the sockets of `dns-transport.ts`, which the TXT resolver (`dns-txt.ts`) shares.

## Sending Modes

### Direct content

Provide `subject`, `html`, and/or `text` inline:

```json
{
  "from": "hello@example.com",
  "to": "user@example.com",
  "subject": "Hello!",
  "html": "<h1>Hello</h1>"
}
```

### Template-based

Provide `templateId` and `variables`: subject/body are rendered from the template:

```json
{
  "from": "hello@example.com",
  "to": "user@example.com",
  "templateId": "tpl_abc123...",
  "variables": { "name": "Alice" }
}
```

A template without a text body keeps the send's inline `text`, if any (#250); a template text body replaces it.

A message needs a body: with neither `html` nor `text` (after trimming, inline or from the template) the send is refused with `422 BODY_REQUIRED` (SMTP `550`, #250).

**Attachments** are supported, on REST and template sends and SMTP submission alike (#181): see [Attachments](#attachments-181).

## Several recipients and batch sends (#178)

**`to` as an array.** `to` is one address or an array; SMTP submission passes its `To:` addresses as a comma-separated string. `createEmail` normalizes it first (`normalizeToList` in `services/recipient-limits.ts`: split on commas, trimmed, empty pieces dropped, deduplicated ignoring case with the first spelling kept) and stores it in `to_address` joined with `", "`, so `parseRecipients` reads `to`, `cc` and `bcc` the same way. It is ONE message: the mailer sets `To:` to the whole stored list and `Cc:` to `cc`, and never puts `bcc` in a header; delivery is unchanged ([Multi-MX Delivery](#multi-mx-delivery-87)): one transaction per recipient domain, one per recipient under signed return paths (#236).

**Caps** (`recipientCapProblem`, the first input rule, every ingress): at most `MAX_TO_RECIPIENTS` (50) `to` addresses after deduplication, and at most `MAX_TOTAL_RECIPIENTS` (100) unique recipients across `to`, `cc` and `bcc` as `parseRecipients` counts them; either is `TooManyRecipientsError` (`422 TOO_MANY_RECIPIENTS`, SMTP `550`). The suppression gate checks every parsed recipient, so a suppressed `to` address refuses the send like a suppressed `cc` or `bcc` one did. A marketing send still needs exactly one recipient (`soleRecipient` parses `to` too), and the per-recipient `List-Unsubscribe` token (#249) is minted only for an email with one `to` address and no `cc` or `bcc`.

**Readers of `to_address`.** The serializer answers `to` as an array when the row holds several addresses or the send gave an array (`toAsArray`), else the string; webhook payloads (`email.sent`, `email.failed`, `email.bounced`) keep the stored string; tombstones keep the stored list; bounce return paths (`recipientOrder`), the unsubscribe token (`soleRecipient`) and the feedback-loop recipient check parse it with `parseRecipients`; the dashboard list shows the first address and `+N` (full list in the tooltip), the email page the whole list. Logs carry the first address (through `redactEmail`) and `toCount`, never the list.

**Batch** (`POST /api/v1/emails/batch`, `services/batch-send.service.ts`). The body is validated as an envelope only (1 to 100 items of any shape); each item is validated on its own by `parseBatchItem` (Elysia's validator for the `/send` body plus `idempotencyKey`, unknown properties removed) and then created with `createEmail`, or `createEmailIdempotent` when it has an `idempotencyKey`, in request order. A refusal is mapped by `serializeSendError` (the same mapping the global `onError` uses) into that item's result; an unexpected error is logged with the error's name and answered `INTERNAL_ERROR`; no item affects another and there is no surrounding transaction. One `Batch send processed` line logs the counts (`created`, `replayed`, `failed`) and the duration. The rate limiter weighs the request by its item count (`requestWeight` in `src/middleware/rate-limit-core.ts`) and refuses the whole batch before the handler runs when it does not fit; the `Idempotency-Key` header is refused (`422 IDEMPOTENCY_KEY_NOT_SUPPORTED`).

## From display name (#250)

`fromName` on the send (or the display name of a submitted `From:` header, see [smtp-submission.md](smtp-submission.md#what-gets-relayed)) is stored in `from_name` and sent with Nodemailer's `from: { name, address }`, which quotes the name and RFC 2047-encodes it when it is not ASCII. `from_address` stays the bare address for everything else: the allowed-senders check (#126), the DKIM domain and the envelope sender (`MAIL FROM`, or the signed return path, #236).

The rules (`services/from-name.ts`) keep a name a plain label that cannot pose as an address: 1 to 100 characters (code points) after trimming; no control character (C0, DEL, C1, so CR, LF, NUL and tab), no Unicode line or paragraph separator, no bidi embedding, override or isolate control (U+202A to U+202E, U+2066 to U+2069), and none of `@`, `<`, `>`, `"`. REST refuses a name that breaks one with `422 VALIDATION_ERROR` (`details[].path` `/fromName`); SMTP submission drops it with a `warn` naming the field and the rule, and still accepts the mail. Log lines never carry the value.

## Body composition (#250)

The mailer composes the body once per send attempt (`composeMessageBody`, `services/message-body.ts`), the same for every SMTP transaction. A tracked email also gets its links rewritten and the open pixel, after the text alternative (see [Open and click tracking](#open-and-click-tracking-187)). Nothing is written back: `html` and `text_content` keep what the caller sent, and so do API responses.

- **HTML document wrapper.** HTML with no `<html>` element (`/<html[\s>]/i`) is a fragment, which some clients and filters treat as careless or generated mail. It is sent wrapped in `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>...</body></html>`. A full document is sent unchanged.
- **Text alternative.** An email with HTML and no text (none, or only whitespace, after the template is rendered) gets a `text/plain` part derived from the HTML, so it goes out as `multipart/alternative`. The caller's text, when there is any, is always sent as is. HTML with no text in it (only images) gets no text part.
- **The converter** (`htmlToText`, `services/html-to-text.ts`) is in-repo and bounded: one left-to-right pass with no regular expression built from the input, over at most the first 1 MB of HTML, so its cost is linear whatever the nesting. It drops `<script>`, `<style>`, `<head>`, `<title>`, `<template>` (with their content), comments and declarations; an element or tag left open drops the rest. `<br>`, `</p>`, `</div>`, `</tr>` and `</h1>` to `</h6>` end a line (paragraphs and headings leave a blank line), `<li>` starts a line with `- `, table cells are separated by a space. `<a href="x">t</a>` is written `t (x)` only for `http:`, `https:` and `mailto:` targets. Common named entities and numeric ones are decoded (invalid code points become U+FFFD, controls are dropped). Whitespace collapses as a browser would, and the output is capped at 256 KB.

## Category (#250)

`category` on the send, or `X-BunMail-Category` on SMTP submission, stored in `emails.category`:

| Category | `List-Unsubscribe` | Accepted when |
|---|---|---|
| unset (`NULL`) | as in [List-Unsubscribe](#list-unsubscribe) | always |
| `transactional` | none, and no `List-Unsubscribe-Post` | always |
| `marketing` | the per-recipient one-click link (#249) | exactly one recipient (no cc, no bcc) and an `https://` `APP_BASE_URL` without a query; otherwise refused with `422 MARKETING_REQUIRES_ONE_CLICK` (SMTP `550`) before anything is queued |

Gmail and Yahoo require bulk senders to offer working one-click unsubscribe; refusing a `marketing` send that could not carry it is safer than sending it without. The check is `oneClickBlocker` (`services/list-unsubscribe.ts`), the same conditions under which the token is minted. Should `APP_BASE_URL` change before a queued marketing email is sent, it goes out with the static header and a `warn` (`Marketing email sent without a one-click unsubscribe link`).

BunMail's own automatic mail (invitations, new-device sign-in alerts, inbound notifications) is sent as `transactional` and never carries `List-Unsubscribe` (`carriesListUnsubscribe` in `mailer-message.service.ts` also refuses it for any `autoSubmitted` message).

## Open and click tracking (#187)

Opens are counted with a 1x1 pixel and clicks through a signed redirect on `APP_BASE_URL`. The routes, recording, token details, webhooks (`email.opened`, `email.clicked`), the events API (`GET /api/v1/emails/:id/events`) and the dashboard timeline are in [tracking.md](tracking.md).

`tracking: { opens?, clicks? }` on `POST /api/v1/emails/send` and each `/batch` item. `createEmail` decides each kind once (`decideTracking`, `services/tracking-decision.ts`) and stores it in `emails.track_opens` / `track_clicks`, so retries are identical and a later domain change does not alter queued mail. Every gate must allow it:

| Gate | Closed when |
|---|---|
| Ingress | SMTP submission (no opt-out channel yet); dashboard sends always opt out |
| `TRACKING_ENABLED` | off (the default) |
| Sender domain | unregistered, or its `track_opens` / `track_clicks` opt-in (set by an admin) is off |
| Recipients | not exactly one recipient: one `to`, no cc, no bcc |
| `APP_BASE_URL` | not an `https://` URL without query or fragment |

The last two are the one-click unsubscribe conditions, `oneClickBlocker` in `list-unsubscribe.ts`. The send's own request:

| `tracking.opens` / `.clicks` | Result |
|---|---|
| `false` | Not tracked, whatever the gates say |
| `true` | Tracked when every gate allows it, also for `transactional` mail; otherwise not tracked and the response's `warnings` gets `tracking_disabled` (one, for either kind) |
| unset | Tracked when every gate allows it, except `transactional` mail, which is not tracked |

A send can never turn on what its domain has off, whatever its key's role: only the domain setting opens that gate. BunMail's own mail (invitations, alerts, notifications, TLS reports) is sent without an `emails` row, so it never reaches the decision. A refused `true` logs `Tracking requested but not enabled for this send` (`warn`, with the gate as `reason`); the decision itself is logged at `debug`.

Responses carry `tracking: { opens, clicks }`, `firstOpenedAt` and `firstClickedAt` (null until the first open or click is recorded).

**Injection at send time.** The queue builds the email's tracking on every attempt (`trackingForEmail`, `src/modules/tracking/services/tracking-injection.ts`) only when the row says it is tracked **and** `TRACKING_ENABLED` is still on (so turning the switch off takes effect at once), the email still names one recipient and `APP_BASE_URL` is still `https://`. `composeMessageBody` then, in this order: derives the text alternative from the **original** HTML (no tracking URL ever reaches the text part), wraps a fragment, rewrites the links (clicks) and inserts the pixel (opens) before the last `</body>` (or at the end). `emails.html` is never changed, so the dashboard preview never fires the pixel. Tokens are deterministic, so a retry composes the same body and the DKIM body hash (no `l=`) covers the final body.

- **Pixel:** `<img src="${APP_BASE_URL}/t/o/<token>.gif" width="1" height="1" alt="" style="display:block;border:0;width:1px;height:1px">`.
- **Links rewritten:** only `<a>` tags whose `href` is quoted and, entities decoded and whitespace trimmed, an `http:` or `https:` URL; it becomes `${APP_BASE_URL}/t/c/<token>`, and the redirect goes to the URL's canonical form (`new URL(href).href`). Only the `href` value changes; every other byte stays (`rewriteLinks`, `src/modules/tracking/services/link-rewriter.ts`, one bounded linear pass).
- **Never rewritten:** `mailto:`, `tel:`, fragments, relative links and other schemes; an `href` whose entities a browser might read differently (an unknown named reference, a legacy name a browser would decode, a numeric reference without `;` or to a remapped code point; raw query separators such as `&utm_source=` are fine); any link to the `APP_BASE_URL` host, whatever the scheme or path; the domain's `unsubscribe_url` (exactly, or under its path on a `/` boundary; a site-root URL only matches itself); anchors with `data-bunmail-notrack` (the attribute is removed from the sent HTML); anchors whose visible text is a URL (`https://...`, `www....`, `example.com/...`), which phishing filters flag; URLs over 2048 characters; every link after the first 100 `http(s)` links; anything inside comments, `<script>`, `<style>`, `<title>`, `<textarea>`, `<xmp>`, `<noscript>`, `<noembed>`, `<noframes>` and `<iframe>`, and everything after `<plaintext>`; the rest of a body after a tag, comment or one of those elements that never ends. The pixel goes before the last `</body>` that is real markup. The text part is never rewritten.

## Tags (#189)

`tags` on the send (REST and the dashboard's service call), or one `X-BunMail-Tag: key=value` header per tag on SMTP submission ([smtp-submission.md](smtp-submission.md#what-gets-relayed)), stored in `emails.tags`. They label the send for filtering and webhook routing ("what is the bounce rate on password resets?"); they are never sent to the recipient.

**Rules** (`services/tags.ts`, applied by `createEmail` for every ingress and template sends included): at most 10; a key is 1 to 40 characters of `A-Z a-z 0-9 _ -`, unique ignoring case; a value is 1 to 256 characters (code points) after trimming, without control characters (C0, DEL, C1, so CR, LF, NUL and tab), the Unicode line and paragraph separators, the bidi controls (U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069) or a lone surrogate. The trimmed values are stored; `{}` stores `NULL`. REST answers a refused tag with `422 VALIDATION_ERROR` (`InvalidTagError`, `details[].path` `/tags/<key>`, or `/tags` when the key is invalid or there are more than 10); SMTP submission with `550`. The message names a valid key, never a value.

**Flow:** `createEmail` checks the tags with the other pure input rules, before any database work, and inserts them with the row; the serializer returns them as `tags`. The idempotency snapshot (#188) keeps them, since they are labels, not message content. The queue, bounce, complaint and unsubscribe paths copy `tags` into the `email.*` webhook payloads they build from the row ([webhooks.md](webhooks.md)).

**Filter:** `GET /api/v1/emails?tag=key:value` (repeatable, at most 10, every tag must match) and the dashboard's tag input. `parseTagFilters` splits each on the first `:`, so a value may contain `:`, and checks key and value with the same rules (`checkTagFilters` in `email-query.service.ts` logs and throws `InvalidTagError`, path `/tag`). The REST route reads every `tag` from the raw query string, because Elysia's query parser splits array values on commas. Each filter becomes `emails.tags @> jsonb_build_object(${key}::text, ${value}::text)`, ANDed with the other filters, which the GIN index `idx_emails_tags` serves. The jsonb is built in SQL from text parameters: a stringified `::jsonb` parameter would be bound as a jsonb string by bun-sql and match nothing (#261, `src/db/jsonb.ts`).

**Logging:** tag keys only (`tagKeys` on `Email created and queued` at `debug` and on the list lines, the key on a refusal), never values: tags may hold customer or tenant ids.

## Attachments (#181)

A send may carry up to 10 files, `[{ filename, content, contentType?, contentId? }]` (base64 `content` on REST, the parsed parts on SMTP submission, the uploaded files of the dashboard Send form, #488, which sets no `contentId`). The rules live in `services/attachments.ts`, applied by `createEmail` after the other input rules and before any database work, so they hold on every ingress:

- **Limits:** at most 10 (`TooManyAttachmentsError`, `422 TOO_MANY_ATTACHMENTS`); at most `ATTACHMENTS_MAX_TOTAL_MB` (default 5, 1 to 18, MB of 1,000,000 bytes), or the workspace's own lower limit (#559), decoded in total, which is also the per-file limit (`AttachmentsTooLargeError`, `422 ATTACHMENTS_TOO_LARGE`, SMTP `552`). The total is checked from the base64 length before anything is decoded, then exactly.
- **Input rules** (`InvalidAttachmentError`, `422 VALIDATION_ERROR` at `/attachments/<i>/<field>`): the filename (1 to 255 characters after trimming; no control, line-separator or bidi-control character, no lone surrogate, no `/` or `\`, not only dots), the `contentId` (`^[A-Za-z0-9._%+-]+(@[A-Za-z0-9.-]+)?$`, 1 to 128 characters), and strict base64 (decoded, then re-encoded: only the canonical padded standard encoding is accepted).
- **Blocked files** (`AttachmentTypeNotAllowedError`, `422 ATTACHMENT_TYPE_NOT_ALLOWED` with `index`): the last extension (case-insensitive, trailing dots and spaces ignored) is one of `BLOCKED_EXTENSIONS`, or `file-type` recognises the bytes as an executable, script container or installer (`BLOCKED_SNIFFED_TYPES`: PE, ELF, Mach-O, Java class and jar, cab, apk, deb, rpm, crx, xpi, lnk, macOS alias, reg, chm, swf, wasm, dmg, iso; plus Windows Installer files, which are compound files told apart from Office documents by their root class id). A sniff that throws refuses the file. Archives and macro-enabled Office files are allowed (see `THREAT_MODEL.md`).
- **Content-Type:** never the declared one. The sniffed type when the bytes are recognised, else a text type for `txt`, `log`, `csv`, `tsv`, `md`, `ics`, `vcf`, `json`, `xml`, else `application/octet-stream`.

**Storage.** The files go into `email_attachments` in the same transaction as the email row (`createEmail` opens one when there are attachments; the idempotent send's transaction otherwise), as raw `bytea`, through the `AttachmentStorage` interface (`services/attachment-storage.ts`: `saveAttachments`, `loadAttachments`, `dropAttachmentBytes`) so an object store can be added later; only the Postgres implementation exists. The metadata reads (`listAttachmentMeta`, used for every response, the dashboard page and tombstones) select the metadata columns and `content IS NOT NULL`, never `content`; the email list, detail and queue claim read `emails` only.

**Delivery.** The queue loads the bytes for each attempt (`loadOutboundAttachments`) and passes them to `sendMail`; every transaction and every retry carries the same files. `buildMailOptions` gives each one to Nodemailer as inline content with its derived type: with a `contentId` it is an inline part (`cid`) in the `multipart/related` node beside the HTML, whose `cid:` references are left as they are; without one, `Content-Disposition: attachment`. Nodemailer never reads a file or a URL for a message (`disableFileAccess`, `disableUrlAccess`). DKIM signs the whole message, attachments included. An attachment whose bytes are missing while the email is still being sent fails the email (`email.failed`) instead of sending it without the file.

**Retention.** The bytes are kept only while the email can still be sent. Cancelling a scheduled email (#539) drops them, and so does the outcome write that moves an email to `sent`, `failed` or `bounced` (`releaseRow` in `queue-claim.service.ts`, inside the outcome transaction of #184, the degraded save included, and the revoked-key and unreadable-DKIM-key paths), by setting `content = NULL`; the metadata stays, and responses report `available: false`. A temporary failure keeps them for the retry. The trash purge and every hard delete drop them through the storage interface before the FK cascade removes the rows. Tombstones keep `filename`, `contentType` and `size` only; the idempotency snapshot keeps the response's attachment metadata, never the bytes, and a replay returns that stored metadata.

**Logs** carry attachment counts, sizes, indexes and positions, never a filename (it may carry personal data) or any content.

## Scheduled emails (#539)

A send with `scheduledAt` (REST `/send` and `/batch` items, and **Send later** in the dashboard) is an ordinary `queued` row whose `next_attempt_at` is the scheduled time. The queue claims it like any other once it is due, so a restart or a crash loses nothing and several replicas never send it twice.

**Waiting** means `scheduled_at` is set, the status is `queued`, `attempts` is 0 and the row is not in trash. A claim raises `attempts`, so from then on the email can no longer be changed.

- **Accepted** (`prepareEmail`, `insertEmail`): `parseScheduledAt` requires an offset, a future time and at most 30 days (`InvalidScheduledAtError`, `422 VALIDATION_ERROR` at `/scheduledAt`). `assertScheduleCapacity` counts the key's waiting emails in the insert's transaction, holding a lock on the key's row so parallel sends cannot exceed `SCHEDULED_EMAILS_MAX_PER_API_KEY` (`ScheduledLimitReachedError`, `422 SCHEDULED_LIMIT_REACHED`). `email.queued` fires now, with `scheduledAt`.
- **Changed** (`rescheduleEmail`, `sendScheduledNow`, `cancelScheduledEmail`): each is one conditional `UPDATE` on a waiting row. If a worker claims the row first, nothing is updated and the route answers `409 EMAIL_NOT_SCHEDULED`; if the change comes first, the claim sees it. The first two are refused while the workspace is suspended (`403 WORKSPACE_SUSPENDED`, #558).
- **Cancelled** (`cancelWaiting`): the final status `cancelled`, attachment bytes dropped and `email.cancelled` enqueued in one transaction. Moving a waiting email to trash (single, bulk, API or dashboard) cancels it the same way, so a restored one is never sent.
- **Due** (`checkScheduledEmail`, before the first attempt only): up to 30 days have passed, so the key's allowed senders, the suppression list and the sender domain are checked again; the queue already checks that the key is active. A refusal is `failed` with the reason in `last_error` and `email.failed`. The one exception is a DKIM record that is not verified with `REQUIRE_VERIFIED_DOMAIN=true`: a DNS error can cause it, so the email goes back on the retry backoff.
- **Retry window:** `MAIL_RETRY_MAX_AGE_HOURS` counts from the scheduled time, not from when the email was created.

Tracking, tags, the template's output and the attachments are fixed when the email is accepted. DKIM keys are read when it is sent, so a key rotation in between is fine.

## Domain Linking

When an email is created, the sender's domain (from `from` address) is looked up in the `domains` table (`checkSenderDomain` in `sender-domain.service.ts`, #245), **among the sending key's workspace only** (#520): another workspace's domain is treated exactly like an unregistered one, so a key never gets mail signed with another workspace's DKIM key and the answer does not reveal that the domain exists elsewhere. Every send path (REST, batch, templates, SMTP submission, the dashboard) goes through it.

- If found, `domain_id` is set and DKIM signing uses the domain's private key
- In **production** mode (`BUNMAIL_ENV=production`), the domain must be registered or the send is rejected with `422 SENDER_DOMAIN_NOT_REGISTERED` (SMTP `550`)
- In **development** mode, unregistered domains are allowed (`domain_id` stays null) with the warning `domain_unregistered`

**Warnings.** For a registered domain, each stored verification flag that is false adds a warning: `dkim_unverified`, `spf_unverified`, `dmarc_unverified` (in that order; `[]` when all are verified). The flags are a snapshot from the last **Verify** run (see #250). `POST /api/v1/emails/send` returns them as a top-level `warnings` array next to `data`, the dashboard send flash names them in plain words, and every send with warnings logs `Email queued from a sender domain with unverified DNS records` at `warn` (`id`, `apiKeyId`, `source`, `domain`, `warnings`): the only trace for SMTP submission, which has no channel for them. The email is queued either way. The same `warnings` array can also carry `tracking_disabled` (#187, see [Open and click tracking](#open-and-click-tracking-187)), which that line leaves out.

**`REQUIRE_VERIFIED_DOMAIN=true`** (default `false`) makes DKIM a requirement:

- A registered domain whose stored `dkim_verified` is false is re-verified inline with `verifyDomain` (which stores the new SPF/DKIM/DMARC flags). If DKIM now passes, the send goes ahead with warnings from the fresh flags.
- If it still fails, or the check throws, the send is rejected with `422 SENDER_DOMAIN_UNVERIFIED` (SMTP `550`), and the failure is remembered in process for 5 minutes per domain (`UNVERIFIED_RECHECK_MS`): sends in that window are refused without another DNS lookup, and concurrent sends share one lookup. The stored flag is read first, so running **Verify** after fixing the record takes effect at once. Each replica keeps its own memory.
- An unregistered domain is rejected in every environment.
- SPF and DMARC never block: they only warn.

**Other typed rejections** (`errors.ts`, mapped by the global `onError` from each class's `status` and `code`, SMTP `550`): `404 TEMPLATE_NOT_FOUND` when `templateId` is not a template of the calling key, `422 SUBJECT_REQUIRED` when neither the request nor the template gives a subject, `422 BODY_REQUIRED` when neither gives an `html` or `text` body (#250), `422 INVALID_CUSTOM_HEADER` when a custom header breaks a rule (see [Custom Headers](#custom-headers)); for attachments (#181), `422 TOO_MANY_ATTACHMENTS`, `422 ATTACHMENTS_TOO_LARGE` (SMTP `552`), `422 ATTACHMENT_TYPE_NOT_ALLOWED` (with the attachment's `index`) and `422 VALIDATION_ERROR` at `/attachments/<i>/<field>` (see [Attachments](#attachments-181)). Messages never echo submitted content other than the sender domain name or a valid custom header name.

**Send limits of a workspace (#559).** `insertPreparedEmail` ends with `countSend`, which adds the email's recipients to `workspace_usage` and throws `SendLimitReachedError` when the workspace goes over its daily or monthly limit: `429 DAILY_SEND_LIMIT_REACHED` / `MONTHLY_SEND_LIMIT_REACHED` with `Retry-After`, SMTP `452`. The transaction rolls back, so nothing is stored or counted. See [workspaces.md](workspaces.md#limits-559).

## Custom Headers

`POST /api/v1/emails/send` takes an optional `headers` object, name to value (#177): application headers such as `X-Correlation-Id` or `X-Entity-Ref-ID`, and the threading headers `In-Reply-To` and `References`. They are a header-injection surface, so one set of rules (`services/custom-headers.ts`) is applied by `createEmail` (every ingress), and again by the mailer before sending:

| Rule | Limit |
|---|---|
| Name | RFC 5322 field name: printable ASCII except `:` (`\x21` to `\x39` and `\x3b` to `\x7e`), 1 to 64 characters |
| Value | No CR, LF, NUL or other control character (C0 except HTAB, DEL, C1, U+2028, U+2029); at most 998 characters |
| Count | At most 20 headers |
| Total size | At most 8 KB (8192 bytes, UTF-8) of names plus values |
| Duplicates | Names compare case-insensitively; a second spelling of the same name is refused |
| Reserved (any case) | `From`, `Sender`, `To`, `Cc`, `Bcc`, `Reply-To`, `Subject`, `Date`, `Message-ID`, `Return-Path`, `Received`, `DKIM-Signature`, `Authentication-Results`, `Received-SPF`, `MIME-Version`, `List-Unsubscribe`, `List-Unsubscribe-Post`, `List-Id`, `Feedback-ID`, `Precedence`, `Auto-Submitted`, `Errors-To`, `Disposition-Notification-To`, `Return-Receipt-To` (#422), and any name starting with `Content-`, `ARC-`, `X-BunMail-` or `Resent-` (#422) |

- **Refusal:** name/value syntax and the count are checked by the DTO first (`422 VALIDATION_ERROR`); reserved names, duplicates and the total size by `createEmail` (`422 INVALID_CUSTOM_HEADER`, SMTP `550`). Nothing is queued. The message names the header when its name is valid, never the value.
- **Storage:** `emails.headers` (jsonb object, the caller's spelling of each name). Returned as `headers` on email responses (`null` when none). Retries resend the same set.
- **Sending:** the queue passes the stored set to `sendMail`, which re-applies the rules (dropping, with a `warn` naming the header, anything a row written another way might hold) and hands the rest to Nodemailer's `headers` option before BunMail's own `List-Unsubscribe` pair, so a custom header can never replace `Message-ID`, `From`, `List-Unsubscribe` or any other header BunMail sets. Nodemailer may normalize the case of a name (`X-Correlation-Id` is written `X-Correlation-ID`) and MIME-encodes non-ASCII values.
- **DKIM:** `In-Reply-To` and `References` are in the signed header list (`DKIM_SIGNED_HEADERS`) and over-signed (see [DKIM signing](#dkim-signing-345)); `X-*` headers are not signed.
- **SMTP submission** relays `In-Reply-To`, `References` and `X-*` from the submitted message through the same rules, dropping (not refusing) any that fail: see [smtp-submission.md](smtp-submission.md).
- **Logs** carry header names, counts and the rule broken, never values.

## Idempotency Keys

`POST /api/v1/emails/send` takes an optional `Idempotency-Key` header (#188): a retry with the same key and body within `IDEMPOTENCY_KEY_TTL_HOURS` (default 24, 1 to 168) creates nothing and answers with the first response plus `Idempotent-Replayed: true`; the same key with another body is `422 IDEMPOTENCY_KEY_REUSED`. Client-facing rules are in [api.md](api.md#post-apiv1emailssend).

**Why a table and not a column on `emails`:** the issue proposed an `idempotency_key` column with a unique index on `(api_key_id, idempotency_key)`. That index cannot express the TTL (an expired key must become reusable while its email stays), and a key would follow its email through trash and purge. A separate table keeps the key's lifetime independent of the email's, and stores the response snapshot a replay needs after the email is gone.

**Flow** (`createEmailIdempotent` in `email-create.service.ts`, storage in `idempotency.service.ts`):

1. Hash the validated body: SHA-256 of its canonical JSON (object keys sorted at every depth), so the same JSON with members in another order matches.
2. A live row for `(api_key_id, key)` (`expires_at > now()`) answers at once: replay when the hash matches, `IdempotencyKeyReusedError` when not. This runs before the send is checked, so a replay returns the original result even if, for example, the recipient was suppressed since.
3. Otherwise run every send check (`prepareEmail`: custom headers, display name, marketing one-click, suppression, key and allowed senders, template, subject, body, sender domain) outside any transaction. A refused send stores nothing, so the client can fix the cause and retry with the same key.
4. In one transaction: claim the key first (`INSERT ... ON CONFLICT (api_key_id, key) DO UPDATE ... WHERE expires_at <= now() RETURNING id`, which inserts it or takes over an expired row), insert the email, then fill `email_id`, `response_status` and `response_body` (the response without message content) on the claimed row. A committed row is therefore always complete: there is no in-progress state.
5. If the claim returns nothing, a live row exists and is committed (the unique index made this transaction wait until the other one committed; had it rolled back, the claim would have succeeded). Read it and replay or refuse as in step 2.

Concurrent requests with the same key create exactly one email: one claims, the others wait on the unique index (or on the expired row's lock) and replay once it commits. Inside the transaction every query runs on the transaction's connection, so waiting requests holding pool connections cannot starve the one they wait for.

**What is not idempotent:** SMTP submission (no natural header; REST only), and the per-key rate limit (a replay is a request and counts). `reserveAccepted` (#190) only applies to SMTP submission, so replays reserve no quota.

**Retention:** the purge worker deletes expired rows in batches (`purgeExpiredIdempotencyKeys`, 5000 rows per batch, every 6 hours with the trash purge). Correctness never depends on it: an expired row is treated as absent and taken over in place.

**No message content in the snapshot:** `response_body` is the first response with `subject`, `html`, `text` and `headers` removed from `data` (`withoutContent`); ids, addresses, status, timestamps and warnings stay, and so do `fromName` and `category` (#250: a sender label and a send kind, not message content), so the storage overhead is small. A replay fills the four fields back (`findReplayContent`: one read by the email's primary key, scoped to the same API key, `deleted_at IS NULL`), or sets them `null` once the email is trashed or purged. The replay keeps the response shape either way, and deleting an email removes its content everywhere.

## Feedback-ID and Auto-Submitted (#250)

- **`Feedback-ID`** on every queued email: `<source>:<key>:<sender domain>:bunmail`, where `source` is `api` or `smtp` and `key` is 12 hex characters of a hash (`Bun.hash`) of the sending API key id (stable per tenant, no internal identifier exposed). Gmail's feedback loop aggregates complaints by it; it is deliberately low-cardinality (no per-message id). It is DKIM-signed. BunMail's own mail uses `system:system:<domain>:bunmail`.
- **`Auto-Submitted: auto-generated`** and **`X-Auto-Response-Suppress: All`** on BunMail's own automatic mail (inbound notifications, invitations, new-device sign-in alerts), so out-of-office and other auto-responders do not reply to it.
- Both are built by BunMail from typed values, never from caller text; callers cannot set either header (reserved, #177).

## List-Unsubscribe

Every outbound message carries an RFC 2369 `List-Unsubscribe` header, except `transactional` mail and BunMail's own mail (see [Category](#category-250)), built per email by `listUnsubscribeOptions` (`services/list-unsubscribe.ts`) on every send attempt.

**Per-recipient one-click (#249).** When the email has exactly one recipient (one `to` address, **no cc and no bcc**) and `APP_BASE_URL` is an `https://` URL, the header names that recipient with a token (see [suppressions.md](suppressions.md#one-click-unsubscribe)):

| Inbound SMTP (`SMTP_ENABLED`) | Domain `unsubscribe_email` | Header(s) emitted |
|---|---|---|
| on | any | `List-Unsubscribe: <mailto:unsub+{token}@{from-domain}>, <{APP_BASE_URL}/u/{token}>`<br>`List-Unsubscribe-Post: List-Unsubscribe=One-Click` |
| off | set | `List-Unsubscribe: <mailto:{unsubscribe_email}>, <{APP_BASE_URL}/u/{token}>`<br>`List-Unsubscribe-Post: List-Unsubscribe=One-Click` |
| off | `NULL` | `List-Unsubscribe: <{APP_BASE_URL}/u/{token}>`<br>`List-Unsubscribe-Post: List-Unsubscribe=One-Click` |

- The per-recipient URL **takes precedence over the domain's `unsubscribe_url`**: RFC 8058's POST body is only `List-Unsubscribe=One-Click`, so a static URL cannot tell who clicked. A POST to `/u/{token}` (or a message to `unsub+{token}@...`) becomes a permanent `unsubscribe` suppression for the sending key and fires `email.unsubscribed`.
- **Why not with cc or bcc?** Every recipient of a message gets the same header, so a token there would let a cc or bcc recipient unsubscribe the `to` address. Such messages keep the static header below.
- The token is deterministic, so retries carry the same header.
- The `unsub+` mailto only works when the sending domain's MX points at this BunMail's inbound receiver; with `SMTP_ENABLED=true` and the MX elsewhere, that mailbox goes to your other mail host instead. Set `unsubscribe_email` and leave `SMTP_ENABLED` off in that case.

**Static (every other case: cc or bcc, more than one `to`, no `https://` `APP_BASE_URL`):**

| Domain config (in `domains` table) | Header(s) emitted |
|---|---|
| `unsubscribe_email = NULL`, `unsubscribe_url = NULL` | `List-Unsubscribe: <mailto:unsubscribe@{from-domain}>` |
| `unsubscribe_email = "optout@x.com"` | `List-Unsubscribe: <mailto:optout@x.com>` |
| `unsubscribe_url = "https://x.com/u/abc"` | `List-Unsubscribe: <mailto:unsubscribe@{from-domain}>, <https://x.com/u/abc>`<br>`List-Unsubscribe-Post: List-Unsubscribe=One-Click` |
| Both set | Both forms in the same `List-Unsubscribe`, plus the `One-Click` POST header |

**Why always-on?** Gmail and Yahoo's Feb-2024 sender requirements treat the presence of `List-Unsubscribe` as a positive ranking signal, including on transactional mail. The mailto-only form is sufficient for transactional senders. Bulk / promotional senders (Gmail's "high volume" threshold, more than 5k a day to Gmail) need RFC 8058 one-click that is **honored within 2 days**: send each such message to one recipient and set an `https://` `APP_BASE_URL`, so it carries the per-recipient link. A static `unsubscribe_url` only meets that requirement if your own handler can identify the recipient from the URL itself.

**Signed:** both `List-Unsubscribe` and `List-Unsubscribe-Post` are covered by the DKIM signature (`DKIM_SIGNED_HEADERS` in `dkim-signer.service.ts`), and over-signed, so neither can be added to a message that went out without it (#345). RFC 8058 requires the pair signed for one-click unsubscribe (#241).

**Why per-domain config?** The default `unsubscribe@<domain>` mailbox often doesn't exist; emitting unroutable addresses is worse than a working override. Set `unsubscribeEmail` to a real mailbox you read, and `unsubscribeUrl` to a handler that processes the POST body (Gmail sends `List-Unsubscribe=One-Click` form-encoded).

## DKIM signing (#345)

Every message whose sender domain has a usable key is signed by BunMail's own signer (`dkim-signer.service.ts`), not by Nodemailer's: Nodemailer lists each header field in `h=` once and only when present, so it cannot over-sign.

- **Tags:** `v=1`, `a=rsa-sha256` (or `ed25519-sha256` for an ed25519 key, RFC 8463; domains get RSA-2048 keys today), `c=relaxed/relaxed`, `d=` (the domain as an A-label, without a final dot: a domain stored before #406 can carry one, such as `example.com.`), `q=dns/txt`, `s=`, `bh=`, `h=`, `b=`, in the order Nodemailer used. No `t=`, `x=`, `i=` or `l=`, as before. The field is folded under 77 characters a line; `h=` breaks after a `:`.
- **`h=`:** each field of `DKIM_SIGNED_HEADERS` (Nodemailer's former default list plus `List-Unsubscribe-Post`, `Feedback-ID`, `Content-Disposition` and `Auto-Submitted`) once per instance present, signed bottom up (RFC 6376 section 5.4.2), and, for the over-signed set, **once more**: that extra entry selects no field, so the signature also covers the absence of any further instance (RFC 6376 section 8.15). A field of the set added after signing, above or below the original, breaks the signature.
- **Over-signed set (`DKIM_OVERSIGNED_HEADERS`), present or not:** `From`, `Sender`, `Reply-To`, `To`, `Cc`, `Subject`, `Date`, `Message-ID`, `In-Reply-To`, `References`, `MIME-Version`, `Content-Type`, `Content-Transfer-Encoding`, `Content-Disposition`, `List-Unsubscribe`, `List-Unsubscribe-Post`, `Auto-Submitted`, `Feedback-ID`: what a reader sees, what threads the message, what decides how its body is decoded or shown (an added `Content-Disposition` can turn a single-part body into an attachment), the unsubscribe pair, what marks the message automatic, and what a provider's feedback loop charges complaints to. A second `From:` added in transit (shown instead of the real one by some clients) was the known trick; under Nodemailer's signer it still verified. Not over-signed: the `Resent-*` fields a legitimate resend adds, the other `List-*` fields a mailing list adds, and `Content-ID` / `Content-Description`.
- **Canonicalization:** the inbound verifier's own code (`dkim-verifier-canonical.service.ts` and `dkim-verifier-parse.service.ts`, #373), imported across modules rather than moved to `src/utils/` (two modules use it, below the three-module rule for a shared helper), so the signer and the verifier cannot drift apart. The unit tests also check every signed message with a verifier written apart from both (`test/dkim-independent.ts`).
- **How the bytes reach the MX:** `sendMail` calls `signMessage` once per call, before any DNS lookup or connection: it composes the message with Nodemailer's `MailComposer`, from the options `buildMailOptions` builds (so headers, body, attachments, custom headers, `List-Unsubscribe` and `Feedback-ID` are what Nodemailer would send), and signs it. `buildTransactionMails` then gives every transaction of every MX session the signed bytes as `raw` with its own envelope (per-recipient return paths included, #236). Nodemailer sends `raw` as it is: no header added, nothing re-encoded or re-signed. Every recipient gets the same signed message.
- **No DKIM key:** unsigned, as before. A key that does not decrypt: held in production (#244).
- **A key that cannot sign is never sent unsigned.** A key that decrypts but cannot be used (does not parse, another type than RSA or ed25519), or an invalid domain or selector: `signMessage` logs `DKIM signing failed: not sent unsigned` at `error` (domain, selector, the error's name and code, never the key) and throws `DkimSigningFailedError`, so `sendMail` rejects before any DNS lookup or transport is created. `buildTransactionMails` also refuses unsigned options for a message that has a key.
- **A message that cannot be composed is not a DKIM problem.** BunMail composes before signing, so with a key the composer's error surfaces there: it is logged as `Message could not be composed` (`error`, error name and code) and each transaction fails with it, as Nodemailer reports it for the same message without a key (no SMTP reply, so `retry`, until `MAIL_RETRY_MAX_AGE_HOURS`). No MX is contacted for it, and it is never held as a key problem.
  - **Queued sends** are held exactly like a key that does not decrypt (#244), in every environment (`holdForDkimKey` in `queue-send.service.ts`): back to `queued` on the retry backoff with `last_error` `DKIM key for <domain> cannot be used to sign: not sent unsigned` and `Email held: DKIM signing failed` at `error`; once too old to retry, `failed` with `email.failed` (`Email failed: DKIM signing failed for the whole retry window`). The delivery state is untouched: no failure is counted against a recipient and nothing is suppressed. Fixing the key within the retry window delivers the email.
  - **Mail sent outside the queue** gets it as any other thrown send: invitations, new-device and two-factor alerts (`sendSystemMail`) return `send_failed` (`errorName: "DkimSigningFailedError"`, for an invitation the link is then shown once to the inviter), and an inbound notification logs `Inbound notification failed to send` at `warn`.
- **Logs:** `Message DKIM-signed` at `debug` (message id, domain, selector, size).

## Service Methods

### email.service.ts

The module's service surface; the code sits in the `email-*.service.ts` files beside it, one per concern (#380, see the module layout above).

All read methods exclude trashed rows (`deleted_at IS NULL`) by default. Trash-specific methods explicitly target trashed rows.

**Reads (live)**

#### `createEmail(input, apiKeyId, source?): Promise<CreatedEmail>`
Normalizes `to` (a string or an array, #178) and applies the recipient caps (`TooManyRecipientsError`, see [Several recipients](#several-recipients-and-batch-sends-178)). Creates an email record with status `queued` and returns `{ email, warnings, attachments }` (the stored attachments' metadata, #181). Resolves templates if `templateId` is provided. Links the sender's domain for DKIM signing and reports its unverified DNS records (see [Domain Linking](#domain-linking)). Validates and stores custom `headers` (see [Custom Headers](#custom-headers)), `fromName` (`InvalidFromNameError`, see [From display name](#from-display-name-250)) `category` (`MarketingRequiresOneClickError` for a marketing send that cannot carry the one-click link, see [Category](#category-250)), `tags` (`InvalidTagError`, see [Tags](#tags-189)) and `attachments` (stored in the email's transaction, see [Attachments](#attachments-181)). Throws an `EmailSendRejectedError` subclass for input it refuses.

#### `attachmentsFor(emailIds): Promise<Map<emailId, AttachmentMeta[]>>` / `findAttachmentForDownload(emailId, position, workspaceId)`
Attachment metadata of a page of emails in one query, never the bytes (#181); and one attachment with its bytes (`null` once dropped) for the dashboard download.

#### `createEmailIdempotent(input, apiKeyId, idempotencyKey, buildResponse): Promise<IdempotentSendResult>`
`createEmail` under an `Idempotency-Key` (#188, REST only). `buildResponse` turns the created email into the route's response (`{ status, body }`); it is stored with the key, without message content, in the same transaction. Returns `{ status, body, replayed }`; throws `IdempotencyKeyReusedError` for the same key with another body. See [Idempotency Keys](#idempotency-keys).

#### `getEmailById(id, apiKeyId): Promise<Email | undefined>`
Retrieves a non-trashed email scoped to the requesting API key.

#### `getWorkspaceEmail(id, workspaceId): Promise<Email | undefined>`
Dashboard variant: no API-key scope. Excludes trashed.

#### `listEmails(apiKeyId, filters): Promise<{ data, total }>` / `listWorkspaceEmails(workspaceId, filters)`
Paginated listing with optional status, source and tag filters (`filters.tags`, ANDed, #189); `listWorkspaceEmails` also takes the dashboard's `apiKeyId`. Trashed rows excluded.

#### `checkTagFilters(raws, apiKeyId): TagFilter[]`
Parses the raw `tag` query values of a list request (#189) with `parseTagFilters`; logs the refusal (key and rule) and throws `InvalidTagError` (path `/tag`) for a bad one.

**Trash (scoped)**

#### `trashEmail(id, apiKeyId)` / `trashEmails(ids[], apiKeyId)`
Soft-delete (sets `deleted_at = NOW()`). Single or bulk. Idempotent. Returns the row or count.

#### `listTrashedEmails(apiKeyId, filters)`
Lists trashed rows for the API key, newest-trashed first.

#### `restoreEmail(id, apiKeyId)`
Clears `deleted_at`. Returns 404 if the row isn't currently trashed.

#### `permanentDeleteEmail(id, apiKeyId)`
Hard delete. Only operates on already-trashed rows.

#### `emptyEmailsTrash(apiKeyId)`
Permanently deletes every trashed email for the key. Returns count.

**Trash (per workspace: dashboard only, #527)**

`trashWorkspaceEmail`, `trashWorkspaceEmails`, `listWorkspaceTrashedEmails`, `getWorkspaceTrashedEmail`, `restoreWorkspaceEmail`, `permanentDeleteWorkspaceEmail`, `emptyWorkspaceEmailsTrash`: same semantics, no API-key filter.

### idempotency.service.ts

#### `hashSendRequest(input): string` / `canonicalJson(value): string`
SHA-256 hex of the canonical JSON of a send body (object keys sorted, `undefined` dropped).

#### `findIdempotencyRecord(executor, apiKeyId, key, { liveOnly })`
The stored row, or undefined; with `liveOnly` an expired row counts as absent.

#### `claimIdempotencyKey(tx, claim): Promise<string | null>` / `completeIdempotencyKey(tx, id, outcome)`
Claim inserts the row or takes over an expired one (null when a live row exists); complete stores the email id and the response.

#### `withoutContent(body)` / `withContent(body, content)` / `findReplayContent(executor, emailId, apiKeyId)`
Strip `subject`, `html`, `text` and `headers` from a response's `data` before it is stored; fill them back on a replay from the live email (scoped to the API key, not trashed), or with `null` when it is gone.

#### `purgeExpiredIdempotencyKeys(batchSize?): Promise<number>`
Deletes expired rows in batches; run by the purge worker (`runIdempotencyKeySweep`).

### sender-domain.service.ts

#### `checkSenderDomain(name, ids, deps?): Promise<{ domainId, warnings, tracking }>`
The sender-domain gate used by `createEmail`: the domain of that name in the sending key's workspace (`keyWorkspace(apiKeyId)`, a subquery in the same statement, #520), registration, the `REQUIRE_VERIFIED_DOMAIN` inline re-verification with its negative cache, and the warnings. `tracking` is the domain's open and click opt-in (#187), null when unregistered. `deps` (verifier, clock, cache) is injectable for tests.

### tracking-decision.ts

#### `decideTracking(request, context): { opens, clicks, refusedBy }`
The open and click tracking decision (#187), pure: `context` holds `TRACKING_ENABLED`, the source, the category, the domain's opt-in and the `oneClickBlocker` result. `refusedBy` names the first closed gate when the send asked for `true` and did not get it (the `tracking_disabled` warning). See [Open and click tracking](#open-and-click-tracking-187).

### email-events.service.ts

#### `listEmailEvents(emailId, apiKeyId | null, { page, limit }): Promise<{ data, total } | null>`
The events of one email, oldest first, behind `GET /api/v1/emails/:id/events` and the dashboard timeline (#187). `null` when the email is not the key's or is trashed; with a `null` key (the dashboard) any email, trashed included.

#### `purgeOldEmailEvents(retentionDays, batchSize?): Promise<number>`
Deletes open and click events older than `retentionDays` (#187), on the database clock, in batches of 5000 (at most 100 per pass). Called by the purge cycle (`runEmailEventsRetention`).

### mailer.service.ts

The mailer's public surface: `sendMail` is defined here, the rest is re-exported from the `mailer-*.service.ts` files beside it, one per concern (#380, see the module layout above). `buildMailOptions` is in `mailer-message.service.ts`.

#### `sendMail(options): Promise<{ messageId, deliveryState }>`
Sends an email via direct SMTP. When `dkim` options are provided, signs the message with the domain's private key, with BunMail's own signer (see [DKIM signing](#dkim-signing-345)). `headers` (the row's custom headers, #177) are re-checked and added to every MX group's message. `returnPath: { emailId }` (set by the queue when `SMTP_ENABLED=true` and the sender domain's MX points here, #236) sends each recipient in its own transaction with its signed return path as envelope sender.

`fromName` sets the `From:` display name and `category: "transactional"` leaves out `List-Unsubscribe` (#250). `attachments` (#181), loaded by the queue, go on every transaction and retry (see [Attachments](#attachments-181)). The body is composed once per call, see [Body composition](#body-composition-250); `tracking` (#187), built by the queue, adds the rewritten links and the open pixel.

Each transaction's outcome records `tls` and `updatedAt` on its delivery-state entry (#250, see [TLS record](#tls-record-250)). The SMTP session to each MX runs in `runMxSession` (`mx-transport.ts`), see [One session per MX](#one-session-per-mx-250).

#### `buildMailOptions(args): Mail.Options`
Pure: builds one transaction's Nodemailer options (headers, envelope, custom headers, attachments with their derived types and inline `cid`, `List-Unsubscribe` unless `carriesListUnsubscribe` says no; never file or URL access). Never DKIM: `buildTransactionMails` signs. The body is used as given (`sendMail` composes it first). `envelopeFrom` sets `MAIL FROM` (the signed return path, #236); it defaults to `from`. Tests render it with a stream transport.

#### `signMessage(message): Promise<SignedMessage>`
Composes and DKIM-signs a message once (#345): `{ kind: "signed", raw }`, `{ kind: "unsigned" }` without `dkim`, or `{ kind: "uncomposable", error }` when the message cannot be built (logged on its own, failed per transaction by `mailer-delivery.service.ts`). Throws `DkimSigningFailedError` (`domain`, a fixed message safe to log) when the key cannot sign, after logging the error; the caller must not send (see [DKIM signing](#dkim-signing-345)).

#### `buildTransactionMails(message, signed, transactions): Array<transaction & { mail }>`
Each transaction of one message with its Nodemailer options. With `signed` (from `signMessage`): the signed bytes as `raw` with the transaction's own `envelope`, sent unchanged by Nodemailer. With `null`: `buildMailOptions` per transaction, as before, only for a message without `dkim`; with one it throws `DkimSigningFailedError`. Pure; called per MX session plan by `mailer-delivery.service.ts`.

### dkim-signer.service.ts

#### `dkimSignMessage(message, dkim): Buffer`
Signs a composed message and returns the exact bytes to send: the `DKIM-Signature` field on top, every bare CR or LF made CRLF (what Nodemailer's SMTP data stream would do while sending, so the signed bytes are the sent bytes). Throws `DkimSignError` (fixed text, safe to log) for an invalid domain or selector or a key type other than RSA or ed25519, and `node:crypto`'s error for a key that does not parse; no error carries the key.

#### `signedHeaderNames(fields): string[]`
The `h=` list: each name of `DKIM_SIGNED_HEADERS` once per instance present, plus once more for a name in `DKIM_OVERSIGNED_HEADERS`, present or not.

### custom-headers.ts

#### `validateCustomHeaders(headers): CustomHeaders`
Strict check for the send API: returns the headers or throws `InvalidCustomHeaderError` for the first that breaks a rule.

#### `filterCustomHeaders(entries): { headers, dropped }`
Applies the same rules but keeps what passes and reports the rest (`{ name, problem }`, `name` null for an invalid name). Used by SMTP submission and the mailer.

#### `isReservedHeaderName(name): boolean`
Reserved name or prefix, case-insensitive.

### list-unsubscribe.ts

#### `listUnsubscribeOptions(email, domain, settings?): UnsubscribeOptions | undefined`
The `List-Unsubscribe` inputs for one email (see [List-Unsubscribe](#list-unsubscribe)): the per-recipient one-click URL (and `unsub+` mailto when inbound SMTP runs) for a single-recipient email when `APP_BASE_URL` is `https://`, else the domain's static settings. Pure apart from reading `config` when no settings are passed.

#### `oneClickBaseUrl(appBaseUrl): string | null`
`APP_BASE_URL` without a trailing slash when it is an `https://` URL with no query or fragment, else `null`.

#### `oneClickBlocker(email, appBaseUrl?): "recipients" | "app_base_url" | null`
What keeps an email from carrying the per-recipient one-click link (#250): more than one recipient, or an `APP_BASE_URL` that cannot carry it. `null` when nothing does. Used to refuse a `marketing` send.

### from-name.ts

#### `checkFromName(raw): { ok: true, name } | { ok: false, problem }`
Applies the display-name rules (#250) and returns the trimmed name, or `empty`, `too_long` or `forbidden_character`. `describeFromNameProblem(problem)` gives the caller-facing message, which names the field only.

### tags.ts

#### `checkTags(entries): { ok: true, tags } | { ok: false, problem, key }`
Applies the tag rules (#189) to `[key, value]` entries (so a repeated SMTP header is seen as a duplicate) and returns the tags with trimmed values, built with `Object.fromEntries`. `problem` is `too_many`, `invalid_key`, `duplicate_key`, `empty_value`, `value_too_long` or `forbidden_character`; `key` is `null` when the key itself is invalid.

#### `parseTagFilters(raws): { ok: true, filters } | { ok: false, problem, key }`
Parses `key:value` filters, split on the first `:` (`malformed` without one), each through the same rules, at most 10.

#### `describeTagProblem(refusal, subject)`
The caller-facing message: names a valid key, never the value.

### batch-send.service.ts

#### `sendBatch(items, apiKeyId, buildResponse): Promise<BatchItemResult[]>`
The batch endpoint (#178): validates, creates or replays each item in order and returns one result per item, never throwing for an item. `buildResponse(created, toAsArray)` is the route's `/send` response. See [Several recipients and batch sends](#several-recipients-and-batch-sends-178).

### recipient-limits.ts

#### `normalizeToList(to)` / `joinToList(list)` / `splitToList(stored)` / `recipientCapProblem(toList, cc, bcc)`
The `to` list (#178): normalized from a string or an array, its stored form and back, and the cap it breaks (`"to"`, `"total"` or `null`). Pure.

### message-body.ts

#### `composeMessageBody(html, text, tracking?): { html, text, wrapped, textDerived, tracked? }`
The body a message is sent with (#250): HTML wrapped when it is a fragment (`wrapHtmlDocument`), text derived when there is none (from the original HTML), then, with `tracking` (#187), links rewritten and the pixel inserted; `tracked` says how many links and whether the pixel was added. Pure.

### html-to-text.ts

#### `htmlToText(html): string`
The bounded, linear converter behind the text alternative (#250); see [Body composition](#body-composition-250). Pure.

### queue.service.ts

The queue's public surface; the code sits in the `queue-*.service.ts` files beside it, one per concern (#380, see the module layout above). `processEmail` is in `queue-worker.service.ts`.

#### `start(): void`
Starts the queue processor: polls every `QUEUE_POLL_INTERVAL_MS` (default 2 s, +/-10% jitter). Each poll is scheduled after the previous one has claimed its rows, so polls never overlap; the sends run in the background (#176). There is no boot-time recovery step: rows a dead worker left in `sending` are reclaimed by the normal claim once their lease expires (#180).

#### `runQueueCycle(deps?, limits?): Promise<void>`
One poll cycle, waiting for its sends: claims up to `min(batchSize, free slots)` due rows and sends them. The mailer and the limits (`{ batchSize, maxConcurrentSends }`, default from config) are injectable for tests.

#### `stop(): void`
Stops the queue processor gracefully.

#### `processEmail(email, deps): Promise<void>`
1. Arrives already `sending`, with `attempts` incremented and a 15-minute lease (the claim does both); the lease is renewed every minute while sending
2. Looks up DKIM keys for the sender's domain
3. Sends via SMTP with DKIM signing (if keys available)
4. On success: marks `sent`, enqueues `email.sent`
5. On a temporary failure: requeues with `next_attempt_at` from the backoff schedule; once the email is older than `MAIL_RETRY_MAX_AGE_HOURS`, marks `failed` and enqueues `email.failed`
   - An error before the send reaches an MX host (#474) is classified (`classifySendError` in `queue-decision.service.ts`). Only an **input error** (`UnsendableEmailError`: no valid recipients after parsing, an attachment no longer stored) marks `failed` at once with `email.failed` (`Email permanently failed (input error)`). A **database or connection error** (SQLSTATE class `08`, `40`, `53`, `57`, or `55P03`; a Bun SQL connection, timeout or cancel code; a socket error such as `ECONNRESET`) and **any other error** go back to `queued` on the same backoff as a temporary SMTP failure, the attempt counted, `last_error` set to the sanitized text and no webhook, logged at `warn` (`Email requeued: temporary error before sending`) or `error` for an unexpected one (`Email requeued: unexpected error before sending`). Once the email is older than `MAIL_RETRY_MAX_AGE_HOURS` it is `failed` with `email.failed` (`Email failed: error before sending for the whole retry window`). Nothing was sent, so the delivery state is untouched
6. Every outcome clears the lease, and is only written if this claim still holds the row (matched on `locked_by` and the claim's `attempts`)
7. The outcome is one transaction (#184): the inline hard-bounce suppressions with their `email.bounced`, the row's status, and `email.sent` / `email.failed`, enqueued as `webhook_deliveries` rows ([webhooks.md](webhooks.md#transactional-outbox-184)). The SMTP send happens before it. A failing transaction is retried twice (100 ms, 500 ms); still failing, the status and suppressions are saved without the events (`Webhook events not recorded for a sent email` at `error`), so a webhook problem never sends the mail twice. Only if that also fails (the database is unavailable) is `Email outcome not saved: transaction rolled back, retried after the lease` logged: the row stays `sending` until its lease expires and is then claimed and sent again. Row events are enqueued only when the claim still held the row

## Status Flow

```
queued ──→ sending ──→ sent ✓        → webhook: email.sent
  ↑           │  │         │
  │           │  │         ↓ (async DSN arrives later)
  │           │  │       bounced ✗  → webhook: email.bounced (source: rfc3464/fallback)
  │           │  │                     set by bounce handler (#24)
  │           │  │
  │           │  └───→ bounced ✗     → webhook: email.bounced (source: inline)
  │           │       (inline 5xx)     set by recordSendOutcome (#68)
  │           │                        on attempt 1: stops retrying
  │           │
  └───────────┴───→ queued (retry after backoff, soft 4xx or infra error)

queued ──→ sending ──→ failed ✗ (still failing when MAIL_RETRY_MAX_AGE_HOURS old)
                       → webhook: email.failed (never confirmed unreachable)

queued ──→ cancelled ✗ (a scheduled email cancelled or trashed while it waited, #539)
                       → webhook: email.cancelled
```

| Status | Meaning |
|---|---|
| `queued` | Waiting for the queue processor, or for its scheduled time when `scheduledAt` is set and `attempts` is 0 (#539) |
| `cancelled` | A scheduled email cancelled before it was sent (#539). Final; nothing was delivered |
| `sending` | Mid-SMTP-transaction |
| `sent` | SMTP transaction succeeded; recipient's MX accepted |
| `bounced` | The recipient is permanently unreachable. Set either when an inline 5xx came back during the SMTP transaction (#68) **or** when a DSN arrived later (#24). Auto-suppression fires in both cases. |
| `failed` | All retries exhausted on a transient (4xx) or infrastructure error, or the recipient domain cannot receive mail (it does not exist, publishes a null MX, or has neither MX nor address records, #250), or the receiver refused the sender (a 5.7.x or blocklist policy block, #246: `email.failed` with `blocked: true`, nobody suppressed). We never confirmed whether the recipient is reachable. |

See [docs/bounces.md](bounces.md) for both bounce paths.

## Multi-MX Delivery (#87)

Each `emails` row can address recipients across multiple domains (`to` + `cc` + `bcc`). On send, the mailer service:

1. Parses all three fields into a flat recipient list (kind preserved; `to` > `cc` > `bcc` precedence on dedup).
2. **Groups recipients by domain** (#250): one group, and one delivery-state entry, per recipient domain.
3. On every attempt, resolves the MX set of each pending domain, once per domain, in parallel (see [MX resolution and failover](#mx-resolution-and-failover-250)). Domains that resolve to the same hosts in the same order share a session, one transaction each.
4. Generates one canonical `Message-ID:` for the whole email so all recipients see the same identifier (bounce/complaint feedback loops join on this).
5. For each group, submits the **same DKIM-signed message** with `envelope.to` overridden to that group's recipients only, to the first MX host that takes it. The message is composed and signed once per call, before any DNS lookup, and handed to Nodemailer as `raw` bytes (#345, see [DKIM signing](#dkim-signing-345)).

The `To:` / `Cc:` headers on the rendered message always carry the **original full lists** so every recipient sees who else was addressed: every `to` address of an array send (#178) included. BCC addresses appear only in their group's envelope, never in the rendered headers.

### MX resolution and failover (#250)

Each attempt resolves each pending recipient domain again (`resolveMxRoute` in `mx-route.ts`); nothing is cached across attempts, so a temporary DNS failure is never carried over:

| DNS answer | Outcome |
|---|---|
| MX records | Hosts sorted by preference, hosts of equal preference in random order (RFC 5321 5.1). |
| Null MX (`MX 0 .`, RFC 7505, or any empty exchange) | `failed`, `<domain>: domain does not accept mail (null MX)`. |
| No MX records (`ENODATA` or an empty answer) | The **implicit MX**: the domain's own A/AAAA records, as one host of preference 0 (RFC 5321 5.1). With no address records either: `failed`, `<domain>: domain has no MX or address records`. |
| NXDOMAIN (`ENOTFOUND`), or a name that cannot exist, such as one with a label over 63 characters (`EBADNAME` since Bun 1.5, #583) | `failed`, `<domain>: domain does not exist`. The A/AAAA records are checked first here too, because Bun before 1.5 reports a name without MX records as `ENOTFOUND` (Bun 1.5 and Node say `ENODATA`): one that exists gets its implicit MX. |
| Any other resolver error (`ESERVFAIL`, `ETIMEOUT`, `ECONNREFUSED`, `EAI_AGAIN`, ...), or no answer within 15 s | `retry` on the normal backoff, resolved again on the next attempt. |

A DNS outcome carries no SMTP reply, so it never suppresses a recipient and never counts as a bounce.

With `DANE_ENABLED=true` (#345) the MX lookup goes to the trusted resolver instead, with the same outcomes (its NXDOMAIN is exact, so no A/AAAA check is needed), and a DNSSEC-signed MX set is delivered under DANE, see [DANE](#dane-345).

**Failover** (`deliverWithFailover`): the hosts are tried in order, and each host's addresses in order, at most **5 hosts** and **2 addresses per host** per attempt. Every address, an implicit MX's included, goes through the MX address check below (a host with any non-public address is skipped), and is reached over the preferred address family only when it has one (see [Address family](#address-family-250)). A transaction moves to the next address or host only after a **connection-level failure** (refused, timed out, reset, a STARTTLS stall, no greeting: no SMTP reply at all) or a **`421`** (greeting or reply). Any other reply from a server that answered (a 4xx or 5xx to `MAIL FROM`, `RCPT TO` or `DATA`) decides the attempt and is classified as below, so a `550` from the primary is never retried on a backup. All sessions of one attempt share the 20-minute session deadline (counted while sessions run, not while waiting for an MX lock). The MX lock is taken per session, keyed by the **provider bucket** of the host connected to (see [Throttle, provider buckets and rate budget](#throttle-provider-buckets-and-rate-budget-250)), and released before the next host is tried. Each skipped host or address is logged at `debug` with the reason; the entry's outcome is logged as before, with the host it ended on (`mxHost`). When no host could be used, the entry keeps the last failure and is retried.

### One transaction per recipient with signed return paths (#236)

With `SMTP_ENABLED=true` and the sender domain's MX pointing at this server (`MAIL_HOSTNAME` in its MX set; other domains keep the From address), the envelope sender (`MAIL FROM`) is not the From address but each recipient's signed return path, `b+<id>.<index>.<MAC>@<sender domain>`, so a DSN is bound to exactly one email and recipient (see [bounces.md](bounces.md#signed-return-paths-236)). The envelope sender belongs to a whole SMTP transaction, so step 5 changes: each recipient is its own transaction, with only that recipient in `RCPT TO` and its own return path in `MAIL FROM`, and a co-recipient never sees another recipient's return path. The transactions to one MX share one connection (a nodemailer pool of one connection, `maxRequeues: 0` so a dropped connection is reported, not silently resent) and hold the provider bucket's throttle slot once (each takes its own rate token, #250); the 20-minute session deadline covers all of them. The message itself (headers, DKIM signature, custom headers, `List-Unsubscribe`, `Feedback-ID`) is the same in each. A single-recipient email is one transaction, as before. With `SMTP_ENABLED=false` nothing changes: one transaction per recipient domain, envelope sender = From.

### One session per MX (#250)

Every address tried gets one SMTP session (`runMxSession` in `mx-transport.ts`), run under the throttle slot of its MX's provider bucket (#250):

- **One pooled connection** (`pool: true`, `maxConnections: 1`, `maxRequeues: 0`), also for a single transaction, so there is one code path. The transactions of the session (one per recipient with signed return paths, else one) go over it in turn, each after `RSET`.
- **BunMail opens the socket.** Nodemailer's `getSocket` hook connects to the checked MX address (60 s connect timeout) and BunMail keeps the socket.
- **One deadline** of 20 minutes for the whole session, and the 60 s STARTTLS stall limit of the TLS record. Either fails the attempt with an error that has no SMTP reply, so the entry is retried.
- **Always closed.** When the session ends (delivered, refused, timed out or stalled), its sockets are destroyed and the pool closed. Closing a Nodemailer transport or pool alone does not end a connection that is still busy, so a receiver that accepts and never answers, or stops mid-session (before or after STARTTLS), would otherwise leave the connection open after the attempt was given up. `test/integration/mx-session.integration.test.ts` checks, against a real receiver, that the server sees no open connection right after each kind of session.

### Throttle, provider buckets and rate budget (#250)

**Provider buckets.** The per-MX throttle (#91) and the rate budget are keyed by a provider bucket, derived from the MX host actually connected to (`providerBucket` in `provider-bucket.ts`), not by the MX host name. A large provider answers on many host names (every Microsoft 365 tenant has its own `*.mail.protection.outlook.com` host, Google spreads domains over `aspmx.l.google.com` and its `alt` hosts) but counts sessions and messages per sending IP across all of them, so keyed by host name BunMail opened one session per host at once and ran into `421 Too many concurrent SMTP connections` anyway.

| MX host | Bucket |
|---|---|
| `outlook.com`, or any host under it (`*.protection.outlook.com`) | `microsoft` |
| any host under `google.com` or `googlemail.com` | `google` |
| any host under `yahoodns.net` (Yahoo, AOL) | `yahoo` |
| any host under `icloud.com` (`mx01.mail.icloud.com`) | `apple` |
| an address literal | the address |
| anything else | its registrable domain, by the heuristic of the DMARC check (`organizationalDomain`): `mx1.example.co.uk` and `mx2.example.co.uk` share `example.co.uk` |

Suffixes match on whole labels: `evilgoogle.com` is its own bucket, and so is `google.com.evil.net` (`evil.net`). A provider bucket has no dot and a domain bucket always has one (a single-label host keeps a trailing dot), so no MX host can join a provider's bucket and slow its deliveries down. The bucket of each host is logged at `debug` (`MX throttle bucket`).

**Concurrency.** Each bucket allows `MAIL_MX_CONCURRENCY` sessions at once (default 1), across all its host names: per replica by default, across every replica with `REDIS_URL` (#185).

- **Within a replica** a FIFO semaphore per bucket (`src/utils/mx-throttle.ts`) admits at most `MAIL_MX_CONCURRENCY` sessions; the next waiter takes a slot as soon as one ends.
- **Across replicas** (`REDIS_URL` set), a session that got its local slot also takes a slot of the bucket's shared semaphore (`src/utils/shared-slots.ts`, Redis side in `redis-slots.ts`) before connecting. In Redis each bucket is three sorted sets under `bunmail:slots:mx:<bucket>`: the holders scored by their lease end, the line of waiters in order of arrival, and each waiter's place expiry. One Lua script drops lapsed holders and waiters, checks the count and grants or queues the holder atomically, timed by the Redis clock; every key expires with its latest entry.
- **Lease of 60 s, renewed every 20 s** while the session runs. A session may last up to its 20-minute deadline; a lease that long would block a bucket for every replica for 20 minutes after a crash, so a short lease is kept alive instead: a crashed replica's slot frees itself within a minute, and two failed renewals in a row are survived. A lease found lost (it lapsed) logs `MX slot lease lost` at `warn`; the session finishes (cutting it would do more harm), so the limit may be passed by one until it ends.
- **Waiting:** a session without a slot polls, 50 ms doubling to 500 ms with jitter. Waiters are served first come, first served across replicas (a replica with a backlog cannot keep the slot to itself); a waiter that stops asking loses its place after 5 s. The wait has no deadline, as the local one never had: every holder ahead is bounded by its session deadline, or by its lease if its replica died.
- **Holder ids** are the replica (host name and pid) plus a random UUID, new for each session, so a late renewal or release only ever touches its own slot. The release goes to the store that granted the slot; a slot granted by a store no longer installed is left to lapse.
- **Redis outage:** the shared semaphore falls back to the replica's memory (`Shared store unavailable`, namespace `slots:mx`, at `error` at most once a minute), which is the per-replica limit: N replicas may open N times the sessions until Redis is back. An acquire whose reply was lost gives its possible grant back at once.
- Set the same `MAIL_MX_CONCURRENCY` on every replica: each acquire checks the count against its own replica's value.

**Rate budget (`MAIL_MX_RATE_PER_MIN`).** Optional, unset by default (no budget). When set (a whole number from 1 to 100000; anything else refuses to boot), each bucket gets a token bucket of that capacity, refilled continuously at that many tokens a minute: in memory per replica by default (N replicas send up to N times the rate; a restart starts full), or across every replica with `REDIS_URL` (#391, below). Every message (SMTP transaction) to a bucket takes one token, inside the bucket's lock, just before the session connects; a transaction that fails over to another address or host of the same bucket is not charged twice.

- A transaction with no token is **deferred**: not attempted, and it does not fail over. Its delivery-state entry is left exactly as it was (no attempt counted, no `lastError`). Entries of other buckets in the same email go ahead in the same attempt.
- When nothing else was attempted, the email goes back to `queued` with `next_attempt_at` = now + the wait until the bucket's next token, plus a small jitter (up to 10% of the wait, at least up to 250 ms). The claim's `attempts` increment is undone, so a deferral never counts as an attempt, never moves the backoff schedule, writes no `lastError`, and raises no webhook event. It is a plain status write in the outcome transaction (#184).
- When other entries were attempted too, the email follows the normal outcome (events, suppressions, `attempts`), and `next_attempt_at` is the later of the retry backoff (if an entry still needs one) and the token wait: a deferral never shortens another entry's backoff.
- The retry window still counts from `created_at`: a deferral that would land past `MAIL_RETRY_MAX_AGE_HOURS` ends the email like a retry would, the entry `failed` with `Not sent within the retry window: provider rate budget (MAIL_MX_RATE_PER_MIN)` when it had no error before.
- **Several replicas (#391).** The buckets are the shared token buckets (`src/utils/shared-tokens.ts`, namespace `rate:mx`). With `REDIS_URL`, each provider bucket is one Redis hash (`bunmail:rate:mx:<bucket>`: its tokens and when they were counted), and one Lua script refills and takes atomically with the same arithmetic as the memory bucket, timed by the Redis clock, so every replica draws from the same budget and the pacing stays smooth (a token bucket, not a fixed window, so there is no burst at a window's start). The key expires when the bucket would be full again: a missing bucket is a full one. Nothing is given back: a token taken for a transaction that then fails stays spent, as in memory. During a Redis outage each replica falls back to its own memory bucket, which starts full (`Shared store unavailable`, namespace `rate:mx`, at `error` once a minute): up to one extra capacity per replica, then N times the rate until Redis is back. Set the same `MAIL_MX_RATE_PER_MIN` on every replica (each take caps the bucket at its own replica's value). The `MX rate budget reached` line stays once a minute per bucket per replica.
- While a bucket is limiting, the mailer logs `MX rate budget reached: deferring` at `info` once a minute per bucket (bucket, rate, deferred count, wait); each deferred email logs at `debug`.
- A deferred email is due again with its bucket's next token, and fair claiming (#258) treats it like any other due row. With a backlog well above the budget, every deferred email comes back at about the same time and most are deferred again: the budget holds, but each return costs a claim and an MX lookup. Size the budget for the expected volume rather than as a hard brake on a large backlog.

### Address family (#250)

`MAIL_IP_FAMILY` (`4` or `6`, default `4`; anything else refuses to boot) picks the family an MX host is reached over (`resolveMxAddresses` in `mx-address.ts`):

- `4`: the host's IPv4 addresses when it has any, its IPv6 addresses only when it has none (the behaviour before this setting). Receivers such as Gmail are stricter about reverse DNS and authentication over IPv6.
- `6`: the mirror, IPv6 when the host has any, IPv4 only when it has none.

Every address of both families goes through the address check either way: a host with any non-public address is skipped.

**Source address (`MAIL_SOURCE_IP`, #414).** Optional: one IPv4 address, one IPv6 address, or one of each. Each session's socket binds the entry of the MX address's family (`sourceAddressFor` in `mx-transport.ts`); a family without an entry, or no setting, keeps the system's choice. The bound address is on the session's span as `network.local.address`. An address the host does not have fails the connection with `EADDRNOTAVAIL`, which has no SMTP reply and is retried like any connection failure; a boot warning says so ahead of time (`MAIL_SOURCE_IP is not an address of this host`, checked against `os.networkInterfaces()`), and another when it is not the `MAIL_PUBLIC_IP` of its family. Addresses mail cannot leave from (loopback, link-local or zoned, multicast, broadcast or reserved, IPv4-mapped or IPv4-compatible IPv6) refuse to boot (`sourceIpProblem` in `src/config/mail.ts`); private ones are allowed for 1:1 NAT. It needs Bun 1.4.4 or later (the pinned version since #447): Bun 1.3.14 accepted `localAddress` on `net.connect` but ignored it (checked on macOS and in the `oven/bun` Linux image: the server saw the default source, and an address the host did not even own connected anyway), so the config refuses to boot with the setting on an older Bun rather than let it silently do nothing. Bun fixed it upstream in oven-sh/bun#31155 (first released in 1.4.0). Set `MAIL_PUBLIC_IP` to the same address so SPF guidance and the reverse DNS check match it (see [self-hosting](self-hosting.md)).

### No SMTP connection reuse across sessions (#250)

Each attempt opens its own session per address and closes it at the end: one pooled connection carries every transaction of that session (each recipient's own transaction with signed return paths, the domains sharing those MX hosts), but no connection is kept open for a later attempt or another email. This is deliberate:

- **Stuck sockets are always destroyed (#250).** A session ends by destroying every socket it used, whatever happened, so a receiver that stops answering mid-session cannot keep a connection open after the attempt was given up. A cache of open connections would have to tell a healthy idle connection from a stuck one and would weaken that guarantee.
- **MTA-STS.** A session to an enforce-mode domain requires verified TLS; an opportunistic one does not. Reusing connections would have to keep the two apart per connection, or an enforced message could ride an unverified connection.
- **Little to gain.** The throttle already sends a bucket's sessions one after the other, and the transactions of one email to one MX already share a connection. Reuse would save one TCP and TLS handshake per session.

### Per-group delivery state (`emails.delivery_state`, #97)

Every send writes a per-group outcome map into `emails.delivery_state` (JSONB, nullable). Each entry is keyed by recipient domain (#250; entries written before are keyed by destination MX hostname) and records:

```jsonc
{
  "gmail.com": {
    "status": "sent",
    "recipients": ["alice@gmail.com"],
    "attempts": 1,
    "domain": "gmail.com",
    "mxHost": "gmail-smtp-in.l.google.com",
    "deliveredAt": "2026-05-25T00:00:00.000Z",
    "messageId": "<abc@mail.example.com>",
    "tls": "starttls",
    "mtaSts": "enforce",
    "updatedAt": "2026-05-25T00:00:00.000Z"
  },
  "outlook.com": {
    "status": "retry",
    "recipients": ["bob@outlook.com"],
    "attempts": 1,
    "domain": "outlook.com",
    "mxHost": "outlook-com.olc.protection.outlook.com",
    "lastError": "450 4.7.500 Server busy",
    "failureKind": "soft",
    "failureCode": "4.7.500",
    "tls": "plaintext",
    "mtaSts": null,
    "updatedAt": "2026-05-25T00:00:01.000Z"
  }
}
```

`domain` is the entry's recipient domain, resolved again on every attempt; `mxHost` is the MX host of the latest outcome (the one that accepted or answered, or the last one tried), absent while no host was reached.

**Status values:** `sent` (delivered, won't retry), `retry` (soft failure, queue may retry), `failed` (terminal: a hard 5xx that auto-suppressed the recipients, a sender policy block, or the email got too old to retry with this group still pending). A group refused for sender reasons (5.7.x, blocklist, authentication) has `"blocked": true` and its recipients are not suppressed (#246). A failure is classified from the SMTP reply only (#250): Nodemailer's `responseCode`/`response`, or a line that starts with a reply code; a connection, DNS or TLS error has no reply and stays `retry`, so an IP address, port or host name in its message is never read as a status code. The classification is stored on the group (`failureKind`: `hard`, `policy` or `soft`; `failureCode`), and the queue reads it instead of re-parsing `lastError`.

**Retry semantics:** on the next queue pass, the mailer reads `delivery_state` and **skips every group already in `sent` state**. Only `retry`-state groups are re-submitted. A Gmail group that succeeded on attempt 1 never receives a duplicate on attempt 2 even if Outlook 4xx-retries multiple times.

**Per-recipient entries (#236):** with signed return paths, a pending group of several recipients is split into one entry per recipient, keyed `<domain>#<recipient index>` (for example `"gmail.com#2": { "recipients": ["carol@gmail.com"], ... }`). Each keeps its own status, attempts, classification and retries, so one recipient's `550` or `451` does not decide the others'. Single-recipient groups keep their domain as key. A row that is retried after `SMTP_ENABLED` changes is handled either way: a multi-recipient group is split when return paths are on, and a per-recipient entry is still routed by its domain when they are off.

**Per-recipient `RCPT TO` outcomes (#250):** without return paths, one transaction carries all of a group's recipients, and the MX may accept some and refuse others at `RCPT TO`. The group is then split: the accepted recipients stay on the entry as `sent`; each refused recipient gets its own entry, keyed `<group key>#<recipient index>`, with its own reply's `failureKind`, `failureCode` and `lastError`: `retry` for a 4xx (only those recipients go out on the next attempt), `failed` for a 5xx, through the same inline hard-bounce path as a whole-group 5xx (suppression, never weakening a permanent one, #191, and `email.bounced` through the outbox, #184; a 5.7.x sender block is `blocked` and suppresses nobody). When every recipient is refused, the transaction fails as a whole, as before.

**DNS outcomes (#250):** a domain that cannot receive mail (see [MX resolution and failover](#mx-resolution-and-failover-250)) is `failed` under its own key; a temporary DNS failure is `retry`. Rows from before #250 may still hold a synthetic `<dns:<domain>>` entry (already `failed`, never retried), and pending entries keyed by an MX are routed by their recipients' domains (a group of several domains is split, keyed `<old key>|<domain>`).

**`updatedAt`** (#250): when the entry's latest outcome happened (an attempt, a DNS failure, or recipients suppressed before a retry). Absent on entries written before #250.

### TLS record (#250)

Unless the recipient domain's MTA-STS policy is in enforce mode (see [MTA-STS](#mta-sts-250)) or DANE applies to the MX host (see [DANE](#dane-345)), outbound STARTTLS is opportunistic: used when the MX offers it, never required, and certificates are not verified (`rejectUnauthorized: false`), since most MX certificates would fail a strict check. The transport sets `tls.minVersion: "TLSv1.2"`, so a peer that only offers TLS 1.0 or 1.1 fails the handshake; the failure has no SMTP reply, so the entry stays `retry`.

Each entry records `tls`, the encryption of the session behind its latest outcome: `starttls`, `plaintext` (the MX did not offer STARTTLS, or answered it with an error), or `null` (no session got ready: a connection, DNS or TLS failure). It is read from Nodemailer's own events, through a logger passed to each MX transport (`createTlsRecorder` in `mx-transport.ts`), never from the server's reply text:

- the STARTTLS upgrade line of the connection (`Connection upgraded with STARTTLS`), per connection id, reset when a new connection starts;
- the transport's `send` line, written once the greeting, EHLO and any STARTTLS restart are done.

A transaction is `starttls` only when both happened: under Bun 1.3.14 the TLS callback could fire for a handshake the peer refused, after which the session never answered (Bun 1.4.4 fails such a handshake with an error instead, #447). Such a session (upgrade reported, never ready) fails after 60 s (`STARTTLS handshake did not complete`). The guard stays on 1.4.4 (#456): nodemailer clears its setup timer once TLS is up, so a peer that completes the handshake and then never answers EHLO would otherwise hold the session, and its MX lock, for nodemailer's 10-minute socket timeout. Nothing from these events is logged or stored besides the three facts. A real-server test (`test/unit/mx-transport.test.ts`, `smtp-server` under Node) pins the behaviour for STARTTLS, plaintext and a TLS 1.1-only peer.

### MTA-STS (#250)

A recipient domain can publish an MTA-STS policy (RFC 8461) naming the MX hosts that may receive its mail and requiring verified TLS to them. The mailer honours it on outbound mail (`mta-sts.ts`, `discoverMtaSts`); serving a policy for BunMail's own domains is separate (inbound, #472, see [inbound.md](inbound.md#mta-sts-policy-472)). For an MX host with usable TLSA records, DANE takes precedence (see [DANE](#dane-345), Precedence). With `TLSRPT_ENABLED=true`, how each session went under the policy is also reported to the domain, see [TLS reporting](#tls-reporting-345).

**Discovery**, for each pending recipient domain on every attempt, in parallel with its MX resolution:

- TXT `_mta-sts.<domain>` (looked up with `src/utils/dns-txt.ts`, which keeps a record of several strings whole where Bun's `resolveTxt` splits it): records not starting with `v=STSv1` are ignored; exactly one remaining record with a valid `id` (1 to 32 letters and digits) announces a policy. None, several, or an invalid one: no policy is announced (RFC 8461 3.1).
- The policy, `https://mta-sts.<domain>/.well-known/mta-sts.txt`: HTTPS with the certificate verified for `mta-sts.<domain>`, no redirects (a `3xx`, like any status but `200`, is a failed fetch), a 10 s timeout over headers and body, at most 64 KB, `Content-Type: text/plain` (parameters allowed), no content encoding, no connection reuse.
- **SSRF:** the policy host is chosen by the recipient domain, so it is resolved once and refused when any address is private, loopback, link-local or otherwise non-public (the MX address rule; `MAIL_ALLOW_PRIVATE_MX=true` lifts it, as for MX hosts). The request goes to the checked address (IPv4 first), never to the name, with `mta-sts.<domain>` as the TLS server name and `Host` header, so Bun verifies the certificate against the name during the handshake.
- **Parsing**, strict: `version: STSv1`; `mode: enforce`, `testing` or `none`; `max_age` of 1 to 10 digits, capped at 31557600 s (about a year); one or more `mx` patterns unless the mode is `none` (a host name, optionally with one leading `*.` label). Lines end in CRLF or LF. A required field that is missing, repeated or invalid, or any invalid `mx` pattern, makes the policy invalid. Unknown keys and lines that are not `key: value` are ignored.

**Cache**, in memory, per recipient domain, at most 10,000 domains (the entry stored longest ago is evicted), keyed with the policy `id`:

- The TXT `id` is unchanged and `max_age` has not passed: the cached policy is used, nothing is fetched.
- The `id` changed or the policy expired: the policy is fetched. When that fails, an unexpired cached policy is kept (RFC 8461 5.1), and the same `id` is not fetched again for 5 minutes, so a dead policy host does not cost every attempt a timeout.
- The TXT record disappears: the cached policy is kept until its `max_age` (RFC 8461 5).
- The TXT lookup fails (`ESERVFAIL`, a timeout, ...): the cached policy is kept; with none cached, the attempt has no policy (opportunistic, as without MTA-STS).
- **Per replica:** each process discovers and caches on its own, and a fresh process (or replica) trusts its first fetch. A domain is first contacted without any knowledge of its policy, which is the trust-on-first-use the RFC accepts.

**Enforce mode:**

- Only the MX hosts matching a policy pattern are candidates (case-insensitive; `*.example.com` matches exactly one leftmost label: `mx1.example.com`, not `a.b.example.com` and not `example.com`), in their preference order, under the usual failover caps. No matching host: the entry is `retry` with `lastError` `<domain>: no MX host matches the MTA-STS policy; will retry`, and nothing is connected to.
- Each candidate gets `requireTLS` (no plaintext fallback), `rejectUnauthorized: true` and the MX host name as `servername`: the certificate must chain to a trusted root and name the MX host. The socket stays BunMail's own and pinned to the checked address.
- A missing STARTTLS, a refused `STARTTLS` (whose `5xx` reply is dropped), or a certificate failure is reported as `MTA-STS: no verified TLS with <mx> (<reason>)`, an error with no SMTP reply: the entry stays `retry`, never bounced or suppressed, and the attempt fails over to the next matching host (TLS failures count as connection-level). The retry window (`MAIL_RETRY_MAX_AGE_HOURS`) gives the RFC's eventual failure.
- Enforced domains never share a session with other domains' unverified ones.

**Testing mode:** delivered as without a policy (all MX hosts, opportunistic TLS). What enforce mode would have refused (no matching MX host, or a session that ended up `plaintext`) is logged at `warn`, `MTA-STS testing policy would fail in enforce mode`, once per domain and policy `id`. **Mode `none`:** as without a policy.

**Recorded:** each entry's `mtaSts` is the mode its latest attempt ran under: `enforce`, `testing`, or `null` (no policy, or `none`).

**Logs:** a failed fetch or TXT lookup at `warn` (`MTA-STS policy fetch failed` with the domain, policy `id` and reason; `MTA-STS TXT lookup failed` with the DNS code), each with whether a cached policy was kept; a fetched policy and skipped hosts at `debug`.

**Fetch failures, for TLS-RPT (#345):** a failed fetch is classified (`MtaStsFetchError.kind`): `fetch-error` (DNS, connection, HTTP status), `webpki-invalid` (the policy host's certificate) or `policy-invalid` (content type, encoding, size, syntax). `discoverMtaSts` returns it beside the policy, also while the same `id` is not refetched, so TLS-RPT can report `sts-policy-fetch-error`, `sts-webpki-invalid` or `sts-policy-invalid`. `discoverMtaStsPolicy` still returns the policy alone.

### DANE (#345)

Off by default (`DANE_ENABLED`). When on, outbound delivery follows RFC 7672 (SMTP security via opportunistic DANE TLS): a recipient domain whose MX records are DNSSEC-signed, and whose MX host publishes DNSSEC-signed TLSA records, only gets mail over STARTTLS whose certificate matches those records.

**Trusted resolver.** BunMail does not validate DNSSEC signatures itself. It asks one validating resolver, `DANE_RESOLVER` (an IP literal, normally the Unbound of the compose `dane` profile, see [self-hosting.md](self-hosting.md#dane-345)), with the AD bit set in the query (RFC 6840 5.7), and believes the AD bit of that resolver's answers only (RFC 7672 2.1.1, RFC 4035 4.9.3). Every DANE lookup goes there: MX, A, AAAA, CNAME and TLSA (`src/utils/dns-secure.ts`: UDP, TCP after TC, a random ID and source port, replies from another address, port, ID or question dropped). A SERVFAIL (how a validating resolver reports a bogus answer), a timeout or a malformed reply is a lookup failure, never "insecure". `DANE_ENABLED` sends every MX and address lookup of outbound delivery there (an insecure answer included), so names only internal DNS knows must be served by that resolver too, see [self-hosting.md](self-hosting.md#dane-345). BunMail warns at boot when `DANE_RESOLVER` is not a loopback, private (RFC 1918, ULA) or link-local address.

**Resolver check** (#426, `dane-resolver-check.service.ts`). With DANE on, a self-check asks `DANE_RESOLVER` two names through the same lookup code (`lookupSecure`), about 30 s after boot (so a resolver container started with BunMail has time to come up), then about every 24 hours, or about every hour while it does not pass. It never blocks the boot or holds mail, and logs one line per run under `job: "dane-resolver-check"` (`jobId` a `drc_` run id), with the resolver's address and port:

- `org` A, a DNSSEC-signed name. `org` has no A record, so the answer is an authenticated denial whose AD bit needs the whole chain from the root validated, exactly like records. The top-level domain depends only on the root trust anchor and the `.org` registry, not on a third party's DNS operations, and it is the parent of the broken name below, so both probes share the chain. (The root `.` DNSKEY itself would be the purest choice, but the shared query encoder takes neither the empty root name nor the DNSKEY type.) No answer, or a failure such as SERVFAIL or REFUSED: `error`, `DANE resolver check failed: DANE_RESOLVER does not answer` (timeout, connection refused, malformed reply) or `... cannot resolve a DNSSEC-signed name` (an RCODE), with the code; every DANE lookup would fail the same way, so outbound mail waits in `retry`. An answer without AD: `warn`, `DANE resolver check failed: DANE_RESOLVER does not validate DNSSEC (no AD bit on a signed name)`; DANE would never apply.
- `dnssec-failed.org` A, a name kept deliberately broken as a public DNSSEC test, asked only when the first probe passed. A validating resolver refuses it (SERVFAIL, or any failure): the check passes, `info`, `DANE resolver check passed: DANE_RESOLVER answers and validates`. An answer without AD: `warn`, `... does not validate DNSSEC (it answers a deliberately broken name)` (a resolver that passes bogus data on, like Unbound's `val-permissive-mode`). An answer with AD or a signed NXDOMAIN means the name was fixed or deleted by its owner: the check passes with `info` saying that refusing bogus answers was not confirmed.

With DANE off nothing is asked and nothing is logged. No metric is exported (the other self-checks have none either).

**How it decides**, on every attempt (`dane.ts`, nothing cached beyond the resolver's own cache):

1. The MX lookup (RFC 7672 2.2.1). Its route is the usual one (preference order, random ties, null MX, NXDOMAIN, the implicit MX). A **secure** MX RRset (AD), or a secure denial of MX records for the implicit MX (2.2.2), makes DANE apply to the domain. An **insecure** one: no DANE for the domain, delivery exactly as with DANE off (MTA-STS, or opportunistic TLS); BunMail does not use the optional DANE over an insecure MX. A **failed** lookup: the entry stays `retry` (`<domain>: DANE: MX lookup failed (<code>); will retry`, 2.1.2: the servers to use cannot be determined), never an MX set from another source.
2. A DANE domain gets a session plan of its own over every MX host in preference order (preference before security, 2.2.1), never shared with another domain. Each host is decided when delivery reaches it (`mailer-dane.service.ts`):
   - A and AAAA first (2.2.2). The time these lookups take comes out of the attempt's session deadline, and they are cut off when it runs out. A failed lookup makes the host unusable for this attempt (the next host is tried; with none left the entry stays `retry`); no address makes it unreachable. Insecure addresses: DANE does not apply to the host, and no TLSA query is sent.
   - The candidate TLSA base domains (2.2.2, 2.2.3): the host name; for a host that is an alias, the fully expanded name first and then the host name when the whole expansion is secure, or the host name alone when only the host's own CNAME record is secure (a separate CNAME query, 2.1.3).
   - `_<port>._tcp.<candidate>` TLSA at each candidate in turn (port 25): the first secure, non-empty RRset is the host's and its candidate the TLSA base domain. An insecure RRset or a denial (secure or not) moves on; no secure RRset at any candidate: DANE does not apply to the host. A failed TLSA lookup makes the host unusable, never "no DANE" (2.1.2).
   - With no MX records and an insecure denial, the implicit MX behaves as without DANE (one address family answering is enough); with a secure denial, any failed address lookup leaves the entry in `retry`.
   - The addresses come from these validated answers and go through the usual address check (`MAIL_ALLOW_PRIVATE_MX`, `MAIL_IP_FAMILY`).
3. **Records found:** STARTTLS is required (`requireTLS`, no plaintext fallback), the SNI is the TLSA base domain (8.1), the system trust store plays no part (`rejectUnauthorized: false`), and the server's certificate is checked against the records right after the TLS handshake, before EHLO is sent over TLS (`dane-verify.ts`, through the `verifyTlsSocket` hook of BunMail's nodemailer patch, `patches/nodemailer@10.3.1.patch`). With no usable record among them, no DANE validation can happen: under an MTA-STS policy in enforce mode the host is handled as in step 4 (skipped when the policy does not name it, else verified TLS: certificate chained to a trusted root and naming the MX host, #452); otherwise TLS is still required but not authenticated (2.2: publishing them commits the host to TLS).
4. **DANE does not apply to the host:** it is handled as MTA-STS says: in enforce mode a host outside the policy is skipped (recorded for TLS-RPT as `mx-not-in-policy`) and a matching one gets verified TLS; otherwise opportunistic TLS.

**Usable records** (RFC 6698 4.1, RFC 7672 3.1.3, RFC 7671 9): usage DANE-EE(3) or DANE-TA(2) (#455; PKIX-TA(0) and PKIX-EE(1) are unusable for SMTP), selector Cert(0) or SPKI(1), matching type Full(0), SHA2-256(1) or SHA2-512(2), a digest of the right length, Full(0) data that parses as a certificate or a public key. Digest algorithm agility: per usage and selector, the Full(0) records and only the strongest digest present are kept (a server matching only a SHA2-256 record beside a SHA2-512 one fails).

**Matching** (RFC 7672 3, RFC 7671 5):

- **DANE-EE(3):** the leaf certificate (selector 0) or its SubjectPublicKeyInfo (selector 1, the certificate's own DER bytes, read from it by `dane-der.ts`, never a re-encoding of the parsed key, so compressed EC points and RSA-PSS keys match; DER that cannot be walked matches nothing) must match. No name check and no validity dates (3.1.1, 3.2.1).
- **DANE-TA(2)** (#455; RFC 7672 3.1.2 and 3.2, RFC 7671 5.2): a certification path from the leaf up to a trust anchor the records name, built from the certificates the server presented, in any order (TLS 1.3 allows them out of order or with extras, RFC 8446 4.4.2). The search is bounded, since the check runs synchronously in the TLS callback and a hostile domain picks both its records and its chain: at most 10 certificates, 256 partial paths, 16 DNS-carried anchors and 64 signature verifications per check; past the verification budget the chain fails as `chain-invalid` (a hostile shape that used to take 9 s with 60 anchors now stops in about 40 ms).
  - **Anchor:** a presented certificate above the leaf that a record matches, or, above the top of a path, an anchor a record carries in full ("2 0 0" certificate, "2 1 0" public key, RFC 7671 5.2.2 and 5.2.3). A DANE-TA record never makes the leaf its own anchor (matching it, a certificate with its key, or carrying its key in DNS), as in OpenSSL, which Postfix uses: a leaf trusted as is needs a DANE-EE record. A digest record whose anchor the server did not send matches nothing (RFC 7671 5.2.2: the server must send it).
  - **Links:** each certificate is issued by the next one up (`checkIssued`: issuer name, key identifiers, and the issuer's keyUsage when present) and carries its signature; every issuer certificate is a CA (RFC 5280 6.1.4 (k)). For the anchor certificate this binds as far as the record does: a Cert(0) record fixes the whole certificate, flags and constraints included, while an SPKI(1) record fixes only the key, so whoever holds that key can present the anchor with any flags (RFC 7671 5.2.1, 5.2.3).
  - **Path length:** a pathLenConstraint on an intermediate or on the anchor certificate bounds the non-self-issued intermediates below it (RFC 5280 6.1.4 (l), (m); for the anchor, RFC 7672 3.1.2 and RFC 7671 5.2.1). Name constraints are not applied.
  - **Dates:** every certificate below the anchor, the leaf included, must be within its validity period (RFC 5280 6.1.3; RFC 7671 5.2.3 asks it of the top certificate under a bare key, 5.1 reminds DANE-TA operators that their certificates expire); the anchor's own dates are not checked (RFC 5280 6.1.1: a trust anchor is an input, here vouched for by DNSSEC).
  - **Name:** the leaf must name a reference identifier (3.2.2, 3.2.3): the TLSA base domain, the recipient domain and, when its MX lookup went through a CNAME, the expanded domain (for an implicit MX: the base domain and the recipient domain); its DNS-IDs only when it has any, else its CN; a wildcard only as the whole first label, matching exactly one label.
- **The presented chain** is what Bun's `getPeerCertificate(true)` links: the certificates in the order the server sent them (Bun 1.4.4 does not reorder them as Node does), plus, when the last one is not self-signed, the root that issued it if Bun's bundled trust store has it. A record matching that root still authenticates: the record, not the store, makes it the anchor (RFC 7671 5.2.2 lets a client ignore local trust anchors, it does not require it). Bun 1.3.14 exposed only the leaf, so DANE-TA records were unusable before #455; a real-server test (`test/unit/mx-transport-dane.test.ts`) pins the chain and its order.

**Precedence** (RFC 8461 2: MTA-STS never overrides a failing DANE validation, and DANE takes precedence only where DANE validation happens), per MX host, `sessionTls` in `mailer-dane.service.ts`:

| DANE for the host | MTA-STS enforce | Session |
| --- | --- | --- |
| Secure TLSA RRset with at least one usable record | Either | DANE: TLS required and checked against the records, even for a host the policy does not name |
| Secure TLSA RRset, no usable record (#452) | Yes | MTA-STS: a host the policy does not name is skipped (`mx-not-in-policy`), a named one gets TLS required with the certificate verified for the MX host |
| Secure TLSA RRset, no usable record | No | DANE: TLS required, not authenticated (RFC 7672 2.2) |
| Does not apply (DANE off, insecure MX, insecure or absent TLSA) | Yes | MTA-STS verified TLS, as without DANE |
| Does not apply | No | Opportunistic TLS |

Whether a record is usable does not depend on MTA-STS: a host whose RRset gains a usable record (DANE-TA since #455, where it used to get the enforce policy's verified TLS) becomes a DANE host again, on the next attempt, with nothing to change. The entry's `mtaSts` still records the domain's MTA-STS mode.

**Failures:** a handshake that did not really complete (no cipher negotiated or no server certificate; checked first, also for a host with no usable record, so it fails at once instead of waiting out the 60 s STARTTLS stall limit), a host that does not offer STARTTLS, a handshake failure, or a certificate no usable record matches is reported as `DANE: no authenticated TLS with <mx> (<reason>)`, an error with no SMTP reply (a refused `STARTTLS` loses its `5xx`): the attempt fails over to the next MX host, and with none left the entry stays `retry`, never sent in plaintext, never bounced or suppressed. The retry window (`MAIL_RETRY_MAX_AGE_HOURS`) gives the eventual failure. A skipped host's reason is `DANE: MX host <mx> not usable: <reason>`. Should a STARTTLS upgrade ever complete without the DANE check having run (the nodemailer patch lost), the session's sockets are destroyed on nodemailer's upgrade line, before EHLO goes out over TLS, and the attempt fails.

**Reports:** a TLS report (`report`) is sent without DANE, as without MTA-STS (RFC 8460 3: reports go out despite TLS failures).

**Telemetry:**

- Logs: `DANE: MX records` (domain, `secure`), and one line per host decision at `debug` (`DANE: applies to the MX host` with the base domain, the record counts and `mode` `authenticated` or `encrypted-only`; `DANE: not applicable to the MX host`; `DANE: MX host skipped`; `DANE: no usable TLSA record, MTA-STS verified TLS applies` with the domain, MX host and base domain, #452), and one per certificate check (`DANE: certificate chain authenticated` with the MX host, base domain, chain length, `usage` and, for DANE-TA, `anchor` `presented` or `dns` and its `depth` below it; `DANE: certificate chain not authenticated` with the `failure`, #455). At `warn`: `DANE: MX lookup failed, delivery delayed` (domain, code), `DANE: MX host skipped, a DNSSEC lookup failed` (domain, MX host, reason) and `DANE: no authenticated TLS with the MX host` (domain, MX host, base domain, reason). The resolver check logs `DANE resolver check passed` (`info`) or `DANE resolver check failed: ...` (`error` or `warn`), see [Resolver check](#dane-345) above. Names and fixed reasons only.
- Spans: `bunmail.mx.dane` (boolean) on `mx.deliver`, `bunmail.mx.dane_mode` (`authenticated`, `encrypted-only`, `mta-sts` when no TLSA record is usable and an enforce policy secures the session, #452, or `none`) on `mx.session` (see [tracing.md](tracing.md)).
- TLS-RPT: a DANE session is recorded under a `tlsa` policy (the host's TLSA records in presentation form, the host as `mx-host`); a session the enforce policy secured for want of a usable record (`mta-sts` above) under the `sts` policy with its verification's outcome, and as `tlsa-invalid` under the host's `tlsa` policy (#473), see [tls-rpt.md](tls-rpt.md).

### TLS reporting (#345)

Off by default (`TLSRPT_ENABLED`). When on, the TLS outcome of every MX session (and of an enforce-mode attempt that matched no MX host) is recorded, in the background, for each recipient domain that publishes a `_smtp._tls` record (RFC 8460), and a daily job sends each such domain one report per UTC day by mail (from `SYSTEM_MAIL_FROM`, DKIM-signed) or HTTPS POST (through the webhook SSRF guard). `sendMail` takes a `report` option for that mail: a `multipart/report; report-type=tlsrpt` message, DKIM required, sent without MTA-STS and not itself recorded. Details: [tls-rpt.md](tls-rpt.md).

### Exposed in the API and on the detail page (#250)

`deliveryState` on every email response (see [api.md](api.md#post-apiv1emailssend)) is built from this column by `serializeDeliveryState`: one entry per stored key, with `mx` (`mxHost`; `null` while no MX host was reached; on older entries keyed by their MX, `mxHost` or the key, and `null` for a `<dns:...>` entry), `recipients`, `status`, `attempts`, `failureKind`, `failureCode`, `lastError`, `tls`, `mtaSts` and `updatedAt` (falling back to `deliveredAt`), sorted by `mx` then first recipient. The internal key, `domain`, `mxHost`, `blocked`, `messageId` and `deliveredAt` are not exposed. The dashboard's email detail page renders the same entries as the **Delivery by MX** table, with "MTA-STS enforced" (or "MTA-STS testing") under the TLS cell of an entry delivered under a policy.

### Aggregate status semantics

| Per-group outcomes | Email status | Auto-suppression | Retry |
|---|---|---|---|
| All groups `sent` | `sent` | none | none |
| Any group `retry` AND email younger than the retry window | `queued` (retry pass after backoff) | per-recipient on `failed` groups only | yes, only `retry` groups re-submitted |
| Retry window passed with any `retry` left | `failed` (or `bounced` if any hard) | per-recipient on `failed` groups (hard 5xx) | none |
| All groups `failed`, any hard 5xx | `bounced` | per-recipient on each failed group | none |
| All groups `failed`, all transient | `failed` | none | none |
| Mixed: some `sent`, some `failed` | `sent` (partial delivery) | per-recipient on the failed groups (hard 5xx) | none |

The `email.sent` webhook fires **once** when the row first transitions to having any group in `sent`. The `email.bounced` webhook fires per recipient that hits a hard 5xx: duplicate dispatches across retry passes are suppressed by comparing against the prior state.

## Queue Architecture

- **Polling interval:** `QUEUE_POLL_INTERVAL_MS`, default 2 seconds, +/-10% jitter so replicas don't poll in lockstep. A poll is scheduled only after the previous one has claimed its rows: polls never overlap (#176).
- **Batch size:** `QUEUE_BATCH_SIZE`, default 5 emails per poll.
- **Bounded concurrency (#176):** at most `QUEUE_MAX_CONCURRENT_SENDS` (default 10) sends in flight per process. A poll claims only as many rows as there are free slots, and none when all are taken, so a slow or hanging receiver holds its slots instead of making the queue open ever more connections. Sends waiting for a busy provider bucket (throttle below) hold their slot while they wait; a send deferred by the rate budget (#250) gives its slot back at once.
- **Retry backoff (#180):** a temporary failure (4xx, connection or DNS error, or a database error before the send, #474) requeues the email with `next_attempt_at` set 5 m, 15 m, 30 m, 1 h, 2 h, then every 4 h after each attempt, until the email is older than `MAIL_RETRY_MAX_AGE_HOURS` (default 48, counted from the scheduled time for a [scheduled email](#scheduled-emails-539)); then it is `failed`. Receivers that defer (greylisting, Yahoo `421 [TSS04]`, Microsoft `451 4.7.500`, Gmail `421 4.7.28`) are retried when they expect it instead of within seconds. While deferred, the API shows `status: "queued"` and `nextAttemptAt`.
- **Leases (#180):** the claim stamps `locked_by` and a 15-minute `lease_until`; the worker renews the lease every minute and clears it with the outcome, which is only written if it still holds the row. If a worker dies, its rows become claimable once the lease expires (the lost attempt counts). This replaces the boot-time reset of every `sending` row, which resent emails another replica was still sending.
- **SMTP timeouts (#250):** connecting and the greeting time out after 60 s (they come before anything is sent, so a dead or tarpitting MX releases its MX lock quickly); socket inactivity stays at nodemailer's 10 minutes, because RFC 5321 has the client wait that long for the reply to the final `.` of DATA and a shorter timeout risks a retry and a duplicate; the whole session is capped at 20 minutes (`sendWithDeadline`: the transport is closed and the attempt is retried, never read as a bounce). The queue's lease is renewed while a send runs, so long sends are safe.
- **Upgrade and shutdown:** a `sending` row with no lease (claimed by a version without leases, e.g. during a rolling deploy) counts as leased until 15 minutes after its last update. On shutdown a process expires its own leases so another worker can take its in-flight rows right away.
- **Re-checks on retry:** each pass checks that the sending API key is still active; a key revoked in the meantime fails the email without sending. Each retry pass also re-checks the suppression list (#262): a recipient suppressed since the email was accepted (bounce or complaint from another email, unsubscribe, manual entry) is dropped from its group, and a group left with nobody becomes `failed` (`All recipients were suppressed before this retry`), so it is never sent. `sentAt` is the time the first MX group was delivered, set as soon as one is, even while other groups are still retrying.
- **Atomic claim:** Each cycle's `queued → sending` transition is one statement guarded by Postgres `FOR UPDATE SKIP LOCKED` (#20). Concurrent workers always see disjoint claims: running multiple BunMail instances against the same DB will not double-send.
- **Fair claim (#258):** each batch is shared across API keys round-robin, so one key's backlog cannot delay another key's mail. For every API key a `LATERAL` subquery takes its first `n` due rows in due order (`next_attempt_at`, then `created_at`) through `idx_emails_due_per_key`, locking them `SKIP LOCKED`; rows with an expired lease are added (at most `n`). The candidates are ranked within their key, and the batch takes the lowest ranks first, oldest first within a rank: with keys A (500 due), B (3) and C (1) and a batch of 5, the claim takes A1, B1, C1, A2, B2. A single key keeps plain FIFO order. The cost is one short index probe per key whatever the backlog (0.4 ms with 50,000 due rows from one key). The lock sits in the per-key subqueries (Postgres refuses `FOR UPDATE` next to a window function), which keeps concurrent workers' claims disjoint; candidates locked but not taken are released when the statement ends.
- **Suspended workspaces (#558):** their emails are not claimed, whatever their state, and take no place in a batch. After the reactivation they are sent, except those that were due meanwhile and are older than `MAIL_RETRY_MAX_AGE_HOURS`: those end without being sent (`Not sent within the retry window: the workspace was suspended`). See [workspaces.md](workspaces.md#suspending-558).
- **MX address check:** each MX host, and the domain itself for an implicit MX (#250), is resolved by the mailer itself and refused if any address is not publicly routable (`mx-address.ts`, same ranges as the webhook SSRF guard). The transport connects to a checked address (of the `MAIL_IP_FAMILY` family when the host has one, #250) with the MX name as TLS SNI, so a DNS answer cannot change between check and connect. A refused host is skipped for the next one (#250); when none is left, it is a normal failed attempt for that group (retried, then `failed`); nothing is suppressed. A null MX fails the group at once (#250). `MAIL_ALLOW_PRIVATE_MX=true` allows private MX hosts for deliberate internal delivery.
- **Per-provider throttle (#91, #250):** SMTP sessions are throttled per provider bucket (all Microsoft MX hosts are one bucket, all Google ones another, any other MX its registrable domain, see [Throttle, provider buckets and rate budget](#throttle-provider-buckets-and-rate-budget-250)) via a module-level semaphore (`src/utils/mx-throttle.ts`), shared by every replica with `REDIS_URL` (#185). Default is **one parallel session per bucket** (configurable via `MAIL_MX_CONCURRENCY`). Sends to different buckets run in parallel; sends to the same bucket serialize, whichever of its host names they use. The semaphore holds across poll cycles, so back-to-back batches that share a destination can't pile up either. The optional `MAIL_MX_RATE_PER_MIN` adds a per-bucket message rate on top. This is what stops strict receivers (Outlook, Yahoo) from `421`ing parallel sessions from the same source IP. Operators with established IP reputation can raise the cap to 2-3; values above 3 are rarely worth it.
- **Crash recovery:** lease expiry (see Leases above); nothing runs at startup
- **DKIM:** Automatically signs with domain's RSA key when available
- **Webhooks:** Enqueues `email.sent`, `email.failed` and the inline `email.bounced` events through the outbox (#184)

## Tombstones (#34)

Hard-deleting an email: whether by the periodic trash purge sweep, the per-row `DELETE /:id/permanent` API, or the bulk `POST /trash/empty`: writes a snapshot to the `email_tombstones` table **before** it actually deletes the row. Tombstones preserve only **identifiers**: `id`, `apiKeyId`, `messageId`, `fromAddress`, `toAddress`, `subject`, `status`, `sentAt`, `deletedAt`, `purgedAt`, and `attachments` (each file's `filename`, `contentType` and `size`, #181). Body / html / text and the attachment bytes are deliberately dropped: purging the body is the whole point of trash retention; the tombstone is forensic-only.

### Why

When a complaint, late bounce, or compliance audit arrives weeks later referring to a `Message-ID`, an operator needs to be able to answer "did we send this?". Without tombstones, the row was gone after the trash purge ran and that question was unanswerable. With them, the read API at `GET /api/v1/emails/tombstones?messageId=…` returns the snapshot in milliseconds.

### Lifecycle

```
emails row (sent/bounced/failed)
       │
       ▼  user soft-deletes (deleted_at = now())
emails row (in trash)
       │
       ▼  TRASH_RETENTION_DAYS later: purge sweep, or operator hits "permanent"
       │  ╳── all five hard-delete paths route through `deleteEmailsWithTombstones`
       │     which wraps INSERT INTO email_tombstones + DELETE FROM emails in one tx
       ▼
email_tombstones row (snapshot)  ←─ readable via API + dashboard for TOMBSTONE_RETENTION_DAYS
       │
       ▼  TOMBSTONE_RETENTION_DAYS later: `runTombstoneRetention` sweeps it
(gone forever)
```

### Snapshot semantics: no foreign keys

Tombstones must outlive the `api_keys` row that owned the original email: exactly the audit-trail use case is "you revoked the key, but a complaint about a message it sent six weeks ago just arrived". So `apiKeyId` on the tombstone is a **denormalised text snapshot**, not a FK. CASCADE on api_keys deletion does not touch tombstones.

### Read API

```bash
# Trace a Message-ID (the bounce/complaint hot path).
# Accepts both wrapped and unwrapped forms: operators paste from logs / DSNs.
curl https://your-host/api/v1/emails/tombstones?messageId=abc-123@your-domain \
  -H "Authorization: Bearer $BM_KEY"

# Or by original email id:
curl https://your-host/api/v1/emails/tombstones/msg_abc123... \
  -H "Authorization: Bearer $BM_KEY"
```

Dashboard equivalent: `/dashboard/emails/tombstones` with a Message-ID search box.

### Configuration

```bash
TOMBSTONE_RETENTION_DAYS=90   # default; how long tombstones survive their parent's hard-delete
```

### Out of scope

- **Inbound tombstones.** Inbound emails have a different shape (`fromAddress` / `receivedAt` instead of `toAddress` / `sentAt`); the audit-trail value is real but a separate ticket. Today the inbound trash purge still hard-deletes without a snapshot.
- **Restore from tombstone.** Tombstones don't keep the body: there's nothing to restore. They're read-only forensic data.
