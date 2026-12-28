# Dashboard

Server-rendered web UI for managing BunMail. Built with Elysia JSX (`@elysiajs/html` + `@kitajs/html`).

## Configuration

| Env Variable                       | Required | Default       | Description                                  |
|------------------------------------|----------|---------------|----------------------------------------------|
| APP_BASE_URL                       | No       | _(empty)_     | Public base URL (no trailing slash) used for the owner setup link, invitation links and password reset links. Unset or not an `http(s)://` URL: links point at `http://localhost:PORT` and invitations are never emailed (the inviter sees the link instead). Also the passkey relying party (#223): its hostname is the RP ID and its origin the only origin a passkey ceremony may come from; unset, not `http(s)`, or plain `http://` other than `localhost`: passkeys are off. Single sign-on (#224) builds its redirect URIs on it (`<APP_BASE_URL>/dashboard/login/sso/<id>/callback`): it must be `https://` (plain `http://` only on a loopback host), else SSO stays off with a boot warning. Also what the same-origin (CSRF) check compares with (#420): set to an `http(s)://` URL, every dashboard POST's `Origin` (or `Referer`) must carry exactly its origin (scheme, host, port), so it must be the address the dashboard is opened at; see [Same-origin check](#same-origin-check-133-420). |
| SSO_PROVIDERS, SSO_<ID>_*          | No       | _(empty)_     | Single sign-on providers (#224): ids, then per id `CLIENT_ID` and `CLIENT_SECRET` (both set enable the provider; listed with neither: skipped with a boot warning; only one: refuses to boot), `ISSUER` (required except for the presets `google` and `gitlab`, which need only their credentials and need not be listed), `LABEL`, `SCOPES`, `ALLOWED_DOMAINS`, `AUTO_LINK`. No provider with credentials: SSO off. Any malformed value refuses to boot. Every rule: [docs/users.md](users.md#single-sign-on-224); setup: [docs/self-hosting.md](self-hosting.md#single-sign-on-224). |
| BUNMAIL_OWNER_EMAIL                | **Prod** | _(empty)_     | Email of the dashboard owner account (#215), stored lowercased. **Required when `BUNMAIL_ENV=production`** (app refuses to start when it is unset); a malformed address or one over 254 characters is refused in every environment; unset in dev skips the owner bootstrap with a warning, which leaves the dashboard without an account to sign in with (#216). See [Owner setup](#owner-setup-215). |
| DASHBOARD_TRUSTED_PROXY_HOPS       | No       | `0`           | Trusted reverse-proxy hops in front of BunMail, used to resolve the real client IP for login rate limiting. `0` = trust only the raw socket IP. Set to `1` behind a single nginx/Caddy/Cloudflare (`N` for `N` chained proxies). |
| DASHBOARD_LOGIN_RATE_LIMIT_ENABLED | No       | `true`        | Master switch for login brute-force protection |
| DASHBOARD_LOGIN_RATE_LIMIT_MAX     | No       | `5`           | Failed attempts per IP per window before lockout: a whole number from 1 to 100; anything else (not a number, 0, a decimal, out of range) refuses to boot (#220). Also budgets the password checks of the ownership transfer, the password change and the 2FA enrolment start. Two-factor code checks have a fixed budget of their own (5 per 15 minutes), whatever this says |
| DASHBOARD_LOGIN_RATE_LIMIT_WINDOW  | No       | `900`         | Lockout window in seconds (default 15 minutes): 60 to 86400; anything else refuses to boot (#220) |
| REQUIRE_2FA                        | No       | `none`        | Who must set up two-factor authentication before using the dashboard (#220): `none` (nobody), `owner` (owners), `admin` (admins and owners). The highest role the account holds in any workspace counts (#532). Case-insensitive; anything else refuses to boot. An account it covers without a second factor can open only its Two-factor page until it enrols. The default `none` means upgrading never locks anyone out. See [Two-factor authentication](#two-factor-authentication-220). |
| AUDIT_LOG_RETENTION_DAYS           | No       | `365`         | Days audit log entries are kept (#221): a whole number from 30 to 3650; anything else refuses to boot. See [Audit log](#audit-log-221). |
| INVITE_EXPIRY_DAYS                 | No       | `7`           | Days an invitation link stays valid (#217): a whole number from 1 to 90; anything else refuses to boot. |
| SYSTEM_MAIL_FROM                   | No       | _(empty)_     | Sender of invitation emails (#217) and new-device sign-in alerts (#282): one bare address on a domain registered and DKIM-verified in BunMail; malformed refuses to boot. Unset, or its domain unusable: the inviter gets the link once on the Invitations page instead, and a sign-in from a new device is only logged. See [Invitations](#invitations-217) and [New-device alerts](#new-device-alerts-282). |

`DASHBOARD_PASSWORD` and `SESSION_SECRET` were removed by account login (#216). A value left in `.env` does nothing except one boot warning: `Dashboard auth env vars are no longer used since #216, remove from .env`.

## Auth Flow

Account login (#216): email and password against the `users` and `user_credentials` tables, then a server-side session in `sessions`. Internals: [docs/users.md](users.md#sessions-216).

**Login** (`POST /dashboard/login`, form fields `email`, `password`), in order:

1. Auth-page headers (`Cache-Control: no-store`, `Referrer-Policy: strict-origin`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`), also on `GET /dashboard/login`.
2. [Same-origin check](#same-origin-check-133-420): a cross-origin `Origin`/`Referer`, or neither header, gets `403` `Forbidden: cross-origin request rejected` and a `warn` log (`Dashboard login POST rejected: cross-origin (possible CSRF)`). This blocks login CSRF (signing a victim into someone else's account).
3. The per-IP limiter (#109), before any database or argon2id work: `429` with `Retry-After`.
4. Input bounds: an email over 254 or a password over 256 characters fails without any lookup. (Over 320 or 1024 characters the route's schema rejects the body with the global `422` JSON error.)
5. `verifyPasswordLogin` runs exactly one argon2id verify on every branch (a missing account or credential is verified against a dummy hash), so the response time does not reveal whether an account exists.
6. Failure, whatever the reason: counted against the IP, `warn` log `Dashboard login failed` with `ip`, `reason` (`unknown`, `no_password`, `disabled`, `bad_password`, `too_long`) and the email through `redactEmail` (none for `too_long`), and a `302` to `/dashboard/login?error=invalid`, which shows `Invalid email or password.`. The email never goes in the URL.
7. Success: the IP's failure count is cleared; a well-formed session cookie the browser already sent is revoked first (no session stacking, no planted cookie survives login); a new session is created (`info` log `Dashboard login successful` with `userId`, `sessionId`, `ip`) and the browser is sent to the fixed `/dashboard` (no `next` parameter, no open redirect). The response also sets the `bm_device` cookie and the new-device check starts in the background (#282, see [New-device alerts](#new-device-alerts-282)). A database error answers `503` `Dashboard temporarily unavailable`.
8. Success for an account with two-factor authentication (#220): the session is created `pending` instead, for 10 minutes (cookie `Max-Age=600`), `info` log `Dashboard login: password accepted, second factor required`, and a `302` to `/dashboard/login/two-factor`. A pending session opens no other page. The `bm_device` cookie, the new-device check and the location lookup wait for the second step. See [Two-factor authentication](#two-factor-authentication-220).

**Cookie:** `bm_session=<token>`, where the token is 32 random bytes as base64url (43 characters); only its SHA-256 is stored. `HttpOnly; SameSite=Lax; Path=/dashboard`, plus `Secure` in production (#133), so over plain HTTP the browser drops it (most browsers make an exception for `localhost`). `Max-Age` is 7 days at login; after a rotation it is what is left of the 7 days.

**Lifetimes:** a session expires after 24 hours without use (idle timeout) and 7 days after login at the latest (absolute cap). Both are code constants in `session-policy.service.ts`, not env vars. All expiry math runs on the Postgres clock, so replicas agree.

**Guard** (every route registered after the public login, logout, setup and invitation accept routes), in order:

1. No cookie: `302` to `/dashboard/login`.
2. A value that is not a 43-character token, including a pre-#216 `<timestamp>.<hmac>` cookie: cleared and `302`, with no database query.
3. One query (`findActiveSession`) matches the token's hash against the current and the previous token hash of an unexpired session whose user is not disabled and whose assurance is `mfa`, or `password` while the account has no TOTP second factor (#220: so a password-level session, even one a login opened while a 2FA confirmation was committing, stops working the moment the account has 2FA); the same row says whether the account has a TOTP second factor. A `pending` session (password passed, second factor still to come) is no session here, on every protected route: it opens only the public second login step. No row: cookie cleared, `302`. A database error: `503` `Dashboard temporarily unavailable` (fail closed, and no false logout).
4. Reuse detection (see below): every session of the user is revoked, cookie cleared, `302`.
5. A cross-origin `POST`: `403` (CSRF second layer, #133; see [Same-origin check](#same-origin-check-133-420)). It runs before rotation, so a rejected request never carries a new token.
6. Rotation, when due (see below).
7. `REQUIRE_2FA` (#220): an account whose highest role (#532) the policy covers and that has no second factor gets a `302` to `/dashboard/account/two-factor` from every route except that page and its actions (logout and the assets are public routes, so they stay reachable). Logged at `debug` (`Two-factor enrolment required: redirected to the Two-factor page`).
8. An account that belongs to no workspace gets `403` (#526), on every protected route; logout still works.
9. A form sent from a page of another workspace than the current one (`?ws=`, added by `dashboard.js`) gets a `409` page and does nothing (#534, see [workspaces.md](workspaces.md#switching-534)).
10. The request goes on with `auth` (#222), the account's workspace included (`auth.workspaceId`), then the route's role check (see [Roles](#roles-222)).

The guard is an Elysia `derive`, so it runs before the form is validated (#553) and its result is typed on every handler registered after it. A `derive` can only stop a request by returning `status()`, so each refusal above sets its headers (`location`, `set-cookie`) on `set` and returns `status(302 | 403 | 409 | 503, body)`.

### Same-origin check (#133, #420)

`isSameOrigin` (`src/pages/lib/same-origin.ts`) is the CSRF second layer behind `SameSite=Lax`, run by the guard on every `POST` and by each public POST (login, logout, setup, invitation accept, password reset, the second login step, passkey sign-in and its options, the SSO start). It reads `Origin`, or `Referer` only when `Origin` is absent (a present `Origin` is never overridden, even `Origin: null`), and refuses with `403` `Forbidden: cross-origin request rejected` and a `warn` log:

- **`APP_BASE_URL` set to an `http(s)://` URL:** the header's origin (scheme, host and port) must equal the `APP_BASE_URL` origin. Default ports are the same origin (`https://x` and `https://x:443`), a path on `APP_BASE_URL` does not matter. The request URL and the `Host` header are not consulted, so it works behind a reverse proxy where the container sees `http://127.0.0.1:3000`. `Origin: http://mail.example.com` on an `https://` deployment, or any other port, is refused (#420). Open the dashboard at exactly this address: another hostname or scheme for the same server gets `403` on every POST, sign-in included. The refusal's `warn` line (`Dashboard POST rejected: cross-origin (possible CSRF)`, `Dashboard login POST rejected: ...`) carries `origin` (what the browser sent) and `expected` (the `APP_BASE_URL` origin, or `request host`).
- **SSH-tunnel exception** (with `APP_BASE_URL` set): the break-glass `ssh -L 3000:127.0.0.1:3000`, then `http://localhost:3000`, keeps working. A loopback origin (`localhost`, an address in `127.0.0.0/8`, `[::1]`; not `*.localhost`) is also accepted when it equals the origin the process was reached at (the request URL's scheme, `http:` in the container, with the `Host` header the browser sent) and the request carries none of `Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host` (a proxy adds them, a browser cannot). A hostile site cannot make a browser send a loopback `Origin`, and through the reverse proxy the `Host` is public and the proxy headers are present, so `Origin: http://localhost` is refused there.
- **Unset, or not an `http(s)://` URL** (local and dev setups; boot warns once when it is set but unusable): the header's host (name and port, not the scheme) must match the request URL's host or the `Host` header, as before #420.
- **Always refused:** neither header, `Origin: null`, a header that does not parse as a URL, or one with an opaque origin (`data:`, `file:` and the like).

The CSV export (#430) is a `GET` and checks `Sec-Fetch-Site` instead (see [CSV exports](#csv-exports-430)).

### One workspace per request (#527)

Every page, action and CSV export is limited to `auth.workspaceId`, the account's current workspace. The services require it, so a query that forgets it does not compile. A resource of another workspace answers exactly like an id that does not exist: same status, same redirect, same page. The Users page is the instance owner's and covers every account (#533). The audit log shows the workspace's events, plus the instance's own (sign-ins, account changes) to the owner only (#528).

### Roles (#222)

Every protected handler gets `auth` on its context, built from the guard's single `findActiveSession` query (the account's email and role and the session's assurance come back with the session row, so there is no second lookup):

```ts
auth: {
  workspaceId: string; // the workspace the request is limited to (#526)
  user: {
    id: string;
    email: string;
    /** In `workspaceId` (#532): what the guards rank. */
    role: "owner" | "admin" | "member";
    /** The highest role held in any workspace: `REQUIRE_2FA` and the SSO rules. */
    highestRole: "owner" | "admin" | "member";
    /** The one account that owns the instance. */
    isInstanceOwner: boolean;
  };
  session: { id: string; assurance: "password" | "mfa" };
}
```

The role is the one the account holds in the workspace the session works in (#532); an account can be an admin in one and a member in another. It is read on every request, so a role change applies on the next request. `src/pages/guards.tsx` holds the checks, used as each route's own `beforeHandle` (they run after the guard):

| Helper | Lets through | Used for |
|---|---|---|
| `memberGuard` | any signed-in account | home, profile (your own name, #546), change password (form and `POST`, #279), active sessions (the page and both sign-out actions, own sessions only, #281), two-factor authentication (the page and its four actions, own account only, #220), send (form and `POST`), a waiting scheduled email's time, send now and cancel (#539, checked in the route: a member's own API keys only), emails and inbound lists and detail pages, restore from trash (single message), inbound reply form, tombstones, templates (view and create; edit and delete of the member's own templates, checked in the service, #219), API keys (#219: the page, create, allowed senders and revoke, scoped in the service to the member's own keys; a member's keys are always restricted), and the view pages (`GET`) of domains, webhooks and their deliveries, DMARC reports and suppressions |
| `adminGuard` | admins and the owner | the API key admin toggle (`POST /dashboard/api-keys/:id/admin`; admins and the owner also see and manage every key and create admin keys, #219), every domain, webhook and suppression change (create, verify, delete, edit, DKIM key rotation #250, replay a delivery), edit and delete of any template (#219), trash (single and bulk), bulk restore, permanent delete (single and bulk) and empty trash, outbound and inbound, the Mailboxes pages and their actions (#574, then `mailboxGuard`: `404` outside the mailbox server's workspace), and the Members page and its actions (#533; the owner-only rules are checked in the service). Trash is admin-only because the purge worker hard-deletes it after `TRASH_RETENTION_DAYS` |
| `instanceGuard` | the owner of the BunMail instance, whatever its role in the current workspace (#533) | the Users page and its actions (#218, including Reset password #277 and naming a workspace's owner), the Workspaces page (#534) and the users CSV export: they act on the whole instance |
| `ownerGuard` | owners | no route: changing roles and making owners (#533) are owner-only inside the member service, which checks the live role in its transaction |

They are thin wrappers of `requireRole(min)`, which ranks owner > admin > member. `requireAssurance(level)` is the same kind of check on the session: `requireAssurance("mfa")` refuses a `password` session. No route uses it: two-factor authentication (#220) is enforced by the login (a `pending` session until the code) and by the `REQUIRE_2FA` policy in the guard, so accounts without a second factor keep working unchanged.

A denial answers `403` with a small "Forbidden" page in the dashboard layout (it names the required and the current role, nothing else) and logs `warn` `Dashboard access denied: role too low` with `userId`, `role`, `required`, `method` and `path` (`Dashboard access denied: instance owner only` for `instanceGuard`; `Dashboard access denied: session assurance too low` with `userId`, `sessionId`, `assurance`, `required`, `method`, `path` for `requireAssurance`). The sidebar shows **Members** (and **Mailboxes**, in the workspace of a mailbox server, #574) to admins and owners and **Users** to the instance owner only (#533). That is display only: the guards decide. Invitations has no sidebar entry; it is linked from Members and from the dashboard home (**Invite teammates**).

Deny by default: `test/integration/dashboard-route-access.integration.test.ts` reads every route from the plugin and fails when one is missing from its table, when a protected route does not carry exactly the role guard its table entry names, or when a request gets the wrong answer (no cookie: `302` to the login page; a role too low: `403`; a role high enough: neither). A new dashboard route needs a role guard and a table entry.

**Token rotation and reuse detection.** When a request presents the current token and that token is older than 60 seconds, the session gets a fresh token: one conditional `UPDATE` moves the old hash to `previous_token_hash`, stores the new one, and slides `last_seen_at` and `expires_at` forward (this write is also the idle-timeout refresh, so an active session costs at most one write a minute). The response carries the new cookie. Then:

- A request that still carries the replaced token (parallel tabs, a page and its form post) is served normally for 30 more seconds, without a new cookie.
- Two requests that race to rotate: exactly one wins and sets the new cookie; the other is served without one.
- The replaced token presented **after** those 30 seconds means two parties hold the session: every session of the user is revoked, the `warn` log `Session token reuse detected: all sessions of the user revoked` (with `userId`, `sessionId`, `ip`) is written, the cookie is cleared and the browser is sent to the login page. If revoking fails, the request gets `503`.
- A token two or more rotations old is reuse too: every replaced hash is kept in `session_token_history` until the session ends, so any superseded token, however old, revokes every session of the user, on protected pages and also when presented to the login or logout page. A token that was never issued, or belongs to an expired or revoked session, is simply rejected (cookie cleared, `302`).
- A rotation error is logged (`Dashboard session rotation failed`) and the request is served; the old token stays current.

So a copied cookie is detected as soon as both copies are used: whichever side falls behind a rotation presents a superseded token, and the account is signed out everywhere. A thief who keeps the session active while the real user is idle is caught the moment the real browser returns, however many rotations have passed. The limit: if the real browser never comes back, the thief's session lives until the 7-day cap, a `reset-owner`, or a sign-out from the [Active sessions](#active-sessions-281) page (#281). The cost is a rare false logout: if the response carrying a new cookie never reaches the browser (a dropped connection), its next request after the grace period looks like reuse.

**Logout** (`POST /dashboard/logout`, public): same-origin only (`403` and a `warn` log otherwise). It deletes the session row (matched by the current or the previous token hash, so a just-rotated cookie still logs out), logs `Dashboard logout` with `sessionId` and `ip`, and always clears the cookie and redirects to `/dashboard/login`, also for a missing, malformed, already revoked or legacy cookie, and after a database error (logged as `Dashboard logout: session revoke failed`). Replaying the old cookie afterwards gets a `302` to the login page.

The login page also shows a static first sign-in hint (open the owner setup link from the server logs, or run `reset-owner`); there is no database lookup behind it, so the public page says nothing about the setup state. Expired rows are deleted by the purge worker on boot and every 6 hours (`Expired session sweep completed`); the guard enforces expiry itself, so security never depends on that sweep.

### Owner setup (#215)

On first boot BunMail creates the owner account for `BUNMAIL_OWNER_EMAIL` and logs a one-time link at `warn` (at `error` when `LOG_LEVEL=error`) (`Owner setup link`): `<APP_BASE_URL>/dashboard/setup?token=...`, or `http://localhost:PORT/...` (with a `hint` field) when `APP_BASE_URL` is unset or not an `http(s)://` URL. The link is single use and valid for 24 hours; until setup is done each restart replaces it, so only the most recent link works. `bun run src/db/reset-owner.ts` (in Docker: `docker compose exec app bun run src/db/reset-owner.ts`) prints a fresh one.

1. `GET /dashboard/setup?token=...` is public (registered before the session guard, so the guard never runs for it). It only reads the token: a missing, malformed, unknown, expired, used or replaced token gets the same `400` "invalid link" page, which never echoes the token (missing and malformed tokens are rejected before any database call). A `token` longer than 128 characters, or a repeated `token` parameter, fails the route's schema instead and gets the global `422` JSON error.
2. A live token renders the form (`200`): the owner email, a hidden token field, password and confirmation (15 to 256 characters, counted in code points).
3. `POST /dashboard/setup` (form fields `token`, `password`, `confirm`) checks same-origin itself first, since the guard's CSRF check does not run on public routes: a cross-origin `Origin`/`Referer`, or neither header, gets `403` `Forbidden: cross-origin request rejected` and a `warn` log (`Owner setup POST rejected: cross-origin (possible CSRF)`). Then the token (the same `400` invalid page), then the password policy (a policy error re-renders the form with `200`, no hashing and no write), then it spends the token and stores the argon2id password hash. A token spent by a concurrent submission in between also gets the `400` invalid page.
4. On success the server logs `Owner setup completed` at `warn` (`owner` through `redactEmail`, client `ip`). In the same transaction that stores the password, every session of the owner is deleted and a new one is opened (#216); its token is set as the `bm_session` cookie (the same attributes and 7-day `Max-Age` as a login) and the browser is redirected (`302`) to `/dashboard`.

Every response from the setup handlers, including the `403` and `302` (but not a `422` schema rejection, which never reaches the handler), sends `Cache-Control: no-store`, `Referrer-Policy: strict-origin` (the pages also carry a matching meta tag; a `Referer` carries the origin only, never the token URL, and `no-referrer` would make browsers send `Origin: null` on the form POST, which the same-origin check rejects), `X-Content-Type-Options: nosniff` and `X-Frame-Options: DENY`.

After setup the owner signs in at `/dashboard/login` with `BUNMAIL_OWNER_EMAIL` and that password. `reset-owner` signs the owner out of every session as soon as it runs, and completing its link does so again. Internals: [docs/users.md](users.md#owner-bootstrap-215).

### Invitations (#217)

Admins and owners invite people into their current workspace at **Invitations** (`/dashboard/invitations`, linked from Members and the dashboard home). The list, its CSV and every action cover that workspace only (#533). Internals and the full rules: [docs/users.md](users.md#invitations-217).

- **Invite form:** an address and a role. The owner may grant `admin` or `member`, an admin only `member` (the select lists only those). The service re-checks the role against the signed-in account's role: a crafted `role=owner`, or an admin posting `role=admin`, gets `403`. An address that belongs to a member of the workspace is refused with an error flash. One that has an account elsewhere is invited like an unknown one: same answer, same email, same page (#533). Inviting a pending address replaces its link, except that an admin cannot replace (or downgrade) a pending admin invitation from the owner: that gets the error flash `A pending invitation from a higher role exists for this address.` and nothing changes.
- **Pending list:** email, role, invited by, created, expires, with **Resend** (a new link for the same address and role; the old one stops working) and **Revoke**. Rows of a role the viewer cannot grant (admin invitations, for an admin) show "Owner only".
- **Email or one-time link:** when `SYSTEM_MAIL_FROM` is set and its domain is registered and DKIM-verified, the invitation is emailed (`Invitation sent by email.`). Otherwise, or when the send fails, the flash says why (`no system sender is configured`, `the system sender's domain is not registered or not DKIM-verified`, `sending failed`, or `APP_BASE_URL is not set, so no usable link could be emailed`: a link that falls back to `localhost` is never emailed) and the accept link is shown **once**, through the one-time reveal store (kind `invite_link`, bound to the inviter's user and session, 60 seconds, #280). The link never appears in a URL, a flash message or a log. The Invitations, Users, API Keys and Webhooks pages, which can show a one-time secret, are sent with `Cache-Control: no-store`.

**Accepting** (public, registered before the session guard like owner setup):

1. `GET /dashboard/invite?token=...` only reads the token. Missing, malformed, unknown, expired, used and revoked tokens, and invitations whose inviter was since deleted, disabled or demoted below the role it granted, all get the same `400` "This invitation link is not valid" page, which never echoes the token. A live token renders the form (`200`): the workspace, the invited address and role, then two ways to accept. The page is the same whether or not the address has an account. To create one: a hidden token field, a name (1 to 100 characters, no control or invisible formatting characters) and a password with confirmation (15 to 256 characters, the owner setup policy).
2. `POST /dashboard/invite` (form fields `token`, `name`, `password`, `confirm`) checks same-origin first (`403` and a `warn` log `Invitation accept POST rejected: cross-origin (possible CSRF)`), then the token (the same `400` page), then the policy (a problem re-renders the form with `200`, no hashing, no write), then creates the account, its password and its session in one transaction and spends the token.
3. When the address has an account, the answer is `409` with a page that offers to sign in. The invitation stays open.
4. On success the session the browser already presented is revoked (as at login), the new session's cookie is set (same attributes and 7-day `Max-Age` as a login) and the browser goes to `/dashboard`. Logged at `warn` as `Invitation accepted`.

**With an existing account (#533).** It takes the link and a sign-in as the invited address; neither is enough alone.

1. **I already have an account** (`POST /dashboard/invite/sign-in`, field `token`) keeps the token in the `bm_invite` cookie (`HttpOnly`, `SameSite=Lax`, `Path=/dashboard`, `Secure` in production, 15 minutes) and goes to the confirmation.
2. `GET /dashboard/invite/accept` asks for a sign-in when there is none. Every way to sign in (password, two-factor code, passkey, SSO) comes back here while the cookie lives. It shows the workspace and the role, and changes nothing.
3. **Join this workspace** (`POST /dashboard/invite/accept`, field `token`) adds the membership, spends the token, clears the cookie and opens the dashboard in the joined workspace. Logged at `warn` as `Invitation accepted by an existing account`.

Signed in as another account, the page names both addresses and offers to sign out (`403` on the `POST`). An account that is a member already keeps its role. These routes are public, before the session guard, so an account that belongs to no workspace can use them; they look the session up themselves. `REQUIRE_2FA` applies from the next page.

Every response from the accept handlers sends the same auth-page headers as owner setup (`Cache-Control: no-store`, `Referrer-Policy: strict-origin` plus the meta tag, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`).

### Members (#533)

Admins and owners see who belongs to the current workspace at **Members** (`/dashboard/members`). The rules, side effects and log lines: [docs/workspaces.md](workspaces.md#members-533).

| Action | Route | Who | Confirmation |
|---|---|---|---|
| Make admin / Make member | `POST /dashboard/members/:id/role` (`role`) | an owner, on anyone else | none |
| Make owner | `POST /dashboard/members/:id/owner` (`password`) | an owner, on an active admin or member | the acting owner's password, throttled like login |
| Remove | `POST /dashboard/members/:id/remove` | an owner on anyone else, an admin on plain members | browser confirm |
| Leave workspace | `POST /dashboard/members/leave` | anyone but the last active owner; also in the sidebar's workspace menu, for members too (#534) | browser confirm |

Only the membership ends: the account and its other workspaces stay, and it stays signed in. The API keys it created in this workspace stop working ("Disabled: creator left the workspace"). Records it created show **Former member**.

### Mailboxes (#574)

With a bunmail-mailbox server configured, admins and owners of its workspace manage its users and their devices at **Mailboxes** (`/dashboard/mailboxes`): add, disable, enable, delete, revoke a device, and make the setup link with which the person adds one. In every other workspace the routes answer `404` and the menu has no entry (`mailboxGuard`, after `adminGuard`). Settings, rules and failures: [docs/mailboxes.md](mailboxes.md). The link leads to a public page, `/mailbox-setup`, that needs no account ([Setup links](mailboxes.md#setup-links)).

### Users (#218)

The owner of the BunMail instance manages every account at **Users** (`/dashboard/users`), from any workspace (#533). Internals, side effects and log lines: [docs/users.md](users.md#account-management-218).

- **List:** every account with name, email, workspaces (and the role in each), status (active or disabled) and creation date; the viewer's own row is marked `(you)`. Every stored value is escaped.
- **Buttons:** only the actions that apply to that row (`allowedAccountActions`); every action is checked again in the service on the live rows, under the owner lock.
- **Workspaces without an active owner** are listed above the table, with a form to name one.

| Action | Route | On | Confirmation |
|---|---|---|---|
| Deactivate | `POST /dashboard/users/:id/deactivate` | any other account | browser confirm; signs the account out everywhere |
| Reactivate | `POST /dashboard/users/:id/reactivate` | a deactivated account | none |
| Remove | `POST /dashboard/users/:id/remove` (`confirm`) | any other account, unless a workspace would lose its last active owner | type the account's email |
| Transfer instance | `POST /dashboard/users/:id/transfer` (`password`) | an active admin or owner of the default workspace | the instance owner's current password, throttled like login (per account and per client IP, `DASHBOARD_LOGIN_RATE_LIMIT_*`) |
| Reset password (#277) | `POST /dashboard/users/:id/reset-password` | any other active account | browser confirm; shows a one-time link |
| Name an owner (#533) | `POST /dashboard/workspaces/:id/owner` (`userId`, `password`) | a workspace without an active owner | the instance owner's current password, same throttle |

Making an admin a member restricts every admin API key it created in that workspace (they stay active). Deactivating or removing an account disables every active API key it created (the API keys page shows "Disabled: creator deactivated" or "creator removed"); reactivating does not re-enable them. A transfer moves the old owner's templates, domains and webhooks to the new owner, never its API keys (#219). Only keys of an active admin or the owner (or with no creator) get a **Make admin** button; a crafted promotion of a member's key is refused with a flash. Template and webhook creates attach to the user's own active key (a member without one gets "Create an API key first"). For members, the emails and suppressions key filters and the inbound reply key picker list only their own keys, and "Created by" shows a masked email when the account has no name.

Nobody acts on their own account (the instance owner resets its password with `reset-owner`). A refusal that no button leads to (own account, not the instance owner) gets the `403` page; a race or a typo (already changed, wrong confirmation, wrong password, target no longer eligible, account gone) and a workspace's last owner go back to the page with an error flash, and so does an exhausted password budget (`Too many failed attempts, try again later.`, no password check runs). Reactivation also signs the account out of any session left over from a login that raced its deactivation. Every outcome is logged.

### Password reset (#277)

**Reset password** on the Users page issues a one-time link for the account and shows it **once** to the issuer, through the one-time reveal store (kind `password_reset_link`, bound to the issuer's user and session, 60 seconds, #280): copy it and hand it to the account holder privately. It is never emailed, and never in a URL, a flash message or a log. It works once, for one hour (database clock); issuing a new one kills the previous one. A deactivated account must be reactivated first (error flash `Reactivate the account before resetting its password.`). When `APP_BASE_URL` is unset the flash says the link points at localhost. Internals: [docs/users.md](users.md#password-resets-277).

**Completing** (public, registered before the session guard like the invitation accept page, with the same auth-page headers):

1. `GET /dashboard/reset?token=...` only reads the token. Missing, malformed, unknown, expired, used and revoked tokens, and links whose account was since disabled, or whose issuer was since deleted, disabled or no longer owns the instance, all get the same `400` "This password reset link is not valid" page, which never echoes the token. A live token renders the form (`200`): the account's address (escaped), a hidden token field, a new password with confirmation (15 to 256 characters, the owner setup policy).
2. `POST /dashboard/reset` (form fields `token`, `password`, `confirm`) checks same-origin first (`403` and a `warn` log `Password reset POST rejected: cross-origin (possible CSRF)`), then the token (the same `400` page, logged only at `debug`), then the policy (a problem re-renders the form with `200`, no hashing, no write), then, in one transaction, spends the token, replaces the password, signs the account out of every session, revokes its other open tokens and the invitations and reset links it issued (its pending invitations must be sent again), and opens a new session. A login that checked the old password while the reset ran gets the generic invalid email or password answer.
3. On success the session the browser already presented is revoked (as at login), the new session's cookie is set and the browser goes to `/dashboard`. Logged at `warn` as `Password reset completed` (with `twoFactorRemoved`).

A completed reset also removes the account's two-factor authentication and recovery codes (#220), its passkeys (#223) and its single sign-on links (#224, with the sessions they opened): it is the recovery path when the authenticator app is lost, and an identity linked by whoever had access before does not survive it. The new session is a `password` one; under `REQUIRE_2FA` the user is then sent to enrol again.

### Change password (#279)

Every signed-in account, the owner included, changes its own password at **Change password** (`/dashboard/account/password`, linked from the bottom of the sidebar for every role). Internals: [docs/users.md](users.md#password-change-279).

1. `GET /dashboard/account/password` renders the form (`no-store`): the account's address (escaped), the current password, a new password and its confirmation. Fields are never refilled after a refusal.
2. `POST /dashboard/account/password` (form fields `current`, `password`, `confirm`, `memberGuard`): the session guard refuses a cross-origin POST first (`403`). Then the failed-attempt budget: the login limiter's settings (`DASHBOARD_LOGIN_RATE_LIMIT_*`) under keys of its own, `password:user:<userId>` and `password:ip:<client IP>` (IPv6 by `/64`); over budget the form comes back with `429` and `Too many attempts. Try again later.`, before any argon2id work. Then the policy, with no argon2id and no attempt counted (current password required; the new one 15 to 256 characters, confirmed, different from the current one; `200` with the message). Then the attempt is counted and the current password verified, exactly one argon2id verify; a wrong one gets `200` and the generic `Current password is incorrect.` and stays counted. A completed change clears both keys.
3. On success, in one transaction: the password is replaced, every session of the account is signed out (this browser's too), the account's open reset links are revoked, and a fresh session bound to the new password is opened for this browser; its cookie is set and the browser goes back to the form with `Password changed. You were signed out on every other device.` If the password was reset elsewhere, or the account deactivated, between the check and the change, nothing changes (`409`). Two-factor authentication (#220) is kept, and the new session has the assurance of the one the change was made from (an `mfa` session stays `mfa`). Logged at `warn` as `Password changed` (`userId`, the new `sessionId`, `previousSessionId`, `sessionsRevoked`, `resetLinksRevoked`, `ip`); a refusal is `warn` `Password change refused` with a `reason`. Never a password.

### Active sessions (#281)

Every signed-in account, the owner included, sees and signs out its own sessions at **Active sessions** (`/dashboard/account/sessions`, in the Account group at the bottom of the sidebar, next to Change password). Only the account's own sessions: other accounts' sessions are managed from the Users page (deactivation signs an account out everywhere). Internals: [docs/users.md](users.md#active-sessions-281).

1. `GET /dashboard/account/sessions` (`memberGuard`, `no-store`) lists one row per **live** session of the account, most recently active first: the same predicate the session guard uses (unexpired, which covers the 24 h idle and 7 d absolute rules, and `password` or `mfa` assurance), so an expired or `pending` session is never listed. Each row shows the device (browser and system parsed from the stored user agent, for example `Chrome on macOS`; `Unknown browser` when unrecognized), the IP address, the approximate location when one is stored (the column appears only then, labelled "Approximate location": a VPN or proxy shows its own location), signed in at and last active (moved forward by each token rotation, so at most a minute behind), and a **This device** badge on the session of the request. Every stored value is escaped.
2. `POST /dashboard/account/sessions/:id/revoke` (`memberGuard`; the session guard refuses a cross-origin POST with `403`) signs out one session. The delete is scoped to the account in SQL, so another account's session id, or an unknown one, changes nothing: the page comes back with `404` and `That session was not found: nothing was changed.` (logged at `warn` as `Session revoke refused: not one of the user's sessions`). Another of the account's sessions: back to the page with `Signed out that device.`; its cookie stops working at once. The current session: this browser is signed out (cookie cleared, `302` to the login page). Logged at `warn` as `Session revoked by its user` (`userId`, the revoked `sessionId`, `currentSessionId`, `current`, `ip`).
3. `POST /dashboard/account/sessions/revoke-others` (`memberGuard`, same-origin) signs out every session of the account except the current one (their token history goes with them) and comes back with `Signed out N other devices.` Logged at `warn` as `Other sessions revoked by their user` (`userId`, the kept `sessionId`, `sessionsRevoked`, `ip`).

**Approximate location** is off by default. With `GEOIP_DB_PATH` (an offline DB-IP Lite or GeoLite2 `.mmdb` file) or the opt-in online provider (`GEOIP_PROVIDER=ipinfo` with `GEOIP_API_TOKEN`, which sends every sign-in IP to ipinfo.io), the location of a new session's IP is looked up once, in the background, after the session is created (login, owner setup, invitation accept, password reset, password change), and stored on the session; it never delays or fails a sign-in. Setup: [docs/self-hosting.md](self-hosting.md#approximate-session-locations-geoip-281).

**Sidebar by role.** Members do not see links to admin-only pages: the Users entry (and the Invitations link on the home page) are shown to admins and the owner only. API Keys is a member page since #219 (a member's own keys). The session guard records the viewer's role in a request-scoped holder (`src/pages/viewer.ts`, keyed on the request's log context, never added to log lines), which the sidebar reads; when the role is unknown the links are hidden (fail closed). Display only: every route checks the role itself. The same holder records whether the viewer holds an SSO link (#224), from the guard's one query, so Sign-in methods stays in the sidebar for it even when no provider is configured.

### New-device alerts (#282)

A successful `POST /dashboard/login` sets `bm_device` (32 random bytes as base64url; `HttpOnly; SameSite=Lax; Path=/dashboard`, `Secure` in production, `Max-Age` 400 days): the browser's own value when it sent a well-formed one, a new one otherwise (a malformed or oversized value counts as absent). It is set again at every sign-in, which refreshes it, and logout leaves it. It is not a credential: no route accepts it for anything, it only lets the login recognize a browser that signed in before. Then, in the background (the response does not wait and the login never fails because of it):

1. The browser is recorded for the account in `user_devices` (only the cookie's SHA-256, the device label, IP and approximate location).
2. Seen by this account within the last 30 days: nothing more. The account's first browser ever: recorded without an alert.
3. Otherwise (new to the account, or not seen for over 30 days): "New sign-in to your BunMail account" goes to the account's address from `SYSTEM_MAIL_FROM` (DKIM-signed), with the masked address, browser and OS, IP, approximate location when known, the time (UTC) and what to do (sign in, **Account > Active sessions > Sign out all other devices**, change the password, tell an administrator). The email contains **no links** at all. Without a usable `SYSTEM_MAIL_FROM` nothing is sent and the event is logged (`New-device sign-in`, `info`).

For an account with two-factor authentication (#220) all of this happens at the second step (`POST /dashboard/login/two-factor`), once the code is accepted: the password alone sets no `bm_device` cookie and sends no alert. A passwordless passkey sign-in (#223) and an SSO sign-in (#224) run the same check: an SSO sign-in at the callback for an account without a second factor, at the second step otherwise.

Owner setup, invitation accept, password reset and password change never send this alert. Internals and log lines: [docs/users.md](users.md#new-device-alerts-282).

### Two-factor authentication (#220)

Every account, the owner included, can protect its sign-in with a time-based code (TOTP, RFC 6238: 6 digits, 30 seconds, SHA-1) from an authenticator app, at **Two-factor** (`/dashboard/account/two-factor`, in the Account group of the sidebar). Internals: [docs/users.md](users.md#two-factor-authentication-220).

**Turning it on** (all `memberGuard`, own account only; the session guard refuses cross-origin `POST`s):

1. `GET /dashboard/account/two-factor` (`no-store`) shows the state: off (a **Set up** button), an enrolment in progress, or on (since when, recovery codes left, with a warning at 3 or fewer).
2. `POST /dashboard/account/two-factor/start` (form field `password`): the **current password** first, so a stolen session cookie alone cannot turn 2FA on (which would sign the owner's other devices out and lock the account behind a code only the thief has). It uses the password change's budget (`password:user:<userId>`, `password:ip:<client IP>`, `DASHBOARD_LOGIN_RATE_LIMIT_*`): over budget `Too many attempts. Try again later.` before any argon2id work, then exactly one argon2id verify; a wrong password gets `Current password is incorrect.` and nothing is written (`warn` `Two-factor enrolment start refused` with `reason`). Then a new random secret (20 bytes), kept encrypted on this session until confirmed (only this step writes it, so confirming cannot happen without a start that passed the password); `302` back to the page, which shows a QR code (inline SVG drawn on the server, no script, no image request) and the key in groups of four for typing in by hand. The `otpauth://` URI is never written into the page, a URL or a log. Starting again replaces the secret. `info` log `Two-factor enrolment started`.
3. `POST /dashboard/account/two-factor/confirm` (form field `code`): the first code from the app. Wrong: back to the page with `Invalid code. Try again.` (the enrolment stays). Right, in one transaction: the second factor is stored, ten recovery codes are created, **every other session of the account is signed out**, and this one counts as verified with a second factor (`mfa`). The page then shows the recovery codes **once** (one-time reveal bound to this user and session, kind `recovery_codes`, 60 seconds, #280). `warn` log `Two-factor authentication enabled` (`userId`, `sessionId`, `sessionsRevoked`, `ip`). The account is emailed (see **Security emails** below).

**Signing in** with it on:

1. `POST /dashboard/login` with the right password opens a `pending` session (10 minutes) and redirects to `/dashboard/login/two-factor` (see [Auth Flow](#auth-flow) step 8).
2. `GET /dashboard/login/two-factor` (public, auth-page headers) shows the code form when the browser holds a pending session; anything else goes to `/dashboard`, where the guard decides.
3. `POST /dashboard/login/two-factor` (form field `code`): same-origin first (`403`), then the pending session (none: `302` to `/dashboard`, cookie untouched, so a double click cannot sign out the winner). The field takes the 6-digit code or a recovery code (case, spaces and dashes ignored). Then the failed-attempt budget (below), then, in one transaction, the code is checked and spent and the session becomes `mfa` with a **new token** (the pending token stops working at once). Success: `302` to `/dashboard`, `info` log `Dashboard login successful` with `method` (`totp` or `recovery_code`); a recovery code adds `warn` `Recovery code used` with `recoveryCodesLeft`. Then the `bm_device` cookie, the new-device check (#282) and the location lookup (#281), as for a password-only sign-in. A wrong code: the form again with `Invalid code. Try again.` (`warn` `Two-factor sign-in failed: invalid code`). **Cancel and use another account** signs the pending session out (`POST /dashboard/logout`).
4. **Replay protection:** a code is accepted only once. Its time step must be newer than the last accepted one (window: the current step and one either side), and the new step is stored by a compare-and-swap in the same transaction, so even two simultaneous submissions of one code cannot both pass.

**Failed-attempt budgets.** Every check of a code is budgeted with fixed numbers, **5 failures per 15 minutes** per key (`TWO_FACTOR_MAX_FAILURES`, `TWO_FACTOR_WINDOW_SECONDS`), **always on**, whatever `DASHBOARD_LOGIN_RATE_LIMIT_*` says (a 6-digit code needs a budget). The attempt is counted before the code is checked, so a parallel burst checks at most the budget. Two budgets, so neither can be spent to block the other:

- **The second login step**: `totp:user:<userId>` and `totp:ip:<client IP>` (IPv6 by `/64`). Once spent the pending session is revoked and the browser goes back to the login page (`/dashboard/login?error=two_factor_locked`: `Too many invalid codes. Wait a few minutes, then sign in again.`; `warn` `Two-factor sign-in blocked: too many attempts, pending session revoked`); the account stays blocked until the window ends, from any address. The account key is reached only through this step, which needs the password, so blocking it costs an attacker the password first; when it runs out the account is emailed (once per window, see below). A success clears the account key and gives back its own count on the address key.
- **Checks inside a session** (turning 2FA off, new recovery codes): `totp:session:<sessionId>` and the same address key, **never** the account key, so a stolen session cannot lock the real user's sign-in. Wrong codes and, on the disable form, wrong passwords count. Once the session's own key is spent the session is **revoked** (`warn` `Two-factor code budget spent in a session: session revoked`, with `action`) and the browser goes to the login page.

**Recovery codes.** Ten codes (`xxxx-xxxx-xxxx-xxxx`, 80 random bits each), each works once in place of a code from the app. `POST /dashboard/account/two-factor/recovery-codes` (form field `code`, a code **from the app**, not a recovery code) replaces all of them with ten new ones, shown once (`warn` `Recovery codes regenerated`); the account is emailed.

**Turning it off.** `POST /dashboard/account/two-factor/disable` (form fields `password`, `code`): on an account without 2FA the answer is `Two-factor authentication is off.` at once, before any password work, so the form never says whether a password is right. Otherwise the current password **and** a code (from the app, or a recovery code), under the session's budget; a wrong one gets `The password or the code is incorrect.` The second factor and every recovery code are deleted; sessions are kept. `warn` `Two-factor authentication disabled` (with `method`); the account is emailed. Under `REQUIRE_2FA` the account is then sent back to the page until it enrols again.

**Lost authenticator.** Use a recovery code. Without one: the instance owner issues a password reset link (#277) for the account, which removes its two-factor authentication when completed; the owner runs `reset-owner`, whose link does the same when completed (issuing it changes nothing). A password change keeps 2FA, and an ownership transfer keeps both accounts' 2FA.

**Security emails.** Like the new-device alert (#282): from `SYSTEM_MAIL_FROM`, DKIM-signed, never unsigned, **no links**, in the background (never delays or fails the action), each with the masked address, the IP and the time (UTC) and the advice to change the password, check Two-factor and sign out other devices. Sent when 2FA is turned on, turned off, when the recovery codes are replaced, when a completed reset link or `reset-owner` link removed it, and when the second login step's account budget runs out (password right, codes failing: a likely password compromise; at most once per account per 15 minutes, per replica). Logged `warn` `Two-factor security alert sent` (redacted address) or `Two-factor security alert not sent` (`info` with `reason: not_configured` when `SYSTEM_MAIL_FROM` is unset, `warn` otherwise), always with `event` and `userId`.

**Policy.** `REQUIRE_2FA` (`none` by default, `owner`, or `admin` for admins and the owner) holds an account it covers on its Two-factor page until it enrols (see the guard above); the page says `Your role requires two-factor authentication`. It applies to every session of such an account, including those opened by owner setup, invitation accept and a password reset.

### Passkeys (#223)

Every account, the owner included, can add passkeys (WebAuthn: the device's screen lock, a phone, or a security key) at **Passkeys** (`/dashboard/account/passkeys`, in the Account group of the sidebar). A passkey signs in **on its own** (passwordless) and, after the password, completes the **second login step** like a TOTP code. Off, with a note on the pages, while `APP_BASE_URL` gives no relying party (see Configuration). Internals: [docs/users.md](users.md#passkeys-223).

Each ceremony is two requests, run by `dashboard.js` (no inline script): an **options** request (a same-origin `fetch` `POST`, form-encoded, answering JSON `{ options }` or `{ error }`), then the browser's prompt (`navigator.credentials.create` / `get`, user verification required), then a **finish** form `POST` whose hidden `credential` field carries the result as base64url JSON, answered with a normal redirect. Challenges are single-use, live 5 minutes, and are bound to what started the ceremony; they are kept in memory per replica (several replicas need sticky sessions).

**Adding** (all `memberGuard`, own account only; the session guard refuses cross-origin `POST`s):

1. `GET /dashboard/account/passkeys` (`no-store`): the passkeys (name, added, last used), each with a rename form and a remove form, and the add form.
2. `POST /dashboard/account/passkeys/options` (fields `name`, `password`, JSON answer): the name (1 to 64 characters, `400` `Give the passkey a name.` / `The name can be at most 64 characters.`), then the **current password** under the password change's budget (`password:user:<id>`, `password:ip:<bucket>`; `429` over budget, `400` `Current password is incorrect.`), then creation options (the existing passkeys excluded, a discoverable credential, no attestation) and a challenge bound to this session.
3. `POST /dashboard/account/passkeys` (field `credential`): verified against this session's challenge, the exact origin and RP ID. Success: `Passkey added.`; when it is the account's first second factor every other session is signed out (`Passkey added. You were signed out on every other device.`), and this session becomes `mfa`. Refusals: `The passkey setup expired or was already used. Start again.`, `The passkey could not be verified. Start again.`, `That passkey is already registered.`
4. `POST /dashboard/account/passkeys/:id/rename` (field `name`) and `POST /dashboard/account/passkeys/:id/delete` (field `password`, the password change's budget): only the account's own passkeys (`That passkey was not found: nothing was changed.`). Removing a passkey also signs out the sessions it opened. Removing the last second factor is allowed, as turning TOTP off is; `REQUIRE_2FA` then holds the account on its Two-factor and Passkeys pages.

**Passwordless sign-in** (public): the login page shows **Sign in with a passkey** when passkeys are on. `POST /dashboard/login/passkey/options` checks the client's login budget (the password login's, `429` over it) and counts one attempt, sets the `bm_wa` cookie (32 random bytes, `HttpOnly`, `SameSite=Strict`, `Secure` in production, `Path=/dashboard`, 5 minutes) and answers discoverable-credential options (no account named, no email typed). `POST /dashboard/login/passkey` (field `credential`) spends that challenge and clears the cookie; the passkey must exist, carry its owner's user handle, verify, and have a growing signature counter, and the account must be active. Every failure: `302` to `/dashboard/login?error=passkey` (`That passkey could not sign you in. Try again, or use your password.`), never saying whether an account exists. Success: the browser's previous session is replaced, an **`mfa`** session bound to the passkey is opened (it satisfies `REQUIRE_2FA`), the attempt is given back, and the location lookup and the new-device check run, as after a password.

**Second login step** (public, needs a `pending` session): `GET /dashboard/login/two-factor` offers the account's factors, the code form (TOTP) and/or **Use a passkey**. `POST /dashboard/login/two-factor/passkey/options` answers options listing the account's passkeys (no pending session: `401` JSON with `redirect: "/dashboard"`). `POST /dashboard/login/two-factor/passkey` (field `credential`) spends the **same budget as a wrong code** (`totp:user:<id>`, `totp:ip:<bucket>`, 5 per 15 minutes, counted first); a refused passkey re-renders the step with `That passkey was not accepted. Try again.`; once the budget is spent the pending session is revoked exactly as for codes. Success: an `mfa` session with a fresh token, then the post-login steps.

**Clone detection.** A signature counter that does not grow (when either the stored or the received one is non-zero) refuses the sign-in, is recorded (`auth.passkey.counter_regressed`) and emails the account. Counters that stay 0 (synced platform passkeys) are allowed.

**Security emails** (no links, in the background): `A passkey was added to your BunMail account`, `A passkey was removed from your BunMail account` (with the passkey's name), `A passkey sign-in on your BunMail account was refused` (counter). A completed reset link or `reset-owner` link removes the passkeys with TOTP and its email lists what was removed.

**Logs.** `debug` `Passkey sign-in started`; `warn` `Passkey sign-in failed` (`ip`, `reason`: `no_challenge`, `rejected`, `unknown_credential`, `counter_regressed`, `account_disabled`, `passkey_removed`; `userId` when the passkey was found); `info` `Dashboard login successful` (`method: "passkey"`, `passkeyId`); `warn` `Two-factor sign-in failed: passkey not accepted` (`reason`); `warn` `Passkey refused: signature counter did not increase (possible clone)` (`userId`, `passkeyId`, `ip`); `info` `Passkey registration started`; `warn` `Passkey registration start refused` / `Passkey registration refused` (`reason`); `warn` `Passkey added` (`passkeyId`, `sessionsRevoked`), `Passkey removed`, `Passkey removal refused`, `Passkey rename refused`; `info` `Passkey renamed`; `debug` `Passkey registration did not verify` / `Passkey assertion did not verify` (the library error's class only: its messages quote the challenge). Never a public key, a challenge or a response.

### Sign-in methods (#224)

Single sign-on with an OpenID Connect provider (#224): an account links an identity at a provider here, then signs in with it from the login page ([Signing in with SSO](#signing-in-with-sso-224)). Every account, the owner included, manages its own links at **Sign-in methods** (`/dashboard/account/sso`, in the Account group of the sidebar when a provider is configured or the account holds a link). The providers come from `.env` (a provider's client id and secret, its issuer unless it is the `google` or `gitlab` preset, and `SSO_PROVIDERS` for the others, see [docs/users.md](users.md#single-sign-on-224)); SSO also needs an `https://` `APP_BASE_URL`. Internals and every rule: [docs/users.md](users.md#linking-an-identity-account--sign-in-methods).

1. `GET /dashboard/account/sso` (`no-store`): one row per configured provider (linked: the provider email at link time, when it was linked and last used, an Unlink form; not linked: a Link form), then any link whose provider is no longer configured (by its issuer's host, Unlink only). A note replaces the Link forms when SSO is not set up, when it is off (`APP_BASE_URL` not `https://`), or for the owner without a second factor.
2. `POST /dashboard/account/sso/:id/link` (`:id` the provider's id; field `password`): first the password change's budget (`password:user:<id>`, `password:ip:<bucket>`; `Too many attempts. Try again later.`); then the owner without a second factor is refused (`As the owner, you need a second factor before you can link a single sign-on account.`), and so is a second link at the same provider (`Your account already has an account linked at that provider.`), both before the password work; then the **current password** (`Current password is incorrect.`). Then the encrypted `bm_sso` cookie (`purpose: "link"`, this session's id, 10 minutes, `SameSite=Lax`) and the hand-off page to the provider's authorization endpoint (see below). A provider that cannot be reached: `<label> could not be reached. Try again later.`
3. `GET /dashboard/login/sso/:provider/callback` (public, the redirect URI registered at the provider, shared with the sign-in): auth-page headers with `Referrer-Policy: no-referrer`; the `bm_sso` cookie read and **cleared** whatever follows; a request with a `Sec-Fetch-Dest` other than `document` (an embedded `<img>` or frame from another site) or without a `bm_sso` cookie is refused at once, **without counting or recording** anything (`debug` `SSO callback refused before counting`); then the per-IP login limiter (`DASHBOARD_LOGIN_RATE_LIMIT_*`, counted, given back on success); the path's provider must be configured; the cookie's purpose picks the half (`link` here; a cookie that does not open is treated as a link only when the browser presents a session cookie); then every flow check (cookie, `state`, one callback per flow, `iss`, the code exchange, the ID token), the browser's live session (the same one that started the link), and the link rules. Success: `302` to the page with `<label> linked.` Refusals: `That account at the provider is already linked to another BunMail account.`, `Your account already has an account linked at that provider.`, `Your session changed while you were at the provider. Sign in and try again.`, and for any failed flow check `Linking did not complete: the provider's answer was not accepted. Try again.` A failed flow check is also recorded (`auth.sso.link_refused`, `flow_failed`) when the browser's session is live. A link callback from a browser with no session cookie goes to `/dashboard/login?error=sso` (`Single sign-on did not complete. Try again, or sign in with your password.`); a sign-in flow is never a link. Redirects are fixed: no return parameter is read.
4. `POST /dashboard/account/sso/:id/unlink` (`:id` the link's id; field `password`, the same budget): only the account's own links (`That link was not found: nothing was changed.`); a wrong password is recorded (`auth.sso.unlink_refused`). Unlinking signs out every session the identity opened. `Account unlinked.`

**The owner keeps a second factor while linked.** The owner cannot turn TOTP off or remove its last passkey while it has an SSO link (`You are the owner and have a single sign-on account linked: unlink it on the Sign-in methods page before ...`, recorded as `auth.two_factor.removal_refused`), and ownership cannot be transferred to an admin with a link and no second factor (`That admin has a single sign-on account linked and no second factor: they must set up a second factor before becoming the owner.`). A reset link or `reset-owner` is never refused: when completed it removes the account's SSO links with its second factors (`auth.two_factor.removed` with `ssoLinks`), and the `removed_by_reset` email (`Two-factor authentication removed from your BunMail account`) lists each removed link with its provider and the masked provider account. Link again afterwards.

**Security emails** (no links, in the background): `A single sign-on account was linked to your BunMail account` (the provider account "is now linked to your BunMail account") and `A single sign-on account was unlinked from your BunMail account`, with the provider's label and the provider account, masked.

**Logs.** `info` `SSO link started` (`userId`, `sessionId`, `ip`, `provider`); `warn` `SSO link refused` (`reason`: `provider_unavailable`, `second_factor_required`, `provider_already_linked`, `rate_limited`, `wrong_password` at the start; `already_linked`, `provider_already_linked`, `second_factor_required`, `session_changed` at the callback; `provider`, `userId` when known, `ip`); `warn` `SSO link not started` (`reason: discovery_failed`); `warn` `SSO callback refused` (`provider`, `reason`, `detail`, from the flow checks), `SSO callback refused: not a link flow`, `SSO callback refused: provider not configured or SSO off`, `SSO callback blocked: too many attempts` (`ip`, `retryAfterSec`); `warn` `SSO identity linked` (`userId`, `sessionId`, `linkId`, `provider`, `ip`), `SSO identity unlinked` (`linkId`, `sessionsRevoked`), `SSO unlink refused` (`reason`); `error` `SSO callback failed: store error`, `SSO link start failed`, `SSO unlink failed`, `Sign-in methods page failed`. Never the code, a token, the ID token, the subject or the provider email.

### Signing in with SSO (#224)

While SSO is on (providers in `.env` and an `https://` `APP_BASE_URL`), the login page shows one **Sign in with `<label>`** button per provider whose client id and secret are set (the label escaped, with the provider's logo chosen by its issuer's host, a key icon for an unknown one; `src/pages/components/sso-logo.tsx`), under the password form and the passkey button, hidden while the address is rate-limited. Internals and every rule: [docs/users.md](users.md#signing-in-with-sso).

1. `POST /dashboard/login/sso/:provider` (public; no fields): auth-page headers; same-origin (`403` otherwise: blocks login CSRF); the per-IP login limiter, **checked but not counted** (`429` with `Retry-After` and the login page disabled when over budget, a lockout recorded once per address and window); the start's own budget, **20 starts per address per 15 minutes**, counted and never given back (`429` `Too many sign-in attempts. Try again in N minute(s).`, recorded once per window); the provider must be configured and SSO on (else `/dashboard/login?error=sso`); then discovery (usually cached) and the encrypted `bm_sso` cookie (`purpose: "login"`, 10 minutes, `SameSite=Lax`) and the hand-off page to the provider (#409): a `200` with auth-page headers, a `<meta http-equiv="refresh">` to the authorization URL and a **Continue to `<label>`** link as the fallback. Not a `302`: the dashboard CSP's `form-action 'self'` applies to every redirect after a form submission, so browsers would drop a redirect to the provider without an error; the refresh is a new navigation, which `form-action` does not cover. The link start answers the same way. A provider that cannot be reached: `/dashboard/login?error=sso_unavailable` (`The sign-in provider could not be reached. Try again later.`); a failed discovery is remembered for 30 s, so the next starts answer that at once without asking the provider again.
2. `GET /dashboard/login/sso/:provider/callback`: the same first steps as a link callback (headers with `Referrer-Policy: no-referrer`, the cookie cleared, the uncounted refusals, the limiter counted, the provider), then for a `login` flow (or an unreadable cookie with no session cookie): every flow check, then the identity by `(issuer, sub)` only (an identity linked nowhere is first linked by its verified email when the provider has `SSO_<ID>_AUTO_LINK=true`), then the account rules, then the browser's previous session is replaced and the session opened.
   - **No BunMail second factor:** a `password`-level session bound to the link (`auth_method = 'oauth'`), the attempt given back, the `bm_device` cookie and the new-device check (#282; for SSO the alert names the provider and says to remove unknown links under Account > Sign-in methods), and a `302` to `/dashboard`. `REQUIRE_2FA` still sends a covered account to enrol.
   - **A second factor** (TOTP or a passkey): a `pending` session (10 minutes) and a `302` to `/dashboard/login/two-factor`, the same second step as after a password (a code or a passkey), which completes it to `mfa`.
   - **Refused:** an identity linked to no account, a disabled account, the owner without a second factor and a link by verified email that did not hold (`SSO_<ID>_AUTO_LINK=true`, see [docs/users.md](users.md#linking-by-verified-email-sso_id_auto_link)) all go to `/dashboard/login?error=sso_unlinked` (`This sign-in is not linked to a BunMail account. Sign in with your password and link it under Account.`), so the page tells nothing about the account behind an identity (the audit row keeps the reason); every failed flow check goes to `/dashboard/login?error=sso` (the generic message). Over budget: `/dashboard/login?error=rate_limited` (`Too many attempts. Try again later.`). Each refusal keeps its counted attempt and is recorded (`auth.login.failed`, `step: "sso"`); the browser's session is left alone.

Redirects are fixed (`/dashboard`, the second step, the login page): no return parameter. Signing out ends the BunMail session only; the provider's session lives on.

**Logs.** `debug` `SSO sign-in started` (`provider`, `ip`); `warn` `SSO sign-in POST rejected: cross-origin (possible CSRF)`, `SSO sign-in blocked: too many attempts` (`ip`, `retryAfterSec`), `SSO sign-in blocked: too many starts` (`ip`, `retryAfterSec`), `SSO sign-in refused: provider not configured or SSO off`, `SSO sign-in not started` (`reason: discovery_failed`); `debug` `SSO discovery skipped: failed recently`; at the callback `debug` `SSO callback refused before counting` (`reason`: `not_a_navigation`, `no_flow_cookie`; `ip`), `warn` `SSO callback refused` (the flow check, as for a link), `SSO sign-in failed` (`provider`, `stage`: `flow`, `purpose`, `account`; `reason`; `userId` when an account matched; `ip`), `SSO callback refused: not a sign-in flow`; `warn` `SSO identity auto-linked by verified email` (`userId`, `sessionId`, `provider`, `ip`, `linkId`; the account is emailed); `info` `Dashboard login: SSO accepted, second factor required` (`userId`, `sessionId`, `provider`, `ip`) or `Dashboard login successful` (`method: "oauth"`, the same ids); `error` `SSO sign-in start failed`, `SSO callback failed: store error`. Never the code, `state`, a token, the ID token, the subject or the provider email.

### Audit log (#221)

`GET /dashboard/audit-log`, **Audit log** in the sidebar (admins and the owner; `adminGuard`, a member gets the 403 page and no sidebar link). An admin sees the actions of its workspace (API keys, domains, webhooks, suppressions, CSV exports); the owner also sees the instance's own (sign-ins, accounts, two-factor, SSO, retention) (#528). Newest first: time (UTC), actor (an account's email, an API key's name, or BunMail itself for the boot, `reset-owner`, token reuse detection and the retention purge), action, target, outcome (`success`/`failure`) and client (IP and user agent). Filters by action, actor and outcome (unknown values are ignored); 50 per page by default (see [Pagination](#pagination-429)). Read-only and `Cache-Control: no-store`; every value is escaped. What is recorded, how, and the append-only trigger: [docs/audit-log.md](audit-log.md).

Recorded from the dashboard: sign-in (success, each failure with its reason, a lockout once per address and window, the 2FA step and its lock; with a password, a passkey or SSO), sign-out, session revocations and token reuse, two-factor changes, passkey changes, single sign-on links (linked, unlinked, refused), password change, reset links issued and completed, owner setup, invitations, role changes, members removed or leaving, an owner named, deactivation, reactivation, removal, ownership transfer (and a wrong-password attempt), API key, domain, webhook and suppression changes. The REST API records its API key, domain, webhook and suppression changes with the calling key as the actor.

### CSV exports (#430)

Every dashboard table can be downloaded as CSV by **admins and the owner** (`adminGuard`; `instanceGuard` on users, which only the instance owner exports; a member gets the 403 page and sees no link). An **Export CSV** link sits in the page header (on the API keys page, next to the tabs) and carries the page's current filters, so the file holds what the page lists, every page of it, not only the one on screen. Admins get every API key's records of the current workspace, like the lists.

| Page | Export route | Filters it follows | Columns |
|------|--------------|--------------------|---------|
| Emails | `GET /dashboard/emails/export.csv` | `status` (`scheduled` for the Scheduled tab, #539), `source`, `apiKeyId`, `tag` (an invalid tag goes back to the list, which explains it) | `id`, `created_at`, `status`, `source`, `category`, `api_key_id`, `domain_id`, `from_address`, `from_name`, `to_address`, `cc`, `bcc`, `reply_to`, `subject`, `tags` (`key=value; ...`), `message_id`, `attempts`, `last_error`, `sent_at`, `first_opened_at`, `first_clicked_at`, `scheduled_at` |
| Emails trash | `GET /dashboard/emails/trash/export.csv` | none | the emails columns, then `deleted_at` |
| Tombstones | `GET /dashboard/emails/tombstones/export.csv` | `messageId` | `id`, `purged_at`, `api_key_id`, `message_id`, `from_address`, `to_address`, `subject`, `status`, `sent_at`, `deleted_at` |
| Inbound | `GET /dashboard/inbound/export.csv` | none | `id`, `received_at`, `from_address`, `to_address`, `subject`, `message_id`, `in_reply_to`, `in_reply_to_email_id` |
| Inbound trash | `GET /dashboard/inbound/trash/export.csv` | none | the inbound columns, then `deleted_at` |
| Suppressions | `GET /dashboard/suppressions/export.csv` | `email` (substring), `apiKeyId` | `id`, `created_at`, `api_key_id`, `email`, `reason`, `bounce_type`, `diagnostic_code`, `source_email_id`, `expires_at` |
| Audit log | `GET /dashboard/audit-log/export.csv` | `action`, `actor`, `outcome` | `id`, `occurred_at`, `actor_type`, `actor_id`, `actor_label`, `action`, `outcome`, `target_type`, `target_id`, `target_label`, `ip`, `user_agent`, `metadata` (JSON) |
| DMARC reports | `GET /dashboard/dmarc-reports/export.csv` | `domain` | `id`, `domain`, `org_name`, `org_email`, `report_id`, `date_begin`, `date_end`, `policy_p`, `policy_pct`, `received_at` |
| Webhook deliveries | `GET /dashboard/webhooks/:id/deliveries/export.csv` | the webhook, `status` | `id`, `created_at`, `webhook_id`, `event`, `status`, `attempts`, `last_response_status`, `last_error`, `next_attempt_at`, `delivered_at` |
| API keys | `GET /dashboard/api-keys/export.csv` | the open tab (`tab=revoked`, else Active) | `id`, `name`, `key_prefix`, `is_active`, `is_admin`, `allowed_senders`, `disabled_reason`, `last_used_at`, `created_at`, `created_by_user_id` |
| Domains | `GET /dashboard/domains/export.csv` | none | `id`, `name`, `spf_verified`, `dkim_verified`, `dmarc_verified`, `verified_at`, `last_checked_at`, `consecutive_failures`, `dkim_selector`, `dkim_pending_selector`, `dkim_rotated_at`, `notify_email`, `unsubscribe_email`, `track_opens`, `track_clicks`, `created_at`, `created_by_user_id` |
| Templates | `GET /dashboard/templates/export.csv` | none | `id`, `name`, `subject`, `variables`, `api_key_id`, `created_at`, `updated_at`, `created_by_user_id` |
| Webhooks | `GET /dashboard/webhooks/export.csv` | none | `id`, `url_origin` (scheme, host and port only, `redactUrl`, the policy of the webhook audit label, #260: Slack, Discord, Teams, Mattermost and Zapier put the secret in the path), `events`, `is_active`, `api_key_id`, `created_at`, `updated_at`, `created_by_user_id` |
| Members | `GET /dashboard/members/export.csv` | none | `id`, `email`, `name`, `role` (in this workspace), `disabled`, `joined_at` |
| Users | `GET /dashboard/users/export.csv` | none | `id`, `email`, `name`, `role` (the highest held in any workspace), `instance_owner`, `disabled`, `disabled_at`, `email_verified_at`, `created_at` |
| Invitations | `GET /dashboard/invitations/export.csv` | none (pending invitations, like the page) | `id`, `email`, `role`, `invited_by_user_id`, `invited_by_email`, `created_at`, `expires_at` |

- **Metadata only.** Each export selects an explicit column list in the database: message bodies (`html`, `text_content`, `raw_message`, `raw_message_bytes`), custom headers, attachments, the delivery state, key hashes, DKIM key material, template bodies, webhook secrets and payloads, DMARC report XML, token hashes and every credential never leave the database for an export; a webhook URL is exported as its origin only.
- **Format.** RFC 4180: comma separated, CRLF line ends, a field containing `"`, `,`, CR or LF is quoted with its quotes doubled; a field containing `;` or a tab is quoted too, so Excel set to split on `;` (German, French, Dutch) keeps it in one cell. A timestamp that is not an instant (Postgres `infinity`) is an empty cell. UTF-8 **with a byte order mark**, so Excel opens accents and non-Latin text correctly (LibreOffice, Google Sheets and `pandas` skip it). Timestamps in ISO 8601 UTC, booleans `true` / `false`, lists joined by `; `. Written by the in-repo writer `src/pages/lib/csv.ts` (no dependency).
- **Formula injection** (OWASP CSV injection): a text cell starting with a tab or a CR, or whose first visible character (after spaces, no-break spaces, U+200B or U+FEFF) is `=`, `+`, `-` or `@`, gets a leading `'`, which spreadsheets show as text and never evaluate. Inside a cell, a `;` or tab followed (after such spaces) by one of those characters gets a `'` before the character too, since a `;` locale starts a new cell there (`x;=cmd|...`). The same goes for a CR or LF inside a cell (#451): Excel in a `;` locale does not see the quotes and starts a new row at the line break (`Hi\n=HYPERLINK(...)`). The line break is kept, so a multi-line value stays intact.
- **Streaming.** Rows are read in turn, in batches of 500, by keyset pagination on the table's order (timestamp, then id; the cursor keeps Postgres microseconds; `(ts, id)` indexes from migration `0044` serve the emails, trash, suppressions, tombstones and DMARC walks), and written to a streamed body. Bun pulls the stream only as the client reads (a few MB ahead, #447; Bun 1.3.14 buffered the whole file, #456), and a client that stops reading is cancelled by the server's idle timeout (30 s), which frees its slot. The row cap bounds one export, the concurrency limit how many run at once. Newest first, except users and members (oldest first, like the pages).
- **Row cap: 50 000 rows per export** (`exportLimits.rowCap` in `src/pages/lib/csv-export.tsx`). The headers are sent before the cap can be known, so a capped file ends with one more row whose first cell reads `Truncated: this export stops at 50000 rows. Narrow the page filters to export the rest.` (the other cells empty). A file of exactly the cap has no such row.
- **Headers.** `Content-Type: text/csv; charset=utf-8`, `Content-Disposition: attachment; filename="bunmail-<table>-<UTC date>.csv"`, `Cache-Control: no-store`.
- **Concurrency: 2 exports producing at once per process** (`EXPORT_MAX_CONCURRENT`, process memory on purpose: it protects this process's memory). A third gets `429` with `Retry-After: 30`, logged at `warn` (`CSV export refused: too many exports running`), and takes no budget. The slot is given back when the export finishes, fails (also before streaming, the 503) or is cancelled.
- **Rate limit: 10 exports per user per 10 minutes**, whatever the table (`src/pages/lib/export-limiter.ts`, in the shared store, so with `REDIS_URL` across replicas). Over it: `429` with a short page and `Retry-After`, logged at `warn` (`CSV export refused: rate limited`).
- **Started from the dashboard only.** A request with `Sec-Fetch-Site: cross-site` or `same-site` (a page of another site or a sibling subdomain) is refused with 403 before the slot, the budget or the audit log are touched, so another site cannot burn an admin's budget or fill the audit log; `same-origin` (the link), `none` (typed or bookmarked) and a missing header (older browsers, curl) are let through.
- **Audit and logs.** Every export is recorded as `export.downloaded` (actor: the admin; metadata: `table`, the **names** of the filters it followed, never their values, `rows`, `truncated`), `failure` when the database failed, a cell could not be written or the client went away. `rows` and the outcome describe what the server produced, not what the client received (the server runs a few MB ahead). An export refused for the budget or for lack of a slot is recorded too, as `failure` with `rows: 0` and `reason` `rate_limited` or `busy`. One `info` line per export (`CSV export finished`: user, table, rows, truncated, duration); a failure is logged at `error` without the driver's message.

### Brute-force protection (#109)

`POST /dashboard/login` throttles failed logins per client IP using
a fixed window (`src/middleware/login-rate-limit.ts`). Every kind
of failure counts (unknown email, no password, disabled account, wrong
password, over-long input), and the check and the count are one atomic step
before any database or argon2id work. After `DASHBOARD_LOGIN_RATE_LIMIT_MAX` failures within
`DASHBOARD_LOGIN_RATE_LIMIT_WINDOW` seconds, further attempts from that IP get
HTTP `429` with a `Retry-After` header until the window expires. A successful
login gives back only its own attempt; earlier failures from the address stay
until the window ends (#256), so signing in to an account of one's own does
not buy more guesses at another. IPv6 clients are counted per `/64` (a client
usually controls a whole `/64`), and an IPv4-mapped address counts as its IPv4.
There is no per-account lockout (it would let anyone lock the owner out) and
no global budget across addresses (it would let anyone lock everyone out);
guessing across many IPs is slowed only by argon2id and the 15-character
password minimum.
The SSO sign-in (#224) shares the budget: its start checks it without
counting (and has its own budget of 20 starts per address per 15 minutes),
its callback counts one attempt before any other work, and a successful
sign-in gives that attempt back. A callback without a `bm_sso` cookie, or
an embedded one (`Sec-Fetch-Dest` not `document`), is refused without
counting, so another site cannot spend a visitor's budget.
The same settings budget the current-password checks of the ownership transfer
(#218) and of a new workspace owner (#533), of the password change (#279) and of the 2FA enrolment start (#220),
under keys of their own (`transfer:` and `password:`, per account and per
client IP), so a stolen session cannot guess faster than a login could. Both
numbers are validated at boot (1 to 100 attempts, 60 to 86400 seconds; anything
else refuses to start). Two-factor code checks (#220, `totp:`) have a fixed
budget of their own, 5 per 15 minutes, always on (see
[Two-factor authentication](#two-factor-authentication-220)).

The client IP is resolved by counting `DASHBOARD_TRUSTED_PROXY_HOPS` entries from
the **right** of `X-Forwarded-For` (the leftmost entry is attacker-controlled and
never trusted). With the default `0`, the header is ignored and the raw socket IP
is used. Behind a reverse proxy set it to the number of trusted hops (`1` for a
single proxy) so lockouts are per-attacker rather than shared across the proxy's
IP, and make sure the origin can only be reached **through** the proxy, or
`X-Forwarded-For` can't be trusted. When a request carries fewer
`X-Forwarded-For` entries than the configured hops, BunMail logs `Request
bypassed the trusted proxy` (at most once an hour, #256): the app is reachable
directly, so bind its port to `127.0.0.1` or firewall it. State is in memory and
per replica, or shared by every replica in Redis with `REDIS_URL` (#185; during
a Redis outage it falls back to per-replica memory).

## Pages

| Route                            | Description                                                       |
|----------------------------------|-------------------------------------------------------------------|
| GET /dashboard/login             | Email + password login form (standalone, no nav, #216); "Sign in with a passkey" (#223) and one "Sign in with `<label>`" per SSO provider (#224) |
| GET /dashboard/login/two-factor  | Second login step: the authenticator or recovery code, and/or a passkey (standalone, public, needs a pending session, #220, #223) |
| GET /dashboard/assets/dashboard.css | Self-hosted stylesheet, public, cached 1 year (#255)              |
| GET /dashboard/assets/dashboard.js  | Dashboard script, public, cached 1 year (#255)                    |
| GET /dashboard/assets/html-editor.js | Visual editor script, public, cached 1 year (#540)               |
| GET /dashboard/setup             | Owner setup form from the one-time link (standalone, public, #215) |
| GET /dashboard/invite            | Invitation accept form from the invitation link (standalone, public, #217) |
| GET /dashboard/invite/accept     | Confirm joining a workspace with the signed-in account (standalone, public, #533) |
| GET /dashboard/reset             | Password reset form from a one-time link (standalone, public, #277) |
| GET /dashboard                   | Stats overview: outbound, inbound, configuration sections. Outbound shows **Queued** (without the scheduled emails still waiting) and **Scheduled** (#539), **Success Rate** (`sent ÷ (sent + failed + bounced)`, #250), **Bounced** and **Bounce Rate** (`bounced ÷ (sent + bounced)`, 0 with neither, #250); above 2% (`BOUNCE_RATE_WARNING_THRESHOLD` in `sending-rates.ts`) the bounce card turns red with a list hygiene hint. **Usage and reputation** (#560): recipients today and this month with their limit, and recipients, bounce rate and complaint rate over 30 days, from counters a purge does not change ([workspaces.md](workspaces.md#usage-and-rates-560)). For admins and the owner, a **Server identity** card (#248): each sending IP (`MAIL_PUBLIC_IP` or the A/AAAA records of `MAIL_HOSTNAME`) with whether its PTR names `MAIL_HOSTNAME` and resolves back. The result comes from the boot check and refreshes in the background every 10 minutes, so the page never waits on DNS. Next to it, a **Blocklists** card (#250): the latest DNSBL self-check of each sending IP on Spamhaus ZEN, Barracuda and SpamCop (IPv6 on ZEN only), per zone `listed` (with each return code's meaning and a link to the zone's lookup and removal page; a Spamhaus PBL-only listing is shown as a `policy listing` warning), `not listed`, `unavailable` (the zone refused the query, with the public-resolver hint), `unknown`, or "Not checked yet" before the first run, with the time of the last check. Off with `SENDING_IP_DNSBL_CHECK=false`. Information only: a listing never holds mail. Above them, for admins and the owner, a **System health** card (#362): the queue (due now, sending, queued with retries, scheduled (#539), and a `moving` or `stuck?` badge once the most overdue email has waited over 5 minutes, `QUEUE_STUCK_AFTER_SECONDS`), the webhook backlog (due now, pending) and the active suppressions by reason, from the same cached database snapshot as `/metrics` (refreshed at most every 15 s); an outage shows as such, not as zeros. See [metrics.md](metrics.md#on-the-dashboard) |
| GET /dashboard/account/password  | Change your own password; signs out every other session (any role, #279) |
| GET /dashboard/account/profile   | Your own display name, with your email read only; linked from your own row on the Members and Users pages (any role, #546) |
| GET /dashboard/account/sessions  | Your own live sessions: device, IP, approximate location, signed in, last active, this device marked; sign out one or all others (any role, #281) |
| GET /dashboard/account/two-factor | Your own two-factor authentication: set up (QR code and key), recovery codes left, new recovery codes, turn off; recovery codes shown once (any role, #220) |
| GET /dashboard/account/passkeys  | Your own passkeys: name, added, last used; add (name and current password, then the browser prompt), rename, remove (current password) (any role, #223) |
| GET /dashboard/account/sso       | Sign-in methods: your own single sign-on links, one row per configured provider; link (current password, then the provider), unlink (current password) (any role, #224) |
| GET /dashboard/send              | Compose & send emails from dashboard; the key picker lists every active key (admins, owner) or the member's own active keys (#219). Attachments (#488): a multiple file input (the form posts `multipart/form-data`); the files go through the same rules as a REST send (count, `ATTACHMENTS_MAX_TOTAL_MB`, blocked types, filenames), each refusal with its own flash. The route reads the multipart body itself (Elysia's default parser would JSON-parse a field like `[1]`), checks the count and total size before reading any file into memory, and the input carries `data-max-files` / `data-max-total-mb` so `dashboard.js` blocks an over-limit selection in the browser (Bun refuses an oversized request before the route runs). The form is sent with `fetch` (`data-upload-form`): a request over a reverse proxy's body limit never reaches BunMail, so the proxy's `413` (or a cut connection) is shown as a message in the form, which stays filled in, instead of the proxy's bare error page; the chosen files are listed under the input with their sizes, the total, and a **Remove** button each (so a selection over the limit can be reduced without choosing every file again); choosing files again adds to the list. No inline `cid:` images from the form: use the REST API or SMTP submission for those. A live preview sits next to the HTML body (`LiveHtmlPreview`, as on the templates pages, without sample values); on the reply form, whose body quotes the inbound email, it carries the email preview's policy, so remote images stay blocked ([Email previews](#email-previews-419)). The reply form (`/dashboard/inbound/:id/reply`) is the same form. **Send later** (#539): an optional date and time, read in the browser's time zone, with the time and its zone spelled out under it; the button then says **Schedule Email**. See [Scheduled emails](#scheduled-emails-539) |
| GET /dashboard/emails            | Email logs with status tabs (All / Scheduled / Queued / Sending / Sent / Failed / Bounced / Cancelled; **Scheduled** lists the emails that wait for their time, the next one first, and Queued leaves them out, #539) + **Source** (API / SMTP) and **API-key** dropdown filters (#137), a **Tag** `key:value` text filter (#189; an invalid one lists nothing and shows why), a per-row source badge, bulk-select, per-row trash. Filters compose and are preserved across pagination. An email with several `to` addresses (#178) shows the first one and `+N` (the trash and tombstone lists too), with the whole list, escaped, in the tooltip and on the email page. **Opened** / **Clicked** badges next to the status once a tracked email's first open or click is recorded (#187). |
| GET /dashboard/emails/trash      | Trashed emails: bulk Restore / Delete-forever / Empty trash      |
| GET /dashboard/emails/:id        | Single email detail + preview, remote images blocked unless `?images=1` ([Email previews](#email-previews-419)) (Restore/Delete-forever if trashed); a **Scheduled sending** card while the email waits for its time (#539: change time, send now, cancel); its **Tags** (#189), each escaped and linking to the list filtered by it; a **Delivery by MX** table (#250): one row per destination MX, or per recipient when signed return paths split the group (labelled with the MX host), with status, attempts, TLS, the last error and when it happened, every value escaped; a **Sent without TLS** badge on a delivered plaintext row (**No TLS** when it failed or is retrying); an **Attachments** table (#181): each file's name, type, size and inline `cid:`, escaped, with a download link while the bytes are stored ("No longer stored" once the email reached a final state); its **Opens and clicks** timeline (#187: UTC time, type, link, client kind, a "Likely automated" badge, the reliability caveat) when the email is tracked or has events |
| GET /dashboard/emails/:id/attachments/:position | Download one attachment (#181), with the email page's guard (`memberGuard`), for a live or trashed email. Always a forced download, whatever the file: `Content-Type: application/octet-stream`, `Content-Disposition: attachment; filename*=UTF-8''<RFC 5987 name>`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`, `Cache-Control: no-store`. `410` with a page saying the file is no longer stored once the bytes were dropped; `404` for an unknown email or position. Logged with the size, never the filename |
| GET /dashboard/emails/tombstones | Post-purge audit snapshots with a Message-ID search (#34)        |
| GET /dashboard/api-keys          | API keys list + create form: every key with its creator and why it is disabled (admins, owner), or the member's own keys (#219). Two tabs with counts: **Active** (default) and **Revoked** (`?tab=revoked`: revoked keys and keys disabled with their creator); only the open tab's keys are rendered, any other `tab` value opens Active |
| GET /dashboard/invitations       | Pending invitations + invite form, one-time link reveal (admin, the current workspace's, #217, #533) |
| GET /dashboard/members           | Members of the current workspace, with the actions the viewer may take (admin, #533) |
| GET /dashboard/workspaces        | Every workspace of the instance: create, rename, open one's own (#534), suspend and reactivate (#558), set its limits (#559), with the recipients, bounce rate and complaint rate of each over 30 days (#560); instance owner. Every page of a suspended workspace shows a banner |
| GET /dashboard/users             | Every account, its workspaces and status, one-time reset link reveal (instance owner, #218, #277, #533) |
| GET /dashboard/audit-log         | Security-relevant actions (sign-ins, account, 2FA, API key, domain, webhook, suppression changes), filter by action, actor and outcome; read-only (admin, #221) |
| GET /dashboard/domains           | Domains list (with who added each, #219) + add form (name, optional DKIM selector, #250) |
| GET /dashboard/domains/:id       | Domain detail + DNS status + DKIM key panel (rotation, previous selector, #250) + BIMI section (#415): what BIMI needs, the `default._bimi` record to publish, and the last Check BIMI result (verdict and each finding, escaped; the logo is never rendered) |
| GET /dashboard/templates         | Templates list (with creators, #219) + create form (live HTML preview) |
| GET /dashboard/templates/:id     | Template detail + edit form (live HTML preview); read-only for a member on someone else's template (#219) |
| GET /dashboard/webhooks          | Webhooks list (with creators, #219) + create form, one event checkbox per `WEBHOOK_EVENT_TYPES` entry (#425) |
| GET /dashboard/webhooks/:id/deliveries | Delivery history of one webhook, filter by status (#30)     |
| GET /dashboard/webhooks/deliveries/:deliveryId | Delivery detail: payload, last response, Replay (#30) |
| GET /dashboard/inbound           | Inbound emails list: bulk-select, per-row trash                  |
| GET /dashboard/inbound/trash     | Trashed inbound: bulk Restore / Delete-forever / Empty trash     |
| GET /dashboard/inbound/:id       | Inbound email detail + HTML preview, remote images blocked unless `?images=1` ([Email previews](#email-previews-419)); "In reply to" links the email of ours it answers, when linked (#192) |
| GET /dashboard/inbound/:id/reply | Send form pre-filled as a reply (#86), carrying the inbound id so the send sets `In-Reply-To` / `References` (#192) |
| GET /dashboard/mailboxes         | Users of the bunmail-mailbox server + add form; `503` with the reason when it does not answer (admin, only in its workspace, #574) |
| GET /dashboard/mailboxes/:id     | One mailbox: its devices, setup link, revoke, disable or enable, delete (admin, #574) |
| GET /dashboard/dmarc-reports     | DMARC aggregate reports list + domain filter (#41)                |
| GET /dashboard/dmarc-reports/:id | DMARC report detail, per source IP (#41)                          |
| GET /dashboard/suppressions      | Suppressions across every API key (#89)                           |
| GET /dashboard/&lt;table&gt;/export.csv | The table as a streamed CSV download with the page's filters, for each table above (admin, rate limited, audited, #430): see [CSV exports](#csv-exports-430) |

## Pagination (#429)

Every list page (emails, inbound, both trash pages, tombstones, suppressions, audit log, DMARC reports, webhook deliveries) ends with the shared `components/pagination.tsx`:

- **Left:** "Showing 26 to 50 of 340", or "No results" for an empty list (a hand-edited `?page=` past the end says there are no rows on that page and links back to the last one).
- **Right:** a **Rows per page** select (25, 50, 100), then the numbered pages: the first, the last, the current page and its neighbours, with an ellipsis for each gap (`1 … 4 5 6 … 14`; a gap of one page shows that page). Previous / next arrows are disabled on the first / last page; the controls carry `aria-label`s and the current page `aria-current="page"`.
- **Query params:** `?page=` and `?limit=`, parsed leniently by `parsePagination` (`src/pages/pagination.ts`): `limit` must be 25, 50 or 100, anything else (an old `limit=20` bookmark, junk, a huge value) falls back to the page's default, never a 422. The default is 25 rows (it was 20), 50 on the audit log. `page` is capped at 1,000,000.
- **Filters are kept:** every page link carries the list's other query params (status, source, API key, tag, email, domain, message ID, action, actor, outcome). The select sits in a GET form that carries them as hidden inputs and no `page`, so a new size starts again on page 1. The form submits itself on change through `data-autosubmit` (`dashboard.js`, no inline script); without JavaScript a `<noscript>` **Apply** button submits it.
- **The size is kept (#435):** the other way round, every filter control of a list page carries the chosen `limit` when it is not that page's default (25, or 50 on the audit log), so changing a filter keeps 50 or 100 rows. Filter links (the emails status tabs and Source / API-key options, the DMARC domain links, the webhook delivery status pills, the Clear links) get `limit=` through `withKeptLimit` (`src/pages/pagination.ts`; `emailsUrl()` adds it itself); GET filter forms (emails tag, suppressions, audit log, tombstones search) get a hidden input from `KeptLimitInput` (`components/pagination.tsx`). At the default nothing is added, so default URLs are unchanged, and neither ever carries `page`: a filter change starts again on page 1. The inbound and trash pages have no filters.

## Security headers (#255)

Every response (dashboard, landing page, API, error pages) carries a `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and `Referrer-Policy: same-origin` (`src/middleware/security-headers.ts`, applied in `onRequest`). Every `/dashboard` and `/u/...` response is `Cache-Control: no-store` (except the static assets below). `Strict-Transport-Security: max-age=31536000` is added when `APP_BASE_URL` is `https://`. The public auth pages still set `Referrer-Policy: strict-origin` themselves.

The CSP depends on the path:

| Where | Policy |
|-------|--------|
| `/`, `/dashboard`, `/dashboard/...`, the public unsubscribe pages `/u/...` (#249), the public mailbox setup pages `/mailbox-setup...` (#574), and the HTML 404 page on any path | `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'` |
| Everything else (API, `/api/docs`, `/health`, `/favicon.svg`) | `object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'` |

`script-src 'self'` with no `'unsafe-inline'`: the pages load no third-party code and carry no inline script or `on*=` attribute (#255, part 2), so an injected script does not run. `style-src` keeps `'unsafe-inline'` because the email preview is a `srcdoc` iframe, which inherits the page's policy, and email HTML relies on inline styles; `img-src https: data:` is what lets a preview show remote images once the viewer asks for them; by default the preview blocks them itself ([Email previews](#email-previews-419)). A previewed email's plain `http:` images, remote fonts and remote stylesheets never load. The OpenAPI reference at `/api/docs` (Scalar, from a CDN with inline scripts) keeps the baseline policy.

## Email previews (#419)

The HTML of an email is shown on the outbound (`/dashboard/emails/:id`) and inbound (`/dashboard/inbound/:id`) detail pages in a `srcdoc` iframe with `sandbox="allow-same-origin"` (no scripts, no forms, no popups), built by `HtmlPreview` (`src/pages/components/html-preview.tsx`).

**Remote images are blocked by default.** A remote image fetched when someone opens an email is a read receipt for its sender and leaks the viewer's IP address, time and user agent. Two layers:

1. **The email's `<link>`, `<meta>`, `<base>` and `<noscript>` elements are removed** before it is wrapped (`sanitizeEmailForPreview`, Bun's built-in `HTMLRewriter`, linear time). Resource hints reach the network whatever the CSP says: `<link rel="prerender">` makes Chrome send a full GET, `preconnect` / `dns-prefetch` open a connection to a host name that can be unique per recipient. `<meta name="referrer">` would override the page's `Referrer-Policy`, `<meta http-equiv="refresh">` would navigate. `<noscript>` goes with its content because the sandboxed preview parses it as markup. `<math>` and `<svg>` go with their content too (#454): inside foreign content the rewriter and a browser can disagree on what is raw text, so an element the rewriter reads as text could become real markup in the browser (email clients do not render MathML, and most do not render inline SVG, so a preview loses at most an inline SVG icon). `<iframe>` goes with its content because a `srcdoc` attribute is a whole nested document. As a backstop, any `<link`, `<meta` or `<base` start tag still in the output (any case, ended by whitespace, `/` or `>`) has its `<` written `&lt;`, so the browser can only read it as text; the scan covers the whole output in linear time. The email is rewritten between `<body>` and `</body></html>`, so an unterminated tag at its end is completed and removed as the browser would see it. If the rewriter fails, the preview shows a one-line notice and none of the email.
2. **The srcdoc document starts its `<head>` with its own policy**, before the style block and the email:

```html
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
```

- A `srcdoc` iframe inherits the page CSP, and the browser enforces the document's own policy on top of it: a load must pass both. The meta can only tighten what the page allows; the page CSP does not change.
- `img-src` also governs CSS backgrounds (`url(...)`), the `background` attribute, `srcset`, `poster` and SVG images. `default-src 'none'` blocks media, fonts, frames and connections, even from BunMail's own origin. Inline styles and `<style>` blocks still apply.
- `data:` images render. `cid:` images (inline attachments) are not resolved: nothing rewrites them, and the page CSP never allowed `cid:` (unchanged from before).
- The srcdoc is entity-encoded as a whole, so the iframe parses exactly the stored HTML (an email can neither close the attribute nor turn escaped text into markup).

**Load remote images.** When the HTML references a remote image (a linear-time scan of the first 1,000,000 characters for an `http(s)://` or `//` URL in `src`, `background`, `poster`, any candidate of a quoted `srcset`, or a CSS `url(...)` / `image-set(...)`), a notice above the preview says "Remote images are hidden to protect your privacy." with a **Load remote images** link to the same page with `?images=1`. With it, the preview's policy is `img-src data: https:` (never plain `http:`, which the page CSP forbids anyway) and a **Hide them** link goes back. No script is involved; any other `images` value keeps images blocked. A reference the scan misses (an entity-encoded URL, an SVG `<image href>`, one past the first 1,000,000 characters) is still blocked, only without the notice.

The open and click tracking pixel (#187) is never in the stored HTML, so the outbound preview never counts an open. The live template preview (templates pages) is unchanged: the template's own author wrote its HTML. The Send form's live preview follows the same rule for a new email. On the reply form the body quotes the inbound email, so that preview is treated like an email preview: its first paint is the sanitized document above with remote images blocked, and the script's re-renders declare the same policy and turn every `<link`, `<meta`, `<base` and `<iframe` start tag into text (the browser has no `HTMLRewriter`, so they are made inert, not removed; `<svg>`, `<math>` and `<noscript>` content the first paint removed shows again after the first keystroke, still under the policy). There is no "Load remote images" link on the reply form.

## Visual editor (#540)

The HTML field of the Send, reply, new template and edit template forms (`HtmlEditor`, `src/pages/components/html-editor.tsx`) has two modes, **Visual** and **HTML**. The last one chosen is remembered in the browser (`localStorage('bm-editor-mode')`); the first time it is Visual.

- **HTML is the source.** The `<textarea>` stays the form field, and Visual mode writes to it only after an edit, so switching modes changes not one character. After an edit the whole field is written back as simple HTML: paragraphs, headings, lists and links, with inline styles for color and alignment. Without JavaScript the textarea is all there is.
- **Visual mode never drops what it cannot show.** HTML with a table, a `<style>` block, a comment, a doctype, an `id` or anything else outside its lists stays in HTML mode, and a line under the field names what it found.
- **A reply keeps the quoted email as it is.** Visual mode edits only the text before it (`data-quote-from` says where it starts). Once the quote is changed by hand in HTML mode, the whole field counts as the writer's own.
- **Tools:** bold, italic, underline, headings 1 to 3, text color, lists, alignment, links (Ctrl or Cmd+K), clear formatting. A link takes a web address, an email address or a `{{variable}}`. Pictures and tables are added in HTML mode.
- **Pasted or dropped content is cleaned:** structure, links, bold, italic, underline and strikethrough stay. Scripts, event handlers, styles, colors, fonts and pictures go, and a table becomes one line per row.
- **Keyboard and screen reader:** the toolbar is one Tab stop with arrow keys inside it, each button has a name and a pressed state, and the editing area is a named multi-line text box.

**Isolation.** The editing area is a `srcdoc` iframe that starts empty and declares the email preview's policy (`default-src 'none'; style-src 'unsafe-inline'; img-src data:`), on top of the page's own. So no script, handler or `javascript:` link runs in it, and no remote picture loads. Its content is built node by node from the editor's lists of allowed elements and attributes, never parsed from the source. Its sandbox includes `allow-scripts`, unlike the previews: WebKit runs no listener of the page on a frame without it, so a paste in Safari would go in uncleaned. The policy is what keeps scripts out there, and `test/browser/` checks it in Chrome and WebKit with markup put in past every other check.

## Assets and scripts (#255)

The pages load two files (the Send, reply and template pages a third, the visual editor's script), all served by BunMail (`src/pages/static-assets.tsx`) and linked from every page's `<head>` with a content hash (`?v=<12 hex>`, computed at startup), so they are cached for a year (`Cache-Control: public, max-age=31536000, immutable`) and a deploy reaches every browser at once:

- **`/dashboard/assets/dashboard.css`**: built by the Tailwind v4 CLI from `src/pages/assets/dashboard.input.css` (`bun run build:css`). It is a build artefact: gitignored, built by `bun run dev` before the server starts and by the Docker image (`css` stage). While it is missing the server logs `Dashboard asset missing` once, answers 404 for it and the pages render unstyled. In development the files are re-read on every page, so `bun run dev:css` (the Tailwind watcher, in a second terminal) shows new classes on the next reload.
- **`/dashboard/assets/dashboard.js`**: hand-written browser JavaScript, served as committed. It is loaded synchronously in `<head>` so the dark theme is applied before the first paint; everything else waits for `DOMContentLoaded`. Markup asks for behaviour with attributes, never with inline code:

| Attribute | Behaviour |
|-----------|-----------|
| `data-action="toggle-theme"` | Switch light / dark, remembered in `localStorage('bm-theme')` |
| `data-confirm="..."` | On a button or link: confirm before the click; on a form: confirm before it submits |
| `data-navigate-on-change` | On a `<select>`: open the URL of the chosen option (email filters) |
| `data-autosubmit` | On a `<select>`: submit its own form on change (the pagination's **Rows per page**, #429) |
| `data-max-files`, `data-max-total-mb`, `data-attachment-summary`, `data-attachment-list` | On a file input (the Send form, #488): an over-limit selection marks the input invalid, so the browser blocks the submit; the form's `[data-attachment-summary]` shows the count and total size of the chosen files (red while over a limit) and its `[data-attachment-list]` lists them, each with a Remove button that rebuilds the input's file list (`DataTransfer`); using the picker again adds to the chosen files instead of replacing them (a file with the same name, size and date is kept once, and the summary says how many were skipped) |
| `data-upload-form`, `data-upload-error` | On a form (the Send form): submitted with `fetch`. A redirect is followed (the flash, or the login page); anything else is written as text in the form's `[data-upload-error]`, and the form stays as filled in: "Not sent" for a `413` (the server or a proxy in front of it) or another 4xx; for a 5xx, a network error or no answer within 2 minutes the outcome is unknown (the email may already be queued), so the message says to check the Emails list before sending again |
| `data-workspace` | On `<body>` (dashboard layout): the workspace the page shows, sent with every POST form as `?ws=` so the server refuses one from before a switch (#534) |
| `data-submit-once` | On `<body>` (dashboard layout): a submitted form's button is disabled with "Processing…" |
| `data-bulk`, `data-bulk-all`, `data-bulk-row`, `data-bulk-bar`, `data-bulk-count` | Bulk selection: select-all, row boxes, the action bar and its count |
| `data-chip-input` | Email chip input (`email-chip-input.tsx`) |
| `time[data-bm-time]` | Timestamp in the viewer's locale and timezone (`time-display.tsx`); with the value `zone`, the absolute time and its zone (#539) |
| `data-schedule-field`, `data-schedule-max-days`, `data-schedule-local`, `data-schedule-at`, `data-schedule-summary`, `data-schedule-label` | A time to send at (#539, `schedule-field.tsx`): the instant of the picked local time goes in the hidden `scheduledAt` input, the summary line shows it with its zone, a time in the past or too far ahead blocks the submit, and the form's `[data-schedule-label]` button takes that label while a time is set |
| `data-passkey="create"` / `"get"`, `data-passkey-options`, `data-passkey-start`, `data-passkey-finish`, `data-passkey-error`, `data-passkey-unsupported` | A passkey ceremony (#223, `components/passkey-ceremony.tsx`): fetch the options (same-origin `POST`), call `navigator.credentials.create` / `get`, put the base64url JSON result in the finish form's `credential` field and submit it; errors written as text; the unsupported note shown when the browser has no WebAuthn |
| `iframe.html-preview-frame`, `iframe.live-html-preview-frame` | Email / template / Send form previews: theme sync and auto height; the live preview follows the textarea named by `data-source` and reads its style block and sample values from a `<script type="application/json" id="bm-live-preview-data">` data block. `data-samples="off"` (Send form) leaves `{{variable}}` as typed; `data-csp` (reply form) is declared by every document the script builds, with `<link`, `<meta`, `<base` and `<iframe` start tags turned into text |

- **`/dashboard/assets/html-editor.js`** (#540): the visual HTML editor, hand-written too and loaded only by the pages with an `HtmlEditor`, next to it. See [Visual editor](#visual-editor-540).

Server data a script needs goes in a `data-*` attribute or a JSON data block, never in code. `bun run lint:xss` fails on any `on*=` attribute, inline `<script>` or Tailwind CDN reference under `src/pages`.

## Design System

- **CSS:** Tailwind CSS v4, built to a self-hosted `dashboard.css` (see Assets and scripts). The source keeps the v3 look the pages were written for: the v4 upgrade guide's compatibility base styles (gray-200 default borders, gray-400 placeholders, pointer cursor on buttons), v3's colour palette and sans-serif stack, and v3's `dark:` selector. Use v4 class names (`outline-hidden`, `shrink-0`, `border-red-500!`). Tailwind v4 needs Safari 16.4+, Chrome 111+ or Firefox 128+.
- **Dark mode:** Class-based (`@custom-variant dark (&:is(.dark *))`, v3's `darkMode: 'class'` selector), stored in `localStorage('bm-theme')`
- **Color palette:** Neutral grays: `gray-50` to `gray-950`
- **Cards:** `bg-white dark:bg-gray-900` with subtle borders
- **Status badges:** Muted colors (emerald for sent, amber for queued, blue for sending, red for failed, violet for scheduled)

## File Structure

```
src/pages/
├── pages.plugin.tsx          ← Parent plugin: the public routes on one instance, the session guard and then the area plugins on another (#291, #553)
├── plugins/                  ← One functional plugin per area, each with only its routes (#291)
│   ├── auth.plugin.tsx       ← Public: login (both steps, #220), logout, owner setup, invitation accept, password reset; composes the auth-* groups below, in this order (#387)
│   ├── auth-login.plugin.tsx ← Password login form and POST (#216)
│   ├── auth-login-two-factor.plugin.tsx ← Second login step with a TOTP or recovery code (#220)
│   ├── auth-logout.plugin.tsx ← Sign-out (#216)
│   ├── auth-setup.plugin.tsx ← Owner setup (#215)
│   ├── auth-invite.plugin.tsx ← Invitation accept: a new account (#217)
│   ├── invite-join.plugin.tsx ← Invitation accept: an existing account (#533)
│   ├── auth-reset.plugin.tsx ← Password reset (#277)
│   ├── home.plugin.tsx       ← Stats overview
│   ├── account.plugin.tsx    ← The signed-in user's own account: active sessions (#281), change password (#279), two-factor (#220); composes the account-* groups below, in this order (#387)
│   ├── account-profile.plugin.tsx ← Profile page: your own name (#546)
│   ├── account-sessions.plugin.tsx ← Active sessions page and its actions (#281)
│   ├── account-two-factor.plugin.tsx ← Two-factor page, enrolment start and confirm (#220)
│   ├── account-two-factor-manage.plugin.tsx ← New recovery codes, turning two-factor off (#220)
│   ├── account-password.plugin.tsx ← Change password (#279)
│   ├── emails.plugin.tsx     ← Send form, email list, trash, tombstones, detail; composes the emails-* groups below, in this order (#387)
│   ├── emails-send.plugin.tsx ← Send form and its POST
│   ├── emails-list.plugin.tsx ← Email list, tombstones (#34)
│   ├── emails-trash.plugin.tsx ← Trash page and every trash action
│   ├── emails-schedule.plugin.tsx ← Change time, send now, cancel of a scheduled email (#539)
│   ├── emails-detail.plugin.tsx ← Email detail, attachment downloads (#181)
│   ├── api-keys.plugin.tsx   ← API keys
│   ├── invitations.plugin.tsx ← Invitations
│   ├── members.plugin.tsx    ← Members of the current workspace: role, owner, remove, leave (#533)
│   ├── users.plugin.tsx      ← Accounts, for the instance owner: status, removal, transfer, reset link, naming an owner
│   ├── workspaces.plugin.tsx ← Workspaces: list, create, rename (instance owner) and the switch (every role, #534)
│   ├── audit-log.plugin.tsx  ← Audit log page (#221)
│   ├── passkeys.plugin.tsx   ← Passkey sign-in and second step (public), the Passkeys page (#223); composes the two public groups below, re-exports the Passkeys page (#387)
│   ├── passkey-sign-in.plugin.tsx ← Passwordless passkey sign-in: options and finish (public)
│   ├── passkey-second-step.plugin.tsx ← Second login step with a passkey: options and finish (public)
│   ├── passkey-account.plugin.tsx ← The Passkeys page: add, rename, remove
│   ├── sso-login.plugin.tsx  ← SSO sign-in start and the callback: sign-in or link (public, #224)
│   ├── sso.plugin.tsx        ← The Sign-in methods page: link, unlink (#224)
│   ├── domains.plugin.tsx    ← Domains, DNS verify (with its throttle), DKIM key rotation (#250), detail
│   ├── domains-mta-sts.plugin.tsx ← The domain's MTA-STS mode (#472), registered first by `domains.plugin.tsx`
│   ├── domains-bimi.plugin.tsx ← The domain page's Check BIMI (#415), composed by domains.plugin.tsx
│   ├── templates.plugin.tsx  ← Templates
│   ├── webhooks.plugin.tsx   ← Webhooks, deliveries, replay
│   ├── inbound.plugin.tsx    ← Inbound list, trash, detail, reply
│   ├── dmarc.plugin.tsx      ← DMARC reports
│   ├── mailboxes.plugin.tsx  ← Users and devices of the bunmail-mailbox server (#574)
│   ├── suppressions.plugin.tsx ← Suppressions
│   └── exports.plugin.tsx    ← CSV export route of every table (admin, #430)
├── lib/                      ← Helpers shared by the area plugins (#291)
│   ├── session-guard.ts      ← The session guard (`derive` putting `auth` on the context, before validation, #553) and the `PublicDashboard` / `GuardedDashboard` types
│   ├── session-helpers.ts    ← Issue / clear the session cookie, token-reuse revoke
│   ├── same-origin.ts        ← CSRF same-origin check
│   ├── responses.ts          ← `redirect`, `setNoStore`
│   ├── flash.ts              ← Flash banners by code: `flashUrl`, `toFlash`, `FLASH_QUERY`, `flashMessage` (#421)
│   ├── flash-codes.ts        ← Every flash code and its message and colour (#421)
│   ├── email-status-filter.ts ← The Emails tabs as query filters, Scheduled included; shared with the CSV export (#539)
│   ├── trash-confirm.ts      ← The question before an email goes to trash (#539)
│   ├── record-ownership.ts   ← Record actor, "Created by" names (#219)
│   ├── audit.ts              ← Audit context (user, IP, user agent) of a dashboard request (#221)
│   ├── reveal-owner.ts       ← Owner a one-time reveal is bound to (#280)
│   ├── two-factor-limiter.ts ← Failed-attempt budget of every two-factor code check (#220)
│   ├── dns-verify-throttle.ts ← DNS-verify throttle: 5 checks per minute per domain, in the shared store (#133, #185)
│   ├── csv.ts                ← RFC 4180 CSV writer: quoting, CRLF, BOM, formula-injection escape (#430)
│   ├── csv-export.tsx        ← Streams one export: Sec-Fetch-Site check, slot, budget, batches, row cap, audit and log line (#430)
│   ├── export-limiter.ts     ← Export budget (10 per user per 10 minutes, shared store) and slots (2 at once per process) (#430)
│   ├── sso.ts                ← What the SSO routes share: provider lookup, link refusal codes, the login page's SSO buttons (#224)
│   ├── passkeys.ts           ← What the passkey routes share: relying party, options refusals, cross-origin refusal, audit reasons, finish-form schema (#223)
│   ├── account-two-factor.ts ← What the Two-factor routes share: refusal codes, page redirect, change alerts, recovery-code reveal (#220)
│   ├── client-ip.ts          ← Client IP of a request, for the account pages' log lines
│   ├── error-message.ts      ← Error text for a log line
│   └── form.ts               ← Repeated form field to `string[]`
├── guards.tsx                ← Role and assurance checks per route (#222)
├── reveal-store.ts           ← One-time secret reveal (API keys, webhook secrets, invitation and password reset links, recovery codes), bound to kind, user and session (#132, #280, #217, #277, #220)
├── session.ts                ← Session cookie read/set/clear (pure, unit-tested; sessions live in the users module)
├── viewer.ts                 ← Request-scoped viewer role for the sidebar (#218), and whether the viewer holds an SSO link (#224)
├── landing.plugin.tsx        ← Public landing page at /
├── unsubscribe.plugin.tsx    ← Public one-click unsubscribe pages at /u/:token (#249, see suppressions.md)
├── mailbox-setup.plugin.tsx  ← Public setup pages of a mailbox at /mailbox-setup (#574, see mailboxes.md)
├── static-assets.tsx         ← Serves dashboard.css / dashboard.js, content-hash URLs, 1-year cache (#255)
├── assets/
│   ├── dashboard.input.css   ← Tailwind v4 source of dashboard.css (`bun run build:css`, output gitignored)
│   ├── dashboard.js          ← The only script every page loads (#255)
│   ├── html-editor.js        ← The visual editor, on the send and template pages (#540)
│   └── icons.tsx             ← Inline SVG icons
├── layouts/
│   └── base.tsx              ← HTML shell, self-hosted CSS + JS, sidebar nav (admin-only links by viewer role; the Account group, Active sessions, Change password and Two-factor, for every role)
├── routes/
│   ├── login.tsx             ← Email + password login page (#216)
│   ├── login-two-factor.tsx  ← Second login step: the code form (#220)
│   ├── setup.tsx             ← Owner setup form and invalid-link page (#215); its shell is shared with invite.tsx and reset.tsx
│   ├── invite.tsx            ← Invitation accept form, confirmation, invalid-link, account-exists and wrong-account pages (#217, #533)
│   ├── invitations.tsx       ← Invitations page: invite form, pending list, one-time link (#217)
│   ├── members.tsx           ← Members page: roles, owners, removal, leaving (#533)
│   ├── users.tsx             ← Users page: accounts, deactivate, remove, transfer (#218), reset link (#277), workspaces without an owner (#533)
│   ├── audit-log.tsx         ← Audit log page: events table, filters (#221)
│   ├── reset.tsx             ← Password reset form and invalid-link page (#277)
│   ├── account-password.tsx  ← Change password form for the signed-in user (#279)
│   ├── account-profile.tsx   ← Profile page: your own name (#546)
│   ├── account-sessions.tsx  ← Active sessions page for the signed-in user (#281)
│   ├── account-two-factor.tsx ← Two-factor page for the signed-in user: QR code, recovery codes, disable (#220)
│   ├── account-sso.tsx       ← Sign-in methods page: SSO links, link and unlink forms (#224)
│   ├── home.tsx              ← Stats cards grid
│   ├── landing.tsx           ← Public marketing landing page
│   ├── unsubscribe.tsx       ← Unsubscribe confirm / done / invalid / rate-limited pages: stylesheet only, no script (#249)
│   ├── not-found.tsx         ← Custom 404 page
│   ├── forbidden.tsx         ← 403 page for a role or session assurance too low (#222)
│   ├── export-limited.tsx    ← 429 page for a CSV export over the budget or without a free slot (#430)
│   ├── send-email.tsx        ← Compose & send email form
│   ├── emails.tsx            ← Email table with filters
│   ├── email-detail.tsx      ← Email detail view, attachments table (#181)
│   ├── attachment-gone.tsx   ← 410 page for an attachment no longer stored (#181)
│   ├── api-keys.tsx          ← API keys management
│   ├── domains.tsx           ← Domains management
│   ├── domain-detail.tsx     ← Domain verification status; panels in the three below (#387)
│   ├── domain-detail-dns.tsx ← Failing banner, verification cards, DMARC panel, records table
│   ├── domain-detail-dkim.tsx ← DKIM key and rotation panel (#250)
│   ├── domain-detail-mail-flow.tsx ← MX and mail flow panel (#250)
│   ├── domain-detail-mta-sts.tsx ← Inbound MTA-STS mode panel (#472)
│   ├── domain-detail-bimi.tsx ← BIMI section: requirements, record to publish, Check BIMI, findings (#415)
│   ├── templates.tsx         ← Templates list + create
│   ├── template-detail.tsx   ← Template edit form
│   ├── webhooks.tsx          ← Webhooks list + create
│   ├── inbound.tsx           ← Inbound emails list (bulk-select + trash)
│   ├── inbound-detail.tsx    ← Inbound email detail + preview
│   ├── inbound-trash.tsx     ← Trashed inbound (Restore / Delete-forever / Empty)
│   ├── emails-trash.tsx      ← Trashed outbound (Restore / Delete-forever / Empty)
│   ├── email-tombstones.tsx  ← Post-purge audit snapshots + Message-ID search (#34)
│   ├── webhook-deliveries.tsx ← Delivery history of one webhook (#30)
│   ├── webhook-delivery-detail.tsx ← Delivery detail + replay (#30)
│   ├── mailboxes.tsx         ← Mailboxes page and the page of one mailbox (#574)
│   ├── mailbox-setup.tsx     ← Public setup form, passwords once, link not valid (#574)
│   ├── suppressions.tsx      ← Suppressions across every API key (#89)
│   ├── dmarc-reports.tsx     ← DMARC reports list + domain filter (#41)
│   └── dmarc-report-detail.tsx ← DMARC report detail (#41)
└── components/
    ├── account-name.tsx      ← A name on Members and Users, linked to Profile on your own row (#546)
    ├── stats-card.tsx        ← Metric display card
    ├── status-badge.tsx      ← Status + verification badges
    ├── schedule-field.tsx    ← Date and time field in the viewer's time zone (#539)
    ├── html-editor.tsx       ← HTML field with a Visual mode and a live preview (#540)
    ├── pagination.tsx        ← "Showing X to Y of Z", rows per page, numbered pages (#429)
    ├── flash-message.tsx     ← Success/error banners
    ├── empty-state.tsx       ← Empty table placeholder
    ├── export-csv-link.tsx   ← "Export CSV" link with the page's filters, admins and the owner only (#430)
    ├── qr-code.tsx           ← QR code as inline SVG, drawn on the server from the `uqr` module matrix (#220)
    ├── sso-logo.tsx          ← Login page SSO button logos, inline SVG chosen by the issuer's host (#224)
    └── time-display.tsx      ← <TimeDisplay> + hydration script (#104)
```

## Timestamps

Every timestamp on the dashboard goes through `<TimeDisplay value={date} />`
([src/pages/components/time-display.tsx](../src/pages/components/time-display.tsx)).
The server renders a `<time datetime>` element with a static UTC fallback;
a single hydration script in `BaseLayout` rewrites every such element on
load with relative-time text (`5m ago`, `Yesterday 14:32`, `Jan 5, 14:32`,
`Jan 5, 2024, 14:32`) in the **viewer's browser locale + timezone**.

The full absolute timestamp is always available via the `title` tooltip.
The component intentionally exposes no date-only format: the dashboard
never shows a bare date; every rendered value carries date and time.

A value that is not an instant, a hand-set Postgres `infinity` or
`-infinity` (Bun 1.4 decodes it as the number `Infinity`), shows the
fallback like `null` does (#457). Code that formats, measures or copies a
timestamp read from the database outside `TimeDisplay` passes it through
`finiteDate` (`src/utils/finite-date.ts`) first; the API serializes such a
value as `null`.

When adding a new dashboard route that displays a timestamp:

```tsx
import { TimeDisplay } from "../components/time-display.tsx";

<TimeDisplay value={row.createdAt} />               // most cases
<TimeDisplay value={key.lastUsedAt} fallback="Never" />  // null-safe
<TimeDisplay value={email.scheduledAt} zone />       // absolute, with the zone: a time to act on (#539)
```

Do not call `toLocaleString()` / `toLocaleDateString()` / `toISOString()`
directly in JSX: those run on the server and bake in the server's tz/locale.

## Scheduled emails (#539)

An email with a time under **Send later** waits as `queued` with `scheduled_at` set (see [emails.md](emails.md#scheduled-emails-539) for the queue side). On the dashboard it shows as **scheduled**, has its own tab on the Emails page, and offers **Change time**, **Send now** and **Cancel** there and on its page. The content cannot be changed: cancel it and write a new one.

- **Who.** An email can be changed by an account that may send with its API key: admins and owners for every email of the workspace, a member for the keys it created. Members see the other emails without these actions, and a crafted request gets the `scheduled_not_yours` banner, a `warn` line and no change.
- **Time zone.** The browser's. A `datetime-local` value has no zone and the server cannot know the viewer's, so `dashboard.js` posts the instant (`scheduledAt`) beside the typed value (`scheduledLocal`) and spells the time out with its zone. A typed time without its instant (no JavaScript) is refused with `schedule_needs_script`: the email is never sent at once by mistake.
- **Too late.** Once the queue has started sending the email, every action answers "This email is not waiting any more" (`scheduled_not_waiting`) and changes nothing. An email released with **Send now** can stay in the Scheduled tab until the queue's next poll, about 2 seconds.

## Form Actions

Dashboard uses standard HTML forms with POST actions. After each action the user is redirected back with a flash banner named in the query. A small client-side script (in the list pages) tracks checkbox state and toggles the bulk action bar visibility.

### Flash messages (#421)

A redirect carries a **flash code**, never text: `?flash=<code>`, built with `flashUrl(path, flash)` (`src/pages/lib/flash.ts`). The page reads it back with `toFlash(query.flash, query.flashN)` and shows the message and colour written for that code in `src/pages/lib/flash-codes.ts`; every page with a banner spreads `FLASH_QUERY` into its query schema. So a link from anyone else can only show one of BunMail's own messages inside the dashboard, never attacker-written words ("your account was compromised, call ...").

- **Typed.** `Flash` is a code of `FLASH_MESSAGES` (fixed text) or `{ code, n }` with a code of `NUMERIC_FLASH_MESSAGES`: an unknown code is a type error at the call site. The code decides the colour, so there is no `flashType` in the URL.
- **Numbers only.** A message built from a value takes one non-negative integer, `?flashN=<digits>` (digits only, at most 999,999,999, the maximum `flashUrl` clamps to and `toFlash` accepts): a count (`emails_trashed`, `trash_emptied`, `sessions_revoked_others`), a limit (`webhook_limit_reached`, `send_too_many_to`, `schedule_too_far`, `schedule_limit_reached`), or the unverified sender-domain records as bits (`email_queued_unverified`, `email_scheduled_unverified`: DKIM 1, SPF 2, DMARC 4). The worst a crafted link can do is show a wrong number in one of these sentences.
- **No free text.** What used to be spliced into a flash is now one fixed sentence per case or one code per variant: a provider's label (`sso_linked`, `sso_provider_unreachable`), a suppressed address (`suppression_removed`), a refusal reason (one code per reason of every refusal map: users, invitations, two-factor, passkeys, SSO), an invitation's mail failure (one code per reason), a reset link on localhost (`reset_link_created_localhost`), a role change (`account_role_admin`, `account_role_member`). An error never reaches the URL: `src/pages/flash-errors.ts` maps each typed refusal of a send, a domain add, a webhook create (a URL the SSRF guard refuses is `webhook_url_blocked`) and a DKIM rotation step to its code, and anything else to the action's fallback code. The route logs the error itself: a typed refusal at `warn` with its class or code, anything else at `error` (through `loggableError`, never the webhook URL).
- **Unknown renders nothing.** An unknown code, free text from an old bookmark, a prototype key such as `__proto__`, or a `flashN` with anything but digits shows no banner and is not an error (the query fields are plain strings, so nothing is a `422`).
- **Untouched.** The one-time secret reveal (`?reveal=`, #132) still travels beside the code. A page that renders a banner itself, without a redirect (a form re-rendered with its error, the `429` replay page), passes `{ message, type }` directly: that text never comes from the URL.

A new flash: add its code (lower snake case, never reused for another meaning) to the right table in `flash-codes.ts`, then redirect with `flashUrl`. `test/unit/flash.test.ts` renders every code.

**General**
- Send email → `POST /dashboard/send` (a member may submit only its own key's id; any other is refused with an error flash and nothing is sent, #219). The success flash names the sender domain's DNS records that are not verified (DKIM, SPF, DMARC) or says the domain is unregistered (development), #245; a send refused on its sender domain or subject shows the reason as an error flash (a fixed sentence per refusal, #421). A reply form also posts `inboundId` (the inbound email's id, never header text): the server sets `In-Reply-To` and `References` from that email's stored, validated ids (#192, see [inbound.md](inbound.md#threading-192))
- Create API key → `POST /dashboard/api-keys` (form fields: `name`, `allowedSenders`, `isAdmin`; `isAdmin` is ignored for members, #219)
- Promote / demote API key → `POST /dashboard/api-keys/:id/admin` (admins and the owner)
- Set allowed senders → `POST /dashboard/api-keys/:id/senders`
- Revoke API key → `POST /dashboard/api-keys/:id/revoke`
- Invite an address → `POST /dashboard/invitations` (form fields: `email`, `role`)
- Revoke invitation → `POST /dashboard/invitations/:id/revoke`
- Resend invitation → `POST /dashboard/invitations/:id/resend`
- Change a member's role → `POST /dashboard/members/:id/role` (form field: `role`, #533)
- Make a member an owner → `POST /dashboard/members/:id/owner` (form field: `password`, your own)
- Remove a member → `POST /dashboard/members/:id/remove`
- Leave the workspace → `POST /dashboard/members/leave`
- Create a workspace → `POST /dashboard/workspaces` (form field: `name`, #534)
- Rename a workspace → `POST /dashboard/workspaces/:id/rename` (form field: `name`)
- Suspend or reactivate a workspace → `POST /dashboard/workspaces/:id/suspend`, `POST /dashboard/workspaces/:id/reactivate` (#558)
- Set the limits of a workspace → `POST /dashboard/workspaces/:id/limits` (#559), all six at once, empty for no limit
- Work in another workspace → `POST /dashboard/workspaces/switch` (form field: `workspaceId`; goes to `/dashboard`)
- Name the owner of a workspace that has none → `POST /dashboard/workspaces/:id/owner` (form fields: `userId`, `password`)
- Deactivate / reactivate an account → `POST /dashboard/users/:id/deactivate`, `POST /dashboard/users/:id/reactivate`
- Remove an account → `POST /dashboard/users/:id/remove` (form field: `confirm`, the account's email)
- Transfer ownership → `POST /dashboard/users/:id/transfer` (form field: `password`, the instance owner's)
- Issue a password reset link → `POST /dashboard/users/:id/reset-password`
- Reset a password → `POST /dashboard/reset` (public; form fields: `token`, `password`, `confirm`)
- Change your own password → `POST /dashboard/account/password` (any role; form fields: `current`, `password`, `confirm`; signs out every other session, #279)
- Change your own name → `POST /dashboard/account/profile` (any role; form field `name`, at most 100 characters, no control or invisible characters; empty removes it; #546)
- Sign out one of your sessions → `POST /dashboard/account/sessions/:id/revoke` (any role, own sessions only; the current one signs this browser out, #281)
- Sign out all your other sessions → `POST /dashboard/account/sessions/revoke-others` (any role, #281)
- Start two-factor setup → `POST /dashboard/account/two-factor/start` (any role; form field: `password`, the current one, #220)
- Turn two-factor on → `POST /dashboard/account/two-factor/confirm` (form field: `code`; signs out every other session, #220)
- New recovery codes → `POST /dashboard/account/two-factor/recovery-codes` (form field: `code`, from the app, #220)
- Turn two-factor off → `POST /dashboard/account/two-factor/disable` (form fields: `password`, `code`, #220)
- Second login step → `POST /dashboard/login/two-factor` (public, needs a pending session; form field: `code`, #220)
- Add a passkey → `POST /dashboard/account/passkeys/options` (any role; fields `name`, `password`; JSON) then `POST /dashboard/account/passkeys` (field `credential`; the first second factor signs out every other session, #223)
- Rename a passkey → `POST /dashboard/account/passkeys/:id/rename` (field `name`, #223); remove one → `POST /dashboard/account/passkeys/:id/delete` (field `password`, #223)
- Link a single sign-on account → `POST /dashboard/account/sso/:id/link` (any role; `:id` the provider; field `password`; sets `bm_sso` and goes to the provider, which comes back to `GET /dashboard/login/sso/:id/callback`, #224); unlink one → `POST /dashboard/account/sso/:id/unlink` (`:id` the link; field `password`, #224)
- Sign in with a passkey → `POST /dashboard/login/passkey/options` (public; sets `bm_wa`; JSON) then `POST /dashboard/login/passkey` (field `credential`, #223)
- Sign in with an SSO provider → `POST /dashboard/login/sso/:id` (public; no fields; sets `bm_sso` and goes to the provider, which comes back to `GET /dashboard/login/sso/:id/callback`, #224)
- Second login step with a passkey → `POST /dashboard/login/two-factor/passkey/options` (JSON) then `POST /dashboard/login/two-factor/passkey` (public, needs a pending session; field `credential`, #223)
- Accept invitation → `POST /dashboard/invite` (public; form fields: `token`, `name`, `password`, `confirm`)
- Accept it with an existing account → `POST /dashboard/invite/sign-in`, then `POST /dashboard/invite/accept` (public, the second needs a session; form field: `token`)
- Add domain → `POST /dashboard/domains` (form fields: `name`, optional `dkimSelector`: one lowercase DNS label, empty for `bunmail`; an invalid one is an error flash, #250)
- Delete domain → `POST /dashboard/domains/:id/delete` (hard delete; emails detach via `ON DELETE SET NULL`)
- Verify domain DNS → `POST /dashboard/domains/:id/verify` (5 DNS checks per domain in a fixed one-minute window from the first one, else an error flash; per replica in memory, or shared by every replica in Redis with `REDIS_URL`, #185)
- Start a DKIM key rotation → `POST /dashboard/domains/:id/dkim/rotate` (admin, #250; the **Rotate DKIM key** button asks for confirmation). The new key's record is listed under Required DNS Records with a `pending` badge; mail stays signed with the current key
- Complete the DKIM key rotation → `POST /dashboard/domains/:id/dkim/rotate/complete` (admin, #250; confirmation; switches only once the pending record resolves with the new key, else an error flash with the reason; shares the Verify throttle, 5 DNS checks per minute per domain)
- Cancel the DKIM key rotation → `POST /dashboard/domains/:id/dkim/rotate/cancel` (admin, #250; confirmation; a form cannot send `DELETE`, the REST route is `DELETE /api/v1/domains/:id/dkim/rotate`)
- Set or clear the inbound notification address → `POST /dashboard/domains/:id/notify-email` (#106)
- Set or clear the List-Unsubscribe overrides → `POST /dashboard/domains/:id/unsubscribe` (#243)
- Set the domain's MTA-STS mode → `POST /dashboard/domains/:id/mta-sts` (admin, #472; form field `mode`: `none`, `testing` or `enforce`; audited as `domain.updated`; the banner warns when enforce is set while this server offers no inbound STARTTLS. The **MTA-STS (Inbound TLS)** panel on the domain page shows the `_mta-sts` TXT record with the current policy id, the policy, the `mta-sts.<domain>` host setup and the last Verify check; see [inbound.md](inbound.md#mta-sts-policy-472))
- Check BIMI → `POST /dashboard/domains/:id/bimi` (admin, #415; the **Check BIMI** button in the domain page's BIMI section, shown to admins and the owner only; members see the section and the last result): looks up the `default._bimi` record and DMARC and fetches the logo through the SSRF guard (see [domains.md](domains.md#bimi-415)), keeps the result in memory for 30 minutes for the page, and redirects with one flash per verdict (`bimi_ready`, `bimi_not_ready`, `bimi_missing`, `bimi_declined`, `bimi_check_failed`). Shares the Verify throttle (`bimi_throttled`). Read-only: not audited. Nothing is checked on page load
- Revoke the domain's click tracking links → `POST /dashboard/domains/:id/tracking-revoke` (admin, #424; the **Revoke tracking links** button on the domain page asks for confirmation; bumps the domain's tracking epoch, so every click link sent from it so far answers the invalid-link `404`; success flash, audited as `domain.tracking_links_revoked`; see [tracking.md](tracking.md#revoking-click-links-424))
- Create template → `POST /dashboard/templates`
- Edit template → `POST /dashboard/templates/:id/edit`
- Delete template → `POST /dashboard/templates/:id/delete`
- Create webhook → `POST /dashboard/webhooks` (form fields: `url`, `events`, one per ticked event; the form lists every event type, `email.complained` and `email.received` included, #425; each name must be an entry of `WEBHOOK_EVENT_TYPES`, as in the REST API: an unknown one, even mixed with valid ones, gets the error flash "Unknown webhook event" and an empty `events` field gets "Select at least one event" (codes `webhook_unknown_event` and `webhook_no_event`, #421), nothing stored, #437; inbound and domain events still need an admin key)
- Delete webhook → `POST /dashboard/webhooks/:id/delete`
- Replay a webhook delivery → `POST /dashboard/webhooks/deliveries/:deliveryId/replay`
- Remove a suppression → `POST /dashboard/suppressions/:id/delete`
- Add a mailbox → `POST /dashboard/mailboxes` (form field: `address`, #574)
- Disable / enable a mailbox → `POST /dashboard/mailboxes/:id/disable`, `.../enable`
- Delete a mailbox and its mail → `POST /dashboard/mailboxes/:id/delete` (form field: `confirm`, its address)
- Make (or replace) / revoke a mailbox's setup link → `POST /dashboard/mailboxes/:id/setup-link`, `.../setup-link/revoke`
- Revoke a mailbox's device → `POST /dashboard/mailboxes/:id/devices/:deviceId/revoke`

**Scheduled emails** (#539, any signed-in account)
- Change time → `POST /dashboard/emails/:id/schedule` (form field `scheduledAt`, an instant written by `dashboard.js`)
- Send now → `POST /dashboard/emails/:id/send-now`
- Cancel, for good → `POST /dashboard/emails/:id/cancel`

**Email trash** (a scheduled email that waits is cancelled by it, and the question before it says so, #539)
- Move email to trash → `POST /dashboard/emails/:id/trash`
- Bulk move to trash → `POST /dashboard/emails/bulk-trash` (form fields: `ids`)
- Restore → `POST /dashboard/emails/:id/restore`
- Permanently delete → `POST /dashboard/emails/:id/permanent`
- Bulk restore → `POST /dashboard/emails/trash/bulk-restore` (uses `formaction` from the trash bar)
- Bulk permanent delete → `POST /dashboard/emails/trash/bulk-permanent`
- Empty trash → `POST /dashboard/emails/trash/empty`

**Inbound trash**: same shape under `/dashboard/inbound/...`.
