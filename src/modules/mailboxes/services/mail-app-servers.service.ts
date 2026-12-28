import { randomUUID } from "crypto";
import { config } from "../../../config.ts";
import type { MailAppServers } from "../types/mailbox.types.ts";

/**
 * What a mail app needs to connect (#574): the server addresses, and the
 * setup file for Apple devices.
 */

/** The port of IMAP with TLS from the first byte, the only one the mailbox server has. */
const IMAP_PORT = 993;

/**
 * Where a mail app reads and sends mail, or `null` while it could not
 * send: SMTP submission is off, or has no TLS and would take the password
 * in the clear.
 */
export function mailAppServers(): MailAppServers | null {
  const { mailbox, smtpSubmission, mail } = config;
  if (mailbox === null || !smtpSubmission.enabled) return null;
  if (smtpSubmission.tls.mode === "none") return null;
  return {
    imap: { host: mailbox.imapHost ?? mail.hostname, port: IMAP_PORT },
    smtp: {
      host: mail.hostname,
      port: smtpSubmission.port,
      security: smtpSubmission.tls.mode === "implicit" ? "TLS" : "STARTTLS",
    },
  };
}

/** What goes in a setup file. */
export interface SetupFileInput {
  /** Names the account on the device, so the same link's file replaces itself. */
  linkId: string;
  address: string;
  /** The name others see on sent mail; empty: none. */
  personName: string;
  incomingPassword: string;
  outgoingUserName: string;
  outgoingPassword: string;
  servers: MailAppServers;
}

/** Text inside an XML element. Characters XML 1.0 does not allow are dropped. */
function xmlText(value: string): string {
  return value
    .replace(/[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/gu, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

type PlistValue = string | number | boolean;

/** The entries of a property list dictionary, one per line. */
function plistEntries(entries: Record<string, PlistValue>): string {
  return Object.entries(entries)
    .map(([key, value]) => {
      const element =
        typeof value === "string"
          ? `<string>${xmlText(value)}</string>`
          : typeof value === "number"
            ? `<integer>${value}</integer>`
            : `<${value}/>`;
      return `<key>${key}</key>${element}`;
    })
    .join("\n");
}

const newUuid = (): string => randomUUID().toUpperCase();

/**
 * The Apple configuration profile (`.mobileconfig`) that adds the account
 * on an iPhone, an iPad or a Mac, passwords included. Made on request and
 * never stored. It is not signed, and the device says so.
 */
export function setupFile(input: SetupFileInput): string {
  const { servers, address } = input;
  const identifier = `bunmail.mailbox.${input.linkId}`;
  const account = plistEntries({
    PayloadType: "com.apple.mail.managed",
    PayloadVersion: 1,
    PayloadIdentifier: `${identifier}.mail`,
    PayloadUUID: newUuid(),
    PayloadDisplayName: address,
    EmailAccountType: "EmailTypeIMAP",
    EmailAccountDescription: address,
    ...(input.personName && { EmailAccountName: input.personName }),
    EmailAddress: address,
    IncomingMailServerAuthentication: "EmailAuthPassword",
    IncomingMailServerHostName: servers.imap.host,
    IncomingMailServerPortNumber: servers.imap.port,
    IncomingMailServerUseSSL: true,
    IncomingMailServerUsername: address,
    IncomingPassword: input.incomingPassword,
    OutgoingMailServerAuthentication: "EmailAuthPassword",
    OutgoingMailServerHostName: servers.smtp.host,
    OutgoingMailServerPortNumber: servers.smtp.port,
    OutgoingMailServerUseSSL: true,
    OutgoingMailServerUsername: input.outgoingUserName,
    OutgoingPassword: input.outgoingPassword,
    OutgoingPasswordSameAsIncomingPassword: false,
  });
  const profile = plistEntries({
    PayloadType: "Configuration",
    PayloadVersion: 1,
    PayloadIdentifier: identifier,
    PayloadUUID: newUuid(),
    PayloadDisplayName: `Mail: ${address}`,
    PayloadDescription: `Adds the mail account ${address} to this device.`,
    PayloadRemovalDisallowed: false,
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
<key>PayloadContent</key>
<array>
<dict>
${account}
</dict>
</array>
${profile}
</dict>
</plist>
`;
}
