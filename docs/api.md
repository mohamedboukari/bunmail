# BunMail API Reference

Base URL: `http://localhost:3000`

## OpenAPI Specification

BunMail exposes an auto-generated OpenAPI 3.0 spec:

- **Interactive docs (Scalar):** `GET /api/docs`
- **Raw JSON spec:** `GET /api/docs/json`

## Authentication

All endpoints (except `/health`, the public unsubscribe pages, `/u/:token`, the tracking endpoints `/t/...`, the MTA-STS policy `/.well-known/mta-sts.txt`, and `/metrics`, which takes its own `METRICS_TOKEN`) require a Bearer token in the `Authorization` header:

```
Authorization: Bearer bm_live_<your-api-key>
```

API keys are managed via the `/api/v1/api-keys` endpoints. The first key is created using the seed script (`bun run src/db/seed.ts`).

Changes made through the API (API keys created, updated or revoked; domains added, updated, verified or deleted, and DKIM key rotations started, completed or cancelled; webhooks created or deleted; suppressions added or removed) are recorded in the audit log (#221) with the calling key as the actor, its name, the client IP and the user agent. The event belongs to the calling key's workspace (#528). That workspace's admins and the owner read it on the dashboard; see [docs/audit-log.md](audit-log.md).

> **Sending over SMTP instead of REST?** Besides this HTTP API, BunMail can run an SMTP **submission** server (#120) so apps that only speak SMTP send *through* BunMail: the same `bm_live_…` key is used as the SMTP password. It has no REST endpoints of its own; see [docs/smtp-submission.md](smtp-submission.md).

## Rate Limiting

- **Limit:** 100 requests per 60-second fixed window per API key by default (`API_RATE_LIMIT_MAX` / `API_RATE_LIMIT_WINDOW`)
- **Scope:** Per API key ID (not per IP)
- **Response on exceed:** `429 Too Many Requests` with `Retry-After` header (seconds)
- **Batch sends (#178):** `POST /api/v1/emails/batch` counts as one request per email in it. When the key's remaining budget in the window is smaller than the batch, the whole batch is refused with `429` before any email is created (the refused request still counts once). A batch larger than `API_RATE_LIMIT_MAX` can never pass: split it.

---

## Pagination

Every list endpoint takes the same query params:

| Param   | Type   | Default | Range         |
|---------|--------|---------|---------------|
| `page`  | number | 1       | 1 to 1,000,000 |
| `limit` | number | 20      | 1 to 100      |

A value outside the range, or one that isn't a number, returns **422** (#172). Responses carry `pagination: { page, limit, total }`. The page cap keeps the underlying `OFFSET` well inside PostgreSQL's integer range.

`GET /api/v1/webhooks` and `GET /api/v1/templates` (paginated since #258) default `limit` to **100**, the maximum, so a client that never pages still gets the same first 100 rows as before; both are ordered oldest first.

## Endpoints

### Health Check

#### `GET /health`

Returns server health status. No authentication required.

**Response:**

```json
{
  "status": "ok",
  "timestamp": "2026-03-15T12:00:00.000Z"
}
```

#### `GET /metrics`

Prometheus metrics (#362), in the text exposition format (`text/plain; version=0.0.4`). Only when `METRICS_TOKEN` is set, and only with `Authorization: Bearer <METRICS_TOKEN>` (not an API key): a wrong or missing token gets `401`, and without `METRICS_TOKEN` the path is an ordinary `404`. Metrics, scrape configs and alerts: [docs/metrics.md](metrics.md).

---

### Unsubscribe (public, #249)

#### `GET /u/:token` / `POST /u/:token`

The per-recipient one-click link BunMail puts in `List-Unsubscribe` (see [emails.md](emails.md#list-unsubscribe)). No Bearer token: the token in the path is the credential. HTML responses, not JSON.

- `GET`: confirmation page. Never suppresses (link scanners and prefetchers fetch GETs).
- `POST`: body `List-Unsubscribe=One-Click` (RFC 8058, form-encoded or multipart, sent by mailbox providers) or `confirm=unsubscribe` (the confirmation button). Adds a permanent `unsubscribe` suppression for the recipient under the sending key and fires `email.unsubscribed` the first time. `200` also when already suppressed. Any other body: `400`.
- Invalid, unknown or purged token: `404` with a neutral page, nothing written. Over 30 requests a minute from one client IP: `429` with `Retry-After`.

See [suppressions.md](suppressions.md#one-click-unsubscribe).

### Mailbox setup (public, #574)

`GET /mailbox-setup?token=`, `POST /mailbox-setup` and `POST /mailbox-setup/file`: the HTML pages behind a mailbox setup link. The token is the credential; not a JSON API. See [mailboxes.md](mailboxes.md#setup-links).

---

### Public tracking endpoints (#187)

The URLs BunMail puts in tracked mail (see [Tracking](#post-apiv1emailssend) on the send and [tracking.md](tracking.md)). No Bearer token: the token in the path is the credential. Every response carries `Cache-Control: no-store, private`, `Referrer-Policy: no-referrer` and `X-Robots-Tag: noindex`, and sets no cookie. `HEAD` is answered like `GET` and never recorded.

#### `GET /t/o/:token.gif`

The open pixel: always the same 43-byte transparent GIF (`image/gif`) for a valid token, also when `TRACKING_ENABLED` is off, the email is no longer tracked or it is gone (nothing is then recorded). An invalid token: `404`, decided without the database.

#### `GET /t/c/:token`

The click redirect: `302` with `Location` set to exactly the `http(s)` URL BunMail signed for that email and link (its canonical form). Links already sent keep redirecting with the kill switch off, the email untracked or purged (nothing is then recorded). An invalid token: `404` with a neutral HTML page that never shows a URL. There is no open redirect: only URLs signed for that email are ever redirected to.

Recording happens after the response, at most once per email, type and link per 60 seconds, at most 20 opens and 50 clicks per email. Invalid tokens only are rate limited: over 30 a minute from one client IP, `429` with `Retry-After`; valid requests are always served.

---

### MTA-STS policy (#472)

#### `GET /.well-known/mta-sts.txt`

The MTA-STS policy (RFC 8461) of the domain the request's `Host` names, as `mta-sts.<domain>`: served only when that domain is verified and its `mtaStsMode` is `testing` or `enforce`. No auth, no cookie. `200`, `Content-Type: text/plain; charset=utf-8`, `Cache-Control: max-age=<max_age, at most 3600>` (senders still cache the policy for its own `max_age`; an HTTP cache never serves a stale copy for more than an hour after a change):

```
version: STSv1
mode: enforce
mx: mail.example.com
max_age: 604800
```

(CRLF line endings; one `mx` line per `MTA_STS_MX` host.) Any other request gets the same `404` (`Not found`), whether the host is unknown, the domain unverified or its mode `none`; `503` with `Retry-After` when the served domains cannot be read. The reverse proxy serves TLS for `mta-sts.<domain>` and must pass the `Host` header. See [inbound.md](inbound.md#mta-sts-policy-472).

---

### Emails

All email endpoints are prefixed with `/api/v1/emails`.

#### `POST /api/v1/emails/send`

Queue a new email for delivery. Supports direct content or template-based sending.

**Request Body:**

| Field        | Type   | Required | Description                                  |
|--------------|--------|----------|----------------------------------------------|
| `from`       | string | Yes      | Sender email address                         |
| `fromName`   | string | No       | Sender display name (#250), sent as `From: "<fromName>" <from>`. Rules below. Returned as `fromName` on email responses (`null` when unset). |
| `to`         | string or array | Yes | One recipient address, or an array of addresses (#178) for ONE message whose `To:` header lists them all. Rules below. |
| `subject`    | string | *        | Subject line (required when not using template) |
| `html`       | string | No       | HTML body (max 5 MB)                         |
| `text`       | string | No       | Plain text body (max 5 MB)                   |
| `cc`         | string | No       | Comma-separated CC recipients                |
| `bcc`        | string | No       | Comma-separated BCC recipients               |
| `replyTo`    | string | No       | Comma-separated Reply-To address(es): replies go here instead of `from` (#169). Header only; doesn't change the envelope sender. Returned as `replyTo` on email responses (`null` when unset). |
| `templateId` | string | No       | Template ID (overrides subject/html/text)    |
| `variables`  | object | No       | Key-value pairs for template rendering (max 100 entries, values max 100 KB; the rendered body is capped at 5 MB and the subject at 500 characters, else `422 TEMPLATE_OUTPUT_TOO_LARGE`) |
| `headers`    | object | No       | Custom headers, name to value (#177), e.g. `{"X-Correlation-Id": "abc", "In-Reply-To": "<parent@example.com>"}`. Rules below. Returned as `headers` on email responses (`null` when unset). |
| `category`   | string | No       | `transactional` or `marketing` (#250). Rules below. Returned as `category` on email responses (`null` when unset). |
| `tags`       | object | No       | Labels, key to value (#189), e.g. `{"flow": "password-reset", "tenant": "t_42"}`, for filtering the list (`?tag=key:value`) and routing webhooks. Never sent to the recipient. Rules below. Returned as `tags` on email responses (`null` when unset). |
| `attachments` | array | No       | Files to attach (#181), Resend-compatible: `[{ "filename", "content", "contentType"?, "contentId"? }]`, `content` in base64. Rules below. Returned as `attachments` on email responses, metadata only. |
| `scheduledAt` | string | No      | When to send it (#539), e.g. `2027-01-31T08:00:00+01:00`; unset sends now. Rules below. Returned as `scheduledAt` on email responses, in UTC (`null` when unset). |
| `tracking`   | object | No       | Open and click tracking (#187): `{ "opens"?: boolean, "clicks"?: boolean }`. Rules below. Returned as `tracking` on email responses. |

Oversize bodies return `422 Unprocessable Entity` from the validation layer.

**Recipients** (`to`, `cc`, `bcc`, #178):

- **`to`** is one address (a string) or an array of 1 or more addresses, each a single valid address (`422 VALIDATION_ERROR` at `/to` or `/to/<i>` otherwise). An array is ONE message: every recipient sees all the `to` addresses in its `To:` header, `cc` as before, and `bcc` never appears in any header. Delivery is still split per recipient domain (one SMTP transaction per domain's MX), and per recipient when signed return paths apply (#236), exactly as for `cc` and `bcc`. For distinct messages, use [`POST /api/v1/emails/batch`](#post-apiv1emailsbatch).
- **Deduplicated** ignoring case, the first spelling kept: `["Bob@example.com", "bob@example.com"]` is one recipient. An address in both `to` and `cc` (or `bcc`) gets one envelope slot and is shown in `To:`.
- **Caps:** at most **50** addresses in `to` after deduplication, and at most **100** unique recipients across `to`, `cc` and `bcc` together. Over either is `422 TOO_MANY_RECIPIENTS`, and nothing is queued. `cc` and `bcc` keep their 1000-character limit.
- **Suppressions** apply to every recipient: one suppressed address anywhere in `to`, `cc` or `bcc` refuses the whole send with `422 RECIPIENT_SUPPRESSED`.
- **`category: "marketing"`** still needs exactly one recipient: several `to` addresses are `422 MARKETING_REQUIRES_ONE_CLICK`.
- **Response shape:** the email's `to` is an **array** when the send gave an array (even of one address) or when the email has several `to` addresses, and a **string** for a single-address send, as before #178, so existing clients see no change. `GET /api/v1/emails/:id` and the lists answer an array for an email with several `to` addresses and a string otherwise. Webhook payloads keep `to` as a string: the stored list, comma-separated when there are several.

**Template variables** are HTML-escaped where they land in the HTML body (`{{name}}`); `{{{name}}}` inserts a value as raw HTML. Subjects and text bodies take the value as is (#250, see [templates.md](templates.md)).

**Attachments** (`attachments`, #181). Each item is `{ filename, content, contentType?, contentId? }`:

- **`content`:** the file in standard, padded base64 (`A-Z a-z 0-9 + /`, `=` padding, no whitespace or line breaks, not the URL-safe alphabet). Anything else is `422 VALIDATION_ERROR` at `/attachments/<i>/content`.
- **`filename`:** 1 to 255 characters after trimming (the trimmed name is stored), in any script. Refused: control characters (CR, LF, NUL and tab included), the line and paragraph separators, the bidi controls (U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069), lone surrogates, `/` and `\`, and names that are only dots. `422 VALIDATION_ERROR` at `/attachments/<i>/filename`.
- **`contentId`:** optional, for an inline image the HTML references as `cid:<contentId>`. 1 to 128 characters of `A-Z a-z 0-9 . _ % + -`, optionally followed by `@` and a domain (`logo`, `logo@example.com`); no angle brackets. `422 VALIDATION_ERROR` at `/attachments/<i>/contentId`. The part is sent inline beside the HTML, and `cid:` references in the HTML are sent as they are; without a `contentId` the part is `Content-Disposition: attachment`.
- **`contentType`:** accepted for compatibility and **never used**. The type sent is derived from the bytes (`file-type`) when they are recognised, else from a short list of text extensions (`txt`, `log`, `csv`, `tsv`, `md`, `ics`, `vcf`, `json`, `xml`), else `application/octet-stream`.
- **Limits:** at most **10** files (`422 TOO_MANY_ATTACHMENTS`), at most **`ATTACHMENTS_MAX_TOTAL_MB`** (default 5, at most 18, MB of 1,000,000 bytes) decoded in total, or less when the workspace has [its own limit](workspaces.md#limits-559) (#559), which is also the most one file may have (`422 ATTACHMENTS_TOO_LARGE`). A body too large for the HTTP limit (the base64 of the whole budget plus 5 MB of html and 5 MB of text) is refused with `413` before it is read. **For larger files, upload them to your own storage and send a link.**
- **Blocked files:** `422 ATTACHMENT_TYPE_NOT_ALLOWED`, with `index` (0-based) in the body; the filename and the content are never echoed. A file is refused when either check matches:
  - **its last extension** (case-insensitive, trailing dots and spaces ignored, so `invoice.pdf.exe` and `evil.exe.` are refused): `exe, com, bat, cmd, scr, pif, cpl, msi, msp, mst, dll, sys, vbs, vbe, js, jse, ws, wsf, wsc, wsh, ps1, ps1xml, ps2, psc1, psc2, msc, jar, lnk, inf, reg, hta, app, gadget, application, iso, img, vhd, vhdx, appx, appxbundle, msix, sh, bash, command, scf, url`;
  - **its sniffed content**, whatever its name and declared type: Windows (PE), ELF and Mach-O executables, Java classes and archives, Windows Installer files (MSI, MSP, MST), cabinets, Android, Debian and RPM packages, browser extensions (`crx`, `xpi`), Windows shortcuts and macOS aliases, registry files, compiled HTML help, Flash, WebAssembly, and macOS and ISO disk images. A PE executable named `invoice.pdf` and declared `application/pdf` is refused.
- **Allowed, with care:** archives (zip and others, password-protected ones included, whose contents are not inspected) and Office documents with macros. Gmail and Outlook block more types on their side (for example some archives holding executables), and may reject or strip such a message.
- Template sends take attachments too. `[]` is the same as none. Nothing is queued when any rule refuses.

The files are stored with the email and kept only until it reaches a final state (sent, failed, bounced or cancelled); after that the response reports `"available": false` and only the metadata remains (see [emails.md](emails.md#attachments-181)). There is no REST download endpoint; the dashboard's email page offers a download while the bytes are stored.

Returned on email responses as `attachments`, in order, metadata only:

```json
"attachments": [
  { "filename": "invoice.pdf", "contentType": "application/pdf", "size": 48213, "contentId": null, "available": true },
  { "filename": "logo.png", "contentType": "image/png", "size": 1940, "contentId": "logo", "available": true }
]
```

**Display name** (`fromName`, #250): 1 to 100 characters after trimming (the trimmed value is stored), in any script; Nodemailer RFC 2047-encodes a non-ASCII name. Refused, so a name cannot pose as an address or reorder what the client shows: control characters (CR, LF, NUL and tab included), the Unicode line and paragraph separators, the bidi controls U+202A to U+202E and U+2066 to U+2069, and any of `@`, `<`, `>`, `"`. A refused name is `422 VALIDATION_ERROR` with `details[].path` `/fromName`; the value is never echoed and nothing is queued. `from` stays the bare address everywhere else: the allowed-senders check, the DKIM domain and the envelope sender.

**Body composition** (#250): when the email has HTML and no text (after the template, if any, is rendered), a `text/plain` part is derived from the HTML at send time, so the message goes out as `multipart/alternative`; HTML without an `<html>` element is wrapped in a minimal HTML5 document at send time. Neither is stored: `html` and `text` in responses are what you sent. See [emails.md](emails.md#body-composition-250).

**Category** (`category`, #250):

- `transactional`: sent without `List-Unsubscribe` and `List-Unsubscribe-Post`. For receipts, password resets, alerts.
- `marketing`: must carry the per-recipient one-click unsubscribe link (#249), so it needs exactly one recipient (no `cc`, no `bcc`) and an `https://` `APP_BASE_URL` without a query. Otherwise `422 MARKETING_REQUIRES_ONE_CLICK`, and nothing is queued.
- Unset: as before, `List-Unsubscribe` as the domain settings and the recipient count allow. Any other value is `422 VALIDATION_ERROR`.

**Tags** (`tags`, #189):

- **At most 10 tags.**
- **Key:** 1 to 40 characters of `A-Z`, `a-z`, `0-9`, `_` and `-`. Keys are compared ignoring case: `Flow` and `flow` together are a duplicate and refused.
- **Value:** a string of 1 to 256 characters after trimming (the trimmed value is stored), in any script. Refused: control characters (CR, LF, NUL and tab included), the Unicode line and paragraph separators, the bidi controls (U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069) and lone surrogates.
- Template sends take tags too. `{}` is the same as no tags.

A refused tag is `422 VALIDATION_ERROR` with `details[].path` `/tags/<key>` (or `/tags` when the key itself is invalid, or there are more than 10); the message names the key only when it is valid and never echoes the value, and nothing is queued. Tags may hold your own identifiers (a customer or tenant id): BunMail logs tag keys only, never values.

**Scheduled sending** (`scheduledAt`, #539):

- **Format:** a date and time with an offset (RFC 3339): `2027-01-31T08:00:00Z` or `2027-01-31T08:00:00+01:00`. A time without an offset is refused, because the server cannot know which zone you mean.
- **Range:** in the future and at most **30 days** ahead. Anything else is `422 VALIDATION_ERROR` at `/scheduledAt`, and nothing is queued.
- **While it waits** the email is `queued` with `scheduledAt` set, `nextAttemptAt` equal to it and `attempts: 0`. List these with `GET /api/v1/emails?scheduled=true`; change the time, send now or cancel with the [three routes below](#patch-apiv1emailsidschedule). The content cannot be changed: cancel the email and send a new one.
- **Checked twice.** Every rule of a send applies when it is accepted. When it is due, the API key, its allowed senders, the suppression list and the sender domain are checked again; a send that would no longer be accepted becomes `failed` with the reason in `lastError` and an `email.failed` event. With `REQUIRE_VERIFIED_DOMAIN=true`, a domain whose DKIM record is not verified at that moment is retried like a temporary failure, since a DNS error can cause it.
- **Limit:** an API key may have `SCHEDULED_EMAILS_MAX_PER_API_KEY` emails waiting (default 1000); one more is `422 SCHEDULED_LIMIT_REACHED`.
- **Rate limit:** the send counts when it is scheduled, not when it goes out.
- **Retries** after a temporary failure run for `MAIL_RETRY_MAX_AGE_HOURS` from the scheduled time.
- Delivery starts within one queue poll (`QUEUE_POLL_INTERVAL_MS`, default 2 seconds) of the time, later when the queue is busy.
- Works on `/send` and per item on `/batch`, not on SMTP submission.

**Tracking** (`tracking`, #187). Opens are counted with a 1x1 pixel and clicks through a redirect on `APP_BASE_URL` (see [Public tracking endpoints](#public-tracking-endpoints-187)); the text part is never changed. Each kind (`opens`, `clicks`) is decided once, when the email is created:

- `false` always opts out.
- `true` asks for it, also on `transactional` mail. It is honoured only when every gate allows it; otherwise the email is queued untracked and `warnings` gets `tracking_disabled`.
- Unset follows the sender domain's opt-in (`trackOpens` / `trackClicks`, set by an admin), except `transactional` mail, which is not tracked.
- The gates: `TRACKING_ENABLED=true` on the server (off by default), a registered sender domain that opted in, exactly one recipient (one `to`, no `cc`, no `bcc`), and an `https://` `APP_BASE_URL`. No send can turn on what its domain has off, whatever the key's role.
- A non-boolean is `422 VALIDATION_ERROR`; an unknown key inside `tracking` is removed, like any unknown property of the body.

Email responses carry `tracking: { opens, clicks }` (the stored decision), `firstOpenedAt` and `firstClickedAt` (`null` until an event is recorded).

**Custom headers** (`headers`, #177): application headers (`X-*`) and threading headers (`In-Reply-To`, `References`). Header injection is blocked, and BunMail's own headers cannot be overridden:

- **Name:** RFC 5322 field name, printable ASCII without spaces or `:`, 1 to 64 characters.
- **Value:** no CR, LF, NUL or other control character (tab is allowed), at most 998 characters.
- **At most 20 headers**, at most **8 KB** of names plus values in total.
- **Case-insensitive:** `X-Foo` and `x-foo` together are a duplicate and refused.
- **Reserved** (any case): `From`, `Sender`, `To`, `Cc`, `Bcc`, `Reply-To`, `Subject`, `Date`, `Message-ID`, `Return-Path`, `Received`, `DKIM-Signature`, `Authentication-Results`, `Received-SPF`, `MIME-Version`, `List-Unsubscribe`, `List-Unsubscribe-Post`, `List-Id`, `Feedback-ID`, `Precedence`, `Auto-Submitted`, `Errors-To`, `Disposition-Notification-To`, `Return-Receipt-To`, and names starting with `Content-`, `ARC-`, `X-BunMail-` or `Resent-` (#422). Use the dedicated fields (`from`, `cc`, `replyTo`, ...) and the domain's unsubscribe settings instead.

A name or value with bad syntax, or more than 20 headers, fails validation (`422 VALIDATION_ERROR`); a reserved name, a duplicate or more than 8 KB is `422 INVALID_CUSTOM_HEADER`. Either way nothing is queued, and the error names the header (when its name is valid) but never echoes the value. Nodemailer may normalize a name's case on the wire (`X-Correlation-Id` is sent as `X-Correlation-ID`).

**Response:**

```json
{
  "success": true,
  "data": {
    "id": "msg_a1b2c3d4e5f6...",
    "from": "hello@example.com",
    "fromName": "Acme Support",
    "to": "user@example.com",
    "subject": "Welcome!",
    "status": "queued",
    "source": "api",
    "category": "transactional",
    "tags": { "flow": "welcome" },
    "attachments": [],
    "tracking": { "opens": false, "clicks": false },
    "firstOpenedAt": null,
    "firstClickedAt": null,
    "attempts": 0,
    "nextAttemptAt": "2026-03-15T12:00:00.000Z",
    "scheduledAt": null,
    "createdAt": "2026-03-15T12:00:00.000Z",
    "deliveryState": []
  },
  "warnings": ["spf_unverified", "dmarc_unverified"]
}
```

`warnings` (#245) lists why the email may fail authentication at the receiver, from the sender domain's stored DNS verification flags: `dkim_unverified`, `spf_unverified`, `dmarc_unverified` (that record of the registered domain is not verified), or, in development only, `domain_unregistered` (sent unsigned). It is `[]` when the domain is registered and all three records are verified. It also carries `tracking_disabled` (#187) when the send asked for tracking (`true`) that a gate keeps off (see Tracking above). The email is queued either way, unless `REQUIRE_VERIFIED_DOMAIN=true`, which refuses a domain whose DKIM record is still unverified after one inline DNS re-check (a failure is remembered for 5 minutes per domain) with `422 SENDER_DOMAIN_UNVERIFIED`.

**Errors specific to this endpoint:** `422 SENDER_DOMAIN_NOT_REGISTERED` (production, or `REQUIRE_VERIFIED_DOMAIN=true`: register the domain first), `422 SENDER_DOMAIN_UNVERIFIED` (`REQUIRE_VERIFIED_DOMAIN=true`: publish the domain's DKIM TXT record), `404 TEMPLATE_NOT_FOUND` (`templateId` is not a template of this key), `422 SUBJECT_REQUIRED` (no inline subject and no template), `422 BODY_REQUIRED` (neither html nor text, inline or from the template, #250), `422 INVALID_CUSTOM_HEADER` (a custom header is reserved, duplicated, or over the 8 KB total, #177), `422 IDEMPOTENCY_KEY_REUSED` (the `Idempotency-Key` was used with another body, #188), `422 MARKETING_REQUIRES_ONE_CLICK` (`category: "marketing"` with more than one recipient or without an https `APP_BASE_URL`, #250), `422 TOO_MANY_RECIPIENTS` (more than 50 `to` addresses, or more than 100 unique recipients across `to`, `cc` and `bcc`, #178), `422 TOO_MANY_ATTACHMENTS` (more than 10, #181), `422 ATTACHMENTS_TOO_LARGE` (over `ATTACHMENTS_MAX_TOTAL_MB` decoded, #181), `422 ATTACHMENT_TYPE_NOT_ALLOWED` (an executable, script or installer, by extension or content, with its `index`, #181), `413` (a body over the HTTP limit), `422 SCHEDULED_LIMIT_REACHED` (`SCHEDULED_EMAILS_MAX_PER_API_KEY` scheduled emails already waiting, #539), `422 VALIDATION_ERROR` (also for an invalid `fromName`, tag, attachment or `scheduledAt`, or a `from` that is not one bare address, with the field, `/tags/<key>` or `/attachments/<i>/<field>` in `details`), plus `RECIPIENT_SUPPRESSED`, `UNAUTHORIZED_SENDER`, `WORKSPACE_SUSPENDED` and `TEMPLATE_OUTPUT_TOO_LARGE` below. `429 DAILY_SEND_LIMIT_REACHED` or `429 MONTHLY_SEND_LIMIT_REACHED` when the email would take the workspace over its limit of recipients (#559): nothing is queued, and `Retry-After` gives the seconds until the count restarts. In a batch the items that fit are created and each of the others carries the code.

**Idempotency keys** (#188). Send an optional `Idempotency-Key` request header (the convention of [draft-ietf-httpapi-idempotency-key-header](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/), as Stripe and Resend use it) to make a send safe to retry after a timeout or a 5xx:

- **Value:** 1 to 255 printable ASCII characters (`0x21` to `0x7E`, so no spaces), for example a UUID or `order-1042-shipped`. Anything else, including an empty or repeated header, is `422 VALIDATION_ERROR` with `details[].path` `/idempotency-key`, and nothing is queued.
- **First request** with a key: sent as usual; the response is unchanged and is stored with the key.
- **Retry** with the same key and the same body: nothing is created or queued; the answer is the first response (same status, same email `id`, same `status` and `warnings` as they were then) plus the response header `Idempotent-Replayed: true`. Bodies are compared as canonical JSON, so member order does not matter, but any changed value does.
- **Same key, different body:** `422 IDEMPOTENCY_KEY_REUSED`, nothing is sent. Use a new key for a new message.
- **Scope:** keys belong to the calling API key; two keys never collide or see each other's responses.
- **Lifetime:** a key is remembered for `IDEMPOTENCY_KEY_TTL_HOURS` (default 24, 1 to 168) from its first use; after that it is reusable and a request with it sends again. The purge worker deletes expired keys.
- **Failed requests store nothing:** a send refused for any reason (validation, suppression, unauthorized sender, rate limit, unregistered domain, a server error) leaves no trace, so retrying with the same key after fixing the cause sends the email.
- **Concurrent duplicates:** parallel requests with the same key create exactly one email; one gets the fresh response, the others wait for it to commit and get the replay. None fails with a 500.
- **Replays keep working after the email is gone:** the stored response is a snapshot of the email as it was queued (not its delivery status now; read that with `GET /api/v1/emails/:id`). It holds no message content: a replay fills `subject`, `html`, `text` and `headers` from the email while it exists and is not in trash; after the email is trashed or purged, the replay returns the original ids and status with those four fields `null`. `fromName`, `category` (#250) and `tags` (#189) are kept in the snapshot: they label the send, they are not message content. So is the `attachments` metadata (#181), as the first response gave it (`available` included); the files themselves are never in the snapshot.
- **Rate limit:** a replay is still a request and counts toward the per-key rate limit.
- **REST only:** the SMTP submission server has no idempotency keys.

`nextAttemptAt` is set while `status` is `queued`: the earliest time the next delivery attempt can run. For a scheduled email (#539) it is `scheduledAt`. After a temporary failure (for example greylisting) it moves out with the retry backoff; it is `null` once the email is sending or done.

The `source` field is the ingress channel the email arrived through: `api` (this REST endpoint) or `smtp` (the SMTP submission server, #120).

**`deliveryState`** (#250) is on every email in a response: one entry per recipient domain, or per recipient when signed return paths (#236) or a partial `RCPT TO` rejection (#250) split the domain's group. It is `[]` until the first delivery attempt (so on the send response, and on a replayed send, which returns the snapshot as queued). Entries are sorted by `mx`, then by first recipient.

```json
"deliveryState": [
  {
    "mx": "gmail-smtp-in.l.google.com",
    "recipients": ["alice@gmail.com"],
    "status": "sent",
    "attempts": 1,
    "failureKind": null,
    "failureCode": null,
    "lastError": null,
    "tls": "starttls",
    "mtaSts": "enforce",
    "updatedAt": "2026-03-15T12:00:03.120Z"
  },
  {
    "mx": "mx.example.org",
    "recipients": ["bob@example.org"],
    "status": "retry",
    "attempts": 2,
    "failureKind": "soft",
    "failureCode": "4.7.0",
    "lastError": "421 4.7.0 Try again later",
    "tls": "plaintext",
    "mtaSts": null,
    "updatedAt": "2026-03-15T12:05:10.004Z"
  }
]
```

| Field | Description |
|-------|-------------|
| `mx` | MX host of the latest outcome: the one that accepted or answered, or the last one tried (the mailer fails over across MX hosts, #250); `null` while no MX host was reached (the recipient domain did not resolve, or no host could be connected to). |
| `recipients` | The addresses this entry delivers to. |
| `status` | `sent` (accepted), `retry` (temporary failure, retried on the backoff) or `failed` (terminal). |
| `attempts` | Attempts this entry has used. |
| `failureKind` | How the last failure's SMTP reply was classified: `hard`, `policy` (the receiver refused the sender, #246) or `soft`; `null` when there was no SMTP reply (connection, DNS or TLS failure) or no failure. |
| `failureCode` | The enhanced status code of that reply, e.g. `5.1.1`; `null` without one. |
| `lastError` | The last failure's message, as stored (the same text the email's `lastError` summarises). |
| `tls` | The latest SMTP session's encryption: `starttls`, `plaintext` (the MX did not offer STARTTLS, or refused it), or `null` (no session got ready, or an entry from before #250). STARTTLS needs TLS 1.2 or later; it is opportunistic and certificates are not verified, unless the recipient domain's MTA-STS policy is in enforce mode. |
| `mtaSts` | The recipient domain's MTA-STS policy mode on the latest attempt (#250): `enforce` (only the MX hosts the policy names, STARTTLS required, certificate verified; a TLS failure or no matching MX host is `retry`, never a bounce), `testing` (delivered as without a policy), or `null` (no policy, mode `none`, or an entry from before). See [emails.md](emails.md#mta-sts-250). |
| `updatedAt` | When the latest outcome happened; `null` on entries from before #250 that were never delivered. |


#### `POST /api/v1/emails/batch`

Queue 1 to 100 **distinct** emails in one request (#178): each item becomes its own email, with its own id, `Message-ID` and delivery. For one message to several people, use an array `to` on `/send` instead.

**Request Body:**

```json
{
  "emails": [
    { "from": "hello@example.com", "to": "alice@example.org", "subject": "Your receipt", "text": "..." },
    { "from": "hello@example.com", "to": ["bob@example.org", "carol@example.net"], "templateId": "tpl_...", "variables": { "name": "Bob" }, "idempotencyKey": "order-1042" }
  ]
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `emails` | array | Yes | 1 to 100 items. Each item is exactly a [`/send`](#post-apiv1emailssend) body (templates, `tags`, `headers`, `category`, `attachments` included) plus an optional `idempotencyKey`. |
| `emails[].idempotencyKey` | string | No | That item's idempotency key, with the [`/send` rules](#post-apiv1emailssend) (#188): 1 to 255 printable ASCII characters, scoped to the API key, shared with keys sent on `/send`. |

**Semantics:**

- **In order, independently.** Items are processed one after the other, in request order. Each is validated, checked (suppression, allowed senders, template, sender domain, caps) and created on its own, exactly as `/send` would; one invalid or refused item never fails the others, and an item created stays created whatever happens to a later one.
- **Always `200`** once the request itself is valid, with one result per item, in request order. A batch is not `207 Multi-Status`: one status code is simpler for clients, and each item's `success` flag carries its outcome. The request itself fails as a whole only when `emails` is missing, empty or over 100 items (`422 VALIDATION_ERROR`), on auth (`401`/`403`), on the rate limit (`429`), on the body limit (`413`), or with the header below.
- **Idempotency** is per item: an item with an `idempotencyKey` that was already used with the same item body replays its first result (`replayed: true`, nothing created); with another body that item fails with `IDEMPOTENCY_KEY_REUSED`. The `Idempotency-Key` header is **not supported** here: sending it is `422 IDEMPOTENCY_KEY_NOT_SUPPORTED`, nothing is processed; set `idempotencyKey` on each item instead.
- **Rate limit:** the batch counts as one request per item; see [Rate Limiting](#rate-limiting). Over the remaining budget, the whole batch is `429` and nothing is created.
- **Size:** attachments are capped per item (`ATTACHMENTS_MAX_TOTAL_MB` each), not per batch, but the HTTP body limit (see `/send`) caps the whole request and answers `413`. Split batches with large attachments into several requests.
- Unknown item properties are ignored, as on `/send`.

**Response:**

```json
{
  "success": true,
  "data": [
    { "index": 0, "success": true, "data": { "id": "msg_...", "to": "alice@example.org", "status": "queued", "...": "..." }, "warnings": [], "replayed": false },
    { "index": 1, "success": false, "error": "Recipient is on the suppression list. Remove the suppression first if this is intentional.", "code": "RECIPIENT_SUPPRESSED", "suppressionId": "sup_..." }
  ]
}
```

- A **created** item: `index`, `success: true`, `data` (the email, as `/send` returns it), `warnings` (#245) and `replayed`.
- A **failed** item: `index`, `success: false`, `error`, `code` (the code `/send` would answer: `VALIDATION_ERROR` with `details: [{ path, message }]` (paths inside the item, values never echoed), `RECIPIENT_SUPPRESSED` with `suppressionId`, `TOO_MANY_RECIPIENTS`, `UNAUTHORIZED_SENDER` with `sender`, `ATTACHMENT_TYPE_NOT_ALLOWED` with `attachmentIndex` (the attachment's index, renamed so it cannot clash with the item's), and so on), or `INTERNAL_ERROR` for an unexpected server error on that item (logged, nothing internal returned; the other items are unaffected).

---

#### `GET /api/v1/emails`

List emails for the authenticated API key with pagination.

**Query Parameters:**

| Param    | Type   | Default | Description                                  |
|----------|--------|---------|----------------------------------------------|
| `page`   | number | 1       | Page number (1-based, max 1,000,000)         |
| `limit`  | number | 20      | Items per page (1-100)                       |
| `status` | string | none    | Filter: `queued`, `sending`, `sent`, `failed`, `bounced`, `cancelled` |
| `scheduled` | `true` | none  | Only the scheduled emails still waiting for their time (#539), the next one due first |
| `source` | string | none    | Filter by ingress channel: `api` or `smtp` (#137) |
| `tag`    | string | none    | Filter by tag, `key:value` (#189). Repeatable, at most 10: every tag must match |

**Tag filter** (#189): `?tag=flow:password-reset` lists the emails carrying that tag; `?tag=flow:password-reset&tag=tenant:t_42` the ones carrying both (AND). The parameter is split on the **first** `:`, so a value may contain `:` (and `,`): `?tag=link:https://example.com:8443/a` matches the value `https://example.com:8443/a`. Matching is exact (no prefix or case folding). Key and value follow the send rules above; the value is trimmed. It composes with `status`, `source` and pagination (`pagination.total` counts the filtered set). A filter without `:`, with an invalid key or value, or more than 10 filters is `422 VALIDATION_ERROR` with `details[].path` `/tag`. The filter uses the GIN index `idx_emails_tags`. The trash list does not take it.

---

#### `GET /api/v1/emails/:id`

Get a single email by ID. Scoped to the authenticated API key. Trashed emails are excluded: fetch them via `GET /api/v1/emails/trash`. The response includes `headers`, the custom headers set on the send (`null` when none, #177), and `deliveryState`, the per-MX delivery outcomes with their TLS record (#250, see above); list responses carry both too.

---

#### `GET /api/v1/emails/:id/events`

The recorded opens and clicks of one email (open and click tracking, #187), **oldest first** (a timeline), paginated like the list: `?page=` (default 1) and `?limit=` (default 20, at most 100; over it is `422`). Scoped to the authenticated API key like `GET /api/v1/emails/:id`: an email of another key, a missing one or a trashed one is `404`. An email with tracking off simply has no events.

```json
{
  "success": true,
  "data": [
    { "type": "open", "occurredAt": "2026-11-07T10:00:00.000Z", "url": null, "linkPosition": null, "clientKind": "image_proxy", "machine": true },
    { "type": "click", "occurredAt": "2026-11-07T10:05:00.000Z", "url": "https://example.com/pricing", "linkPosition": 2, "clientKind": "unknown", "machine": false }
  ],
  "pagination": { "page": 1, "limit": 20, "total": 2 }
}
```

`url` is the click target without query string and fragment; `clientKind` is `image_proxy` (a mail provider's image proxy) or `unknown`; `machine` is a guess that no person caused the event. No IP address or user agent is stored. At most 20 opens and 50 clicks are recorded per email. Open counts are unreliable: Apple Mail Privacy Protection fetches images at delivery, proxies cache them, other clients block them, and link scanners click links. The same events reach webhooks as `email.opened` / `email.clicked`.

---

#### `PATCH /api/v1/emails/:id/schedule`

Move a scheduled email (#539) to another time while it waits.

```json
{ "scheduledAt": "2027-01-31T09:30:00+01:00" }
```

The [`scheduledAt` rules](#post-apiv1emailssend) of a send apply. Returns `200` with the updated email. `404` when the key has no such email (or it is in the trash). `409` with `code: "EMAIL_NOT_SCHEDULED"` when it is not waiting: it was never scheduled, the queue has started sending it, or it is already sent, failed or cancelled. The same two errors apply to the next two routes.

---

#### `POST /api/v1/emails/:id/send-now`

Send a waiting scheduled email as soon as possible. Its `scheduledAt` becomes the current time. No body. Like changing the time, it is `403 WORKSPACE_SUSPENDED` while the workspace is suspended (#558); cancelling is not.

---

#### `POST /api/v1/emails/:id/cancel`

Cancel a waiting scheduled email. No body. Its status becomes `cancelled`, which is final, its attachments are dropped and `email.cancelled` is sent to the key's webhooks. It cannot be undone.

---

#### `DELETE /api/v1/emails/:id`

Move an email to trash (soft-delete). A scheduled email still waiting is cancelled by it (#539), so restoring it never sends it. The email is automatically purged after `TRASH_RETENTION_DAYS` days unless restored. Returns `404` if not found or not owned by the calling key.

---

#### `POST /api/v1/emails/bulk-delete`

Bulk soft-delete. POST (not DELETE) because some HTTP clients/proxies strip request bodies on DELETE.

Request body:

```json
{ "ids": ["msg_a", "msg_b", "msg_c"] }
```

Response: `{ "success": true, "deleted": 3 }`. Up to 100 ids per call.

---

#### `GET /api/v1/emails/trash`

List emails currently in trash (newest-trashed first), scoped to the authenticated API key. Same pagination params as `GET /api/v1/emails`.

---

#### `POST /api/v1/emails/:id/restore`

Restore a trashed email: clears the deletion marker so it reappears in normal lists. `404` if the email isn't currently in trash.

---

#### `DELETE /api/v1/emails/:id/permanent`

Permanently delete a trashed email immediately. Only works on rows already in trash (protects against bypassing the soft-delete workflow). Irreversible.

---

#### `POST /api/v1/emails/trash/empty`

Permanently delete every trashed email for the calling API key. Returns `{ "success": true, "deleted": <count> }`.

---

#### `GET /api/v1/emails/tombstones`

List the post-purge audit snapshots (#34) of the calling key's hard-deleted emails: identifiers only (`id`, `messageId`, `fromAddress`, `toAddress`, `subject`, `status`, `sentAt`, `deletedAt`, `purgedAt`, and `attachments`: each file's `filename`, `contentType` and `size`, #181), never the body or a file. `toAddress` is the email's `to` list as stored: comma-separated when it had several (#178). Optional `?messageId=` (wrapped or unwrapped form) to trace a complaint or late bounce. Paginated; kept for `TOMBSTONE_RETENTION_DAYS` (default 90). See [docs/emails.md](emails.md#tombstones-34).

---

#### `GET /api/v1/emails/tombstones/:id`

A single tombstone by the original email id (`msg_...`). `404` when none exists for the calling key.

---

### Domains

All domain endpoints are prefixed with `/api/v1/domains`.

**Workspaces (#520).** An API key sees and manages only the domains of its own workspace (#508): the list shows them alone, and every `/:id` route on another workspace's domain answers `404 Domain not found`, as if it did not exist. A domain created through the API belongs to the key's workspace. Domain names stay unique on the instance, so registering a name another workspace owns is `409 DOMAIN_ALREADY_REGISTERED`.

#### `POST /api/v1/domains`

Register a new sender domain. Automatically generates a 2048-bit RSA keypair for DKIM signing.

**Request Body:**

| Field               | Type   | Required | Description                                                                                      |
|---------------------|--------|----------|--------------------------------------------------------------------------------------------------|
| `name`              | string | Yes      | Domain name (e.g. "example.com"), at most 255 characters. Normalised, then checked (#406): see below. |
| `unsubscribeEmail`  | string | No       | Mailbox emitted in `List-Unsubscribe: <mailto:...>`. Defaults to `unsubscribe@<name>` if omitted. |
| `unsubscribeUrl`    | string | No       | RFC 8058 one-click endpoint; must start with `https://`. When set, mail also carries `List-Unsubscribe-Post: List-Unsubscribe=One-Click`. Single-recipient mail carries BunMail's own per-recipient `/u/<token>` link instead when `APP_BASE_URL` is `https://` (#249). |
| `notifyEmail`       | string | No       | Address notified when inbound mail is received for this domain (#106). Use an external mailbox. Editable later from the dashboard; empty clears it. |
| `dkimSelector`      | string | No       | DKIM selector of the domain's key (#250): one lowercase DNS label, 1 to 63 characters, `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`. Defaults to `bunmail`. Anything else is `422`. |
| `trackOpens`        | boolean | No      | Open tracking opt-in for mail from this domain (#187). Default `false`. Also needs `TRACKING_ENABLED=true`; each send can opt out, and `transactional` mail is tracked only when the send asks. |
| `trackClicks`       | boolean | No      | Click tracking opt-in (#187), like `trackOpens`. |

**Response:**

```json
{
  "success": true,
  "data": {
    "id": "dom_a1b2c3d4e5f6...",
    "name": "example.com",
    "dkimSelector": "bunmail",
    "dkimDnsRecord": "v=DKIM1; k=rsa; p=MIIBIjAN...",
    "dkimPending": null,
    "dkimPrevious": null,
    "spfVerified": false,
    "dkimVerified": false,
    "dmarcVerified": false,
    "verifiedAt": null,
    "lastCheckedAt": null,
    "lastCheckResult": null,
    "unsubscribeEmail": null,
    "unsubscribeUrl": null,
    "notifyEmail": null,
    "trackOpens": false,
    "trackClicks": false,
    "trackingEpoch": 0,
    "mtaStsMode": "none",
    "dnsRecords": [
      {
        "type": "TXT",
        "host": "example.com",
        "value": "v=spf1 a:mail.example.com -all",
        "purpose": "SPF: authorizes this server to send for the domain",
        "optional": false,
        "note": "Already have an SPF record (...)? Add the a:mail.example.com term to it instead: ..."
      },
      { "type": "TXT", "host": "bunmail._domainkey.example.com", "value": "\"v=DKIM1; k=rsa; p=MIIBIjAN...\" \"...\"", "purpose": "...", "optional": false, "note": "..." },
      { "type": "TXT", "host": "_dmarc.example.com", "value": "v=DMARC1; p=none; rua=mailto:dmarc@example.com", "purpose": "...", "optional": false, "note": "..." },
      { "type": "A", "host": "mail.example.com", "value": "203.0.113.10", "purpose": "...", "optional": false, "note": "..." },
      { "type": "PTR", "host": "203.0.113.10", "value": "mail.example.com", "purpose": "...", "optional": false, "note": "..." },
      { "type": "MX", "host": "example.com", "value": "10 mail.example.com", "purpose": "...", "optional": true, "note": "..." }
    ],
    "dmarc": {
      "status": "missing",
      "ok": false,
      "reason": "No DMARC record at _dmarc.example.com",
      "warnings": [],
      "problems": [],
      "recordDomain": null,
      "inherited": false,
      "policy": null,
      "subdomainPolicy": null,
      "effectivePolicy": null,
      "pct": null,
      "adkim": null,
      "aspf": null,
      "rua": []
    },
    "mx": { "status": "elsewhere", "hosts": ["aspmx.l.google.com"] },
    "createdAt": "2026-03-15T12:00:00.000Z"
  }
}
```

The `unsubscribeEmail` / `unsubscribeUrl` fields shape the `List-Unsubscribe` header BunMail adds to every outbound message sent from this domain. See [docs/emails.md](emails.md#list-unsubscribe) for the resolution rules.

Every domain response also carries (#250):

- `dnsRecords`: the records to publish, each `{ type, host, value, purpose, optional, note?, pending? }`: SPF, DKIM (pre-split into quoted strings of at most 255 characters; `dkimDnsRecord` keeps the unsplit value), the pending key's DKIM record while a key rotation is pending (`pending: true`), a starting DMARC record, the A/AAAA and PTR records of `MAIL_HOSTNAME`, and an `optional` MX. See [docs/domains.md](domains.md#dns-records-to-publish-dnsrecords-250).
- `dmarc`: the current DMARC check. `status` is `pass`, `missing`, `multiple` (two or more records), `invalid` (no valid `p=`) or `error` (DNS failure); `ok` is true only for `pass`. `inherited` is true when the organizational domain's record applies, `effectivePolicy` is the policy receivers apply (`sp` when inherited and set, else `p`), `warnings` flag weak settings (`p=none`, `pct` below 100, no `rua`) and `problems` the invalid tag values. See [docs/domains.md](domains.md#dmarc-rules-250).
- `dkimPending` and `dkimPrevious` (DKIM key rotation): see [Key rotation](#post-apiv1domainsiddkimrotate) below. Both are `null` when no rotation is pending and none was completed. No private key, active or pending, is ever returned.
- `verifiedAt`: when SPF, DKIM and DMARC all passed; kept while they keep passing (or a lookup fails), `null` when not verified or after the domain flipped to failing (two definitive failures in a row). Before #250 it was set by every verify, whatever the result.
- `lastCheckedAt` and `lastCheckResult`: when the DNS checks last ran (by verify or the daily re-verification loop) and what each found: `{ spf, dkim, dmarc, checkedAt }`, each `{ status, reason }` with `status` `pass`, `fail` (record missing or wrong) or `unknown` (the lookup failed; it changes nothing). Both `null` before the first check. See [docs/domains.md](domains.md#scheduled-re-verification-250).
- `mx`: `{ status, hosts }`, where the domain's MX points: `here` (`MAIL_HOSTNAME`), `elsewhere`, `none` or `error`. Informational: nothing requires the MX to point at BunMail.
- `trackingEpoch` (#424): the tracking epoch of the domain's click links, `0` until the first [revocation](#post-apiv1domainsidtracking-revocation), then bumped by each one.
- `mtaStsMode` (#472): `none`, `testing` or `enforce`, the MTA-STS policy BunMail serves for the domain at `https://mta-sts.<domain>/.well-known/mta-sts.txt` while it is verified. Set with `PATCH`. While it is not `none`, `dnsRecords` also lists the `_mta-sts.<domain>` TXT record (`v=STSv1; id=<id>`, the id changes with the policy) and the `mta-sts.<domain>` host (`CNAME`), and `lastCheckResult` carries `mtaSts`. See [docs/inbound.md](inbound.md#mta-sts-policy-472).

`dmarc` and `mx` come from live DNS on `GET` (list and single) and on verify, cached for an hour (five minutes after an error). Each domain's DMARC and MX lookups run in parallel under one 5 s deadline, after which a status is `error`; a DNS failure never fails the request. The list looks up at most 8 domains at once. Create (`POST`), update (`PATCH`) and `DELETE` never wait on DNS: they return `dmarc` and `mx` as `null` (not checked yet), so a new domain shows `null` until the next `GET` or verify. The example above is a `GET` response.

---


The name is normalised (#406): trimmed, lowercased (DNS names are case-insensitive), one final dot dropped, and a Unicode IDN converted to its A-label (`bücher.example` is stored as `xn--bcher-kva.example`). It must then be a host name of at least two labels, each 1 to 63 letters, digits or inner hyphens, 253 characters at most, with a top label that is not all digits; anything else (a URL, a port, a space, a single label such as `localhost`, an empty label, an IP address) is refused with `422`, and nothing is stored:

```json
{
  "success": false,
  "error": "The domain name must be a host name such as example.com: at least two labels of 1 to 63 letters, digits or inner hyphens, 253 characters at most, with no scheme, port, path or spaces.",
  "code": "INVALID_DOMAIN_NAME"
}
```

Every lookup by name ignores case and normalises the name the same way, also for domains registered before that. Registering a name that already exists in any form (`Example.COM.` and `example.com` are the same domain) returns `409 DOMAIN_ALREADY_REGISTERED`. See [docs/domains.md](domains.md#domain-name-406).

#### `GET /api/v1/domains`

List the sender domains of the key's workspace (#520).

---

#### `GET /api/v1/domains/:id`

Get a single domain by ID.

---

#### `POST /api/v1/domains/:id/verify`

Trigger DNS verification for SPF, DKIM, and DMARC records. The result is stored with the same rules as the re-verification loop (#250): a failed lookup is `unknown` and changes nothing, a verified record stays verified until the second failure in a row, and `verifiedAt` is set only when all three pass.

**Response:**

```json
{
  "success": true,
  "data": { "...updated domain..." },
  "verification": {
    "spf": true,
    "dkim": false,
    "dmarc": true,
    "spfReason": "SPF passes for 203.0.113.10",
    "dkimReason": "No TXT record at bunmail._domainkey.example.com",
    "dmarcReason": "DMARC policy quarantine at _dmarc.example.com",
    "checks": {
      "spf": { "status": "pass", "reason": "SPF passes for 203.0.113.10" },
      "dkim": { "status": "fail", "reason": "No TXT record at bunmail._domainkey.example.com" },
      "dmarc": { "status": "pass", "reason": "DMARC policy quarantine at _dmarc.example.com" },
      "checkedAt": "2026-10-19T12:00:00.000Z"
    }
  }
}
```

`spf` is true only when the domain publishes exactly one SPF record that gives `pass` for every sending IP of this server (`MAIL_PUBLIC_IP`, or the A/AAAA records of `MAIL_HOSTNAME`), evaluated per RFC 7208 (#247). `spfReason` says why it passed or failed (no record, two records, a placeholder, more than 10 lookups, `fail`/`softfail` for an IP, a temporary DNS failure).

`dmarc` is true only when exactly one `v=DMARC1` record with a valid `p=` applies, at `_dmarc.<domain>` or inherited from the organizational domain; `p=none` passes (#250). `dmarcReason` says why. The domain's `dmarc` field carries the parsed record.

For a domain whose `mtaStsMode` is not `none` (#472), `checks` also has `mtaSts` (`{ status, reason }`): `pass` when `_mta-sts.<domain>` announces the current policy id and fetching `https://mta-sts.<domain>/.well-known/mta-sts.txt` as a sender does (verified certificate, no redirects) returns BunMail's policy; `fail` otherwise; `unknown` when the TXT lookup failed. It never affects `spf`, `dkim`, `dmarc` or `verifiedAt`. The policy is served only while the domain is verified, so the first verify of a new domain reports the fetch as failed.

---

#### `PATCH /api/v1/domains/:id`

Edit the domain's `List-Unsubscribe` overrides (#243), its open and click tracking opt-in (#187) and its MTA-STS mode (#472). Omitted fields stay unchanged; `null` clears an unsubscribe override (back to `unsubscribe@<name>`, or no one-click URL). Recorded in the audit log as `domain.updated` with the field names.

| Field              | Type           | Required | Description |
|--------------------|----------------|----------|-------------|
| `unsubscribeEmail` | string \| null | No       | Mailbox for `List-Unsubscribe: <mailto:...>` |
| `unsubscribeUrl`   | string \| null | No       | One-click endpoint, `https://` only |
| `trackOpens`       | boolean        | No       | Open tracking opt-in (#187); `true` or `false` only. Applies to mail created afterwards: queued mail keeps its stored decision |
| `trackClicks`      | boolean        | No       | Click tracking opt-in (#187), like `trackOpens` |
| `mtaStsMode`       | string         | No       | `none`, `testing` or `enforce` (#472): the MTA-STS policy served for the domain while it is verified. Anything else is a `422`. Served (or withdrawn) at once on this replica, within 30 s on others |

Returns the updated domain, or `404` if it doesn't exist.

---

#### `DELETE /api/v1/domains/:id`

Delete a domain (hard delete).

---

#### `POST /api/v1/domains/:id/dkim/rotate`

Start a DKIM key rotation (#250). Generates a new 2048-bit RSA key under a dated selector `bm<YYYYMMDD>` (UTC; `-2`, `-3`, ... when that name is the current or previous selector) and stores it as pending. **Mail stays signed with the current key** until the rotation is completed.

**Response:**

```json
{
  "success": true,
  "data": {
    "...domain...": "...",
    "dkimSelector": "bunmail",
    "dkimPending": {
      "selector": "bm20261019",
      "host": "bm20261019._domainkey.example.com",
      "dnsRecord": "v=DKIM1; k=rsa; p=MIIBIjAN...",
      "createdAt": "2026-10-19T09:00:00.000Z"
    }
  },
  "dnsRecord": {
    "type": "TXT",
    "host": "bm20261019._domainkey.example.com",
    "value": "\"v=DKIM1; k=rsa; p=MIIBIjAN...\" \"...\"",
    "purpose": "DKIM (pending rotation): the next key, published before the switch",
    "optional": false,
    "pending": true,
    "note": "..."
  }
}
```

`dnsRecord` is the TXT record to publish **next to** the current one, split into quoted strings of at most 255 characters; it is also in `data.dnsRecords`. `409 DKIM_ROTATION_PENDING` when a rotation is already pending; `404` for an unknown domain.

---

#### `POST /api/v1/domains/:id/dkim/rotate/complete`

Switch to the pending key (#250). BunMail looks up `<pending selector>._domainkey.<domain>` and compares it with the pending public key, as verify does. When it matches, one transaction makes the pending key the active one (`dkimSelector` becomes the pending selector, `dkimVerified` becomes `true`) and returns the old selector as `dkimPrevious`:

```json
"dkimPrevious": {
  "selector": "bunmail",
  "host": "bunmail._domainkey.example.com",
  "dnsRecord": "v=DKIM1; k=rsa; p=MIIBIjAN...",
  "rotatedAt": "2026-10-19T09:30:00.000Z",
  "advice": "Keep its DNS record published for at least 7 days after the switch, then remove it."
}
```

`dkimPrevious` is informational: BunMail never signs with it (its private key is dropped at the switch). Otherwise nothing changes and the answer is `409` with a `code`:

- `DKIM_PENDING_NOT_PUBLISHED`: the record is missing, carries another key, or the lookup failed; `error` says which.
- `DKIM_NO_PENDING_ROTATION`: no rotation is pending.
- `DKIM_PENDING_KEY_UNREADABLE`: the pending private key does not decrypt with `DKIM_ENCRYPTION_KEY`; cancel and start again.

`POST /api/v1/domains/:id/verify` never completes a rotation on its own.

---

#### `DELETE /api/v1/domains/:id/dkim/rotate`

Cancel the pending rotation (#250): the pending key is dropped, the active key is untouched. `409 DKIM_NO_PENDING_ROTATION` when none is pending; `404` for an unknown domain.

---

#### `POST /api/v1/domains/:id/tracking-revocation`

Revoke every click tracking link already sent from the domain (#424). No body. Bumps the domain's tracking epoch, which every click link's MAC covers: links of the old epoch (and links sent before #424) then answer the invalid-link `404` instead of redirecting, at once on the replica that handled the request and within 30 seconds on the others. Links in mail sent afterwards work; open pixels are not affected. It cannot be undone. Recorded in the audit log as `domain.tracking_links_revoked` with the new epoch.

Returns the updated domain (`trackingEpoch` is the new value; `dmarc` and `mx` are `null`, like the DKIM rotation routes), `404` for an unknown domain, or `409 TRACKING_EPOCH_EXHAUSTED` when the epoch is already at its highest value (2^31 - 1; nothing changes). Admin keys only, like every domain route. A revocation does not stop a key from minting new links: revoke the abusing key (or set `trackClicks: false`) first.

```json
{ "success": true, "data": { "id": "dom_a1b2c3d4e5f6...", "...domain...": "...", "trackingEpoch": 1 } }
```

---

### Templates

All template endpoints are prefixed with `/api/v1/templates`.

#### `POST /api/v1/templates`

Create a new email template.

**Request Body:**

| Field       | Type     | Required | Description                              |
|-------------|----------|----------|------------------------------------------|
| `name`      | string   | Yes      | Human-readable name                      |
| `subject`   | string   | Yes      | Subject template (supports `{{vars}}`)   |
| `html`      | string   | No       | HTML body template (max 5 MB)            |
| `text`      | string   | No       | Plain text body template (max 5 MB)      |
| `variables` | string[] | No       | Variable names (max 100, each `^\w+$`, max 100 chars) |

---

#### `GET /api/v1/templates`

List templates for the authenticated API key, oldest first. Paginated (#258): optional `page` and `limit` (default and maximum `100`, see [Pagination](#pagination)); the response carries `pagination: { page, limit, total }`.

---

#### `GET /api/v1/templates/:id`

Get a template by ID.

---

#### `PUT /api/v1/templates/:id`

Update a template. Only provided fields are changed.

---

#### `DELETE /api/v1/templates/:id`

Delete a template.

---

### Webhooks

All webhook endpoints are prefixed with `/api/v1/webhooks`.

#### `POST /api/v1/webhooks`

Register a new webhook endpoint.

**Request Body:**

| Field    | Type     | Required | Description                                        |
|----------|----------|----------|----------------------------------------------------|
| `url`    | string   | Yes      | HTTPS endpoint URL                                 |
| `events` | string[] | Yes      | Events to subscribe to (min 1)                     |

Allowed events: `email.queued`, `email.cancelled` (#539), `email.sent`, `email.failed`, `email.bounced`, `email.complained`, `email.received`, `email.unsubscribed` (#249), `email.opened`, `email.clicked` (#187), `domain.verification_failed`, `domain.verified` (#250)

Events are delivered only for the requesting key's own emails. `email.received` (inbound mail) and the domain events are admin-only, and reach only admin keys of the workspace that received the mail or owns the domain (#521): a restricted key subscribing to one gets `403` with `code: "INBOUND_EVENTS_REQUIRE_ADMIN"`.

A key may have at most `WEBHOOKS_MAX_PER_API_KEY` webhooks (default 10, #258). One more gets `422` with `code: "WEBHOOK_LIMIT_REACHED"`; webhooks that already exceed the cap are kept.

**Response includes `secret`**: shown once, used for HMAC signature verification.

---

#### `GET /api/v1/webhooks`

List webhooks for the authenticated API key, oldest first. Secrets are not included. Paginated (#258): optional `page` and `limit` (default and maximum `100`, see [Pagination](#pagination)); the response carries `pagination: { page, limit, total }`.

---

#### `DELETE /api/v1/webhooks/:id`

Delete a webhook. Its delivery history is deleted with it.

---

#### `GET /api/v1/webhooks/:id/deliveries`

List the delivery attempts of one of the calling key's webhooks (#30), newest first. Optional `?status=pending|delivered|failed`. Paginated; `404` for a webhook of another key.

---

#### `GET /api/v1/webhooks/deliveries/:deliveryId`

A single delivery with its payload and the last response (status and a 2 KB body preview).

---

#### `POST /api/v1/webhooks/deliveries/:deliveryId/replay`

Replay a delivery: it goes back to `pending` with its attempts reset, and the worker sends it on its next tick. See [docs/webhooks.md](webhooks.md#delivery-behavior).

At most 5 replays per delivery per hour (#258): one more gets `429` with a `Retry-After` header (seconds) and `code: "REPLAY_LIMIT_REACHED"`.

---

### Inbound

All inbound endpoints are prefixed with `/api/v1/inbound`.

**Workspaces (#521).** A key sees and changes only its own workspace's received mail: another workspace's email is `404`, its id as `after` is `CURSOR_NOT_FOUND`, and the bulk and empty-trash routes skip it. Mail belongs to the workspace that owns the recipient's domain; a message sent to two workspaces is a separate email in each, listing only that workspace's `envelopeRecipients`.

#### `GET /api/v1/inbound`

List received emails (paginated, newest first).

**Query Parameters:**

| Param   | Type   | Default | Description           |
|---------|--------|---------|-----------------------|
| `page`  | number | 1       | Page number (max 1,000,000) |
| `limit` | number | 20      | Items per page (1-100)|

**Catch-up polling (#507).** A consumer that keeps its own copy of inbound mail (and may miss `email.received` webhooks while it is down: BunMail stops retrying after 5 attempts over about 81 minutes) pages through what it missed with a cursor instead of `page`:

| Param   | Type   | Description |
|---------|--------|-------------|
| `after` | string | An inbound id, the last one the consumer processed: returns the mail received after it. |
| `since` | string | An ISO 8601 date-time: returns the mail received after that instant (for the first sync, or after losing the cursor). |

With either one, results come **oldest first** (by received time, then id, so mail received in the same instant is never skipped or repeated) and the response is `pagination: { limit, nextAfter }`: pass `nextAfter` as the next `after` until it is `null`. Trashed mail is left out, but a trashed `after` still works. Errors, all `422`: `CURSOR_NOT_FOUND` when the `after` message no longer exists (restart with `since`); `INVALID_LIST_QUERY` for `after` with `since`, or either with `page`; `VALIDATION_ERROR` for a malformed value.

```http
GET /api/v1/inbound?after=inb_8f2c...&limit=100
```

```json
{ "success": true, "data": [ ... ], "pagination": { "limit": 100, "nextAfter": "inb_91ab..." } }
```

Each item carries `to` and `envelopeRecipients` (#506):

- `to`: the first address of the message's `To:` header (the envelope recipient when it has none). The sender writes that header, so use it for display only.
- `envelopeRecipients`: every address the message was accepted for (RCPT TO), lowercased and deduplicated, in the order the sending server gave them. BCC recipients and aliases appear here and nowhere in the headers. Route or match mailboxes on this field. `[]` for mail received before BunMail stored it.

And who delivered it (#585), as the SMTP session saw it:

- `from`: the first address of the message's `From:` header (the envelope sender when it has none). The sender writes that header, so use it for display only.
- `envelopeFrom`: the envelope sender (MAIL FROM). `""` is the null sender (`<>`) of bounces and other automatic mail.
- `remoteIp`: the IP address of the server that connected, IPv4 or IPv6.
- `helo`: the name that server gave in HELO/EHLO, lowercased. It is a claim: nothing checks it.

Use these to check SPF, IP blocklists or spam, and never the `Received` or `Return-Path` headers of the raw message: BunMail does not add its own, so all of them come from the sender's side. All three are `null` for mail received before BunMail stored them.

---

#### `GET /api/v1/inbound/:id`

Get a received email by ID. Trashed inbound emails are excluded: fetch them via `GET /api/v1/inbound/trash`. The response carries `attachments` (#486), the same entries as `GET /api/v1/inbound/:id/attachments`.

---

#### `GET /api/v1/inbound/:id/attachments`

List the attachments of a received email (#486), parsed from its stored raw message, in MIME order. Each entry: `position` (0-based, the download key), `filename` (the sender's, or `attachment-<n>` when the part has none), `contentType` (as the sender declared it), `size` (decoded bytes) and `contentId` (an inline part's Content-ID, else `null`). Empty when the message has none. `404` when the email does not exist or is trashed.

---

#### `GET /api/v1/inbound/:id/attachments/:position`

Download one attachment (#486). Always `application/octet-stream` with `Content-Disposition: attachment` (RFC 5987 filename), `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'` and `Cache-Control: no-store`, whatever the file is: the sender chose both the bytes and the type. `404` for an unknown or trashed email, or a position that is not a number of at most three digits or has no attachment.

---

#### `GET /api/v1/inbound/:id/raw`

The received message exactly as it arrived (#513): the RFC 5322 source with every header and MIME part, byte for byte (`raw_message_bytes`; mail received before #493 returns its stored text as UTF-8). Use it to keep your own copy of a message (signatures such as DKIM, S/MIME or PGP still verify); the parsed `html` and `text` are on `GET /api/v1/inbound/:id`. Served as `Content-Type: message/rfc822` with `Content-Disposition: attachment; filename*=UTF-8''<id>.eml` (RFC 5987, like attachment downloads), `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'` and `Cache-Control: no-store`, so a browser never renders it. `404` for an unknown or trashed email. Admin keys only.

```bash
curl -H "Authorization: Bearer $KEY" -o message.eml https://mail.example.com/api/v1/inbound/inb_.../raw
```

---

#### `DELETE /api/v1/inbound/:id`

Move an inbound email to trash (soft-delete). Auto-purged after `TRASH_RETENTION_DAYS` days unless restored.

---

#### `POST /api/v1/inbound/bulk-delete`

Bulk soft-delete inbound emails by IDs. Body: `{ "ids": ["inb_a", "inb_b"] }`. Up to 100 per call.

---

#### `GET /api/v1/inbound/trash`

List trashed inbound emails (newest-trashed first). Same pagination params as `GET /api/v1/inbound`.

---

#### `POST /api/v1/inbound/:id/restore`

Restore a trashed inbound email.

---

#### `DELETE /api/v1/inbound/:id/permanent`

Permanently delete a trashed inbound email immediately. Irreversible.

---

#### `POST /api/v1/inbound/trash/empty`

Permanently delete every trashed inbound email. Returns `{ "success": true, "deleted": <count> }`.

---

### DMARC Reports

DMARC aggregate (`rua`) reports parsed from inbound XML attachments. See [docs/dmarc-reports.md](dmarc-reports.md) for the ingest pipeline.

> **Admin-only.** Reports cover whole domains (sending IPs, volumes, authentication results), so a restricted key gets `403 ADMIN_REQUIRED`, like `/api/v1/domains` and `/api/v1/inbound`. An admin key sees its own workspace's reports only (#521); another's is `404`.

#### `GET /api/v1/dmarc-reports`

List parsed reports (paginated, newest report-end-date first).

**Query Parameters:**

| Param    | Type   | Default | Description                       |
|----------|--------|---------|-----------------------------------|
| `page`   | number | 1       | Page number (max 1,000,000)       |
| `limit`  | number | 20      | Items per page (1-100)            |
| `domain` | string | none    | Filter by reporting policy domain |

Each row carries the report-level metadata (`orgName`, `orgEmail`, `domain`, `dateBegin`, `dateEnd`, `policyP`, `policyPct`, `receivedAt`). Per-source-IP records are returned only by the detail endpoint.

---

#### `GET /api/v1/dmarc-reports/:id`

Get a single report with its per-source-IP records and computed alignment totals (`messages`, `dkimAligned`, `spfAligned`, `bothAligned`).

---

### API Keys

All API key endpoints are prefixed with `/api/v1/api-keys`.

> **Admin-only (#130).** Every route here requires an **admin** key; a restricted key gets `403 ADMIN_REQUIRED`. The same gate applies to `/api/v1/domains`, `/api/v1/inbound` and `/api/v1/dmarc-reports`. `is_admin` is shown in responses but is **not settable via the API**, only from the dashboard. See [docs/api-keys.md](api-keys.md#admin-vs-restricted-keys-130).

> **Ownership (#219).** Keys, templates, webhooks and domains created through the API belong to the dashboard user who owns the calling key (its `createdByUserId`; `null` = the owner). Key responses carry `createdByUserId` and `disabledReason` (`revoked`, `creator_deactivated`, `creator_removed`, or `null` while active). A key disabled because its user was deactivated or removed, or whose user is deactivated, is rejected with `401` like a revoked one. `POST /api/v1/api-keys` with a calling key whose user is deactivated or gone is refused with `403` and `code: "API_KEY_CREATOR_INACTIVE"`.

#### `POST /api/v1/api-keys`

Create a new API key. The raw key is returned **once**: store it securely.

**Request Body:**

| Field            | Type     | Required | Description                        |
|------------------|----------|----------|------------------------------------|
| `name`           | string   | Yes      | Human-readable label (1-100 chars) |
| `allowedSenders` | string[] | No       | Allowlist of `From` addresses this key may send from (#126). Omit or `[]` = unrestricted. Each must be a valid email; max 100. |

The response includes `allowedSenders`, and `createdByUserId` (the calling key's, #219).

---

#### `GET /api/v1/api-keys`

List the API keys of the calling key's workspace (active and revoked). Key hashes are never exposed. An admin key is admin of its own workspace only (#521): `PATCH` and `DELETE` on another workspace's key are `404`, and a created key belongs to the caller's workspace.

---

#### `PATCH /api/v1/api-keys/:id`

Update a key's `name` and/or `allowedSenders` (#126). Both optional, only provided fields change. `allowedSenders` **replaces** the whole list (add an address by including it, remove one by omitting it; `[]` clears it back to unrestricted). Returns the serialized key, or `404` if not found.

**Request Body:**

| Field            | Type     | Required | Description                    |
|------------------|----------|----------|--------------------------------|
| `name`           | string   | No       | New label (1-100 chars)        |
| `allowedSenders` | string[] | No       | New allowed-senders list       |

---

#### `DELETE /api/v1/api-keys/:id`

Revoke an API key (soft delete). The key stops working everywhere at once: REST calls, sending over an already-open SMTP submission session, and its webhooks (no further events, queued deliveries are failed).

---

### Suppressions

Per-API-key suppression list: addresses we refuse to send to. See [`docs/suppressions.md`](suppressions.md) for scoping rules, the bounce-handling roadmap, and the schema.

All endpoints are prefixed with `/api/v1/suppressions`.

#### `POST /api/v1/suppressions`

Manually add an address. Idempotent: re-suppressing an existing `(api_key, email)` upserts the row, except over a permanent `complaint` (#191): that row is left as it is and returned (`reason: "complaint"` in the response). Delete it first to replace it.

**Body:**

```json
{
  "email": "user@example.com",
  "reason": "manual",
  "expiresAt": null
}
```

| Field | Type | Notes |
|---|---|---|
| `email` | string | Required. Validated against the `email` format. |
| `reason` | `"bounce" \| "complaint" \| "manual" \| "unsubscribe"` | Defaults to `"manual"`. |
| `expiresAt` | ISO-8601 datetime or `null` | Optional. `null` (default) = permanent. |

**Response:** the serialized suppression row.

#### `GET /api/v1/suppressions`

Paginated list, scoped to the calling API key.

**Query params:** `page` (default `1`), `limit` (default `20`, max `100`), `email` (optional exact-match filter).

#### `GET /api/v1/suppressions/:id`

Returns a single suppression. 404 if it doesn't exist or belongs to a different key.

#### `DELETE /api/v1/suppressions/:id`

Hard-deletes the suppression. The recipient becomes eligible for sends from this API key immediately.

#### Send-time rejection

When `POST /api/v1/emails/send` is called with a recipient on the suppression list (any `to` address, #178, or any `cc` or `bcc` address), the response is (a batch item carries the same fields, with its `index`):

```http
HTTP/1.1 422 Unprocessable Entity

{
  "success": false,
  "error": "Recipient is on the suppression list. Remove the suppression first if this is intentional.",
  "code": "RECIPIENT_SUPPRESSED",
  "suppressionId": "sup_a1b2c3..."
}
```

No row is inserted into `emails`, no queue entry is created. With `SUPPRESSIONS_SHARED_HARD=true` (#250) the same response is returned for an address another API key holds an automatic permanent hard bounce or verified feedback-loop complaint for, with `"suppressionId": null`: that row is not the caller's, so it is never named. See [suppressions.md](suppressions.md#shared-hard-suppressions-suppressions_shared_hard-250).

### SMTP Submission

Usage stats + quota status for the SMTP **submission** server (#120/#123): the AUTH-required SMTP listener that lets apps send *through* BunMail. The server itself has no HTTP routes; this is the one read-only REST surface. Full setup: [`docs/smtp-submission.md`](smtp-submission.md).

#### `GET /api/v1/smtp-submission/stats`

Per-day accepted/rejected counts for messages the calling API key sent via SMTP submission, plus the key's daily-quota status. Scoped to the calling key.

**Query Parameters:**

| Param  | Type   | Default | Description                                      |
|--------|--------|---------|--------------------------------------------------|
| `days` | number | 30      | Trailing UTC-day window (inclusive of today), 1 to 365 |

**Response:**

```json
{
  "success": true,
  "data": {
    "window": { "days": 30 },
    "quota": { "daily": 1000, "usedToday": 42, "remaining": 958 },
    "totals": { "accepted": 1234, "rejected": 7 },
    "daily": [{ "day": "2026-07-19", "accepted": 42, "rejected": 0 }]
  }
}
```

`quota.daily` and `quota.remaining` are `null` when quotas are disabled (`SMTP_SUBMISSION_DAILY_QUOTA=0`). Days with no activity are omitted from `daily`.

## Error Response Format

All error responses follow this shape:

```json
{
  "success": false,
  "error": "Human-readable error message"
}
```

Some responses carry additional structured fields: e.g. suppression-list rejection is `422` with `code: "RECIPIENT_SUPPRESSED"` + `suppressionId` (pivot to `DELETE /api/v1/suppressions/:id`; `null` for a shared suppression of another key, #250); a sender-authorization rejection (#126) is `403` with `code: "UNAUTHORIZED_SENDER"` + `sender` (the `From` that was rejected: add it to the key's `allowedSenders` via `PATCH /api/v1/api-keys/:id` if intended).

| Status | Meaning                                         |
|--------|-------------------------------------------------|
| 400    | Malformed request body, e.g. invalid JSON (`INVALID_BODY`) |
| 401    | Missing or invalid token, or the sending key was revoked (`API_KEY_REVOKED`) |
| 403    | Authenticated but not permitted: `From` not in the key's allowed-senders list (`UNAUTHORIZED_SENDER`), or a send from a suspended workspace, which can still read everything (`WORKSPACE_SUSPENDED`, #558), or a workspace that already has as many domains (`DOMAIN_LIMIT_REACHED`) or active API keys (`API_KEY_LIMIT_REACHED`) as the [limits set by the instance operator](workspaces.md#limits-559) allow (#559), or a restricted key calling an admin-only endpoint (`ADMIN_REQUIRED`, #130), or a restricted key subscribing a webhook to `email.received`, `domain.verified` or `domain.verification_failed` (`INBOUND_EVENTS_REQUIRE_ADMIN`), or creating an API key with a key whose dashboard user is deactivated or removed (`API_KEY_CREATOR_INACTIVE`, #219) |
| 404    | Resource not found, or a send's `templateId` is not a template of the calling key (`TEMPLATE_NOT_FOUND`, #245) |
| 413    | Request body larger than the limit, rejected before it is read: 12 MiB plus the base64 of `ATTACHMENTS_MAX_TOTAL_MB` plus 64 KiB (about 19.3 MB with the default 5 MB, #181) |
| 422    | Validation error: `VALIDATION_ERROR` with `details: [{ path, message }]` (the submitted values are never echoed), a webhook URL rejected by the SSRF guard (`WEBHOOK_URL_BLOCKED`, #128; an admin key may use the [internal hosts the operator trusts](webhooks.md#trusted-internal-hosts-538)), a rendered template over its size limit (`TEMPLATE_OUTPUT_TOO_LARGE`), or a send refused on its sender, subject or body (#245, #250): `SENDER_DOMAIN_NOT_REGISTERED`, `SENDER_DOMAIN_UNVERIFIED` (`REQUIRE_VERIFIED_DOMAIN=true`), `SUBJECT_REQUIRED` or `BODY_REQUIRED`, or a suppressed recipient (`RECIPIENT_SUPPRESSED`), or on a custom header (`INVALID_CUSTOM_HEADER`, #177), or an `Idempotency-Key` reused with another body (`IDEMPOTENCY_KEY_REUSED`, #188), or a `marketing` send that cannot carry the one-click unsubscribe link (`MARKETING_REQUIRES_ONE_CLICK`, #250), or a send over the recipient caps (`TOO_MANY_RECIPIENTS`, #178), or an `Idempotency-Key` header on the batch endpoint (`IDEMPOTENCY_KEY_NOT_SUPPORTED`, #178), or a send refused on its attachments (`TOO_MANY_ATTACHMENTS`, `ATTACHMENTS_TOO_LARGE`, `ATTACHMENT_TYPE_NOT_ALLOWED`, #181), or a scheduled send past `SCHEDULED_EMAILS_MAX_PER_API_KEY` (`SCHEDULED_LIMIT_REACHED`, #539), or a webhook create past `WEBHOOKS_MAX_PER_API_KEY` (`WEBHOOK_LIMIT_REACHED`, #258), or a DKIM selector that is not one lowercase DNS label (`VALIDATION_ERROR` on `POST /api/v1/domains`; `INVALID_DKIM_SELECTOR` from the service, #250), or a domain name that is not a host name once normalised (`INVALID_DOMAIN_NAME` on `POST /api/v1/domains`, #406) |
| 409    | `DOMAIN_ALREADY_REGISTERED`: `POST /api/v1/domains` with a name already registered, compared case-insensitively after normalisation (#406); a DKIM key rotation step refused on the domain's state (#250): `DKIM_ROTATION_PENDING`, `DKIM_NO_PENDING_ROTATION`, `DKIM_PENDING_NOT_PUBLISHED`, `DKIM_PENDING_KEY_UNREADABLE`; a change of a scheduled email that is not waiting (`EMAIL_NOT_SCHEDULED`, #539) |
| 429    | Rate limit exceeded, a delivery replayed 5 times this hour (`REPLAY_LIMIT_REACHED`, #258), or a send over the workspace's limit of recipients per day or month (`DAILY_SEND_LIMIT_REACHED`, `MONTHLY_SEND_LIMIT_REACHED`, #559, see [workspaces.md](workspaces.md#limits-559)); all send `Retry-After` |
