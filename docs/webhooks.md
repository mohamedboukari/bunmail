# Webhooks Module

Sends real-time event notifications to registered HTTP endpoints when email status changes.

## URL requirements & SSRF guard (#128)

Because BunMail fetches webhook URLs server-side (and the response is readable via the delivery API), URLs are validated at **creation** and re-validated **before every delivery attempt**:

- Must be **`https`**. To allow plaintext `http` targets, set `WEBHOOK_ALLOW_INSECURE_HTTP=true` (the private-range block below still applies). The one exception to both rules is a [trusted internal host](#trusted-internal-hosts-538).
- The host is **DNS-resolved**, and the URL is **rejected if any resolved address is private/loopback/link-local/ULA/CGNAT/metadata**: `127.0.0.0/8`, `10/8`, `172.16/12`, `192.168/16`, `169.254/16` (incl. `169.254.169.254`), `100.64/10`, `::1`, `fc00::/7`, `fe80::/10`, `fec0::/10`, `ff00::/8`, the local-use NAT64 prefix `64:ff9b:1::/48`, scoped addresses (with a zone id), and IPv6 addresses that embed one of these IPv4 ranges (IPv4-mapped, IPv4-compatible, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`; dotted or hex-group notation alike).
- **The request goes to the validated address.** At delivery the host is resolved once, and the POST is sent to the address that passed the check, not to the name; if the request URL cannot carry exactly that address, the attempt fails. The receiver still sees its own host name: the `Host` header carries the configured host (and port), and for `https` the host name is sent as SNI and the certificate is verified against it before the request is sent. When a name has both IPv4 and IPv6 addresses, IPv4 is used. Each attempt opens a fresh connection.
- **Redirects are not followed** (`redirect: "manual"`): a 3xx counts as a failed delivery, so it can't bounce into an internal address.

A rejected URL at create time returns **HTTP 422** `{ "code": "WEBHOOK_URL_BLOCKED" }`. A URL that only becomes internal later (DNS rebinding, or a row created before this guard) is caught at delivery time and recorded as a failed attempt.

### Trusted internal hosts (#538)

A receiver on the same Docker or private network (for example `bunmail-mailbox`) resolves to a private address, so the guard refuses it. The operator can name such receivers in `WEBHOOK_TRUSTED_INTERNAL_HOSTS`, a comma-separated list of exact `host:port` pairs:

```bash
WEBHOOK_TRUSTED_INTERNAL_HOSTS=mailbox:8080
# several, an IP address, an IPv6 address
WEBHOOK_TRUSTED_INTERNAL_HOSTS=mailbox:8080,10.0.0.5:9000,[fd12::1]:8080
```

The webhook URL is then `http://mailbox:8080/<path>`. The rules:

- **Exact match only.** No wildcards, no address ranges, and the port counts: `mailbox:8080` does not open `mailbox:9090`. The scheme and the path are not part of the entry. A URL without a port means 443 for `https` and 80 for `http`.
- **Admin API keys only**, of any workspace. A restricted key gets the same `422 WEBHOOK_URL_BLOCKED` as for any private address.
- **Checked again before every attempt.** If the key is no longer an admin key, or the host is taken off the list (after a restart), the next attempt fails.
- **`http` is accepted only while every address of the host is internal**, whatever `WEBHOOK_ALLOW_INSECURE_HTTP` says; a listed host that resolves to a public address needs `https` like any other.
- **Still refused, also for a listed host:** link-local addresses (`169.254.0.0/16`, `fe80::/10`), the cloud metadata addresses inside private ranges (`100.100.100.200`, `fd00:ec2::/32`, `fd00:c1::/32`, `fd20:ce::254`), multicast and reserved ranges, and IPv6 forms that embed an IPv4 address. What a listed host may resolve to: `10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `127/8`, `::1` and `fc00::/7`.
- **The rest of the guard stays:** the connection is pinned to the validated address, and redirects are not followed.

A malformed entry, or an IP address that can never be trusted, refuses to boot. Unset (the default), nothing changes. The setting applies to webhooks only, not to the BIMI logo check or TLS reports. **List only receivers made to be called by BunMail:** an admin key can send signed POST requests to any path of a listed host and read the start of its answer in the delivery log.

## Module Layout

```
src/modules/webhooks/
├── webhooks.plugin.ts               ← Elysia plugin (route group)
├── errors.ts                        ← Typed errors (inbound admin-only, webhook cap, replay limit, outbox insert)
├── services/
│   ├── webhook.service.ts           ← CRUD operations, per-key webhook cap
│   ├── webhook-dispatch.service.ts  ← Outbox: one delivery per subscribed webhook, in the caller's transaction (#184)
│   ├── webhook-delivery.service.ts  ← Fair claim, attempts, replay, retention purge: the public surface, re-exported from the files below (#387)
│   ├── webhook-delivery-schedule.service.ts ← Retry backoff (1m, 5m, 15m, 1h) and the 5-attempt cap
│   ├── webhook-delivery-claim.service.ts ← Fair claim across API keys (#258), attempt lease, signing secret decryption (#259)
│   ├── webhook-delivery-attempt.service.ts ← One HTTP attempt: SSRF re-validation, DNS pinning (#128), no redirects, no decompression, bounded read
│   ├── webhook-delivery-query.service.ts ← List, get and replay (replay budget, #258), scoped by API key
│   ├── webhook-delivery-outcome.service.ts ← Records an attempt: delivered, rescheduled or failed
│   ├── webhook-delivery-retention.service.ts ← Retention purge of finished rows (#258)
│   ├── webhook-delivery-worker.service.ts ← Poll loop and hourly cleanup
│   └── replay-limit.service.ts      ← Replay budget per delivery (in memory)
├── dtos/
│   ├── create-webhook.dto.ts        ← POST body validation
│   ├── list-webhooks.dto.ts         ← GET / pagination (default limit 100)
│   └── list-deliveries.dto.ts       ← GET /:id/deliveries pagination + status
├── models/
│   ├── webhook.schema.ts            ← Drizzle pgTable definition
│   └── webhook-delivery.schema.ts   ← webhook_deliveries pgTable (#30)
├── serializations/
│   ├── webhook.serialization.ts     ← Strips signing secret from responses
│   └── webhook-delivery.serialization.ts ← Delivery list and detail responses (#30)
└── types/
    └── webhook.types.ts             ← Webhook, CreateWebhookInput, WEBHOOK_EVENT_TYPES, WebhookEventType
```

## Database Schema

Table: `webhooks`

| Column      | Type           | Constraints                  |
|-------------|----------------|------------------------------|
| id          | varchar(36)    | PK, prefixed `whk_`         |
| workspace_id | varchar(36) | NOT NULL, FK → `workspaces.id` `RESTRICT`: The owning workspace (#514) |
| api_key_id  | varchar(36)    | FK → api_keys, NOT NULL, indexed (#173) |
| url         | text           | NOT NULL                     |
| events      | jsonb          | NOT NULL, default `[]`       |
| secret      | varchar(255)   | NOT NULL, encrypted at rest (`v1:` AES-256-GCM with `DKIM_ENCRYPTION_KEY`, #259) |
| is_active   | boolean        | NOT NULL, default `true`     |
| created_at  | timestamp      | NOT NULL, default `now()`    |
| updated_at  | timestamp      | NOT NULL, default `now()`    |
| created_by_user_id | varchar(36) | nullable, FK → users ON DELETE SET NULL, indexed: who created it (#219, attribution only; NULL = the owner) |

Table: `webhook_deliveries` (#30): persisted retry queue.

| Column                | Type           | Constraints                                       |
|-----------------------|----------------|---------------------------------------------------|
| id                    | varchar(36)    | PK, `wdl_` + 32 hex from `gen_random_uuid()` (#184; rows written before: `wdl_` + 24 hex) |
| webhook_id            | varchar(36)    | FK → webhooks, NOT NULL, `ON DELETE CASCADE`      |
| event                 | varchar(50)    | NOT NULL: the event vocabulary value            |
| payload               | text           | NOT NULL: the JSON body bytes that get signed   |
| status                | varchar(20)    | NOT NULL, default `pending` (pending\|delivered\|failed) |
| attempts              | integer        | NOT NULL, default 0                               |
| last_error            | text           | nullable: last attempt's error / response status text |
| last_response_status  | integer        | nullable: HTTP status of most recent attempt    |
| next_attempt_at       | timestamptz    | NOT NULL, default `now()`: worker claim hot path |
| delivered_at          | timestamptz    | nullable: set when status flips to `delivered`  |
| last_response_body    | jsonb          | nullable: `{ bodyPreview }` from the last attempt |
| created_at            | timestamptz    | NOT NULL, default `now()`                         |
| updated_at            | timestamptz    | NOT NULL, default `now()`                         |

Indexes:
- `webhook_deliveries_due_per_webhook_idx`: partial index on `(webhook_id, next_attempt_at)` filtered to `status='pending'` (#258, replaces `webhook_deliveries_due_pending_idx`). The fair claim reads each webhook's first due rows through it, so the worker hot path stays one short probe per webhook even with a large backlog or millions of finished rows.
- `webhook_deliveries_per_webhook_idx` on `(webhook_id, created_at)`: dashboard inspection page.

## Event Types

| Event              | Fired when                                                     |
|--------------------|----------------------------------------------------------------|
| `email.queued`     | An email is accepted and inserted into the queue, from any path (REST send, batch item, SMTP submission, dashboard), in the same transaction as the email row (#371). Not for a refused send, and not again for an idempotent replay |
| `email.cancelled`  | A scheduled email was cancelled before it was sent (#539): with the cancel route, or by moving it to trash. In the same transaction as the status change |
| `email.sent`       | An email is successfully delivered                             |
| `email.failed`     | An email permanently fails (temporary failures are retried with backoff until it is `MAIL_RETRY_MAX_AGE_HOURS` old). `data.blocked: true` when a receiver refused the sender (blocklist, reputation, SPF/DKIM/DMARC), not the recipient (#246). Also fired, with `blocked: true`, when a DSN at a signed return path reports such a block (`5.7.x`) for a `sent` email, which it marks `failed` (#250) |
| `email.bounced`    | The recipient's MX accepted the SMTP transaction but later returned a Delivery Status Notification to the recipient's signed return path (#236): DSN parsed by the bounce module, original `emails` row marked `bounced`, that recipient auto-suppressed (#24). Not for a DSN reporting a sender policy block (`5.7.x`, #250): that one fires `email.failed` with `blocked: true` and suppresses nobody. Also fired for a hard `5xx` at send time (`source: "inline"`), and with `bounceType: "soft"` for a recipient whose mailbox stayed full (`4.2.2`) until the retry window ran out (#250, `source: "inline"`, alongside the email's `email.failed`). A bounce message that arrives again fires nothing, except once when a soft bounce became hard, so an email has at most two events per recipient (#566). See [docs/bounces.md](bounces.md). |
| `email.complained` | A mailbox provider's feedback loop reported that a recipient marked the message as spam (an ARF `abuse` or `fraud` report linked to the email by its Message-ID), and a permanent `complaint` suppression was created or strengthened (#191). Fires once per suppression change: a repeated report for an address already suppressed as `complaint` fires nothing. Needs `SMTP_ENABLED=true` and feedback-loop enrolment, see [feedback-loops.md](feedback-loops.md). |
| `email.received`   | An inbound email is accepted by the SMTP receiver. Admin keys only (see below) |
| `email.unsubscribed` | A recipient used the per-recipient one-click unsubscribe link or `unsub+` mailto, and a permanent `unsubscribe` suppression was created (#249). Fires once per suppression: repeated requests fire nothing. See [suppressions.md](suppressions.md#one-click-unsubscribe). |
| `email.opened` | A recorded open of a tracked email (#187): the pixel was fetched and the event was recorded (after the 60 s dedupe and the per-email cap of 20). Fires for every recorded open, with `first` (the email's first) and `machine` (likely a proxy or scanner), so a consumer can tell an Apple Mail prefetch from a person. See [tracking.md](tracking.md). |
| `email.clicked` | A recorded click of a tracked email (#187), with the URL (without query string and fragment) and the link position. Every recorded click (60 s dedupe per link, cap of 50 per email), with `first` and `machine`. |
| `domain.verification_failed` | A verified domain flipped to failing: two DNS checks in a row (by the re-verification loop or Verify) found a record missing or wrong (#250). `verifiedAt` is cleared in the same transaction. A failed lookup (SERVFAIL, timeout) never counts. Fires once per flip. Admin keys only. See [domains.md](domains.md#failure-rule-250). |
| `domain.verified` | A domain that was not verified (new, or flipped to failing) passed every check (#250). Admin keys only. |

The list lives once, as `WEBHOOK_EVENT_TYPES` in `types/webhook.types.ts` (#425): the `WebhookEventType` union is derived from it, the REST create DTO builds its literals from it, and the dashboard's create form renders one checkbox per entry. A new event is added there and shows up in all three. The dashboard's create POST checks each submitted name with the `isWebhookEventType` guard from the same file (#437), so it accepts exactly what the REST DTO accepts.

### Who receives an event

Events are scoped to the API key that owns the webhook:

- `email.queued`, `email.cancelled`, `email.sent`, `email.failed`, `email.bounced`, `email.complained`, `email.unsubscribed`, `email.opened`, `email.clicked`: delivered only to webhooks owned by the API key that sent the email. Another key's webhooks never see them, even if they subscribe to the same event type.
- `email.received`: inbound mail has no owning key, so it is delivered only to webhooks owned by **admin** keys of the workspace that received it (#521), matching the admin-only inbound API (#130). A message for addresses of two workspaces is one event in each, with only that workspace's `envelopeRecipients`. A restricted key that tries to subscribe to it gets `403` with `code: "INBOUND_EVENTS_REQUIRE_ADMIN"`.
- `domain.verification_failed`, `domain.verified` (#250): domains have no owning key and managing them is admin-only, so these too go only to webhooks of **admin** keys of the domain's workspace (#521), and a restricted key that subscribes gets the same `403 INBOUND_EVENTS_REQUIRE_ADMIN`.
- Webhooks of a **revoked** key receive nothing, and deliveries already queued for them are marked `failed` instead of sent.
- Before dispatch was scoped, events could reach other keys' webhooks. Migration `0014` deletes any such deliveries left over in `webhook_deliveries` on upgrade.

## Webhook Payload

`email.queued` (#371): the email as accepted, before any delivery; `source` is `api` or `smtp`, and `scheduledAt` is the time a scheduled email (#539) waits for, `null` for a normal send:

```json
{
  "event": "email.queued",
  "timestamp": "2026-03-15T12:00:00.000Z",
  "data": {
    "emailId": "msg_abc123...",
    "from": "hello@example.com",
    "to": "user@example.com",
    "subject": "Welcome!",
    "tags": { "flow": "welcome" },
    "source": "api",
    "scheduledAt": null
  }
}
```

`email.cancelled` (#539): a scheduled email that will not be sent; `scheduledAt` is the time it waited for:

```json
{
  "event": "email.cancelled",
  "timestamp": "2026-03-15T12:00:00.000Z",
  "data": {
    "emailId": "msg_abc123...",
    "from": "hello@example.com",
    "to": "user@example.com",
    "subject": "Welcome!",
    "tags": { "flow": "welcome" },
    "scheduledAt": "2026-03-16T08:00:00.000Z"
  }
}
```

`email.sent`:

```json
{
  "event": "email.sent",
  "timestamp": "2026-03-15T12:00:00.000Z",
  "data": {
    "emailId": "msg_abc123...",
    "from": "hello@example.com",
    "to": "user@example.com",
    "subject": "Welcome!",
    "messageId": "<abc@mx.gmail.com>",
    "tags": { "flow": "welcome" }
  }
}
```

**`to`** is the email's `to` list as stored: one address, or several comma-separated (`"a@example.com, b@example.org"`) for a send with an array `to` (#178). It stays a string, unlike the REST email's `to`, so existing consumers keep working.

**`tags`** (#189): every `email.*` event built from an email row (`email.queued`, `email.cancelled`, `email.sent`, `email.failed`, `email.bounced`, `email.complained`, `email.unsubscribed`, `email.opened`, `email.clicked`) carries the email's tags as set on the send, key to value, or `null` when it has none, so a consumer can route on them. `email.received` (an inbound message, not a sent email) and `domain.*` do not carry it. The examples below leave it out for brevity.

`email.received` (admin keys only):

```json
{
  "event": "email.received",
  "timestamp": "2026-05-07T22:14:00.000Z",
  "data": {
    "inboundEmailId": "inb_abc123...",
    "from": "alice@example.org",
    "to": "hr@example.com",
    "envelopeRecipients": ["hr@example.com", "audit@example.com"],
    "subject": "Hello"
  }
}
```

`to` is the first `To:` header address, written by the sender: display only. `envelopeRecipients` (#506) is every address the message was accepted for, BCC and aliases included; route on it. Fetch the message itself with `GET /api/v1/inbound/:id/raw`.

`email.bounced`:

```json
{
  "event": "email.bounced",
  "timestamp": "2026-05-07T22:14:00.000Z",
  "data": {
    "emailId": "msg_abc123...",
    "to": "user@example.com",
    "bounceType": "hard",
    "status": "5.1.1",
    "diagnostic": "550 5.1.1 The email account that you tried to reach does not exist",
    "suppressionId": "sup_d4e5f6..."
  }
}
```

**Go by `bounceType`, not by `status`.** `bounceType` is what BunMail decided: `hard` means the address is suppressed for good, `soft` for 24 hours. `status` and `diagnostic` are what the mail server reported. They can differ: a second temporary bounce while the address is still suppressed makes it permanent, so the event says `hard` with a status such as `4.2.2`.

The send-time path (`source: "inline"`) also carries `recipient`, the address that bounced (`to` is the email's whole `To`). See [bounces.md](bounces.md#webhook-payload) for every shape.

`email.unsubscribed` (#249):

```json
{
  "event": "email.unsubscribed",
  "timestamp": "2026-10-19T09:30:00.000Z",
  "data": {
    "emailId": "msg_abc123...",
    "recipient": "user@example.com",
    "source": "one_click",
    "unsubscribedAt": "2026-10-19T09:30:00.000Z"
  }
}
```

`email.clicked` (#187):

```json
{
  "event": "email.clicked",
  "timestamp": "2026-11-07T10:05:01.000Z",
  "data": {
    "emailId": "msg_abc123...",
    "recipient": "user@example.com",
    "occurredAt": "2026-11-07T10:05:00.000Z",
    "url": "https://example.com/pricing",
    "linkPosition": 2,
    "first": true,
    "machine": false,
    "clientKind": "unknown",
    "tags": { "flow": "welcome" }
  }
}
```

`email.opened` has the same shape without `url` and `linkPosition`. `clientKind` is `image_proxy` (a mail provider's image proxy) or `unknown`; `machine` is a guess (a known proxy, a click within 10 s of sending, several links within 2 s). Open counts are unreliable: Apple Mail Privacy Protection fetches images at delivery, proxies cache them, and link scanners click links.

`domain.verification_failed` (#250):

```json
{
  "event": "domain.verification_failed",
  "timestamp": "2026-10-19T12:00:00.000Z",
  "data": {
    "domainId": "dom_abc123...",
    "domain": "example.com",
    "failedChecks": ["dkim"],
    "checkedAt": "2026-10-19T12:00:00.000Z"
  }
}
```

`failedChecks` lists the checks that failed definitively, from `spf`, `dkim` and `dmarc`. `domain.verified` carries `{ domainId, domain, checkedAt }`.

`source` is `"one_click"` (RFC 8058 POST from the mailbox provider), `"link"` (the confirmation page's button), `"mailto"` (mail to `unsub+<token>@<domain>`) or `"fbl"` (an `opt-out` feedback-loop report, #191). `emailId` is the email whose header was used (for `"fbl"`, the email the report was about); `recipient` is lowercased.

`email.complained` (#191):

```json
{
  "event": "email.complained",
  "timestamp": "2026-10-19T10:05:02.000Z",
  "data": {
    "emailId": "msg_abc123...",
    "recipient": "user@example.com",
    "feedbackType": "abuse",
    "reporter": "Example-Mail-Feedback/2.0",
    "arrivalDate": "2026-10-19T10:00:00.000Z",
    "receivedAt": "2026-10-19T10:05:02.000Z"
  }
}
```

`recipient` is the lowercased address that was suppressed, or `null` when the email had several recipients and the report did not say which one complained (providers often redact `Original-Rcpt-To`); nothing is suppressed then, and the event fires on every such report. `feedbackType` is the report's `Feedback-Type` (`"abuse"` or `"fraud"`), `null` when the report had none. `reporter` is the report's `User-Agent`, else the domain of its `From` address (at most 200 characters, `null` when neither is present). `arrivalDate` is the report's `Arrival-Date` (when the provider received the original), `null` when missing or unparseable; `receivedAt` is when BunMail processed the report. Report contents are unauthenticated input: treat `reporter` as a label, not a verified identity.

The `suppressionId` lets receivers cross-reference the suppression in effect for the recipient: the row the bounce created or rewrote, or the permanent one (complaint, unsubscribe, manual, earlier hard bounce) it left in place, since a bounce never weakens a suppression (#191); `null` only if that row was deleted meanwhile. `bounceType` is `"hard"` (5.x.x other than a sender policy block) or `"soft"` (4.x.x). A second soft bounce DSN for the same recipient within 24h escalates to `"hard"`: the webhook will fire with `bounceType: "hard"` even though the inbound DSN's status code was a 4.x.x. At send time, `"soft"` comes only from a `4.2.2` (mailbox full) that lasted until the retry window ran out (#250): `status: "4.2.2"`, a 24-hour suppression, never escalated; other temporary failures end in `email.failed` alone.

## Signature Verification

Every webhook delivery carries three headers:

| Header | Value |
|---|---|
| `X-BunMail-Signature` | HMAC-SHA256 of `<timestamp>.<raw-body>` using the webhook's signing secret, hex-encoded |
| `X-BunMail-Timestamp` | Unix-seconds timestamp the signature was computed at (one signed block per delivery attempt, see [Replay protection](#replay-protection)) |
| `X-BunMail-Event` | The event type (e.g. `email.sent`): for routing only, not authenticated |

With tracing on ([tracing.md](tracing.md), #363), a delivery also carries a W3C `traceparent` header naming its `webhook.deliver` span, so a traced receiver continues the trace. It is not signed: use it for correlation only.

To verify a delivery, recompute the HMAC over `<header-timestamp>.<raw-body>` and compare against the `X-BunMail-Signature` header in constant time. **Use the raw request body**: JSON re-serialization changes whitespace and breaks the signature.

After verifying the signature, **also check the timestamp is fresh** (within ±5 minutes by default). Without that check, an attacker who captures one valid delivery can replay it indefinitely.

### Verification example (Node.js)

```javascript
const crypto = require("crypto");

const TOLERANCE_SECONDS = 5 * 60; // 5 minutes: same as Stripe's default

function verifyWebhook(rawBody, headers, secret) {
  const signature = headers["x-bunmail-signature"];
  const timestamp = headers["x-bunmail-timestamp"];

  if (!signature || !timestamp) {
    throw new Error("missing X-BunMail-Signature / X-BunMail-Timestamp");
  }

  // Freshness: protects against replay
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > TOLERANCE_SECONDS) {
    throw new Error("webhook timestamp outside tolerance window");
  }

  // Signature: protects against tampering and forgery
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");

  const a = Buffer.from(signature, "hex");
  const b = Buffer.from(expected, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new Error("webhook signature mismatch");
  }
}
```

In Express:

```javascript
// `express.raw()` is required so `req.body` is a Buffer, not parsed JSON
app.post(
  "/webhooks/bunmail",
  express.raw({ type: "application/json" }),
  (req, res) => {
    try {
      verifyWebhook(req.body.toString(), req.headers, process.env.WEBHOOK_SECRET);
    } catch (err) {
      return res.status(401).send(err.message);
    }
    const event = JSON.parse(req.body.toString());
    // ... handle the event ...
    res.status(200).end();
  }
);
```

### Verification example (Python)

```python
import hmac
import hashlib
import time

TOLERANCE_SECONDS = 5 * 60  # 5 minutes

def verify_webhook(raw_body: bytes, headers: dict, secret: str) -> None:
    signature = headers.get("x-bunmail-signature")
    timestamp = headers.get("x-bunmail-timestamp")
    if not signature or not timestamp:
        raise ValueError("missing X-BunMail-Signature / X-BunMail-Timestamp")

    # Freshness: protects against replay
    if abs(int(time.time()) - int(timestamp)) > TOLERANCE_SECONDS:
        raise ValueError("webhook timestamp outside tolerance window")

    # Signature: protects against tampering and forgery
    signed = f"{timestamp}.".encode() + raw_body
    expected = hmac.new(secret.encode(), signed, hashlib.sha256).hexdigest()

    if not hmac.compare_digest(signature, expected):
        raise ValueError("webhook signature mismatch")
```

In Flask:

```python
from flask import Flask, request, abort
import os, json

app = Flask(__name__)

@app.post("/webhooks/bunmail")
def bunmail_webhook():
    try:
        verify_webhook(
            request.get_data(),         # raw bytes, do not use request.json
            {k.lower(): v for k, v in request.headers.items()},
            os.environ["WEBHOOK_SECRET"],
        )
    except ValueError as err:
        abort(401, str(err))

    event = json.loads(request.get_data())
    # ... handle the event ...
    return "", 200
```

### Replay protection

Each retry attempt is signed with a **fresh timestamp**, so a long retry chain doesn't ship a stale signature. This means:

- A captured delivery can only be replayed for ~5 minutes (within the tolerance window).
- If your endpoint is briefly unreachable and BunMail retries, each retry has its own valid timestamp window.
- Idempotency on your side should still match on the event ID inside `data` (e.g. `data.emailId`): the timestamp is *not* a stable identifier.

### Migration note (signing format change in 0.4.0)

Before this version, the signature was computed over the body alone (`HMAC(secret, body)`). It is now computed over `<timestamp>.<body>`. Existing consumers will see signature mismatches until they pick up the verification snippet above. There is no compatibility window: rotate together.

## Transactional outbox (#184)

An event is written in the **same transaction** as the state change it describes: the email's outcome, a suppression, a stored inbound message. Both commit together or neither does. Before #184 the state change committed first and the delivery rows were written afterwards, fire-and-forget: a crash or a failed insert in between lost the event for good (the email showed `sent`, the webhook never fired, nothing noticed).

`enqueueEvent(tx, event, data, scope)` takes the caller's transaction (its type admits only a transaction, not the pool) and writes every delivery in one statement:

```sql
INSERT INTO webhook_deliveries (id, webhook_id, event, payload)
SELECT 'wdl_' || replace(gen_random_uuid()::text, '-', ''), webhooks.id, $event, $body
FROM webhooks JOIN api_keys ON api_keys.id = webhooks.api_key_id
WHERE <active webhook of an active key, subscribed to $event, in scope>
RETURNING id
```

- **Fan-out at write, not in the worker.** The match is the same one dispatch always used: an index probe on the owning key (`webhooks_api_key_id_idx`, #313) plus the JSON `events` containment, over at most `WEBHOOKS_MAX_PER_API_KEY` webhooks (#258). That keeps the statement short inside the caller's transaction, and the delivery worker, its fair claim, replay, retention and the dashboard keep working on `webhook_deliveries` rows unchanged. An event table fanned out by the worker would decouple the write from the webhook count, but needs a second queue, a second claim and a new place for replay and inspection, for a fan-out that is already bounded.
- **No matching webhook** inserts nothing and is success: the state change commits as before.
- **The body** (`{ event, timestamp, data }`) is serialized once in the app and bound as one text parameter, stored verbatim and re-signed per attempt by the worker. It is stored as a JSON object, never a double-encoded JSON string. Nothing else is stored: the webhook's secret stays encrypted on `webhooks` and only the worker decrypts it.
- **Failures surface.** A failed insert throws `WebhookEnqueueError` (the Postgres SQLSTATE only, never the payload), the caller's transaction rolls back with its state change, and the caller logs it at `error` with its IDs. Nothing is fire-and-forget any more.

What each caller does when its transaction fails:

| Caller | Transaction | On failure |
|---|---|---|
| Email queue after a send (`email.sent`, `email.failed`, inline `email.bounced`) | The row's outcome, the inline bounce suppressions (hard 5xx, and soft after an exhausted `4.2.2`, #250) and their events. The SMTP send happens before it, never inside | The mail already went out, so a webhook problem must never send it twice. The transaction is retried twice (after 100 ms, then 500 ms; a `warn` per failure). Still failing, a degraded transaction saves the status and the suppressions **without the events**, logged at `error` as `Webhook events not recorded for a sent email` (`emailId`, `attempt`, the lost `events`, `sqlState`): those events are lost, the mail is not re-sent. Only when that write fails too (the database is unavailable) does the row stay `sending` under its lease, logged as `Email outcome not saved: transaction rolled back, retried after the lease`, and get claimed and sent again once the lease expires (at-least-once, as before). When the lease was lost to another claim, the row's events are not enqueued: the claim that holds the row raises them |
| Email queue before a send (input error, or a DKIM key or database error past the retry window, #474: `email.failed`) | The status and `email.failed` | Nothing was sent, so all or nothing: the row is left to its lease |
| DSN bounce (`email.bounced`, #236) | Suppression, email marked `bounced`, event | `Bounce not recorded`, the receiver answers `451`, the sending MTA retries |
| Unsubscribe (`email.unsubscribed`, #249) | Suppression and event | `Unsubscribe not recorded`; the page errors, the mailto gets `451` |
| Open and click tracking (`email.opened`, `email.clicked`, #187) | The event row, `first_opened_at` / `first_clicked_at` and the webhook event, under a lock on the email row | `Tracking event not recorded` (error name and SQLSTATE); the pixel or redirect was already served, nothing is recorded and no webhook fires |
| Feedback loop (`email.complained`, #191) | Suppression and event (a complaint with no determinable recipient: the event alone) | `Complaint not recorded`, `451` |
| Inbound mail (`email.received`) | The `inbound_emails` row and its event | `Inbound email not stored`, `451` |
| Domain check (`domain.verification_failed`, `domain.verified`, #250) | The domain's new verification state and its event | Logged at `error` (`Domain re-verification failed`, by error name); the domain keeps its previous state and is checked again when its claim lease ends (15 minutes). From Verify, the request fails |

The inbound paths stay all or nothing: their `451` makes the remote side retry later, which sends no mail and is idempotent (the suppression precedence rules make a repeated bounce, unsubscribe or complaint a no-op), and a remote MTA gives up after its own retry window. The worst case of a persistent failure there is a lost bounce, complaint or inbound message, never a loop.

## Delivery Behavior

As of #30, webhook delivery is **persisted, not in-memory**. Every dispatch writes a row to the `webhook_deliveries` table; a worker poll loop (5s tick) drains the queue, retries on a multi-hour schedule, and surfaces inspection + replay via the dashboard and REST API.

| | |
|---|---|
| **Retry schedule** | Waits of 1m → 5m → 15m → 1h between attempts (5 attempts total over about 80 minutes) |
| **Timeout** | 10 seconds per request |
| **Transactional enqueue** | `enqueueEvent` INSERTs the rows in the transaction of the state change (#184, see [Transactional outbox](#transactional-outbox-184)); the actual POST happens on the worker tick |
| **Concurrency-safe** | Worker claim uses `FOR UPDATE SKIP LOCKED`; multiple replicas safe by construction |
| **Fair across API keys** | Each batch (25 rows) is shared round-robin across the API keys owning the webhooks (#258): every key's oldest due delivery first, then each key's next one. A key whose receiver is down and collecting retries cannot delay other keys' events. A key's webhooks share its turn, and a single key keeps FIFO order by due time |
| **Crash recovery** | Claim advances `next_attempt_at` by 30s during the in-flight attempt and counts the attempt up front; if the worker crashes, the row becomes claimable again automatically, and a row whose attempts keep crashing ends at `failed` once the limit is exceeded instead of being retried forever |
| **Response reading** | The body is never decompressed (`decompress: false`) and at most 8 KB is read (streamed, then cancelled) to build the 2 KB preview, so a huge or compressed response can't exhaust memory. A receiver that compresses anyway gets a placeholder preview such as `[gzip-encoded response body not shown]` |
| **Connection** | Sent to the address the SSRF guard validated for this attempt (see [URL requirements](#url-requirements--ssrf-guard-128)), one fresh connection per attempt; `Host`, SNI and the certificate check use the configured host name |
| **Headers** | `Host` (the configured host), `Content-Type: application/json`, `X-BunMail-Signature`, `X-BunMail-Timestamp`, `X-BunMail-Event`, `Accept-Encoding: identity`, and `traceparent` when tracing is on (#363) |
| **Signing** | Re-computed per attempt with a fresh timestamp so a retry an hour later still passes the consumer's freshness window |

### Delivery row lifecycle

```
pending  ── worker claim ──→  POST attempted
                              ├── 2xx response  →  delivered (terminal)
                              ├── non-2xx / network / timeout
                              │   ├── attempts < 5  →  pending (rescheduled)
                              │   └── attempts == 5 →  failed (terminal)

failed   ── operator replay ─→ pending (attempts reset to 0)
```

Operators replay a `failed` row via `POST /api/v1/webhooks/deliveries/:deliveryId/replay` or the **Replay** button on the dashboard's delivery detail page. Replay flips `status` back to `pending`, resets `attempts` to 0, and sets `next_attempt_at = now()` so the worker picks it up on the next tick.

A delivery can be replayed at most **5 times per hour** (#258; a fixed one-hour window from the first replay). One more is refused with `429`, a `Retry-After` header and `code: "REPLAY_LIMIT_REACHED"` over REST, and with a 429 on the delivery page in the dashboard. The budget is counted only after the ownership check, so another key's attempts are plain 404s. Like the API and login limiters it lives in memory, per replica: it resets on restart, and with several replicas each keeps its own count (#185).

### Webhooks per API key

A key may have at most `WEBHOOKS_MAX_PER_API_KEY` webhooks (default 10, a whole number from 1 to 100, #258). Every event fans out to each of the key's subscribed webhooks, so the cap bounds that fan-out. One more is refused over REST with `422` and `code: "WEBHOOK_LIMIT_REACHED"`, and on the dashboard with an error message. The count and the insert run in one transaction holding a lock on the key's row, so parallel creates cannot overshoot. Webhooks that already exceed the cap (created before it existed, or kept after lowering it) are kept and keep receiving events; the key cannot add another until it is below the cap.

### Retention

Finished rows, `delivered` **and** `failed`, are deleted by an hourly cleanup task once their last change (delivery, final failure: `updated_at`) is older than `WEBHOOK_DELIVERY_RETENTION_DAYS` (default 30, a whole number from 1 to 365; anything else refuses to boot). The delete runs in batches of 5,000 (at most 100 batches a pass, the rest at the next one) and logs one line with the count when it removed anything. `pending` rows, including the ones in flight, are never deleted, however old. A replayed row is `pending` again, so its clock restarts when it finishes. Before #258, `failed` rows were kept forever; raise the retention if you need them longer for forensics:

```bash
WEBHOOK_DELIVERY_RETENTION_DAYS=90
```

CASCADE on the parent `webhooks` row means deleting a webhook also reaps every one of its deliveries, so a deleted webhook leaves no orphan history.

## Service Methods

### webhook.service.ts

#### `createWebhook(input, apiKeyId, createdByUserId = null): Promise<{ webhook, secret }>`
Creates a webhook with a random 32-byte hex signing secret. The secret is returned once at creation; only its ciphertext is stored (#259), and the delivery worker decrypts it per attempt. A secret that no longer decrypts (the key changed) fails the attempt without sending. `createdByUserId` (#219) records who created it: the dashboard user, or over REST the calling key's user (null = the owner); attribution only. Throws `InboundEventsRequireAdminError` (`src/modules/webhooks/errors.ts`, mapped to `403 INBOUND_EVENTS_REQUIRE_ADMIN`) when a non-admin key subscribes to `email.received`, `domain.verification_failed` or `domain.verified`, and `WebhookLimitReachedError` (`422 WEBHOOK_LIMIT_REACHED`, #258) when the key already has `WEBHOOKS_MAX_PER_API_KEY` webhooks; the count and insert hold a `FOR NO KEY UPDATE` lock on the key's row. Enforced in the service, so the API and the dashboard behave the same.

#### `listWebhooks(apiKeyId, { page, limit }): Promise<{ data: Webhook[]; total }>`
Lists one page of the requesting API key's webhooks, oldest first, with the key's total (#258).

#### `deleteWebhook(id, apiKeyId): Promise<Webhook | undefined>`
Deletes a webhook, scoped to the requesting API key. CASCADE removes its deliveries.

#### `findWebhookById(id, apiKeyId): Promise<Webhook | undefined>`
Single-webhook lookup scoped to an API key. Used by the deliveries endpoint to disambiguate "no deliveries yet" from "wrong id" before returning a 404.

### webhook-dispatch.service.ts

#### `enqueueEvent(tx, event, data, scope): Promise<number>`
The outbox insert (#184): in the caller's transaction `tx`, one `INSERT ... SELECT` writes a `pending` `webhook_deliveries` row for every active webhook of an active key subscribed to `event`, limited by `scope` (`DispatchScope`): `{ apiKeyId }` for an email's own events (only that key's webhooks), or `{ adminOnly: true, workspaceId }` for `email.received` and the domain events (only webhooks of that workspace's admin keys; the workspace is required, #521). Owner and event are matched in SQL. Returns the number of rows; zero is success. Throws `WebhookEnqueueError` (SQLSTATE only) when the insert fails. See [Transactional outbox](#transactional-outbox-184).

#### `signPayload(timestamp, body, secret): string`
HMAC-SHA256 over `<timestamp>.<body>`. Called once per attempt by `performHttpAttempt` (`webhook-delivery-attempt.service.ts`).

### webhook-delivery.service.ts (#30)

The service's public surface; the code sits in the `webhook-delivery-*.service.ts` files beside it, one per concern (#387, see the module layout above).

#### `claimDueDeliveries(n, now?): Promise<Array<...>>`
Atomically claims up to `n` due rows with `FOR UPDATE SKIP LOCKED`, shared round-robin across the API keys owning their webhooks (#258: a `LATERAL` per webhook takes its first `n` due rows, ranked within the owning key, lowest ranks first), and increments their `attempts` (each row's returned `attempts` is the count before this attempt). Inactive webhooks' rows are flipped to `failed` rather than delivered, and so are rows over `MAX_DELIVERY_ATTEMPTS` (attempts that never reached `recordAttempt` because the process died).

#### `recordAttempt({ deliveryId, outcome, priorAttempts, now? }): Promise<void>`
Persists the result of one HTTP attempt: `delivered` on 2xx, reschedule per the backoff table on failure, `failed` once the cap is hit.

#### `replayDelivery({ deliveryId, apiKeyId, now? }): Promise<WebhookDelivery | undefined>`
Operator-driven retry: flips a row back to `pending`, resets `attempts` to 0, sets `next_attempt_at` to now. After the ownership check, counts the replay against `REPLAYS_PER_DELIVERY_PER_HOUR` (5, `replay-limit.service.ts`) and throws `ReplayLimitReachedError` (429, `retryAfterSec`) past it (#258).

#### `purgeOldDeliveries({ olderThan, batchSize? }): Promise<{ deleted }>`
Deletes `delivered` and `failed` rows whose `updated_at` is before the cutoff, in batches (default 5,000, at most 100 per call), never `pending` ones (#258). Called hourly by the worker's `runCleanupCycle`, which runs in its own log context (`job: "webhook-delivery-cleanup"`).

### webhook-delivery-worker.service.ts (#30)

#### `start() / stop()`
Idempotent worker control. Wired into the app's main `start()` / SIGINT path.

#### `runPollCycle(): Promise<{ claimed }>`
Single tick: exposed for tests so they can drive the worker deterministically without arming the poll timer. The worker schedules each tick after the previous one finished (5 s +/-10%), so ticks never overlap (#176).

## API Endpoints

All routes require Bearer token auth and are rate-limited.

| Method | Path                                                | Description                            |
|--------|-----------------------------------------------------|----------------------------------------|
| POST   | /api/v1/webhooks                                    | Register webhook                       |
| GET    | /api/v1/webhooks                                    | List webhooks (`?page`, `?limit`, default 100) |
| DELETE | /api/v1/webhooks/:id                                | Delete webhook (cascades to deliveries)|
| GET    | /api/v1/webhooks/:id/deliveries                     | List deliveries for a webhook (`?status=pending\|delivered\|failed`) |
| GET    | /api/v1/webhooks/deliveries/:deliveryId             | Single delivery + payload + last response |
| POST   | /api/v1/webhooks/deliveries/:deliveryId/replay      | Replay a delivery, resets to `pending` (5 per delivery per hour) |
