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
  | "not_confirmed";

/**
 * Why a request got no usable answer:
 *
 * - `unreachable`: no connection was made, so nothing was changed;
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
