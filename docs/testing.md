# Testing

BunMail's test suite has three tiers, each catching a different class of bug. Pre-commit runs the fast tiers; CI runs all three.

## Tiers at a glance

| Tier | Location | What it catches | Speed | Mocked? |
|---|---|---|---|---|
| **Unit** | [test/unit/](../test/unit/) | Pure-function correctness: parsers, helpers, validators, serializers, classification logic with injected dependencies. | ~10s for 700+ tests | DB, network, time |
| **E2E plugin** | [test/e2e/](../test/e2e/) | Elysia plugin routing, auth flow, request/response shapes, error handling. Services and DB are mocked at the import boundary. | ~200ms for 180 tests | DB, services |
| **Integration** | [test/integration/](../test/integration/) | Real Drizzle SQL execution, FK / `ON DELETE` behaviour, `ON CONFLICT DO UPDATE` upserts, transaction semantics, schema drift between TS models and the live DB. End-to-end DSN flow (DSN bytes → suppression + `email.bounced` webhook), atomic queue claim under concurrency, etc. | ~80-95s for 600+ tests | Outbound HTTP only |

Run all three together: `bun run test:all`.

The files that start a receiving MX need `node` on `PATH`: `test/unit/mx-transport.test.ts`, `test/unit/tls-rpt-sessions.test.ts` (#345: the TLS-RPT result types from real sessions), `test/unit/mx-transport-dane.test.ts` (#345: DANE sessions over real STARTTLS, which also fails if the nodemailer patch in `patches/` is lost, since the server must never see a `MAIL FROM` after a failed DANE check; the fixture reports each `MAIL FROM` and each TLS session's SNI) and the MX integration files (`mx-session`, `mx-failover`, `mta-sts`, #250, and `tls-rpt`, #345) run a real receiving MX under Node (`test/smtp-fixture.ts` starts `test/fixtures/smtp-tls-server.mjs`: `smtp-server` for STARTTLS, plaintext, TLS 1.1 and a stall after DATA, a raw server for one that never answers or stops after STARTTLS), because Bun cannot upgrade an accepted socket to TLS and so cannot serve STARTTLS. The client side, the code under test, still runs under Bun. GitHub's `ubuntu-latest` runners ship Node. `test/integration/mta-sts.integration.test.ts` (#250) uses the same fixture for verified STARTTLS: the certificates for `mx1.example.test`, `mx2.example.test` and `mta-sts.example.org` under `test/fixtures/tls/` are signed by a test-only CA (`test-ca.cert.pem`, its key not kept), which the tests trust only through the MTA-STS seam (`setMtaStsDeps({ ca })`), never globally; the policy is served by a local `Bun.serve` HTTPS server. The integration preload installs a stub so no test reaches real DNS or HTTPS for MTA-STS. The DANE tests (#345) use the certificates under `test/fixtures/tls/dane/` (a self-signed leaf, a test CA and leaves it signed, see its README) and a fake validating resolver (`test/fake-dns.ts`, `secureZoneHandler`: answers per name and type with or without the AD bit), never real DNS. The submission TLS tests (`smtp-submission-tls`, #349) also need `node`: the BunMail submission server runs under Bun in the test process and every client is a Node child process (`test/fixtures/smtp-submission-client.mjs`), so the client is never the thing under test. Its hang-up tests (#351) read the server's socket states from `/proc/net/tcp` on Linux or `lsof` on macOS, and sample the process's CPU time (helpers in `test/integration/_sockets.ts`). `test/unit/bun-runtime.test.ts` (#456) needs `node` too: it pins the Bun 1.4.4 fixes the code now relies on (a TLS socket ended then paused closes when the client hangs up, #351; a streamed response is pulled only as the client reads), with Node clients, and fails on Bun 1.3.14. The STARTTLS tests (#414: `inbound-starttls`, with the raw Node client `test/fixtures/smtp-starttls-client.mjs`; `smtp-submission-starttls`; and the `MAIL_SOURCE_IP` block of `mx-session`) need Bun 1.4.4 or later, the first Bun that can upgrade an accepted socket to TLS and bind a source address: they use `describe.skipIf(!runtimeHasSocketFeatures())` (from `src/config.ts`), so on an older Bun they show as skipped, never failed. The default-off inbound test in `inbound-starttls` runs on every version. The MX fixture's counters arrive on the child's stdout and can trail the SMTP reply the client already saw, so assert a message count with `await server.waitForMessages(n)`, not `server.messages()` (a zero check can read `messages()` directly).

## Running

```bash
bun run test                          # unit + e2e (fast)
bun run test:unit                     # unit only
bun run test:e2e                      # e2e only
bun run test:browser                  # visual editor in a real browser (needs Chrome, see below)
bun run test:integration              # integration only (needs Postgres)
bun run test:integration:setup        # one-shot: create bunmail_test + migrate
bun run test:all                      # all three tiers (this is what pre-commit + CI run)
bun run test:coverage                 # unit + e2e with coverage table + floor check (CI runs this)
```

## Pre-commit runs `test:all`

The `.husky/pre-commit` hook runs `bun run test:all`: same suite CI runs. **First-time on a fresh checkout you need:**

```bash
bun run test:integration:setup
```

That creates `bunmail_test` on your local Postgres and applies all migrations. After that, every commit re-runs unit + e2e + integration in ~3 seconds. If integration fails because Postgres isn't running, the hook errors clearly and points you at the setup script.

The pre-commit + CI parity is deliberate: cross-platform / cross-tier regressions should fail at commit time, not after a CI cycle.

## Browser tests (#540)

`test/browser/` drives the visual HTML editor in a real browser with `Bun.WebView`, so there is no extra dependency: Chrome (which must be installed), and on macOS WebKit too, Safari's engine. The two differ where it matters: WebKit runs no listener on a sandboxed frame without `allow-scripts`, and edits lists differently.

- The tests render the real Send and Templates pages under the real page CSP and serve them from a local port. No database is needed.
- `bun run test:browser` runs in CI (Chrome on Linux), not in the pre-commit hook, so a machine without Chrome can still commit. Run it after changing `src/pages/assets/html-editor.js` or `src/pages/components/html-editor.tsx`.
- `Bun.WebView`'s `click(selector)` waits until the element is on screen: call `scrollTo(selector)` first.

## How the integration tier works

### Required: Postgres reachable on localhost:5432

The integration tier runs against a **real Postgres** in a dedicated `bunmail_test` database. Tests never touch your dev or prod DB.

**One-shot local setup** (run once, or after a schema change):

```bash
bun run test:integration:setup
```

This script reads `POSTGRES_USER` / `POSTGRES_PASSWORD` from `.env`, connects to the `postgres` admin DB, creates `bunmail_test` if missing, and applies every migration in `drizzle/` via the Bun-native runner.

### What the tier does at runtime

1. **`test/integration/_preload.ts`** runs first (via the `--preload` flag in the `test:integration` script). It overrides `process.env.DATABASE_URL` to point at `bunmail_test` **before** any service module loads, so the application's `db` singleton (`src/db/index.ts`) connects to the test DB. It also sets `DATABASE_POOL_MAX=32` (see [Parallel bursts and the pool size](#parallel-bursts-and-the-pool-size-423)).
2. **`test/integration/_helpers.ts`** exposes `truncateAll()` and seed factories (`seed.apiKey`, `seed.domain`, `seed.email`, `seed.suppression`, `seed.webhook`, `seed.template`, `seed.owner`, plus `seed.user` and `seed.session` for dashboard accounts and sessions, #216).
3. Each test file calls `await truncateAll()` in `beforeEach`. Tables are wiped in dependency order (`suppressions, emails, webhooks, templates, domains, api_keys`) with `CASCADE` and `RESTART IDENTITY`.
4. Tests execute the real service functions against the real DB. No mocking unless we're stubbing **outbound HTTP** (the webhook-dispatch test stubs `globalThis.fetch`).

### No real DNS, and the guard behind the stubs (#250, #482)

The preload installs hermetic stubs on the DNS seams (`test/integration/_dns-stub.ts`: domain DNS, outbound MTA-STS, the DNSBL self-check, the sending IPs of `MAIL_HOSTNAME`), each answering NXDOMAIN at once. A test that needs its own answers sets the seam, then puts the stub back with the matching `installHermetic...()`, never with `set...Deps(null)`: `null` restores the real resolver for every later file. The seams also fill a partial override with the real lookups, so change only some of the stubs through the helper (`installHermeticMtaSts({ lookup })`, `installHermeticDomainDns({ resolveTxt })`), never a bare `setMtaStsDeps({ lookup })`.

Behind the stubs, the preload points every server of Bun's `dns` module at a fake on 127.0.0.1 (`guardRealDns`) that answers NXDOMAIN at once and records each query. After every test of every file, a recorded query (or a changed server list) fails that test, naming the lookups (`real DNS lookups escaped the hermetic stubs: _mta-sts.a.test (type 16)`). The failing test can be a victim: the leak is in a hook or test that ran before it, often in an earlier file, so find who last set that seam. Without the guard such a leak was a flake: in #482 `inbound-mta-sts` put the MTA-STS seam back to real DNS, each later send then waited 4 s on a `.test` TXT lookup, the rate budget tests timed out, and the timed-out test's queue cycle kept running into the next test (an `email row missing`, a second delivery). `dns.lookup` (the system resolver) is not covered.

### Parallel bursts and the pool size (#423)

A test that fires requests or queries in parallel (`Promise.all` of HTTP calls, racing service calls) used to hang on Bun 1.3.14 once it went past the pool size: when more queries ran at once than the pool had connections, and some were statements a connection had not prepared yet, Bun's pool could leave a few queries pending forever (or desync a connection, `ERR_POSTGRES_UNSUPPORTED_INTEGER_SIZE`) while Postgres showed every connection idle (oven-sh/bun#32004, #33627). Bun 1.4.4 fixed it (#447): a burst past the pool now waits for a free connection. Should a test that passes alone in well under a second time out at exactly its timeout in the full run, with some requests of a burst never logging a line, suspect that bug first.

The preload sets `DATABASE_POOL_MAX=32` for the whole tier, so the bursts run as wide as they were written, without queueing (the ownership transfer burst is 15 requests reading two accounts each, so 30 queries in flight). A wider burst works, it only queues past 32.

Mind the connection budget: Bun never closes an idle connection, so a run holds up to `DATABASE_POOL_MAX` connections of the server's `max_connections` (100 by default) until it ends. CI has a Postgres per part. Locally, several runs on one server (one per worktree and scratch database) add up: three runs at 32 already take 96, and the next connection fails with `sorry, too many clients already` (SQLSTATE 53300). Run fewer at once, or raise the server's limit (`postgres -c max_connections=200`).

### Test listeners bind port 0, so parallel runs are safe (#443)

Every listener a test starts (the inbound and submission SMTP servers, `Bun.serve` fakes, the MX fixture, the spawned app) binds **port `0`**: the OS picks a free port from its ephemeral range (macOS 49152 to 65535, Linux 32768 to 60999 by default) and the test reads the real port back, then points its client or config at it. No port is fixed, so two integration runs on one machine (two pre-commit hooks, or two agents each with its own database) never collide with `EADDRINUSE`. Point each run at its own database: a shared one still clashes, since every file truncates it. The throwaway databases `migrate-lock.integration.test.ts` creates are named after the run's own database (`<db>_ml_1`, `<db>_ml_ok`, `<db>_ml_fail`; lowercase, digits and underscores, at most 63 characters, checked), so two runs never drop each other's either.

- **node:net / smtp-server**: `server.address().port` once listening. **`Bun.serve` / `Bun.listen`**: `server.port`.
- **BunMail's SMTP servers**: `smtpSubmission.start(0)`, or `config.smtp.port = 0` then `smtpReceiver.start()`, and read the port with `await boundTestPort(service.listeningPort(), label)`. `listeningPort()` resolves with the bound port once the server listens (in production it equals the configured port; the start log line reports it too).
- **The spawned app**: `PORT=0`; the `BunMail server started` line carries the bound port (`test/integration/request-size-limit.integration.test.ts` reads it from stdout).
- **Never a port under 10000.** `boundTestPort` ([test/listen-port.ts](../test/listen-port.ts)) throws when a listener ends up below `MIN_TEST_PORT` (10000): never a system or well-known port, nor the low ports local services use (3000, 5432, 8080). An OS ephemeral range always starts above it.
- **The guard**: [test/unit/test-listener-ports.test.ts](../test/unit/test-listener-ports.test.ts) fails on a hard-coded port: a listener on a literal port anywhere under `test/` (`.listen(N`, `Bun.serve({ port: N })`, `.start(N)`), and in the integration and e2e suites, helpers and fixtures any port-named constant, field or env var set to a literal other than 0 (`const TEST_PORT = 12587`, `{ port: 12591 }`, `PORT: "4000"`). A number that is not a listener port goes on its `ALLOWED` list with the reason.

### Authorization matrix (#228)

`test/integration/authz-matrix.integration.test.ts` mounts exactly the API plugins production mounts (`apiPlugins` in `src/modules/api-plugins.ts`), with the real auth, admin and rate-limit middleware, and checks every route:

- no key, an invalid key and a revoked key get `401`;
- a restricted key gets `403` on admin-only routes;
- another tenant's key gets `404` on tenant-owned resources (emails, tombstones, templates, webhooks, deliveries, suppressions), and those resources are left untouched;
- an allowed key passes the auth layer.

Every route needs an entry in the test's `ROUTES` table (access level, a minimal valid body for write routes, and the kind of owned resource in its path). A route without an entry, or an entry without a route, fails the test, so **a new endpoint must be added there**. Request bodies are validated before the auth hooks run, which is why write routes need a valid body to reach the auth checks.

### Dashboard route table (#222)

`test/integration/dashboard-route-access.integration.test.ts` does the same for the dashboard: it reads every route from `pagesPlugin` and requires an entry in its `ROUTES` table (`public`, `member`, `admin` or `owner`, plus a minimal valid body for write routes). It fails on a route missing from the table, a stale entry, a public route that runs the session guard, or a protected route that does not carry exactly the role guard its entry names. Then every protected route is called with no cookie (`302` to the login page) and with a member, an admin and an owner session (`403` when the role is too low, neither `403` nor a bounce to the login page otherwise). **A new dashboard route must be added there.**

### What the integration tier doesn't cover

- **`mailer.service.ts`**: Nodemailer wrapper. Would need `mailcatcher` / `maildev` in compose. Skipped.
- **`dns-verification.service.ts`**: DNS resolver, flaky in CI. Mock at the `resolve()` boundary if needed.
- **Dashboard JSX rendering**: server-rendered HTML, snapshot-tested via the `dashboard-*.test.ts` files at the e2e tier already. Snapshots have low value-to-maintenance ratio for our scope.

## CI configuration

[.github/workflows/ci.yml](../.github/workflows/ci.yml) runs two jobs side by side, and a third that waits for both:

| Job | What it runs |
|---|---|
| `checks` | Types, lint, format, knip and the XSS scan, then the tests below that need no database |
| `integration (1)` to `integration (4)` | The integration tests, split over four parts, each with its own `postgres:16` service container (`POSTGRES_DB: bunmail_test`) |
| `ci` | Passes only when every job above passed; a failed, cancelled or skipped part makes it red. Branch protection requires this one |

```yaml
# checks
- bun run lint:mocks                  # every mock.module covers every export (#293)
- bun run test:unit:coverage
- bun run test:e2e:coverage
- bun test test/unit --randomize --seed=N   # and test/e2e, for N = 1, 42, 1337
- bun run test:browser                # visual editor in Chrome (#540)
# integration, in each part
- bun run db:migrate                  # apply schema to bunmail_test
- bun run test:integration --shard=N/4      # this part's files against real Postgres
```

**The parts (#579).** Bun's `--shard=N/4` gives every test file to exactly one part, always the same one, and a new file needs no setup. To run what one part ran:

```bash
bun run test:integration --shard=3/4
```

A test that passes alone and fails in its part depends on a file that ran before it, so run the whole part to see it. To change the number of parts, change the `part` list in `ci.yml` (1 to N, no gaps); the total follows from it. `test/unit/ci-workflow.test.ts` fails when the numbers have a gap, when `ci` does not wait for a job, or when a new Bun no longer runs every file exactly once. A new job goes in the `needs` list of `ci`, or its failure would not block a merge.

On a pull request, a separate `changelog` job runs `bun run changelog:check HEAD^1` (#442): it fails when the PR changes `src/`, `drizzle/`, `Dockerfile`, `docker-compose*.yml` or `.env.example` without adding a fragment under `docs/changes/` (or changing `CHANGELOG.md`), unless the PR has the `skip-changelog` label, and on any malformed fragment. Its rules and the collector are unit-tested in `test/unit/changelog-fragments.test.ts`; see [docs/changes/README.md](changes/README.md).

A run takes about 4 minutes: `checks` and the slowest part need about the same, and they run side by side.

## Sample inbound mail (#486)

`src/db/seed-inbound.ts` sends sample messages into a running inbound SMTP server, to check the inbound pages by hand: plain text, styled HTML, remote images, an inline `cid:` image, PDF, PNG, text and CSV attachments, unicode names and risky HTML (script, form, iframe).

```bash
bun run src/db/seed-inbound.ts [host] [port] [domain]   # defaults: 127.0.0.1 2525 sandbox.test
```

The recipient domain must be registered in BunMail (recipient validation answers `550` otherwise), and the server reachable on that port: with Docker Compose, publish the container's port 25 on `127.0.0.1:2525` in your `docker-compose.override.yml`.

## Upgrading Bun

The Dockerfile's `FROM oven/bun:<version>` lines are the one source of the Bun version (#447). Every workflow that sets up this Bun reads it from there in a first step, which fails the job unless every stage names the same `X.Y.Z` version: the jobs of `ci.yml` through `.github/actions/bun-version`, `dependabot-lockfile.yml` with its own copy, because it has write access and must not run an action from a pull request. Dependabot's `docker` ecosystem (`.github/dependabot.yml`) opens a weekly PR when a new `oven/bun` release is out, so a bump changes one file and CI runs on the new Bun in that same PR. Locally, match it with `bun upgrade` (or a private binary called by path).

**Merge rule for a Bun bump:** full CI green, then a check on the test server with the PR's image before merging: send an email, receive one inbound, authenticate over SMTP submission on 465, deliver to a DANE host, and `/health`. Bun releases have changed runtime behaviour BunMail depends on (the 1.4.4 upgrade changed how Postgres `infinity` timestamps decode, how a refused TLS handshake fails and what `getPeerCertificate(true)` returns), and CI cannot see real MX hosts or DNS.

`.github/workflows/bun-canary.yml` is the early warning: every Monday (and on demand) it runs install, typecheck, unit and e2e on Bun's canary build, with no Postgres. It never runs on PRs, so it blocks nothing; on failure it opens one issue labelled `bun-canary`, or comments on the open one, with the run link.

## Coverage

`bun run test:coverage` runs the unit and e2e tiers **in separate processes**, each with coverage (`test:unit:coverage` writes `coverage/unit/`, `test:e2e:coverage` writes `coverage/e2e/`), prints a per-file table for each, then runs `bun run coverage:check`. **CI runs the same scripts and fails the build if coverage drops below the floor.**

| Measure (unit + e2e merged) | Baseline (#171) | Floor |
|---|---|---|
| Lines, weighted by line count | 65.27% (7,011 / 10,742) | **64%** |
| Functions, weighted | 74.67% (395 / 529) | **73%** |

Things that are easy to get wrong:

- **Why separate processes:** running unit + e2e in one `bun test` lets `mock.module` mocks leak between files. On Linux CI that breaks tests outright (file order differs from macOS), so each tier runs alone and `coverage:check` merges the two LCOV files: lines by union, exact; functions by per-file max, a conservative lower bound because Bun's LCOV has no per-function records. A missing or empty tier fails the check.
- **The table's `All files` row is a per-file average** and reads much higher. Many small, fully-covered files inflate it, so the gate uses line-weighted LCOV totals instead.
- **Bun's native `coverageThreshold` isn't used.** Bun applies it per file (every file must clear it), not to the total, and silently ignores singular keys like `line`. That combination meant the old `bunfig.toml` gate never fired. The floor lives in the `coverage:check` script in `package.json`; raise it there as coverage grows.

**The integration tier isn't gated**; measure it separately:

```bash
# Unit + e2e, gated (what CI runs):
bun run test:coverage

# Integration tier (typically 80-100% on targeted services):
bun test --preload ./test/integration/_preload.ts --coverage test/integration
```

## Adding tests

| When you... | Add a test in... |
|---|---|
| Write a pure function (parser, classifier, helper) | `test/unit/<name>.test.ts`: feed in fixtures, assert output |
| Add a route or change a request/response shape | `test/e2e/<feature>-api.test.ts`: exercise via `app.handle(new Request(...))` with services mocked |
| Add a service method that touches the DB | `test/integration/<service>.integration.test.ts`: run the real method against the real DB, use seed factories from `_helpers.ts` |

### Async checks need `await` (#581)

Write `await expect(promise).rejects.toThrow(...)`, and the same for `.resolves`. Since Bun 1.5 these return a promise: without the `await` the test can end before the check has run, and pass whatever the result. `bun run lint` reports a missing one (`no-floating-promises`).

### `mock.module` rules (#293)

Bun's `mock.module` is process-wide: a mock registered by one file stays in place for every file that runs after it in the same `bun test` process, so which mock a file sees depends on file order, and that order differs between machines.

- **Cover every export of the mocked module.** An export the factory omits is `undefined` for the next file that imports the module. Either stub each export, or spread the real module under the stubs (`const realConfig = await import("../../src/config.ts")` before the mock, then `() => ({ ...realConfig, config: { ... } })`), which is what the `config.ts`, `logger.ts` and `dns/promises` mocks do.
- **A `config` stub starts from the real `config` object**, top level and nested: `config: { ...realConfig.config, mail: { ...realConfig.config.mail, hostname: "localhost" } }`. A field the stub leaves out is `undefined` for every later file that reads it (a missing `dkimEncryptionKey` broke the unsubscribe-token tests under some file orders). `lint:mocks` checks exports, not fields, so this one is on the author; the random-order CI step catches a slip. Keep `database.url` set: `src/db/index.ts` reads it at import.
- **`bun run lint:mocks`** ([test/mock-completeness.ts](../test/mock-completeness.ts)) fails on any `mock.module` in `test/` whose factory misses an export, so adding an export to a mocked module fails the PR that adds it. It reads factories written as an arrow returning an object literal (inline or bound to a `const`); anything else fails unless the call carries `// mock-completeness: ignore <reason>`. It runs in CI and in lint-staged.
- **Don't mock the logger in unit tests**; spy on it (`spyOn(logger, "warn")`). A complete logger mock is still a no-op logger, and `log-context.test.ts` checks real log lines.
- **CI runs unit and e2e in random order with three fixed seeds** (1, 42, 1337), so an order-dependent failure is reproducible: `bun test test/unit --randomize --seed=42`.
- **A shared setup module must re-register its mocks per file.** The dashboard e2e tests are split per area (`dashboard-<area>.test.ts`, #291) over one setup module, `dashboard-setup.ts`, which loads once per run. A dashboard file that runs after another e2e file mocking the same services would otherwise see that file's mocks, so every dashboard file calls `useDashboardMocks()`, which runs `registerDashboardMocks()` in its `beforeAll`. Without it, 11 to 21 tests fail per random seed. A new dashboard area file starts with that call; a value a test changes (an imported `let` is read-only) gets a setter in the setup (`setIssueResult`).

When adding a service unit test, prefer the **dependency-injection pattern**: extract a pure orchestration function that takes its dependencies as callbacks (see `resolveDomainForEmail`, `handleBounce`, `handleSendFailure`). Then the unit test feeds fake callbacks; the production wrapper wires real implementations.

## Test data conventions

- Use `@example.com` / `@example.org` / `@example.net` in test fixtures (RFC 2606 reserved).
- Use unique `from` and `to` per test to avoid accidental cross-test interference.
- Don't rely on row counts surviving across tests: `truncateAll` runs between every test.
- Don't import production secrets into tests: `test/setup.ts` and `test/integration/_preload.ts` set deterministic dummy values.

## Parser time budgets (#232)

Everything that parses untrusted input has a unit test that feeds it generated input at the size the server accepts (10 MB for inbound and submitted messages, 25 MB after DMARC decompression) and asserts completion inside a generous budget, so a super-linear regression fails CI instead of being found by the first crafted message:

- `test/unit/parser-time-budgets.test.ts`: the DMARC heuristic and parser, mailparser (`simpleParser`), the inbound notification builder, and the DKIM verifier (#373).
- `test/unit/bounce-parser.test.ts`: the DSN parser (#235).
- `test/unit/recipients.test.ts`: `parseRecipients`, including the adversarial shapes that made the previous address regex backtrack quadratically.

Inputs are generated in the test, never stored as fixtures. Budgets are deliberately loose (hundreds of ms to a few seconds) to stay stable on CI; each was checked to fail against a quadratic implementation.

Measure with `withinBudget(budgetMs, run)` from `test/time-budget.ts`, never with one `performance.now()` pair (#542). A CI runner now and then takes 50 times longer than usual for a moment, so a run over its budget is tried up to three times and passes when one is inside. A run more than three times over fails at once: that is a regression, not a slow moment. Build the input outside `run`. Tests of a **timeout** (a server that never answers) are different: their time is the behaviour under test, so they measure it directly, once.

A time budget does not prove a size cap. The decompression bombs of `test/unit/dmarc-parser.test.ts` are valid reports padded past the cap, so they parse if the cap is gone.

## DKIM verifier vectors (#373)

`test/fake-dns.ts` is a fake DNS server on 127.0.0.1 (UDP and TCP on one port, answers built byte for byte by the test) for the TXT resolver `src/utils/dns-txt.ts`: `useFakeDns()` runs one per file, `test/unit/dns-txt.test.ts` and `dns-txt-hardening.test.ts` pass it as `servers` (the parser alone, with its fixed-seed fuzz, is `dns-wire.test.ts`), and `test/unit/dns-txt-callers.test.ts` points `dns.setServers` at it (restored after) to check each caller's default TXT path with multi-string records. Tests that reach a TXT lookup by default stub it through the module's seam (`setDomainDnsDeps`, `setMtaStsDeps`) rather than `mock.module("dns/promises")`, which does not reach the helper.

`test/dkim-vectors.ts` builds signed messages (nodemailer's own signer for relaxed/relaxed RSA, a plain RFC 6376 signer for simple, `l=`, `i=`, `x=` and ed25519-sha256), each with the DNS answers it needs and the expected verdict; `test/unit/dkim-verifier.test.ts` runs them with fresh keys over an injected `resolveTxt`, no `mock.module`. `test/fixtures/dkim-differential.json` is one run of the same vectors with mailauth's verdicts (default and strict mode), recorded with mailauth 7.1.1 before it was removed (#373; the recording script went with it); `test/unit/dkim-differential.test.ts` checks the verifier against it and lists every intended difference with its reason.

The outbound signer (#345) is checked in `test/unit/dkim-signer.test.ts` and `dkim-oversign.test.ts` by the built-in verifier and by `test/dkim-independent.ts`, a relaxed/relaxed verifier written from the RFCs that shares no code with the signer or the verifier (the signer reuses the verifier's canonicalization, so the built-in verifier alone could not catch a mistake in it).

