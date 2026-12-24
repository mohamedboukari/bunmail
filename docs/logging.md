# Logging and post-mortems

BunMail's logs are built so that, after an incident, one search reconstructs what happened to a request, a queued email, an SMTP connection or a webhook delivery (#284). This page covers the format, the IDs, what is and is not logged, and how to trace an incident.

## Format

- **Production** (`BUNMAIL_ENV=production`): one JSON object per line, for log aggregators (Grafana Loki, Datadog, `jq`):

  ```json
  {"level":"info","message":"HTTP request","timestamp":"2026-10-18T12:00:00.000Z","requestId":"req_3f9c...","method":"POST","path":"/api/v1/emails/send","status":201,"durationMs":42}
  ```

- **Development**: a colored line with the same fields as JSON at the end.
- **Levels**: `LOG_LEVEL` = `debug`, `info` (default), `warn` or `error`. `debug` adds internal detail (each send attempt's duration, DKIM signing, batch sizes) and is meant to be switched on while investigating.

## Correlation IDs

Every line written while handling a piece of work carries that work's ID, automatically, down to the deepest service call. Nothing has to pass the ID around: it travels with the code through every `await` (`AsyncLocalStorage`, `src/utils/log-context.ts`).

| Work | Fields on every line | Where it starts |
|---|---|---|
| HTTP request | `requestId` | each request (`src/middleware/request-context.ts`) |
| Queued email, one send attempt | `job: "email-send"`, `jobId` (the `msg_` email id) | `processEmail` in the queue |
| SMTP connection (inbound or submission) | `smtpSessionId`, `listener: "inbound" \| "submission"` | each `smtp-server` handler |
| Webhook delivery | `job: "webhook-delivery"`, `jobId` (the delivery id) | the delivery worker |
| Signed-in dashboard user (added to the request's context) | `userId` | the session guard, once the session is verified (#222) |
| Purge cycle (trash, tombstones, expired sessions) | `job: "purge"` | the purge worker |
| DNSBL self-check of the sending IPs (#250) | `job: "dnsbl-self-check"`, `jobId` (`dbl_` run id) | the daily self-check worker |
| DANE_RESOLVER self-check (#426) | `job: "dane-resolver-check"`, `jobId` (`drc_` run id) | the resolver check, 30 s after boot then daily ([emails.md](emails.md#dane-345)) |
| TLS report run (#345) | `job: "tlsrpt-report"`, `jobId` (`trj_` run id) | the TLS-RPT report job ([tls-rpt.md](tls-rpt.md)) |

Contexts nest: a webhook fired while sending an email logs with the email's `jobId`.

With tracing on ([tracing.md](tracing.md), #363), a line written while a sampled span is active also carries `traceId` and `spanId`, which lead to its trace in the tracing backend. With tracing off (the default), lines carry neither.

### X-Request-Id

- Every HTTP response carries `X-Request-Id`. Ask users to quote it in bug reports: it finds every line of that request.
- An incoming `X-Request-Id` (set by your reverse proxy or load balancer) is **reused** when it is 1 to 64 characters of `[A-Za-z0-9._-]`, so the proxy's logs and BunMail's share one ID. Anything else is replaced with a fresh `req_<32 hex>` ID.

## One line per unit of work

| Line | Level | Fields |
|---|---|---|
| `HTTP request` | `error` for 5xx, `warn` for 401/403/429, `debug` for a healthy `/health` or favicon, `info` otherwise | `method`, `path`, `status`, `durationMs` |
| `Processing email`, then `Email reached terminal state` / `Email send had retry groups, requeued` / `Email permanently failed (input error)` | `info` / `warn` / `error` | email id, statuses, SMTP results |
| `Email requeued: temporary error before sending` / `Email requeued: unexpected error before sending` / `Email failed: error before sending for the whole retry window` (#474) | `warn` / `error` / `error` | `emailId`, `attempt`, `error` (`loggableError`'s text), `retryInSeconds` |
| `Email send attempt finished` | `debug` | `emailId`, `attempt`, `durationMs` |
| `SMTP session closed` | `info` | `remoteAddress`, `secure` (TLS, implicit or STARTTLS, #414), `messages`, `durationMs` |
| `MAIL_SOURCE_IP is not an address of this host: outbound SMTP will fail` / `MAIL_SOURCE_IP differs from MAIL_PUBLIC_IP` (#414) | `warn`, once at boot | `sourceIp`, `publicIps`, `hint` |
| `Inbound SMTP TLS error` / `SMTP submission TLS error` (#414) | `warn`, once per error: a failed STARTTLS handshake or a broken TLS record later (not told apart) | `ip`, `code` (the TLS error code), `starttls` (a STARTTLS connection, or implicit TLS) |
| `BunMail server started` | `info` | `version` (from `package.json`), `bun`, `env`, `port`, `host` |
| `Process crashed` | `error` | `kind` (`uncaughtException` or `unhandledRejection`), `errorName`, `error` (sanitized), `stack` (frames only); the process then exits 1 and Docker restarts it |
| `DNSBL check did not run: connection allowed unchecked` | `warn`, at most once per `reason` every 10 minutes | `reason` (`lookup-failed:<code>`, `refused:<answer>` or `unexpected:<answer>`), `ip`, `zone`, `code` or `answer`, `suppressedSinceLast` |
| `Inbound DNSBL self-test passed` / `... failed` | `info` / `warn`, once at start | `zone`, `code` or `answer`, `hint` (see [inbound.md](inbound.md): the zone must answer through your resolver) |
| `Inbound DNSBL self-test: the lookup failed, trying again` (#567) | `info`, up to 4 times at start | `zone`, `code`, `tries`, `retryInMs` |
| `Could not release email leases on shutdown; they expire on their own` | `warn` | `error` |
| `Shared state in Redis: several replicas share limits and reveals` / `[boot] Redis did not answer: refusing to start` (#185) | `info` / `error`, once at start with `REDIS_URL` | `target` (the URL without credentials), `code` |
| `Redis connection lost: shared state degraded` / `Redis connection restored` | `error` / `info`, once per outage | `target`, `code` / `downMs` |
| `Shared store unavailable: rate limits fall back to this replica's memory` | `error`, at most once a minute per store | `namespace` (`rl:api`, `rl:login`, `rl:smtp-auth`, `rl:smtp-submission`, `rl:smtp-inbound`, `rl:dns-verify`, `throttle:last-used`, `slots:mx`, `rate:mx`), `code`, `suppressedSinceLast` |
| `MX slot lease lost: the session goes on past the shared limit` (#185) | `warn`, at most once per session | `bucket` (the session's shared MX slot lapsed, for example after a long Redis outage: it finishes anyway, so the limit may be passed by one) |
| `One-time reveal could not be stored: the secret will not be shown` / `... could not be read: the secret is not shown` | `error` | `kind`, `userId`, `sessionId`, `code` (never the token or the secret) |

A database error is logged as `Database query failed (SQLSTATE <code>)`, or with the driver's code when there is no SQLSTATE (`ERR_POSTGRES_CONNECTION_CLOSED` for a lost connection), never with the query or its parameters.

The `path` of the request line never contains the query string (owner setup links carry their token there), and any path segment that looks like a credential (32 or more URL-safe characters) is shown as `:token`.

## What is never logged

- **Secrets, by rule and by safety net.** Call sites never pass passwords, API keys, tokens, token hashes or private keys. On top of that, the logger itself replaces the value of any field whose name ends in `password`, `passwd`, `secret`, `token`, `tokenHash`, `secretHash`, `privateKey`, `authorization`, `cookie`, `setCookie`, `apiKey`, `nonce` or `codeVerifier` (any case, `_` and `-` ignored, at any depth), and of a field named exactly `state` (the OAuth flow value, #224; `deliveryState` and `sqlState` stay readable), with `[REDACTED]`. Identifiers stay readable: `apiKeyId`, `sessionId`, `tokenCount` are not secrets.
- **Request and message bodies.** Validation errors log the failing field paths only, never the submitted values.
- **Attachment filenames and content** (#181). Filenames may carry personal data, so attachment log lines carry counts, sizes, indexes and positions only.
- **Recipient addresses in clear** when `LOG_REDACT_PII=true` (the production default): `a***@example.com`, including addresses quoted inside remote SMTP replies (`550 5.1.1 <u***@example.org>: ...`, #260).
- **Webhook URL paths and queries.** Webhook URLs are logged as their origin only (`https://hooks.slack.com`), whatever `LOG_REDACT_PII` says: Slack, Discord and similar services put the credential in the path (#260).
- **Query parameters.** Any logged string containing a drizzle query error keeps its SQL and loses its bound values (`\nparams: [REDACTED]`), as a safety net for call sites that log `error.message` (#260).
- **The seed API key.** `src/db/seed.ts` prints the new key to the terminal directly, never through the logger (#260).
- **The one documented exception:** the owner setup link (#215), logged once per minted link so the operator can claim the account. It is single use and expires after 24 hours.
- Drizzle query errors on the account paths, in the dashboard's failure lines (#448) and in the background services (the email queue, the webhook worker, the SMTP listeners, inbound notifications, the purge and self-check jobs, #458) are logged with the Postgres SQLSTATE only, never with the query parameters. A send that hits a database error before reaching an MX host stores the same text in `emails.last_error` while it is retried (#474), and in the `email.failed` payload when it finally fails.

## Tracing an incident

```bash
# All lines of one request (from a user's X-Request-Id or an HTTP request line)
docker compose logs app | grep 'req_3f9c'

# Everything that happened to one email, across retries
docker compose logs app | grep 'msg_123'

# Every request that failed in the last hour, with its ID (JSON logs + jq)
docker compose logs --since 1h app | grep '"HTTP request"' | jq -c 'select(.status >= 500) | {requestId, path, status}'

# One SMTP connection: find its id in the close summary, then all its lines
docker compose logs app | grep '"SMTP session closed"'
docker compose logs app | grep '<smtpSessionId>'

# Which version was running, and did the process crash
docker compose logs app | grep -E '"(BunMail server started|Process crashed)"'
```

Turn on `LOG_LEVEL=debug` (restart the app) to see internal detail while reproducing a problem, then set it back: debug output is large.

## Retention

`docker-compose.yml` rotates container logs with the `json-file` driver: at most 5 files of 10 MB per container (about 50 MB), oldest lines dropped. For longer history, ship the JSON lines to a log store (Loki, Datadog, CloudWatch) and keep them there.

## Rules for new code

Every new route, background job and service entry point follows these rules (also in `CLAUDE.md`):

1. **Boundary line**: the outcome of each unit of work is logged once, with its IDs and a duration where it matters. HTTP requests get theirs automatically.
2. **Background work runs in a context**: wrap a new job, worker iteration or connection handler in `runWithLogContext({ job, jobId })` so every line inside carries its ID. Never `AsyncLocalStorage.enterWith`: `run` scopes a context to its callback, so it cannot leak into later work.
3. **Every failure path logs** at `warn` (expected, handled) or `error` (unexpected), with the IDs involved and the error code or `loggableError(error)` (`src/utils/db-error.ts`), never a database query error's raw message or object: both embed the query parameters (#448).
4. **Detail at `debug`**: internal steps useful while investigating, not in normal operation.
5. **No secrets, no bodies**: never log passwords, keys, tokens, hashes, cookies or message content; route emails through `redactEmail`. The redaction safety net is not a license to pass them.
