import type { FixedFlash } from "./flash-codes.ts";

/** The banners of the Mailboxes page (#574), part of `FLASH_MESSAGES`. */
export const MAILBOX_FLASH_MESSAGES = {
  mailbox_created: {
    type: "success",
    text: "Mailbox added. Mail to this address is stored from now on. Next, make a setup link and send it to the person.",
  },
  mailbox_disabled: {
    type: "success",
    text: "Mailbox disabled. Its devices can no longer log in or send, and its setup link has ended; new mail is still stored.",
  },
  mailbox_enabled: {
    type: "success",
    text: "Mailbox enabled. Its devices receive mail again but cannot send. To send, revoke each one and set it up again with a new setup link.",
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
  mailbox_setup_link_created: {
    type: "success",
    text: "Setup link made. Copy it now, it is not shown again.",
  },
  mailbox_setup_link_revoked: {
    type: "success",
    text: "Setup link revoked. It no longer works.",
  },
  mailbox_setup_link_gone: {
    type: "error",
    text: "There is no setup link waiting: it was used, or it ended already.",
  },
  mailbox_setup_link_disabled: {
    type: "error",
    text: "No setup link was made: the mailbox is disabled. Enable it first.",
  },
  mailbox_setup_link_no_base_url: {
    type: "error",
    text: "No setup link was made: set APP_BASE_URL to the public address of this BunMail first, or the link leads nowhere.",
  },
  mailbox_setup_link_no_sending: {
    type: "error",
    text: "No setup link was made: mail apps could not send yet. Turn on SMTP submission with a TLS certificate first (SMTP_SUBMISSION_ENABLED, SMTP_SUBMISSION_TLS_CERT and SMTP_SUBMISSION_TLS_KEY).",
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
