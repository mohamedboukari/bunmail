# Mailboxes (#574)

The **Mailboxes** page manages the people of a [bunmail-mailbox](https://github.com/mohamedboukari/bunmail-mailbox) server from the BunMail dashboard: the server that stores mail and lets people read it with a mail app (Apple Mail, Thunderbird, Outlook). Without one, nothing of this shows and nothing changes.

A mailbox is not a BunMail account: these people never sign in to the dashboard, and dashboard accounts get no mailbox by themselves.

## Turning it on

1. On the mailbox server, set `MANAGEMENT_API_SECRET` (`openssl rand -hex 32`) and restart it. This turns on its [management API](https://github.com/mohamedboukari/bunmail-mailbox/blob/main/docs/api.md).
2. In BunMail's `.env`, set its address and the same secret, and restart:

```bash
MAILBOX_API_URL=http://mailbox:8080
MAILBOX_API_SECRET=<the value of MANAGEMENT_API_SECRET>
```

| Setting | Default | Meaning |
|---|---|---|
| `MAILBOX_API_URL` | unset | Scheme, host and port of the mailbox server, nothing after them. `http://` is fine on a private network such as the shared Docker network; refused for a public IP address |
| `MAILBOX_API_SECRET` | unset | Its `MANAGEMENT_API_SECRET`: 32 to 512 printable characters without spaces |
| `MAILBOX_WORKSPACE_ID` | `ws_default` | The one workspace the server belongs to |
| `MAILBOX_IMAP_HOST` | `MAIL_HOSTNAME` | The host name mail apps read mail from (IMAP on port 993), as in the mailbox server's certificate; no port |

The URL and the secret go together: one without the other, or a malformed value, refuses to boot, and the message never repeats the value. A `MAILBOX_WORKSPACE_ID` that names no workspace is a warning at boot (`MAILBOX_WORKSPACE_ID names no workspace: the Mailboxes page is hidden`).

**The secret opens every mailbox.** Keep the management API on a private network, and never publish its port.

## Who sees it

Admins and owners of the workspace in `MAILBOX_WORKSPACE_ID`. In any other workspace the menu entry is missing and every route answers `404`, for the instance owner too until they switch to that workspace. A member gets `403`.

## What an admin can do

| Action | Route | What happens |
|---|---|---|
| Add a mailbox | `POST /dashboard/mailboxes` (`address`) | Mail to the address is stored from then on. The address must be on a [domain](domains.md) of the workspace, exactly, so a typo does not make a mailbox that stays empty |
| Disable | `POST /dashboard/mailboxes/:id/disable` | No device can log in or send. The mail stays and new mail is still stored |
| Enable | `POST /dashboard/mailboxes/:id/enable` | Its devices log in and receive again. They cannot send: revoke each one and set it up again with a new setup link |
| Delete | `POST /dashboard/mailboxes/:id/delete` (`confirm`) | Deletes the mailbox and all its mail, for good. The admin types the address; the mailbox server checks it |
| Make a setup link | `POST /dashboard/mailboxes/:id/setup-link` | A link with which the person adds one device, shown once. It ends the one still waiting |
| Revoke the setup link | `POST /dashboard/mailboxes/:id/setup-link/revoke` | The waiting link stops working, also while the mailbox server is down |
| Revoke a device | `POST /dashboard/mailboxes/:id/devices/:deviceId/revoke` | That mail app can no longer log in or send; the others keep working |

The page of a mailbox (`GET /dashboard/mailboxes/:id`) lists its devices: name, what each can do (receives and sends, receives only, revoked), last use and when it was added. The page shows no password and no message.

## Setup links

People never choose or get told a password. The admin makes a link and sends it to the person, who opens it on the phone or computer to set up:

1. The page shows the address and asks for a name for the device. Opening it, or a chat app previewing it, uses nothing up.
2. On **Set up this device** the mailbox server makes two passwords, one for reading and one for sending, and the page shows them once.
3. On an iPhone, iPad or Mac, **Get the setup file** makes a file that adds the account, passwords included. The device says "Not Signed", which is expected. For any other app (Gmail, Outlook, Thunderbird) the page lists the servers, ports, user names and passwords in two steps, receiving and sending. Each has its own password. Some apps fill in the email address and the receiving password for sending too: the user name there is `apikey` and the password is the one that starts with `bm_live_`.

One link sets up one device. For a second device, or after enabling a disabled mailbox, make a new link.

**What it needs:** `APP_BASE_URL`, and [SMTP submission](smtp-submission.md) with TLS (`SMTP_SUBMISSION_ENABLED`, `SMTP_SUBMISSION_TLS_CERT`, `SMTP_SUBMISSION_TLS_KEY`), because without it a mail app could not send. The page says which is missing.

**A link stops working** when it is used, after 48 hours, when a newer one replaces it, when an admin revokes it, when the mailbox is disabled or deleted, and when the admin who made it is no longer an active admin or owner of the workspace. The person then sees one page, "This link does not work", whatever the reason.

**Whoever opens the link first gets the mailbox.** Send it privately. An admin can open it too, and then reads and sends that person's mail; the audit log and the device list show it.

**When something goes wrong** the link keeps working and no device is left behind without its owner knowing the passwords:

- The mailbox server is down, or its answer is lost: the page says to try again with the same link. The next try first removes the device whose passwords nobody saw.
- The person closes the page while it works: the device is removed. If they close it *after* the passwords were shown, they need a new link, and the admin revokes the device that was never used.
- Two confirmations at the same moment: one makes the device, the other is told the link is in use. A confirmation that died, for example in a restart, holds the link for three minutes.

BunMail stores the hash of the link, never the link or a password. The setup file is made from the passwords the page still has, only within an hour of the link's use, and is not kept.

| Public route | What it does |
|---|---|
| `GET /mailbox-setup?token=` | The form, or `404` for every link that does not work |
| `POST /mailbox-setup` (`token`, `device`) | Makes the device: `200` with the passwords, `409` name taken, mailbox disabled or link in use, `422` name not usable, `503` mailbox server not available |
| `POST /mailbox-setup/file` (`token`, `name`, `incoming`, `outgoingUser`, `outgoing`) | The `.mobileconfig` file |

All three count towards 30 requests a minute per client IP (`429`), are never cached, and refuse a form from another site (`403`).

## When the mailbox server does not answer

Sending and receiving with BunMail itself never depends on it.

- **The pages** answer `503` with the reason and what to check: not reachable, the secret refused, no answer in time (10 s), or an answer that is not the management API's.
- **A change** says what is known. Not reachable, or the secret refused: nothing was changed. No answer (40 s), or an error of the server: the change may have been made, so check the list before trying again.
- **"A sending key could not be stopped yet"**: the change was made, but that key still works for now. The mailbox server tries again every minute.

## Audit log and logs

Each change is a [workspace event](audit-log.md): `mailbox.created`, `mailbox.disabled`, `mailbox.enabled`, `mailbox.deleted`, `mailbox.device_revoked`, with the address (and the device's name) as the label. A change with an unknown outcome is recorded with outcome `failure` and `reason` `no_answer` or `unexpected_answer`. A refused one, or one that was never sent, is only logged.

Setup links add `mailbox.setup_link_created`, `mailbox.setup_link_revoked` and, when the person used one, `mailbox.device_added` with the actor `setup link`.

| Line | Level | Fields |
|---|---|---|
| `Mailbox changed` | info | `action`, `mailboxId`, `deviceId`, `address` (masked), `workspaceId`, `userId`, `sendingKeyPending` |
| `Mailbox change refused or failed` | warn | the same, with `reason` |
| `Mailbox change not sent` | warn | `action`, `mailboxId`, `deviceId`, `reason`: the read before the change failed |
| `Mailbox setup link created` / `revoked` | info | `mailboxId`, `workspaceId`, `expiresAt` and `replaced`, or `reason` |
| `Mailbox setup link not created` | warn | `mailboxId`, `reason` |
| `Mailbox setup not finished` | warn | `linkId`, `mailboxId`, `reason` |
| `Mailbox device of an unfinished setup removed` | info, warn when it could not be | `linkId`, `mailboxId`, `deviceId`, `removed` |
| `Mailbox setup file made` | info | `linkId` |
| `Mailbox setup link not valid` | warn | `step` (`open`, `confirm`, `file`) |
| `Mailbox server request failed` | warn | `method`, `path` (ids only), `reason`, `status`, `errorName`, `durationMs` |

Never logged: the secret, a setup link, a password, a request or answer body, a device's name.

## Module layout

The mailbox server keeps the mailboxes and devices; BunMail's one table is `mailbox_setup_links` ([columns](../ARCHITECTURE.md#mailbox_setup_links-574)). The dashboard and the public setup page are the only ways in, there is no REST endpoint.

```
src/config/mailbox.ts                  ← readMailboxSettings(): the four settings
src/modules/mailboxes/
  ├── models/mailbox-setup-link.schema.ts ← mailbox_setup_links
  ├── services/
  │   ├── mailbox-access.service.ts    ← hasMailboxServer(workspaceId), missingMailboxWorkspace() for the boot warning
  │   ├── mailbox-client.service.ts    ← HTTP client of the management API
  │   ├── mailbox-admin.service.ts     ← what the page does: domain rule, setup links, audit events, log lines
  │   ├── mailbox-setup-link.service.ts ← the stored links: make, find, claim, spend, purge
  │   ├── mailbox-setup.service.ts     ← the public side: open, confirm, setup file
  │   └── mail-app-servers.service.ts  ← servers and ports for mail apps, the Apple setup file
  └── types/mailbox.types.ts           ← Mailbox, MailboxDevice, MailboxResult, the refusals and failures
src/pages/plugins/mailboxes.plugin.tsx ← the routes, adminGuard then mailboxGuard
src/pages/routes/mailboxes.tsx         ← the two pages
src/pages/mailbox-setup.plugin.tsx     ← the public routes
src/pages/routes/mailbox-setup.tsx     ← the public pages
```

The client sends the secret to the configured origin only (no redirect is followed), reads at most 2 MiB of an answer and checks every field of it: one entry it does not understand makes the whole answer unusable, so a mailbox or a device is never silently missing from the page.

| Function (`mailbox-admin.service.ts`) | What it does |
|---|---|
| `listMailboxes(workspaceId)` | Every mailbox, by address |
| `getMailbox(workspaceId, mailboxId)` | One mailbox with its devices |
| `addMailbox(audit, address)` | Checks the domain, then creates it |
| `disableMailbox` / `enableMailbox` `(audit, mailboxId)` | Turns logins and sending off or on |
| `deleteMailbox(audit, mailboxId, confirm)` | Deletes it when `confirm` is its address |
| `revokeDevice(audit, mailboxId, deviceId)` | Cuts off one device |
| `createSetupLink(audit, mailboxId)` | Makes the link and returns its URL (`{ ok: true, url }`) |
| `revokeSetupLink(audit, mailboxId)` | Ends the waiting link; returns whether there was one |

| Function (`mailbox-setup.service.ts`) | What it does |
|---|---|
| `openSetupLink(token)` | The address behind a usable link, or `null` |
| `confirmSetup(token, name, visitor, signal)` | Makes the device and returns its settings, or why not |
| `setupFileOf(token, request)` | The setup file for a link used within the hour, or `null` |

The admin functions return `{ ok: true, data }` or `{ ok: false, reason }` unless said otherwise, and throw for a workspace without the mailbox server.
