import { config, type MailboxSettings } from "../../../config.ts";
import { logger } from "../../../utils/logger.ts";
import { redactEmail } from "../../../utils/redact.ts";
import { recordAuditEvent } from "../../audit/services/audit.service.ts";
import type {
  AuditTarget,
  MailboxAuditAction,
  WorkspaceAuditContext,
} from "../../audit/types/audit.types.ts";
import { domainExistsInWorkspace } from "../../domains/services/domain.service.ts";
import type {
  Mailbox,
  MailboxChange,
  MailboxDetails,
  MailboxFailure,
  MailboxRefusal,
  MailboxResult,
} from "../types/mailbox.types.ts";
import { hasMailboxServer } from "./mailbox-access.service.ts";
import * as client from "./mailbox-client.service.ts";

/**
 * What the Mailboxes page does (#574): list the mailboxes, add, disable,
 * enable and delete one, and revoke a device. The mailbox server keeps the
 * data and most of the rules; BunMail adds that an address must be on a
 * domain of the workspace, the audit log and the log lines.
 *
 * A change is recorded in the audit log when it was made, and as a failure
 * when the server did not say whether it was (`no_answer`,
 * `unexpected_answer`): a mailbox may be gone, so the attempt must be on
 * record. A refusal changed nothing and is only logged.
 */

/** An address outside the workspace's domains, on top of the server's refusals. */
export type AddMailboxResult =
  | { ok: true; data: Mailbox }
  | { ok: false; reason: MailboxRefusal | MailboxFailure | "domain_not_in_workspace" };

/** The mailbox server of `workspaceId`. The routes check this first (`mailboxGuard`). */
function serverOf(workspaceId: string): MailboxSettings {
  if (config.mailbox === null || !hasMailboxServer(workspaceId)) {
    throw new Error("This workspace has no mailbox server");
  }
  return config.mailbox;
}

/** Whether the server may have made the change although it reported none. */
function mayHaveHappened(reason: string): reason is "no_answer" | "unexpected_answer" {
  return reason === "no_answer" || reason === "unexpected_answer";
}

/** Logs the outcome of a change and records it, see the module comment. */
async function recordChange(
  audit: WorkspaceAuditContext,
  action: MailboxAuditAction,
  target: AuditTarget,
  ids: Record<string, string | number | null>,
  result: { ok: true; data: object } | { ok: false; reason: string },
): Promise<void> {
  const fields = {
    action,
    ...ids,
    workspaceId: audit.workspaceId,
    userId: audit.actor.type === "user" ? audit.actor.id : null,
  };
  if (result.ok) {
    const pending = "sendingKeyPending" in result.data && result.data.sendingKeyPending;
    logger.info("Mailbox changed", { ...fields, sendingKeyPending: pending === true });
    await recordAuditEvent({ ...audit, action, target, metadata: {} });
    return;
  }
  const { reason } = result;
  logger.warn("Mailbox change refused or failed", { ...fields, reason });
  if (!mayHaveHappened(reason)) return;
  await recordAuditEvent({
    ...audit,
    action,
    outcome: "failure",
    target,
    metadata: { reason },
  });
}

/** Every mailbox of the workspace's server, sorted by address. */
export function listMailboxes(workspaceId: string): Promise<MailboxResult<Mailbox[]>> {
  return client.listMailboxes(serverOf(workspaceId));
}

/** One mailbox by id. The server has no request for one, so it is found in the list. */
async function findMailbox(
  server: MailboxSettings,
  mailboxId: number,
): Promise<MailboxResult<Mailbox>> {
  const mailboxes = await client.listMailboxes(server);
  if (!mailboxes.ok) return mailboxes;
  const mailbox = mailboxes.data.find(({ id }) => id === mailboxId);
  return mailbox
    ? { ok: true, data: mailbox }
    : { ok: false, reason: "mailbox_not_found" };
}

/** One mailbox with its devices. */
export async function getMailbox(
  workspaceId: string,
  mailboxId: number,
): Promise<MailboxResult<MailboxDetails>> {
  const server = serverOf(workspaceId);
  const mailbox = await findMailbox(server, mailboxId);
  if (!mailbox.ok) return mailbox;
  const devices = await client.listDevices(server, mailboxId);
  if (!devices.ok) return devices;
  return { ok: true, data: { mailbox: mailbox.data, devices: devices.data } };
}

/**
 * Adds a mailbox for `rawAddress`, which must be on a domain of the
 * workspace: mail for any other never reaches this server, so a typo would
 * make a mailbox that stays empty.
 */
