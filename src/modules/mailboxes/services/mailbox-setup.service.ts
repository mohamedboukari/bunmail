import { config, type MailboxSettings } from "../../../config.ts";
import { loggableError } from "../../../utils/db-error.ts";
import { logger } from "../../../utils/logger.ts";
import { redactEmail } from "../../../utils/redact.ts";
import type {
  AuditClient,
  WorkspaceAuditContext,
} from "../../audit/types/audit.types.ts";
import type {
  LiveSetupLink as Link,
  ClaimedSetupLink as Claim,
} from "./mailbox-setup-link.service.ts";
import type {
  MailAppServers,
  NewMailboxDevice,
  SetupRefusal,
  SetupResult,
} from "../types/mailbox.types.ts";
import { mailAppServers, setupFile } from "./mail-app-servers.service.ts";
import { findMailbox, recordChange } from "./mailbox-admin.service.ts";
import * as client from "./mailbox-client.service.ts";
import * as store from "./mailbox-setup-link.service.ts";

/**
 * The public side of a setup link (#574): the person of a mailbox opens the
 * link, names a device and confirms. Only then are its two passwords made,
 * and shown once.
 *
 * One confirmation makes at most one device, also when it goes wrong:
 *
 * 1. it claims the link, so a second one at the same moment waits;
 * 2. it removes the device an earlier confirmation may have left, whose
 *    passwords nobody has seen;
 * 3. it notes the name on the link, then asks for the device;
 * 4. it spends the link. Only after that are the passwords shown.
 *
 * When the answer of step 3 is lost, the visitor is gone, or the link was
 * withdrawn meanwhile, nobody sees the passwords and the device goes.
 */

/** Letters, digits, spaces and signs; nothing invisible. The mailbox server's own rule. */
const DEVICE_NAME_RE = /^[^\p{C}\p{Zl}\p{Zp}]{1,64}$/u;

/** The mailbox server, `null` without one. */
function mailboxServer(): MailboxSettings | null {
  return config.mailbox;
}

/** The address of a usable link, for the page. Does not use it up. */
export async function openSetupLink(token: string): Promise<Link | null> {
  const server = mailboxServer();
  return server === null ? null : store.findSetupLink(token, server.workspaceId);
}

/** The person behind a link has no account, so the log names the link's use. */
function auditOf(link: Link, visitor: AuditClient): WorkspaceAuditContext {
  return {
    ...visitor,
    workspaceId: link.workspaceId,
    actor: { type: "system", label: "setup link" },
  };
}

/** Whether the devices left by an earlier confirmation are gone. */
async function removeLeftover(
  server: MailboxSettings,
  link: Claim,
  devices: {
    id: number;
    name: string;
    revokedAt: Date | null;
    lastUsedAt: Date | null;
  }[],
): Promise<boolean> {
  const { attempt } = link;
  if (attempt === null) return true;
  const leftover = devices.filter(
    (device) =>
      device.name === attempt.name &&
      device.id > attempt.afterDeviceId &&
      device.revokedAt === null &&
      device.lastUsedAt === null,
  );
  for (const { id } of leftover) {
    if (!(await removeDevice(server, link, id))) return false;
  }
  return true;
}

/** Revokes a device whose passwords nobody has seen. Returns whether it is gone. */
async function removeDevice(
  server: MailboxSettings,
  link: Link,
  deviceId: number,
): Promise<boolean> {
  const result = await client.revokeDevice(server, link.mailboxId, deviceId);
  const gone = result.ok || result.reason === "device_not_found";
  logger[gone ? "info" : "warn"]("Mailbox device of an unfinished setup removed", {
    linkId: link.id,
    mailboxId: link.mailboxId,
    deviceId,
    removed: gone,
  });
  return gone;
}

/** What one confirmation came to. `deviceMayExist`: the link must remember it. */
type Attempt =
  | { ok: true; device: NewMailboxDevice }
  | { ok: false; reason: SetupRefusal; deviceMayExist: boolean };

