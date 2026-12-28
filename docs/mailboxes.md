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

The URL and the secret go together: one without the other, or a malformed value, refuses to boot, and the message never repeats the value. A `MAILBOX_WORKSPACE_ID` that names no workspace is a warning at boot (`MAILBOX_WORKSPACE_ID names no workspace: the Mailboxes page is hidden`).

**The secret opens every mailbox.** Keep the management API on a private network, and never publish its port.

## Who sees it

Admins and owners of the workspace in `MAILBOX_WORKSPACE_ID`. In any other workspace the menu entry is missing and every route answers `404`, for the instance owner too until they switch to that workspace. A member gets `403`.

## What an admin can do

| Action | Route | What happens |
|---|---|---|
| Add a mailbox | `POST /dashboard/mailboxes` (`address`) | Mail to the address is stored from then on. The address must be on a [domain](domains.md) of the workspace, exactly, so a typo does not make a mailbox that stays empty |
| Disable | `POST /dashboard/mailboxes/:id/disable` | No device can log in or send. The mail stays and new mail is still stored |
| Enable | `POST /dashboard/mailboxes/:id/enable` | Its devices log in and receive again. Each needs a new sending key before it can send |
| Delete | `POST /dashboard/mailboxes/:id/delete` (`confirm`) | Deletes the mailbox and all its mail, for good. The admin types the address; the mailbox server checks it |
| Revoke a device | `POST /dashboard/mailboxes/:id/devices/:deviceId/revoke` | That mail app can no longer log in or send; the others keep working |

The page of a mailbox (`GET /dashboard/mailboxes/:id`) lists its devices: name, what each can do (receives and sends, receives only, revoked), last use and when it was added. The page shows no password and no message.

Devices are not added here yet. On the mailbox server:

```bash
docker compose exec mailbox mailboxd app-password add alice@example.com "iPhone"
docker compose exec mailbox mailboxd sending-key renew alice@example.com "iPhone"   # after enabling again
```

## When the mailbox server does not answer

Sending and receiving with BunMail itself never depends on it.

- **The pages** answer `503` with the reason and what to check: not reachable, the secret refused, no answer in time (10 s), or an answer that is not the management API's.
- **A change** says what is known. Not reachable, or the secret refused: nothing was changed. No answer (40 s), or an error of the server: the change may have been made, so check the list before trying again.
- **"A sending key could not be stopped yet"**: the change was made, but that key still works for now. The mailbox server tries again every minute.

## Audit log and logs

Each change is a [workspace event](audit-log.md): `mailbox.created`, `mailbox.disabled`, `mailbox.enabled`, `mailbox.deleted`, `mailbox.device_revoked`, with the address (and the device's name) as the label. A change with an unknown outcome is recorded with outcome `failure` and `reason` `no_answer` or `unexpected_answer`. A refused one, or one that was never sent, is only logged.

| Line | Level | Fields |
|---|---|---|
| `Mailbox changed` | info | `action`, `mailboxId`, `deviceId`, `address` (masked), `workspaceId`, `userId`, `sendingKeyPending` |
| `Mailbox change refused or failed` | warn | the same, with `reason` |
| `Mailbox change not sent` | warn | `action`, `mailboxId`, `deviceId`, `reason`: the read before the change failed |
| `Mailbox server request failed` | warn | `method`, `path` (ids only), `reason`, `status`, `errorName`, `durationMs` |

Never logged: the secret, a request or answer body, a device's name.

## Module layout

No table: the mailbox server keeps the data. The dashboard is the only way in, there is no REST endpoint.

```
src/config/mailbox.ts                  ← readMailboxSettings(): the three settings
src/modules/mailboxes/
  ├── services/
  │   ├── mailbox-access.service.ts    ← hasMailboxServer(workspaceId), missingMailboxWorkspace() for the boot warning
  │   ├── mailbox-client.service.ts    ← HTTP client of the management API
  │   └── mailbox-admin.service.ts     ← what the page does: domain rule, audit events, log lines
  └── types/mailbox.types.ts           ← Mailbox, MailboxDevice, MailboxResult, the refusals and failures
src/pages/plugins/mailboxes.plugin.tsx ← the routes, adminGuard then mailboxGuard
src/pages/routes/mailboxes.tsx         ← the two pages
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

Each returns `{ ok: true, data }` or `{ ok: false, reason }`, and throws for a workspace without the mailbox server.