export async function addMailbox(
  audit: WorkspaceAuditContext,
  rawAddress: string,
): Promise<AddMailboxResult> {
  const server = serverOf(audit.workspaceId);
  const address = rawAddress.trim();
  const at = address.lastIndexOf("@");
  const add = async (): Promise<AddMailboxResult> => {
    if (at < 1 || at === address.length - 1) {
      return { ok: false, reason: "invalid_address" };
    }
    const domain = address.slice(at + 1);
    if (!(await domainExistsInWorkspace(domain, audit.workspaceId))) {
      return { ok: false, reason: "domain_not_in_workspace" };
    }
    return client.createMailbox(server, address);
  };
  const result = await add();
  const id = result.ok ? result.data.id : null;
  await recordChange(
    audit,
    "mailbox.created",
    {
      type: "mailbox",
      id: id === null ? null : String(id),
      label: result.ok ? result.data.address : address,
    },
    { mailboxId: id, address: redactEmail(address) },
    result,
  );
  return result;
}

/**
 * Makes one change to an existing mailbox. The mailbox is read first: its
 * address is what the audit log shows, and after a delete it is gone.
 */
async function changeMailbox(
  audit: WorkspaceAuditContext,
  mailboxId: number,
  action: MailboxAuditAction,
  change: (server: MailboxSettings) => Promise<MailboxResult<MailboxChange>>,
): Promise<MailboxResult<MailboxChange>> {
  const server = serverOf(audit.workspaceId);
  const mailbox = await findMailbox(server, mailboxId);
  /** Nothing was sent when it could not be read, whatever the reason. */
  if (!mailbox.ok) return notSent(action, { mailboxId }, mailbox.reason);
  const result = await change(server);
  await recordChange(
    audit,
    action,
    { type: "mailbox", id: String(mailboxId), label: mailbox.data.address },
    { mailboxId, address: redactEmail(mailbox.data.address) },
    result,
  );
  return result;
}

/**
 * A failed read before a change: the change was never asked for, so an
 * unclear answer to the read is still "nothing was changed".
 */
function notSent(
  action: MailboxAuditAction,
  ids: Record<string, number>,
  reason: MailboxRefusal | MailboxFailure,
): MailboxResult<never> {
  logger.warn("Mailbox change not sent", { action, ...ids, reason });
  return { ok: false, reason: mayHaveHappened(reason) ? "unreachable" : reason };
}

/** Disables a mailbox: no login, no sending; its mail stays and new mail is stored. */
export function disableMailbox(
  audit: WorkspaceAuditContext,
  mailboxId: number,
): Promise<MailboxResult<MailboxChange>> {
  return changeMailbox(audit, mailboxId, "mailbox.disabled", (server) =>
    client.setMailboxActive(server, mailboxId, false),
  );
}

/** Enables a mailbox again: its devices can log in, but need new sending keys to send. */
export function enableMailbox(
  audit: WorkspaceAuditContext,
  mailboxId: number,
): Promise<MailboxResult<MailboxChange>> {
  return changeMailbox(audit, mailboxId, "mailbox.enabled", (server) =>
    client.setMailboxActive(server, mailboxId, true),
  );
}

/**
 * Deletes a mailbox and all its mail for good. `confirm` is the address
 * typed by the admin; the server refuses when it is not this mailbox's.
 */
export function deleteMailbox(
  audit: WorkspaceAuditContext,
  mailboxId: number,
  confirm: string,
): Promise<MailboxResult<MailboxChange>> {
  return changeMailbox(audit, mailboxId, "mailbox.deleted", (server) =>
    client.deleteMailbox(server, mailboxId, confirm.trim()),
  );
}

/** Revokes one device of a mailbox. */
export async function revokeDevice(
  audit: WorkspaceAuditContext,
  mailboxId: number,
  deviceId: number,
): Promise<MailboxResult<MailboxChange>> {
  const server = serverOf(audit.workspaceId);
  const details = await getMailbox(audit.workspaceId, mailboxId);
  if (!details.ok) {
    return notSent("mailbox.device_revoked", { mailboxId, deviceId }, details.reason);
  }
  const { mailbox, devices } = details.data;
  const device = devices.find(({ id }) => id === deviceId);
  if (!device) {
    return notSent("mailbox.device_revoked", { mailboxId, deviceId }, "device_not_found");
  }
  const result = await client.revokeDevice(server, mailboxId, deviceId);
  await recordChange(
    audit,
    "mailbox.device_revoked",
    {
      type: "mailbox_device",
      id: String(deviceId),
      label: `${mailbox.address} (${device.name})`,
    },
    { mailboxId, deviceId, address: redactEmail(mailbox.address) },
    result,
  );
  return result;
}
