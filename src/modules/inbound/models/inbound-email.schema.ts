import { pgTable, varchar, text, timestamp, index } from "drizzle-orm/pg-core";
import { emails } from "../../emails/models/email.schema.ts";
import { bytea } from "../../../db/bytea.ts";
import { jsonb } from "../../../db/jsonb.ts";
import { workspaceIdColumn } from "../../workspaces/models/workspace.schema.ts";

/**
 * Inbound emails table: stores emails received by the SMTP server.
 *
 * When BunMail's built-in SMTP server receives a message, it parses it
 * with `mailparser` and inserts a row here. Registered webhooks are then
 * notified with the `email.received` event.
 */
export const inboundEmails = pgTable(
  "inbound_emails",
  {
    /** Unique identifier, prefixed with `inb_` */
    id: varchar("id", { length: 36 }).primaryKey(),

    /** The workspace that owns this row (#508); see `workspaceIdColumn`. */
    workspaceId: workspaceIdColumn(),

    /**
     * The first address of the message's `From:` header, or the envelope
     * sender when it has none. The sender writes that header: display only.
     * The envelope sender is `envelopeFrom` (#585).
     */
    fromAddress: varchar("from_address", { length: 255 }).notNull(),

    /**
     * The first address of the message's `To:` header, or the first
     * envelope recipient when the message has no `To:` header. The sender
     * writes that header, so this is for display only: never route, scope
     * or authorize on it. Use `envelopeRecipients` (#506).
     */
    toAddress: varchar("to_address", { length: 255 }).notNull(),

    /**
     * Every envelope recipient (RCPT TO) the message was accepted for
     * (#506): lowercased, deduplicated, in the order the sending server
     * gave them. BCC and alias recipients appear here and nowhere in the
     * headers. BunMail's own `unsub+` and `b+` addresses are left out (that
     * mail is handled, not stored). Empty on rows received before the
     * column existed: their envelope was never stored.
     */
    envelopeRecipients: jsonb<string[]>("envelope_recipients").notNull().default([]),

    /*
     * Who delivered the message (#585), from the SMTP session and never from
     * its headers: see `services/sending-server.ts`. Null on rows received
     * before the columns existed.
     */

    /** IP address of the server that connected, IPv4 or IPv6. */
    remoteIp: varchar("remote_ip", { length: 45 }),

    /** The name that server gave in HELO/EHLO, lowercase: a claim, not verified. */
    helo: text("helo"),

    /** Envelope sender (MAIL FROM); an empty string is the null sender (`<>`). */
    envelopeFrom: text("envelope_from"),

    /** Parsed subject line */
    subject: varchar("subject", { length: 500 }),

    /** Parsed HTML body */
    html: text("html"),

    /** Parsed plain-text body */
    textContent: text("text_content"),

    /**
     * Raw RFC 822 message as UTF-8 text: rows received before #493 only.
     * Bytes that were not valid UTF-8 were replaced with U+FFFD when it was
     * stored, so it is not always the message that arrived. New rows leave
     * it null and use `raw_message_bytes`. Read both through
     * `services/raw-message.ts`.
     */
    rawMessage: text("raw_message"),

    /**
     * The message exactly as received (#493): attachments, threading
     * recovery and anything else that reads the original go through these
     * bytes. Null on rows received before the column existed (the original
     * bytes of those are gone, so there is no backfill).
     */
    rawMessageBytes: bytea("raw_message_bytes"),

    /*
     * Threading identifiers (#192), read from the message's own headers at
     * receipt. Attacker-controlled, so only syntactically valid msg-ids are
     * kept (`<left@right>`, printable ASCII, at most 250 characters each),
     * deduplicated, in order, space-separated: see
     * `services/threading.ts`. Null when the header is missing or holds no
     * valid id, and on rows received before the columns existed (a reply
     * then recovers them once from `raw_message`).
     */

    /** The message's `Message-ID`, brackets included. */
    messageId: text("message_id"),

    /** The ids in its `In-Reply-To` (at most 20). */
    inReplyTo: text("in_reply_to"),

    /** The ids in its `References`, at most 20 (the first one is kept). */
    references: text("references"),

    /**
     * The email BunMail sent that this message replies to (#192): matched by
     * `In-Reply-To` / `References` against `emails.message_id`, only when
     * that email's sender domain is one of the domains this message was
     * received for. `SET NULL` when the email is deleted.
     */
    inReplyToEmailId: varchar("in_reply_to_email_id", { length: 36 }).references(
      () => emails.id,
      { onDelete: "set null" },
    ),

    /** When this email was received */
    receivedAt: timestamp("received_at").notNull().defaultNow(),

    /**
     * Soft-delete marker, when set, the inbound email is in "trash".
     * The trash purge service permanently removes rows where
     * `deleted_at < NOW() - TRASH_RETENTION_DAYS`.
     */
    deletedAt: timestamp("deleted_at"),
  },
  (table) => [
    index("idx_inbound_received_at").on(table.receivedAt),
    /** Index for trash list and purge queries */
    index("idx_inbound_deleted_at").on(table.deletedAt),
    /** FK lookups when an email is deleted (`SET NULL`). */
    index("idx_inbound_in_reply_to_email_id").on(table.inReplyToEmailId),
  ],
);