/** Steps 2 to 4 for a claimed link. */
async function makeDevice(
  server: MailboxSettings,
  link: Claim,
  name: string,
  visitor: AuditClient,
  signal: AbortSignal,
): Promise<Attempt> {
  const pending = link.attempt !== null;
  const unavailable = (deviceMayExist: boolean): Attempt => ({
    ok: false,
    reason: "unavailable",
    deviceMayExist,
  });
  const invalid: Attempt = { ok: false, reason: "invalid_link", deviceMayExist: false };

  const mailbox = await findMailbox(server, link.mailboxId);
  if (!mailbox.ok) {
    return mailbox.reason === "mailbox_not_found" ? invalid : unavailable(pending);
  }
  if (mailbox.data.address !== link.address) return invalid;
  if (!mailbox.data.active) {
    return { ok: false, reason: "mailbox_disabled", deviceMayExist: pending };
  }
  const devices = await client.listDevices(server, link.mailboxId);
  if (!devices.ok) return unavailable(pending);
  if (!(await removeLeftover(server, link, devices.data))) return unavailable(true);

  const lastId = devices.data.reduce((last, { id }) => Math.max(last, id), 0);
  if (!(await store.noteAttempt(link, name, lastId))) return invalid;
  const made = await client.createDevice(server, link.mailboxId, name);
  const audit = auditOf(link, visitor);
  const ids = {
    linkId: link.id,
    mailboxId: link.mailboxId,
    deviceId: made.ok ? made.data.id : null,
    address: redactEmail(link.address),
  };
  const target = {
    type: "mailbox_device" as const,
    id: made.ok ? String(made.data.id) : null,
    label: `${link.address} (${name})`,
  };
  if (!made.ok) {
    await recordChange(audit, "mailbox.device_added", target, ids, made);
    if (client.isMailboxFailure(made.reason)) {
      return unavailable(
        made.reason !== "unreachable" && made.reason !== "secret_refused",
      );
    }
    const { reason } = made;
    const known =
      reason === "device_name_taken" ||
      reason === "invalid_device_name" ||
      reason === "mailbox_disabled";
    return { ok: false, reason: known ? reason : "invalid_link", deviceMayExist: false };
  }
  /** Nobody would see the passwords: the browser went away, or sent the form again. */
  if (signal.aborted) {
    return unavailable(!(await removeDevice(server, link, made.data.id)));
  }
  if (!(await store.spendSetupLink(link, name))) {
    await removeDevice(server, link, made.data.id);
    return invalid;
  }
  await recordChange(audit, "mailbox.device_added", target, ids, made);
  return { ok: true, device: made.data };
}

/**
 * Uses a link: makes the device `rawName` and returns its passwords, or
 * says why not. `signal` tells that the visitor is gone.
 */
export async function confirmSetup(
  token: string,
  rawName: string,
  visitor: AuditClient,
  signal: AbortSignal,
): Promise<SetupResult> {
  const server = mailboxServer();
  const link = await openSetupLink(token);
  if (server === null || link === null) return { ok: false, reason: "invalid_link" };
  const servers = mailAppServers();
  const refuse = (reason: SetupRefusal): SetupResult => {
    logger.warn("Mailbox setup not finished", {
      linkId: link.id,
      mailboxId: link.mailboxId,
      reason,
    });
    return { ok: false, reason };
  };
  if (servers === null) return refuse("unavailable");
  const name = rawName.trim();
  if (!DEVICE_NAME_RE.test(name)) return refuse("invalid_device_name");

  const claim = await store.claimSetupLink(link.id);
  if (claim === null) return refuse("busy");
  let attempt: Attempt;
  try {
    attempt = await makeDevice(server, claim, name, visitor, signal);
  } catch (error: unknown) {
    logger.error("Mailbox setup failed", {
      linkId: link.id,
      mailboxId: link.mailboxId,
      error: loggableError(error),
    });
    attempt = { ok: false, reason: "unavailable", deviceMayExist: true };
  }
  if (attempt.ok) {
    return {
      ok: true,
      settings: { address: link.address, device: attempt.device, servers },
    };
  }
  await store.releaseSetupLink(claim, attempt.deviceMayExist);
  return refuse(attempt.reason);
}

/** The passwords the page sends back for the setup file. BunMail did not keep them. */
export interface SetupFileRequest {
  personName: string;
  incomingPassword: string;
  outgoingUserName: string;
  outgoingPassword: string;
}

/**
 * The setup file for a link used within the last hour, `null` for any
 * other. The address and the servers are BunMail's own; only the passwords
 * and the person's name come from the page.
 */
export async function setupFileOf(
  token: string,
  request: SetupFileRequest,
): Promise<string | null> {
  const server = mailboxServer();
  const servers: MailAppServers | null = mailAppServers();
  if (server === null || servers === null) return null;
  const link = await store.findJustUsedLink(token, server.workspaceId);
  if (link === null) return null;
  logger.info("Mailbox setup file made", { linkId: link.id });
  return setupFile({ ...request, linkId: link.id, address: link.address, servers });
}
