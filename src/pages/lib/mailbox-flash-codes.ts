import type { FixedFlash } from "./flash-codes.ts";

/** The banners of the Mailboxes page (#574), part of `FLASH_MESSAGES`. */
export const MAILBOX_FLASH_MESSAGES = {
  mailbox_created: {
    type: "success",
    text: "Mailbox added. Mail to this address is stored from now on.",
  },
  mailbox_disabled: {
    type: "success",
    text: "Mailbox disabled. Its devices can no longer log in or send; new mail is still stored.",
  },
  mailbox_enabled: {
    type: "success",
    text: "Mailbox enabled. Its devices receive mail again, but each needs a new sending key before it can send.",
  },
  mailbox_deleted: { type: "success", text: "Mailbox deleted with all its mail." },
  mailbox_device_revoked: {
    type: "success",
    text: "Device revoked. It can no longer log in or send.",
  },
  mailbox_sending_key_pending: {
    type: "success",
    text: "Done, but a sending key could not be stopped yet and still works. The mailbox server tries again every minute.",
  },
  mailbox_not_found: { type: "error", text: "Mailbox not found. Nothing was changed." },
  mailbox_device_not_found: {
    type: "error",
    text: "Device not found, or already revoked. Nothing was changed.",
  },
  mailbox_address_taken: {
    type: "error",
    text: "This address already has a mailbox.",
  },
  mailbox_invalid_address: {
    type: "error",
    text: "This is not an address a mailbox can have. Use a plain address such as alice@example.com.",
  },
  mailbox_domain_not_in_workspace: {
    type: "error",
    text: "Mail to this address would never arrive: its domain is not one of this workspace's domains. Check the spelling, or add the domain first.",
  },
  mailbox_not_confirmed: {
    type: "error",
    text: "The address you typed is not the one of this mailbox. Nothing was deleted.",
  },
  mailbox_server_unreachable: {
    type: "error",
    text: "The mailbox server cannot be reached. Nothing was changed.",
  },
  mailbox_server_secret_refused: {
    type: "error",
    text: "The mailbox server refused BunMail's secret, so nothing was changed. MAILBOX_API_SECRET must be the same as its MANAGEMENT_API_SECRET.",
  },
  mailbox_server_no_answer: {
    type: "error",
    text: "The mailbox server did not answer in time. The change may have been made all the same: check it below before you try again.",
  },
  mailbox_server_unexpected: {
    type: "error",
    text: "The mailbox server reported an error, so the change may not be complete. Check it below; its log says what happened.",
  },
} satisfies Record<string, FixedFlash>;
