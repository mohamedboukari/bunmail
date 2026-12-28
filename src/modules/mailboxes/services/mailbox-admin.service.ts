import { config, type MailboxSettings } from "../../../config.ts";
import { logger } from "../../../utils/logger.ts";
import { redactEmail } from "../../../utils/redact.ts";
import { recordAuditEvent } from "../../audit/services/audit.service.ts";
import type {
  AuditTarget,
  MailboxAuditAction,
  WorkspaceAuditContext,
} from "../../audit/types/audit.types.ts";
import { buildDashboardUrl } from "../../users/services/owner-setup-policy.service.ts";
import { domainExistsInWorkspace } from "../../domains/services/domain.service.ts";
import type {
  Mailbox,
  MailboxChange,
  MailboxDetails,
  MailboxFailure,
  MailboxRefusal,
  MailboxResult,
} from "../types/mailbox.types.ts";
import { mailAppServers } from "./mail-app-servers.service.ts";
import {
  endSetupLink,
  insertSetupLink,
  latestSetupLink,
} from "./mailbox-setup-link.service.ts";
import { hasMailboxServer } from "./mailbox-access.service.ts";
import * as client from "./mailbox-client.service.ts";

/**
 * What the Mailboxes page does (#574): list the mailboxes, add, disable,
 * enable and delete one, revoke a device, and make or revoke the setup link
 * with which a person adds a device (`mailbox-setup.service.ts`). The mailbox server keeps the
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

/** A setup link, or why none was made. */
export type SetupLinkResult =
  | { ok: true; url: string }
  | {
      ok: false;
      reason:
        | MailboxRefusal
        | MailboxFailure
        /** `APP_BASE_URL` is not set, so the link would lead nowhere. */
        | "no_base_url"
        /** SMTP submission is off or without TLS, so a mail app could not send. */
        | "sending_not_ready";
    };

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
export async function recordChange(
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
export async function findMailbox(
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
  /** Set when the change also ends the mailbox's setup link. */
  endsLink?: "mailbox_disabled" | "mailbox_deleted",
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
  if (endsLink && (result.ok || mayHaveHappened(result.reason))) {
    await withdrawLink(audit, mailboxId, mailbox.data.address, endsLink);
  }
  return result;
}

/** Ends the waiting setup link of a mailbox and records it. Returns whether there was one. */
async function withdrawLink(
  audit: WorkspaceAuditContext,
  mailboxId: number,
  address: string | null,
  reason: "by_admin" | "mailbox_disabled" | "mailbox_deleted",
): Promise<boolean> {
  const ended = await endSetupLink(audit.workspaceId, mailboxId);
  if (!ended) return false;
  logger.info("Mailbox setup link revoked", {
    mailboxId,
    workspaceId: audit.workspaceId,
    reason,
  });
  await recordAuditEvent({
    ...audit,
    action: "mailbox.setup_link_revoked",
    target: { type: "mailbox", id: String(mailboxId), label: address },
    metadata: { reason },
  });
  return true;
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
  return changeMailbox(
    audit,
    mailboxId,
    "mailbox.disabled",
    (server) => client.setMailboxActive(server, mailboxId, false),
    "mailbox_disabled",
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
  return changeMailbox(
    audit,
    mailboxId,
    "mailbox.deleted",
    (server) => client.deleteMailbox(server, mailboxId, confirm.trim()),
    "mailbox_deleted",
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

/**
 * Makes the link with which the person of a mailbox adds one device. It
 * replaces the one still waiting. The caller shows it to the admin once:
 * whoever has it can open the mailbox.
 */
export async function createSetupLink(
  audit: WorkspaceAuditContext,
  mailboxId: number,
): Promise<SetupLinkResult> {
  const server = serverOf(audit.workspaceId);
  const refuse = (
    reason: Extract<SetupLinkResult, { ok: false }>["reason"],
  ): SetupLinkResult => {
    logger.warn("Mailbox setup link not created", { mailboxId, reason });
    return { ok: false, reason };
  };
  if (mailAppServers() === null) return refuse("sending_not_ready");
  const mailbox = await findMailbox(server, mailboxId);
  if (!mailbox.ok) return refuse(mailbox.reason);
  const { address, active } = mailbox.data;
  if (!active) return refuse("mailbox_disabled");
  if (buildDashboardUrl(config.appBaseUrl, config.server.port, "").usedFallback) {
    return refuse("no_base_url");
  }
  const { token, expiresAt, replaced } = await insertSetupLink({
    workspaceId: audit.workspaceId,
    mailboxId,
    address,
    createdBy: audit.actor.type === "user" ? audit.actor.id : null,
  });
  logger.info("Mailbox setup link created", {
    mailboxId,
    address: redactEmail(address),
    workspaceId: audit.workspaceId,
    expiresAt: expiresAt.toISOString(),
    replaced,
  });
  await recordAuditEvent({
    ...audit,
    action: "mailbox.setup_link_created",
    target: { type: "mailbox", id: String(mailboxId), label: address },
    metadata: { expiresAt: expiresAt.toISOString(), replaced },
  });
  const path = `/mailbox-setup?token=${encodeURIComponent(token)}`;
  return {
    ok: true,
    url: buildDashboardUrl(config.appBaseUrl, config.server.port, path).url,
  };
}

/**
 * Revokes the waiting setup link of a mailbox. Works while the mailbox
 * server is down, and returns whether there was one.
 */
export async function revokeSetupLink(
  audit: WorkspaceAuditContext,
  mailboxId: number,
): Promise<boolean> {
  serverOf(audit.workspaceId);
  const link = await latestSetupLink(audit.workspaceId, mailboxId);
  return withdrawLink(audit, mailboxId, link?.address ?? null, "by_admin");
}
