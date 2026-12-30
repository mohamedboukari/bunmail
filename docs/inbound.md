# Inbound Module

Receives emails via a built-in SMTP server and stores them in the database.

The inbound detail page (`/dashboard/inbound/:id`) shows the HTML in a sandboxed preview with remote images blocked until the viewer clicks **Load remote images**, and resource hints (`<link rel="prerender">`, `preconnect`) and the email's own `<meta>` tags removed (#419), so opening a message does not tell its sender it was read. See [dashboard.md](dashboard.md#email-previews-419).

## Replying from the dashboard (#86)

Inbound email detail pages have a **Reply** button that opens the compose form with a reply skeleton pre-populated:

- **From** = the address that received the inbound (the user's own address), so SPF / DKIM / DMARC alignment is preserved: the first envelope recipient (#506), never the sender-written `To:` header. Mail received before #506 has no envelope recipients and falls back to the `To:` header address. The send still checks the key's domains and allowed senders.
- **To** = the original sender.
- **Subject** = original subject prefixed with `Re: ` (idempotent: already-`Re:`-prefixed subjects aren't double-prefixed).
- **HTML body** = original HTML wrapped in a `<blockquote>` with an `On <date>, <sender> wrote:` attribution line.
- **Text body** = original text quoted with `> ` line prefixes + the same attribution.

The reply route is `GET /dashboard/inbound/:id/reply`: a normal navigation, no side effects until the operator clicks Send. The operator can edit any field before sending, including swapping the From domain or rewriting the quoted body.

## Threading (#192)

Replies thread in the recipient's mail client, and replies to BunMail's own mail are linked back to it.

- **Capture on receipt.** The receiver reads the first `Message-ID`, `In-Reply-To` and `References` field of every stored message (from mailparser's raw header lines, unfolded) into `inbound_emails.message_id`, `in_reply_to` and `references`. The values are attacker-controlled, so only syntactically valid msg-ids are kept: `<id-left@id-right>`, printable ASCII without spaces (a dot-atom left part, a dot-atom or `[literal]` right part), at most 250 characters each, brackets included. Comments, junk, quoted or obsolete forms, overlong ids and anything with CR, LF or NUL are dropped; ids are deduplicated and kept in order, space-separated. `in_reply_to` and `references` hold at most 20 ids (for a longer chain, the first id, the thread root, and the newest 19). A field without a valid id stores `null`. Rules: `services/threading.ts` (pure, linear time).
- **Reply headers.** The reply form carries the inbound email's id (a hidden `inboundId` field), never header text. `POST /dashboard/send` computes `In-Reply-To: <original Message-ID>` and `References: <original References> <original Message-ID>` (RFC 5322 section 3.6.4: appended, never replaced; an original without `References` whose `In-Reply-To` holds a single id starts the chain with it). Stored values are parsed again before use. The chain is capped to 20 ids and to 998 characters, dropping the oldest ids after the first. The pair goes through the custom-header rules (#177) like any other `headers`, so it is validated, stored on `emails.headers` and DKIM-signed. An original without a valid `Message-ID` is answered without threading headers (logged at `debug`). The subject keeps the `Re: ` rule above.
- **Rows received before #192** have null columns. On the first reply the ids are recovered from the stored raw message (`services/raw-message.ts`; the header section only, at most 64 KB, through mailparser) and stored on the row; there is no backfill job.
- **Linking a reply to our email.** When a received message's `In-Reply-To` or `References` (most direct first) names the `Message-ID` of an email BunMail sent, the receiver stores that email's id in `inbound_emails.in_reply_to_email_id` (`ON DELETE SET NULL`). The match only counts when the email's sender domain is one of the domains the message was received for (the envelope `RCPT TO` domains, never the `To:` header), so one tenant's inbound mail never links to another tenant's outbound mail. The inbound detail page shows "In reply to: <subject> sent <date>", linking to the email's page (every role that may open the inbound page may open the email page). A failed lookup is logged at `warn` (SQLSTATE only) and the message is stored without a link.
- **Manual check:** confirm threading once in a real client (Gmail or Apple Mail): reply from the dashboard to a received message and check the reply lands in the same conversation. The automated tests check the headers, not a client's grouping.

## Bounce branching

With `SMTP_ENABLED=true`, outbound mail from a domain whose MX points at this BunMail is sent with a signed per-recipient return path, `b+<id>.<index>.<MAC>@<sender domain>` (#236), so DSNs come back to that address. The receiver handles such recipients itself, independent of recipient domain validation (the `b+` local part is reserved):

- **RCPT TO** `b+...@<domain>` (any case): accepted only when the address verifies against the email it names (the MAC over email id, recipient index and recipient, and the domain must be that email's sender domain). Invalid: refused with SMTP `550`, nothing stored. A database error answers `451`.
- **DATA**, before every other branch: a DSN to a verified return path is routed to the bounce handler and applies to exactly the bound email and recipient, whatever its body says. Anything else sent there (auto-replies, vacation notices, ARF reports) is acknowledged and dropped. Either way the message is **not stored**, fires no `email.received` and no inbound notification; if it was also addressed to other mailboxes, only those continue below.
- A DSN sent to any **other** address (not a verified return path) has no effect: logged at `warn`, acknowledged, not stored.

See [docs/bounces.md](bounces.md#signed-return-paths-236) for the address format and the bounce flow.

## Unsubscribe mailbox (#249)

Single-recipient outbound mail carries `List-Unsubscribe: <mailto:unsub+<token>@<sender domain>>` when `SMTP_ENABLED=true` (see [suppressions.md](suppressions.md#one-click-unsubscribe)). The receiver handles such recipients itself, independent of recipient domain validation:

- **RCPT TO** `unsub+<token>@<domain>` (any case): the token is verified against its email row and the domain must be that email's sender domain. Invalid: refused with SMTP `550` (nothing stored; the sending MTA, not BunMail, tells its user, so no backscatter to a forged sender). A database error answers `451` (try again later).
- **DATA**, before the feedback-loop, bounce and DMARC branches: each `unsub+` recipient is suppressed (`source: "mailto"`). A message addressed only to such recipients is acknowledged and **not stored**, fires no `email.received` and no inbound notification. If it was also addressed to other mailboxes, only those continue through normal storage, and the notification goes to them alone. The size cap applies as for any message.

Why bounce branching matters: bounces shouldn't pollute the inbound list (operators get noise about delivery failures from `mailer-daemon@gmail` every time someone mistypes an address), and the suppression-list auto-update only happens when bounces are processed as bounces.

## Feedback-loop branch (#191)

ARF complaint reports (`multipart/report; report-type=feedback-report`, RFC 5965) from mailbox-provider feedback loops are recognised in DATA, after the `unsub+` branch and **before** the bounce parser and the DMARC branch. They go to the feedback handler (`feedback-handler.service.ts`), which links the report to an email BunMail sent by its Message-ID and suppresses the recipient who complained (`complaint`) or, for `opt-out`, unsubscribes them, firing `email.complained` or `email.unsubscribed` to the sending key's webhooks. Whatever the outcome (handled, unlinkable, ignored type, unparseable), the report is acknowledged, **not stored** in `inbound_emails`, fires no `email.received` and no inbound notification. See [feedback-loops.md](feedback-loops.md).

## Module Layout

```
src/modules/inbound/
├── inbound.plugin.ts                ← Elysia plugin: list, get, attachments, trash/restore/permanent/empty
├── services/
│   ├── smtp-receiver.service.ts     ← SMTP server (smtp-server + mailparser): start()/stop(), the public surface (#387)
│   ├── smtp-receiver-session.service.ts ← per-connection stats, log context, trace spans, SMTP errors
│   ├── smtp-receiver-handlers.service.ts ← connect (open sessions, rate limit, DNSBL), MAIL FROM, RCPT TO, close summary
│   ├── smtp-receiver-data.service.ts ← DATA: unsubscribe, return-path, feedback, bounce and DMARC branches, storage, notification
│   ├── smtp-receiver-store.service.ts ← storeInboundEmails: one row per workspace and its `email.received` event, in one transaction (#184, #521)
│   ├── recipient-workspaces.service.ts ← Splits the envelope recipients by the workspace owning their domain (#521)
│   ├── sending-server.ts           ← IP address, HELO name and MAIL FROM of the server that delivered a message (#585)
│   ├── connection-limit.ts          ← per-IP connection rate limit in the shared store (#185)
│   ├── smtp-limits.ts              ← open sessions and bytes being received, per listener and per client (#587)
│   ├── parse-message.ts            ← mailparser with a limit on the HTML and text it converts (#587)
│   ├── arf-parser.service.ts        ← Pure ARF feedback-report parser (#191)
│   ├── feedback-handler.service.ts  ← Feedback report → complaint / opt-out suppression + webhook (#191)
│   ├── feedback-verification.service.ts ← Whether a complaint is verified (configured sender, aligned signer), pure
│   ├── dkim-verifier.service.ts     ← DKIM signature verification for feedback reports (#373); split by concern into the three below (#387)
│   ├── dkim-verifier-parse.service.ts ← message split, tag-lists, the signature's tags
│   ├── dkim-verifier-canonical.service.ts ← canonicalization, the signed header data (also used by the outbound DKIM signer, #345)
│   ├── dkim-verifier-key.service.ts ← key record lookup and checks, the signature check
│   ├── dnsbl.service.ts             ← DNSBL lookup + pure skip decision (no DB)
│   ├── inbound-notify.service.ts    ← Inbound arrival notification emails
│   ├── smtp-listen.ts               ← Server errors of both SMTP servers: port bind failures (explain and exit, #167), failed STARTTLS handshakes (#414)
│   ├── notify-throttle.ts           ← Notification budgets: 5 per address, 30 per domain, per 10 min (#250)
│   ├── threading.ts                 ← Pure msg-id extraction and reply chain rules (#192)
│   ├── reply-threading.service.ts   ← Threading columns, reply headers, reply link (#192)
│   ├── inbound-attachments.service.ts ← Attachments parsed from the stored raw message on view (#486), no DB
│   ├── raw-message.ts          ← The stored raw message as bytes: `raw_message_bytes`, or the older text column (#493)
│   └── inbound.service.ts           ← Reads + trash/restore/permanent/empty (DB layer)
├── models/
│   └── inbound-email.schema.ts      ← Drizzle pgTable definition
├── serializations/
│   └── inbound.serialization.ts     ← Response mapper (strips raw message), attachment metadata (#486)
└── types/
    ├── inbound.types.ts             ← InboundEmail type
    ├── feedback-report.types.ts     ← Parsed ARF report, action, outcome (#191)
    └── dkim.types.ts                ← DKIM verifier results and seams, parsed signature and key (#373)
```

## Database Schema

Table: `inbound_emails`

| Column       | Type           | Constraints                |
|--------------|----------------|----------------------------|
| id           | varchar(36)    | PK, prefixed `inb_`       |
| workspace_id | varchar(36) | NOT NULL, FK → `workspaces.id` `RESTRICT`: The owning workspace (#514) |
| from_address | varchar(255)   | NOT NULL: the first `From:` header address (envelope sender when there is no `From:`); set by the sender, display only |
| to_address   | varchar(255)   | NOT NULL: the first `To:` header address (envelope recipient when there is no `To:`); set by the sender, display only (#506) |
| envelope_recipients | jsonb   | NOT NULL, default `[]`: every RCPT TO the message was accepted for, lowercased, deduplicated, BCC and aliases included, BunMail's `unsub+` / `b+` addresses left out; `[]` on rows received before #506 |
| remote_ip    | varchar(45)    | nullable: IP address of the server that connected (#585, migration `0063`); null on older rows, like the next two |
| helo         | text           | nullable: the name it gave in HELO/EHLO, lowercased, not verified (#585) |
| envelope_from | text          | nullable: MAIL FROM, `''` for the null sender (#585) |
| subject      | varchar(500)   | nullable                   |
| html         | text           | nullable                   |
| text_content | text           | nullable                   |
| raw_message  | text           | nullable: the message as UTF-8 text, rows received before #493 only |
| raw_message_bytes | bytea     | nullable: the message exactly as received (#493); null on older rows |
| message_id   | text           | nullable, valid msg-id (#192) |
| in_reply_to  | text           | nullable, up to 20 valid msg-ids (#192) |
| references   | text           | nullable, up to 20 valid msg-ids (#192) |
| in_reply_to_email_id | varchar(36) | nullable, FK `emails.id` `ON DELETE SET NULL` (#192) |
| received_at  | timestamp      | NOT NULL, default `now()`  |
| deleted_at   | timestamp      | nullable                   |

`deleted_at` is the soft-delete marker: set when an inbound email is moved to trash. Auto-purged after `TRASH_RETENTION_DAYS`.

**Indexes:** `idx_inbound_received_at`, `idx_inbound_deleted_at`, `idx_inbound_in_reply_to_email_id`. The reply link looks emails up through `idx_emails_message_id` (migration `0031`).

## Configuration

| Env Variable   | Default | Description                                |
|----------------|---------|--------------------------------------------|
| `SMTP_ENABLED` | `false` | Set to `true` to start the SMTP server     |
| `SMTP_PORT`    | `2525`  | Port for the inbound SMTP server           |
| `SMTP_TLS_CERT` / `SMTP_TLS_KEY` | _(empty)_ | PEM certificate and key paths: set both to offer STARTTLS (#414, needs Bun 1.4.4 or later). See [STARTTLS](#starttls-414). |
| `MTA_STS_MX` | `MAIL_HOSTNAME` | The `mx` host names of the served MTA-STS policy, a comma list (#472). See [MTA-STS policy](#mta-sts-policy-472). |
| `MTA_STS_MAX_AGE` | _(per mode)_ | The policy's `max_age` in seconds, 86400 to 31557600; unset, one day for `testing` and one week for `enforce` (#472). |

In production, set `SMTP_PORT=25` and configure your domain's MX record to point to your server.

### STARTTLS (#414)

Off by default: without `SMTP_TLS_CERT` / `SMTP_TLS_KEY` the receiver does not offer STARTTLS, as before. With both set, STARTTLS (RFC 3207) is advertised in the EHLO reply and used whenever the sending server asks for it, so mail between your senders' MTAs and BunMail is encrypted on the wire. It is **opportunistic**: offered, never required, because an MX must accept mail from senders without TLS. AUTH stays off with or without TLS.

- **Certificate:** for the hostname your MX record names (`mx.yourdomain.com`, often `MAIL_HOSTNAME`), PEM files readable by the container (uid 1000), mounted like the submission certificate (see `docker-compose.override.example.yml`). Senders rarely verify inbound certificates without an MTA-STS policy, but a valid one keeps the door open for that. One of the two set without the other, or a file that cannot be read, refuses to boot.
- **Needs Bun 1.4.4 or later.** Bun 1.3.14 cannot upgrade an accepted socket to TLS on the server side (the handshake never completes, see [smtp-submission.md](smtp-submission.md#tls-modes-349)), so with a certificate set BunMail refuses to boot on it instead of offering a STARTTLS every sender would stall on.
- **What smtp-server does:** it upgrades the connection itself, forgets everything said before the handshake (EHLO, any transaction), and discards plaintext a client pipelined after `STARTTLS` (no command injection). The per-IP connection limit and the DNSBL check ran at connect time and are not repeated.
- **Logs:** the start line carries `starttls: true | false`, and each `SMTP session closed` line `secure` (whether the session ran over TLS). A sender's TLS error (a failed handshake: plaintext after `STARTTLS`, no protocol or cipher in common; or a broken TLS record later in the session) is logged once at `warn` as `Inbound SMTP TLS error`, with its `ip`, the TLS error `code` and `starttls: true`; the receiver keeps serving everyone else, and after a failed handshake the sender usually retries without TLS. The line does not say whether the handshake had completed: under Bun 1.4.4 both cases reach BunMail alike (smtp-server's `meta.stage` is `connect` for both).
- **Tested:** `test/integration/inbound-starttls.integration.test.ts` delivers over STARTTLS and in plaintext, checks the failed-handshake log, and hangs up at every stage after the upgrade (no socket left in `CLOSE_WAIT`, no CPU spin, #351); the STARTTLS tests skip on a Bun older than 1.4.4.

Opportunistic STARTTLS can be stripped by an attacker on the path; an [MTA-STS policy](#mta-sts-policy-472) lets senders require it. Receiving TLS reports (`_smtp._tls` `rua`) is still a follow-up.

### MTA-STS policy (#472)

MTA-STS (RFC 8461) lets a receiving domain tell senders to deliver only over TLS, with a certificate valid for the MX host, so stripping STARTTLS or presenting a forged certificate makes delivery fail instead of falling back to plaintext. BunMail serves the policy for the domains you opt in; it is **off by default**.

- **Opt-in per domain:** an admin picks the mode on the domain's dashboard page (`POST /dashboard/domains/:id/mta-sts`) or with `PATCH /api/v1/domains/:id` and `mtaStsMode`: `none` (default, nothing served), `testing` (senders still deliver when TLS fails and report it) or `enforce`. Audited as `domain.updated` (`fields: ["mtaStsMode"]`).
- **Served** at `GET /.well-known/mta-sts.txt` when the request's `Host` is `mta-sts.<domain>` for a **verified** domain whose mode is not `none`: `200`, `Content-Type: text/plain`, `Cache-Control: max-age=` the policy's `max_age` capped at 3600 (senders cache the policy for its own `max_age` regardless; the cap only keeps an HTTP cache or CDN from serving a stale copy for more than an hour after a change), no cookie, no auth. Every other request (an unknown host, an unverified domain, mode `none`, a non-policy host) gets one identical `404`, so the route reveals nothing beyond the policies it serves. The served domains are read in one query and cached in process for 30 s (a change made in this process applies at once, another replica within 30 s), so a request never costs a query of its own; a database failure with nothing cached answers `503`.
- **The policy:** `version: STSv1`, the mode, one `mx:` line per `MTA_STS_MX` host (default `MAIL_HOSTNAME`) and `max_age` (`MTA_STS_MAX_AGE`, 86400 to 31557600 seconds; unset, one day for `testing` and one week for `enforce`), CRLF line endings. Its `id` is the first 32 hex digits of the text's SHA-256, so it changes whenever the policy does (mode, MX list, max_age) with nothing stored.
- **DNS:** publish `_mta-sts.<domain>` TXT `v=STSv1; id=<id>` (shown on the domain page and in `dnsRecords`; update it after every policy change, since senders refetch only when the id changes), and point `mta-sts.<domain>` at your reverse proxy, which serves TLS for that name and passes the `Host` header ([self-hosting.md](self-hosting.md#mta-sts-policy-hosts-472)).
- **Before `enforce`:** inbound STARTTLS must be on (`SMTP_ENABLED`, `SMTP_TLS_CERT`) with a certificate valid for every `MTA_STS_MX` host, or senders that honour the policy (Gmail, Microsoft) stop delivering. The domain page and the save banner warn when inbound STARTTLS is off; the mode is saved anyway, since the MX hosts may be another server.
- **Verify** also checks MTA-STS for a domain whose mode is not `none` (`checks.mtaSts`, `lastCheckResult.mtaSts`): the TXT record must carry the current id, and fetching `https://mta-sts.<domain>/.well-known/mta-sts.txt` the way a sender does (verified certificate, no redirects, strict parse) must return the same policy. That fetch goes out through the public DNS and your proxy, so it also proves the certificate and the `Host` forwarding. It is its own status: it never fails or flips the domain's verification. The first Verify of a new domain reports the fetch as failed, since the policy is served only once the domain is verified: verify again.
- **Turning it off:** `none` stops serving at once, but senders keep a cached policy until its `max_age` runs out. Go back to `testing` for at least one `max_age` before `none`, so a cached `enforce` policy never blocks mail after you stop maintaining it.
- **Not done:** receiving TLS-RPT reports for your domains (a `_smtp._tls` `rua` pointing at BunMail) is a follow-up; publish one pointing at a mailbox you read if you want them now.

### First-boot checklist (Docker Compose)

Inbound is **off by default**: sending-only is the common use case, and an open SMTP receiver is a footgun if it isn't configured deliberately. To turn it on with Docker Compose, three things have to agree:

1. **`.env`**: set `SMTP_ENABLED=true` and `SMTP_PORT=25`.
2. **`docker-compose.override.yml`**: publish the inbound SMTP port, using the inbound example in `docker-compose.override.example.yml` (#205). The base `docker-compose.yml` publishes no SMTP port, so a fresh checkout never binds host port 25 unexpectedly.
3. **DNS**: add an `MX` record for your domain pointing at the host running BunMail.

Then `docker compose up -d --build`. From outside the host, verify with `nc -zv <your-host> 25`: the connection should be accepted. If it isn't, check `docker compose logs app` for the line `Inbound SMTP receiver disabled`: that means step 1 wasn't picked up.

## Spam Protection

Four layers of protection run before any email is processed. Layers 1 to 3 are enabled by default and can be turned off; layer 4 is always on.

### Layer 1: DNSBL IP Check

Checks the connecting IP against a DNS blackhole list (default: [Spamhaus ZEN](https://www.spamhaus.org/zen/)). Blacklisted IPs are rejected with SMTP 554 before they can send data.

| Env Variable         | Default              | Description                     |
|----------------------|----------------------|---------------------------------|
| `SMTP_DNSBL_ENABLED` | `true`              | Enable/disable DNSBL checks     |
| `SMTP_DNSBL_ZONE`    | `zen.spamhaus.org`  | DNSBL zone to query             |

Addresses that aren't publicly routable skip the DNSBL check: private (`10/8`, `172.16/12`, `192.168/16`), loopback (`127/8`), link-local (`169.254/16`), CGNAT (`100.64/10`) and reserved ranges, using the same numeric range checks as the webhook SSRF guard. IPv6 addresses also skip it, since most DNSBL zones don't index them. Every other public IPv4 address is checked.

**Only a listing code blocks.** An answer of `127.0.0.2` or higher in `127.0.0.x` rejects the connection. Anything else lets it through unchecked, with a warning (at most once per reason every 10 minutes, with a count of the repeats): a failed lookup (timeout, `SERVFAIL`), a refused query (`127.255.255.x`) or an unexpected answer (a resolver that rewrites NXDOMAIN).

**The resolver matters.** Spamhaus refuses queries sent through public resolvers: through Cloudflare (`1.1.1.1`) every query gets `127.255.255.254`, and through Google Public DNS (`8.8.8.8`) every query gets NXDOMAIN, so no IP is ever blocked. At startup BunMail looks up the zone's permanent test entry (`127.0.0.2`, RFC 5782) and logs `Inbound DNSBL self-test passed`, or a warning when the zone does not answer through your resolver. A lookup that fails (`SERVFAIL`, a timeout) says nothing about the zone, and at startup the resolver may still be starting, so it is tried again after 10 s, 30 s, 1 min and 5 min; only then does it warn, with `the zone could not be looked up` (#567). To make the zone answer:

- run a local recursive resolver on the host and point the app container's DNS at it, so queries reach Spamhaus from your own IP: step by step with Unbound in [self-hosting.md](self-hosting.md#local-resolver-for-dnsbl); or
- use a free [Spamhaus Data Query Service](https://www.spamhaus.com/free-trial/sign-up-for-a-free-data-query-service-account/) key: set `SMTP_DNSBL_ZONE=<key>.zen.dq.spamhaus.net`.

### Layer 2: Connection Rate Limiting

Per-IP fixed-window rate limit on SMTP connections (`connection-limit.ts`): the window starts with an IP's first connection and every connection counts. Exceeding the limit returns SMTP 421 (temporary rejection). With `REDIS_URL` (#185) the counts live in Redis (`rl:smtp-inbound`), so every replica shares one budget per IP; without it they are per replica, in memory; during a Redis outage they fall back to each replica's memory.

The limit counts the socket's peer address as is (a sending MTA's exact address, not its /64: large providers send from many addresses of one /64). A load balancer in front of port 25 must preserve the client source address (no SNAT; for example Kubernetes `externalTrafficPolicy: Local`): otherwise every sender shares the balancer's address, and with a shared Redis budget one busy sender blocks all inbound mail for the cluster. PROXY protocol is not supported yet.

| Env Variable            | Default | Description                       |
|-------------------------|---------|-----------------------------------|
| `SMTP_RATE_LIMIT_ENABLED` | `true` | Enable/disable rate limiting: `true` or `false`, anything else refuses to boot |
| `SMTP_RATE_LIMIT_MAX`    | `10`   | Max connections per IP per window: 1 to 100000, anything else refuses to boot |
| `SMTP_RATE_LIMIT_WINDOW` | `60`   | Window size in seconds: 1 to 86400, anything else refuses to boot |

### Layer 3: Recipient Domain Validation

Rejects mail addressed to domains not registered in BunMail's Domains table. This prevents your server from being used as an open relay.

| Env Variable                | Default | Description                             |
|-----------------------------|---------|-----------------------------------------|
| `SMTP_RECIPIENT_VALIDATION` | `true`  | Enable/disable recipient domain checks  |

### Layer 4: Envelope and Stream Hardening

Always-on protections (no env toggles):

- **Message size cap:** 10 MB. Advertised via the `SIZE` ESMTP extension and enforced inside the data stream: oversize messages are rejected with SMTP 552 and the buffered chunks are dropped immediately.
- **Recipient cap:** 50 RCPT TO commands per transaction. Beyond that the server replies SMTP 452 (too many recipients) so the connection can't be used as a fan-out relay.
- **Open sessions (#587):** 500 at once, 50 of them from one client. One more gets SMTP 421 before any lookup, and the sender tries again later.
- **Session length (#587):** 15 minutes, then the session ends with SMTP 421. Senders open a new one for the mail they still have.
- **Mail being received (#587):** 100 MB at once over all sessions, 40 MB of it from one client. A message that goes over gets SMTP 452 and the sender tries again later. A message up to 256 KB is always accepted, so everyday mail arrives while large messages wait.
- **HTML and text conversion (#587):** `mailparser` makes a text from the HTML, and HTML from a text part. A message with more than 1,000,000 characters of HTML is stored with its whole HTML, but the HTML is not converted, so `text` only has the message's own text parts (`HTML of a message not converted to text` in the log). A text over that length is not added to the HTML of a mixed message.
- **MAIL FROM validation:** rejects addresses that don't match a basic email shape with SMTP 553. The empty envelope sender (`<>`) is allowed because it's how DSN bounces address themselves per RFC 3464.

The session and memory limits belong to one process (they protect its memory), so they are never shared through Redis. A client is an IPv4 address or an IPv6 /64. The limits per client follow `SMTP_RATE_LIMIT_ENABLED`: with `false`, for a relay in front that brings everybody's mail, only the totals count.

### Fail-Open Design

Layers 1 to 3 fail open on errors (DNS timeout, DB unreachable). This means legitimate mail is never silently dropped due to transient failures. Layer 4 needs neither DNS nor the database, so it has nothing to fail open on.

## How It Works

1. Client connects → open sessions check (#587) → rate limit check (memory, or one Redis round trip) → DNSBL check (DNS lookup); with a certificate it may then upgrade with STARTTLS (#414)
2. RCPT TO command → `unsub+<token>` addresses (#249) and `b+` return paths (#236) verified, others validated against registered domains
3. DATA command → `unsub+` recipients suppressed (#249), mail to verified return paths handled (DSNs bounce the bound recipient, the rest is dropped, #236), feedback-loop reports handled (#191), DSNs to any other address dropped, then the message is parsed with `mailparser` (`parseMessage`, #587)
4. Sender, recipient, the address and HELO name of the sending server and its MAIL FROM (#585), subject, HTML, text, raw message, the validated threading ids and the link to the email it replies to (#192) stored in `inbound_emails`, **one row per workspace** that owns a recipient's domain (#521): each row lists only its workspace's `envelope_recipients`, so a recipient that is not in the message's own headers (BCC) never shows to the other workspace; `To:` and `Cc:` stay readable in both, as in any copy of an email. A domain that is not registered (accepted only with `SMTP_RECIPIENT_VALIDATION=false`) belongs to the default workspace
5. `email.received` enqueued per row for the webhooks of its workspace's admin keys, in the same transaction as step 4 (`storeInboundEmails`, #184): every row and event is stored or none is; a failure is logged (`Inbound email not stored`) and answered `451`, so the sender retries
6. If the recipient domain has a `notify_email` set, a summary notification email is sent (fire-and-forget), see below

Unsubscribe requests, mail to return paths, feedback-loop reports, bounces (DSNs) and DMARC aggregate reports are detected earlier and routed to their own handlers; they are **not** stored in `inbound_emails` and never fire steps 5 to 6.

The `info` line logged for a stored message (`Inbound email received and stored`) carries its id, the redacted sender and recipient and the size in bytes, never the subject or body text (#250); only the subject's length is logged, at `debug`.

## Attachments (#486)

Attachments are not extracted when mail arrives: `inbound-attachments.service.ts` parses the stored raw message with `mailparser` when they are asked for, so mail stored before #486 shows its attachments too and no column or table holds them. A parse costs at most the inbound message size cap. An email without a stored raw message, or one that does not parse (logged at `warn` with the email id and the error name), lists none.

### Raw message storage (#493)

The receiver stores each message exactly as it arrived, in `raw_message_bytes` (`bytea`); `raw_message` stays null on those rows. Everything that reads the original (attachments, threading recovery) goes through `rawMessageBytesOf(email)` in `services/raw-message.ts`: the bytes when the row has them, otherwise the old text column re-encoded as UTF-8.

- **Rows received before #493** hold only `raw_message`, a UTF-8 decoding of the message in which every byte sequence that was not valid UTF-8 had already been replaced with U+FFFD. Base64 and quoted-printable parts are ASCII and unaffected; a part sent with `Content-Transfer-Encoding: 8bit` or `binary` in another charset (a Windows-1252 text file, for example) downloads from such a row with damaged bytes and a wrong size. The original bytes are gone, so there is no backfill.
- **Size.** One copy per message, as before: up to the inbound message size cap (10 MB) per row, in `bytea` instead of `text`. The trash purge deletes the row, and the bytes with it.
- **Downgrade.** A version from before #493 does not read `raw_message_bytes`: emails received after the upgrade show no attachments there.
- The bounce, complaint and DMARC detectors still read a UTF-8 text view of the message in memory; it is never stored.

- **Dashboard:** the inbound detail page lists them (name, type, size, inline Content-ID, all escaped) for live and trashed mail; `GET /dashboard/inbound/:id/attachments/:position` downloads one, `memberGuard`, like the page.
- **API:** `GET /api/v1/inbound/:id/attachments` and `GET /api/v1/inbound/:id/attachments/:position` (admin keys), and `attachments` on `GET /api/v1/inbound/:id`. See [api.md](api.md).
- **Downloads** use the outbound download headers (`attachmentDownloadHeaders`, #181): a forced `application/octet-stream` attachment, `nosniff`, a sandbox CSP and `no-store`, so a sender's HTML or SVG never renders on the dashboard's origin.
- **Positions** are 0-based in MIME order, which can differ from the order the sender attached them (a mail client nests inline images in `multipart/related` ahead of the rest).
- **Inline images** need nothing extra: `mailparser` rewrites `cid:` references to `data:` URIs when the message is stored, and the preview CSP allows `data:` images.

### Service methods (`inbound-attachments.service.ts`)

- `listInboundAttachments(email): Promise<InboundAttachmentMeta[]>`: metadata of every attachment.
- `getInboundAttachment(email, position): Promise<InboundAttachment | undefined>`: one attachment with its bytes.
- `parseAttachmentPosition(segment): number | null`: a download path segment, one to three digits.

## Inbound Notifications (#106)

A domain can opt in to email notifications by setting its `notify_email`
(per domain: from the dashboard's domain detail page, or the `notifyEmail`
field on `POST /api/v1/domains`). When mail is received for that domain,
BunMail sends a short "you have new mail" email to the notify address.

- The notification is sent **from** `<INBOUND_NOTIFY_FROM_LOCAL>@<recipient
  domain>` (default `notifications@<domain>`) and DKIM-signed with that
  domain's own key: same SPF/DKIM as outbound. It carries
  `Auto-Submitted: auto-generated` and `X-Auto-Response-Suppress: All`, so
  auto-responders do not answer it (#250).
- It is sent fire-and-forget after the inbound row is stored, so it never
  delays the SMTP acknowledgement.
- **Loop guard:** mail whose sender domain is itself a registered BunMail
  domain is skipped (a notification that loops back in won't re-notify). Point
  `notify_email` at an external mailbox.
- **Kill switch:** `INBOUND_NOTIFY_ENABLED=false` disables all inbound
  notifications regardless of per-domain settings.

### What a notification contains (#250)

Because the operator's own domain signs it, a notification does not relay
the inbound message's content by default. Plain text only, no HTML part:

- **Subject:** always `New email for <recipient address>`, never the
  inbound subject.
- **Body:** the recipient address, who it is from (the sender address, as
  plain text), when it arrived, its size and, when `APP_BASE_URL` is set,
  the link to view it in the dashboard.
- **`INBOUND_NOTIFY_PREVIEW=true`** (default `false`, strict `true`/`false`)
  adds the original subject and a preview of up to 200 characters to the
  body, never to the subject line. Both are flattened to one line (CR/LF and
  other control characters removed) and every `http://`, `https://` and
  `www.` link is replaced by `[link removed]`. The same link removal applies
  to the sender and recipient addresses shown.

### Automatic mail is not notified (#250)

No notification is sent, and a `debug` line is logged, when the inbound
message is itself automatic: `Auto-Submitted` with any value other than
`no` (RFC 3834), `Precedence: bulk`, `junk` or `list`, an `X-Autoreply` or
`X-Autorespond` header, or a null return path (`MAIL FROM:<>`). The message
is still stored and still fires `email.received`.

### Notification budgets (#250)

Two fixed-window budgets apply (code constants in `notify-throttle.ts`), and
a notification needs both:

- each recipient address gets at most **5 notifications per 10 minutes**;
- each recipient domain gets at most **30 notifications per 10 minutes**,
  whatever the addresses, so a domain that accepts any local part cannot be
  flooded through many addresses with a budget each.

Later mail is stored as usual but not notified individually. The first
message skipped in a window logs `Inbound notifications throttled for this
address` or `Inbound notifications throttled for this domain` at `info`
(once per window per address or per domain). A skipped message is counted
against its address either way, and the next notification for that address
adds "And N more emails since <time>". A message skipped by one budget does
not use up the other. There is no timer that reports a count on its own:
when no more mail arrives for the address, the count is dropped after a day
(the dashboard still lists every message).

The budgets live in memory: they are **per replica** (two replicas allow up
to twice the budgets) and reset on restart.

> **Limitations.** The inbound path does **not** verify SPF/DKIM/DMARC on
> received mail today, so the sender address in a notification is whatever
> the (unauthenticated) message claimed: treat it as untrusted, exactly like
> the inbox itself. It is shown as plain text, links removed, but a mail
> client may still turn an address or a bare domain name into a link. With
> `INBOUND_NOTIFY_PREVIEW=true` the same holds for the subject and preview:
> only `http://`, `https://` and `www.` links are removed, not bare domain
> names. Inbound sender authentication is tracked as a follow-up on #106.

See [docs/domains.md](domains.md#inbound-notifications-106) for the field and endpoints.

## Service Methods

### smtp-receiver.service.ts

The receiver's public surface; the code sits in the `smtp-receiver-*.service.ts` files beside it, one per concern (#387, see the module layout above). It also re-exports `storeInboundEmails` (`smtp-receiver-store.service.ts`).

#### `start(notifyDeps?, portOverride?): void`
Starts the SMTP server on the configured port (or `portOverride`, for tests),
with STARTTLS when `SMTP_TLS_CERT` / `SMTP_TLS_KEY` are set (#414).
`notifyDeps` (mailer, clock, notification throttle) default to the production
ones; tests inject their own.

#### `listeningPort(): Promise<number>`
The port the running server is bound to, once it listens (#443): `SMTP_PORT`
in production, the OS's pick when a test sets the port to `0`. Rejects when
the server is stopped. The start log line reports the same port.

#### `stop(): void`
Gracefully shuts down the SMTP server.

### inbound-notify.service.ts (#106, #250)

#### `notifyInboundReceived(input, deps?): Promise<void>`
Sends the notification for every accepted recipient domain with a
`notify_email`, after the automatic-mail check, the loop guard and the
per-recipient throttle. Never throws.

#### `buildInboundNotification(input): { subject, text }`
Pure. Composes the plain-text notification described above.

#### `automaticInboundReason(headerLines, returnPath): reason | null`
Pure. Why a message counts as automatic (`null_return_path`,
`auto_submitted`, `precedence`, `autoreply_header`), or `null`.

#### `plainTextLine(value, maxChars): string`
Pure. One line of untrusted text: control and bidi characters removed,
links replaced by `[link removed]`, cut to `maxChars` code points. Reads a
bounded prefix only.

### notify-throttle.ts (#250)

`NotifyThrottle.check(recipient, now)` decides whether a message is
notified under both budgets (and returns the count skipped earlier for that
address, to report), or which budget is spent; `prune(now)` runs from the
receiver's existing 5-minute sweep. Built on the fixed-window
`checkRateLimit` of `src/middleware/rate-limit-core.ts`.

### threading.ts (#192, pure)

#### `extractMessageIds(value): string[]`
The valid msg-ids of a header field value, in order, deduplicated (unfolds, skips comments, drops invalid or overlong ids).

#### `threadingIdsFromHeaderLines(lines): ThreadingIds`
The first `Message-ID`, `In-Reply-To` and `References` of a message from its raw header lines, chains capped to 20.

#### `buildReplyHeaders(stored): ReplyThreadingHeaders | null`
`In-Reply-To` and `References` of a reply (append, In-Reply-To fallback, 20 ids, 998 characters), or `null` without a valid `Message-ID`.

### reply-threading.service.ts (#192)

#### `threadingColumnsFor(headerLines, recipients, workspaceId)`
The receiver's threading columns, with the link to our email scoped to the recipients' domains and to the emails of the row's workspace (#521).

#### `replyHeadersForInbound(inboundId, workspaceId)`
The reply headers for a dashboard reply, recovering the ids from the stored raw message once for older rows.

#### `getRepliedEmail(inbound)`
The linked email (id, subject, sent time) for the detail page.

### arf-parser.service.ts / feedback-handler.service.ts / feedback-verification.service.ts / dkim-verifier.service.ts

`isFeedbackReport`, `parseFeedbackReport`, `classifyFeedbackType`, `verifyFeedbackReport`, `handleFeedbackReport`, `handleInboundFeedbackReport`, `verifyDkimSignatures`: see [feedback-loops.md](feedback-loops.md#service-methods).

### dnsbl.service.ts

#### `dnsblQueryName(ip, zone): string | null`
Pure. Returns the reversed-octet query name (`1.2.3.4` → `4.3.2.1.<zone>`), or `null` when the address should be skipped (not publicly routable, IPv6, or malformed). Reuses `isBlockedIp()` from `src/utils/ssrf-guard.ts`.

#### `isBlacklistedIp(ip, zone): Promise<boolean>`
Resolves the query name; any A record means listed. Fails open on NOTFOUND or timeout.

### inbound.service.ts

All read methods exclude trashed rows by default; trash methods explicitly target trashed rows.

**Workspaces (#521).** Every method requires a `workspaceId` (a filter on the lists, the last parameter elsewhere, #527): the calling key's over REST, the session's on the dashboard. Another workspace's email, cursor or trash reads as missing.

#### `listInboundEmails(filters)` / `getInboundEmailById(id)`
Live (non-trashed) reads, used by the API and dashboard.

**Lists never load the raw message (#504).** `listInboundEmails`, `listInboundAfter`, `listTrashedInboundEmails` and the rows returned by `trashInboundEmail`, `restoreInboundEmail` and `permanentDeleteInboundEmail` select `INBOUND_SUMMARY_COLUMNS` (every column except `raw_message` and `raw_message_bytes`, built from the table) and return `InboundEmailSummary`. Only the single-email reads (`getInboundEmailById`, `getTrashedInboundEmailById`), `/raw` and the attachment paths load the raw message, so a list of 100 no longer pulls up to 100 whole messages out of PostgreSQL.

#### `listInboundAfter({ limit, after?, since? })` (#507)
Catch-up listing for a consumer that missed `email.received` webhooks: non-trashed mail received after the cursor, **oldest first**, ordered by `(received_at, id)` so mail received in the same instant comes back once each in a stable order. With `after` (an inbound id) the comparison against the cursor row runs in SQL (`received_at` keeps microseconds, a JS `Date` only milliseconds); the cursor row is found whether it is trashed or not, and one that no longer exists throws `InboundCursorNotFoundError` (`src/modules/inbound/errors.ts`, 422 `CURSOR_NOT_FOUND`). With `since`, rows received after that instant, at millisecond precision. Returns `{ data, nextAfter }`: `nextAfter` is the last row's id when more rows follow, else `null`. Reads `limit + 1` rows to know. No migration: the `received_at` index covers the range.

#### `trashInboundEmail(id)` / `trashInboundEmails(ids[])`
Soft-delete single or bulk. Idempotent.

#### `listTrashedInboundEmails(filters)` / `getTrashedInboundEmailById(id)`
Trash-only reads.

#### `restoreInboundEmail(id)`
Clears `deleted_at`. 404 if not currently trashed.

#### `permanentDeleteInboundEmail(id)`
Hard-delete a trashed row.

#### `emptyInboundTrash()`
Permanently deletes every trashed inbound email. Returns count.

## API Endpoints

All routes require Bearer token auth and are rate-limited.

| Method | Path                                    | Description                           |
|--------|-----------------------------------------|---------------------------------------|
| GET    | `/api/v1/inbound`                       | List received emails (excludes trash); `after` / `since` cursor for catch-up (#507) |
| GET    | `/api/v1/inbound/trash`                 | List trashed inbound                  |
| GET    | `/api/v1/inbound/:id`                   | Get inbound email by ID               |
| GET    | `/api/v1/inbound/:id/raw`               | The message as it arrived, `message/rfc822` (#513) |
| DELETE | `/api/v1/inbound/:id`                   | Move to trash                         |
| POST   | `/api/v1/inbound/bulk-delete`           | Bulk move to trash (`{ids: []}`)      |
| POST   | `/api/v1/inbound/:id/restore`           | Restore from trash                    |
| DELETE | `/api/v1/inbound/:id/permanent`         | Permanently delete a trashed row      |
| POST   | `/api/v1/inbound/trash/empty`           | Empty inbound trash                   |
