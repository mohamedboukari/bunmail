/**
 * Types of the mailboxes module (#574): the users and devices of a
 * bunmail-mailbox server, as its management API returns them
 * (https://github.com/mohamedboukari/bunmail-mailbox/blob/main/docs/api.md).
 */

/** A user of the mailbox server: one address with its stored mail. */
export interface Mailbox {
  /** The server's own number for the user. */
  id: number;
  address: string;
  /** False when disabled: no login and no sending, new mail is still stored. */
  active: boolean;
  createdAt: Date;
}

/** A mail app that may log in to a mailbox. */
export interface MailboxDevice {
  id: number;
  /** What the user called it, unique among the live devices of the mailbox. */
  name: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  /** Set once revoked: it can never log in again. */
  revokedAt: Date | null;
  /** False when it has no sending key that works. */
  canSend: boolean;
}

/** A refusal of a request the server understood: nothing was changed. */
export type MailboxRefusal =
  | "mailbox_not_found"
  | "device_not_found"
  | "address_taken"
  | "invalid_address"
  | "not_confirmed"
  | MailboxDeviceRefusal;

/** Refusals of a new device, which only a setup link asks for. */
export type MailboxDeviceRefusal =
  "device_name_taken" | "invalid_device_name" | "mailbox_disabled";

/**
 * Why a request got no usable answer:
 *
 * - `unreachable`: no connection was made, or the server could not reach
 *   BunMail for a new sending key, so nothing was changed;
 * - `secret_refused`: the server does not accept the configured secret (or
 *   refuses this address for a minute after too many wrong ones), so
 *   nothing was changed;
 * - `no_answer`: it did not answer in time, or the connection broke. A
 *   change may have been made;
 * - `unexpected_answer`: an error of the server, or an answer that is not
 *   the management API's. A change may have been made.
 */
export type MailboxFailure =
  "unreachable" | "secret_refused" | "no_answer" | "unexpected_answer";

/** The outcome of one request to the mailbox server. */
export type MailboxResult<T> =
  { ok: true; data: T } | { ok: false; reason: MailboxRefusal | MailboxFailure };

/** What a change answers. */
export interface MailboxChange {
  /**
   * True when the change was made but a sending key could not be stopped
   * yet. The mailbox server tries again every minute.
   */
  sendingKeyPending: boolean;
}

/** One mailbox with its devices, for its page. */
export interface MailboxDetails {
  mailbox: Mailbox;
  devices: MailboxDevice[];
}

/** A device just created, with its two passwords. The only time they are known. */
export interface NewMailboxDevice {
  id: number;
  name: string;
  /** Password for reading mail (IMAP); the user name is the address. */
  incomingPassword: string;
  /** Sending: a BunMail API key that may only send from the address. */
  outgoingUserName: string;
  outgoingPassword: string;
}

/**
 * What a setup link is worth now. `ended`: revoked, replaced by a newer
 * one, or its maker is no longer an admin of the workspace.
 */
export type SetupLinkState = "waiting" | "used" | "expired" | "ended";

/** The latest setup link of a mailbox, for its page. Never the link itself. */
export interface SetupLinkInfo {
  state: SetupLinkState;
  address: string;
  createdAt: Date;
  expiresAt: Date;
  usedAt: Date | null;
  /** The name given to the device; set once used. */
  deviceName: string | null;
}

/** Where a mail app connects. */
export interface MailAppServers {
  /** IMAP with TLS from the first byte. */
  imap: { host: string; port: number };
  smtp: { host: string; port: number; security: "TLS" | "STARTTLS" };
}

/** Everything a mail app needs, shown once to the person who used the link. */
export interface MailAppSettings {
  address: string;
  device: NewMailboxDevice;
  servers: MailAppServers;
}

/**
 * Why using a setup link gave no passwords:
 *
 * - `invalid_link`: unknown, used, expired or ended, all the same to the
 *   visitor;
 * - `busy`: another confirmation of the same link is running;
 * - `unavailable`: try again later, the link still works.
 */
export type SetupRefusal = "invalid_link" | "busy" | "unavailable" | MailboxDeviceRefusal;

export type SetupResult =
  { ok: true; settings: MailAppSettings } | { ok: false; reason: SetupRefusal };
