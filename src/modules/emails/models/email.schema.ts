import {
  pgTable,
  varchar,
  text,
  integer,
  timestamp,
  index,
  boolean,
} from "drizzle-orm/pg-core";
import { jsonb } from "../../../db/jsonb.ts";
import { sql } from "drizzle-orm";
import { apiKeys } from "../../api-keys/models/api-key.schema.ts";
import { domains } from "../../domains/models/domain.schema.ts";
import { workspaceIdColumn } from "../../workspaces/models/workspace.schema.ts";

/**
 * Status of a single MX-group's delivery attempt within an email row.
 *   - `sent`: accepted by the receiving MX. Won't be retried.
 *   - `retry`: transient failure, retried on a later queue pass (after
 *                the backoff) while the email is younger than
 *                `MAIL_RETRY_MAX_AGE_HOURS` (#180).
 *   - `failed`: terminal failure. Either a hard 5xx (the per-recipient
 *                auto-suppress fired) or the email got too old to retry
 *                while this group was still pending.
 */
export type DeliveryGroupStatus = "sent" | "retry" | "failed";

/**
 * Per-group delivery record persisted into `emails.delivery_state`. One
 * entry per MX hostname; the entry summarises every attempt that's
 * happened to that group across all queue passes for this row.
 */
export interface DeliveryGroup {
  status: DeliveryGroupStatus;
  /** Addresses the mailer RCPT'd in this group's envelope. */
  recipients: string[];
  /** Number of send attempts this group has consumed across all queue passes. */
  attempts: number;
  /** ISO timestamp set when the group lands in `sent`. */
  deliveredAt?: string;
  /** Last raw error message for this group: diagnostic only. */
  lastError?: string;
  /**
   * Set when the receiving MX refused the sender (5.7.x / blocklist /
   * authentication, #246): the group failed, but its recipients were not
   * suppressed. A sign of a reputation or DNS problem, not a bad address.
   */
  blocked?: boolean;
  /**
   * How the last failure was classified from the SMTP reply (#250): set by
   * the mailer, read by the queue instead of re-parsing `lastError`. Absent
   * on rows written before, and when the failure had no SMTP reply.
   */
  failureKind?: "hard" | "policy" | "soft";
  /** The (enhanced) status code that classification came from. */
  failureCode?: string;
  /** Per-message-id is canonical across the row, but kept here for symmetry. */
  messageId?: string;
  /**
   * Recipient domain of the entry (#250). Set on entries written since:
   * they are keyed by the domain (`<domain>#<recipient index>` once split
   * per recipient, by signed return paths #236 or by a partial `RCPT TO`
   * rejection), and the domain's MX set is resolved again on every
   * attempt. Absent on older entries, which are keyed by their MX.
   */
  domain?: string;
  /**
   * MX host of the entry's latest outcome: the host that accepted or
   * answered, or the last one tried (#250). Absent while no host was
   * reached (a DNS failure, or no host could be connected to). On entries
   * from before `domain` existed, the MX when the key is not the MX itself.
   */
  mxHost?: string;
  /**
   * Whether the SMTP session of the attempt behind this entry's latest
   * outcome was encrypted (#250): `starttls` or `plaintext` once the
   * session got as far as being ready to send, `null` when it never did (a
   * connection or TLS failure). Absent on entries written before, and on
   * entries never attempted.
   */
  tls?: DeliveryTls | null;
  /**
   * The recipient domain's MTA-STS policy mode on the attempt behind this
   * entry's latest outcome (#250): `enforce` (only matching MX hosts, over
   * verified TLS), `testing` (delivered as without a policy, mismatches
   * logged), or `null` (no policy, or mode `none`). Absent on entries
   * written before.
   */
  mtaSts?: DeliveryMtaSts | null;
  /** ISO timestamp of this entry's latest outcome (#250). Absent on entries written before. */
  updatedAt?: string;
}

/**
 * Encryption of an outbound SMTP session (#250): upgraded with STARTTLS,
 * or plaintext because the receiving MX did not offer STARTTLS (or
 * refused it). Opportunistic: plaintext is allowed, and now recorded.
 */
export type DeliveryTls = "starttls" | "plaintext";

/** MTA-STS policy mode an entry's latest attempt ran under (#250), see `mta-sts.ts`. */
export type DeliveryMtaSts = "enforce" | "testing";

/**
 * Shape of `emails.delivery_state`: a map keyed by recipient domain (or
 * `<domain>#<recipient index>` for a per-recipient entry, #236/#250, see
 * {@link DeliveryGroup.domain}); entries written before #250 are keyed by
 * destination MX hostname. Nullable on the column because legacy rows (created
 * before the Phase-2 migration shipped, or rows where `sendMail` has
 * not yet been called) carry `null` and are treated as "no prior
 * state" by the mailer.
 */
export type DeliveryState = Record<string, DeliveryGroup>;

/**
 * Shape of `emails.headers` (#177): custom header name to value, as the
 * caller spelled the name. Validated by `services/custom-headers.ts`
 * before it is stored and again before it is sent.
 */
export type CustomHeaders = Record<string, string>;

/**
 * Shape of `emails.tags` (#189): caller-set labels, key to value, e.g.
 * `{ "flow": "password-reset", "tenant": "t_42" }`. At most 10 entries,
 * keys of 1 to 40 `A-Z a-z 0-9 _ -` characters (unique ignoring case),
 * values of 1 to 256 characters with no control or bidi-control
 * character. Validated by `services/tags.ts` before it is stored.
 */
export type EmailTags = Record<string, string>;

/**
 * Emails table: every email sent through BunMail gets a row here.
 *
 * Lifecycle: an email is inserted with status `queued`, picked up by the
 * queue processor which sets it to `sending`, and finally marked `sent`
 * or `failed` (after 3 retry attempts).
 *
 * Status flow: queued → sending → sent | failed
 *              sending → queued (on transient failure, retry)
 */
export const emails = pgTable(
  "emails",
  {
    /** Unique identifier, prefixed with `msg_` (e.g. msg_a1b2c3...) */
    id: varchar("id", { length: 36 }).primaryKey(),

    /** The workspace that owns this row (#508); see `workspaceIdColumn`. */
    workspaceId: workspaceIdColumn(),

    /** Which API key was used to send this email: FK to api_keys */
    apiKeyId: varchar("api_key_id", { length: 36 })
      .notNull()
      .references(() => apiKeys.id),

    /**
     * Optional sender domain: FK to domains. Used for DKIM signing lookup.
     * `onDelete: "set null"` lets us delete a domain without first detaching
     * its emails: preserving the email audit log while removing the domain.
     */
    domainId: varchar("domain_id", { length: 36 }).references(() => domains.id, {
      onDelete: "set null",
    }),

    /** Sender email address (e.g. "hello@example.com") */
    fromAddress: varchar("from_address", { length: 255 }).notNull(),

    /**
     * Sender display name (#250), e.g. "Acme Support": sent as
     * `From: "Acme Support" <fromAddress>`. Null when none. 1 to 100
     * characters, with no control or bidi-control character and none of
     * `@ < > "` (see `services/from-name.ts`), so it cannot pose as an
     * address.
     */
    fromName: varchar("from_name", { length: 100 }),

    /**
     * The `to` recipients (#178): one address, or several as a normalized
     * comma-separated list (`a@example.com, b@example.org`), like `cc` and
     * `bcc`, so `parseRecipients` reads all three the same way. At most 50
     * addresses, deduplicated ignoring case (`services/recipient-limits.ts`).
     * `text` since #178: `varchar(255)` held only about five addresses.
     */
    toAddress: text("to_address").notNull(),

    /** Carbon copy recipients (comma-separated, nullable) */
    cc: text("cc"),

    /** Blind carbon copy recipients (comma-separated, nullable) */
    bcc: text("bcc"),

    /** Reply-To address(es), comma-separated (nullable). Header only: the
     *  envelope sender is still `fromAddress` (#169). */
    replyTo: text("reply_to"),

    /**
     * Custom headers set by the caller (#177), e.g. `X-Correlation-Id`,
     * `In-Reply-To`, `References`. Null when none. Reserved names
     * (`From`, `DKIM-Signature`, `List-Unsubscribe`, ...) and values with
     * line breaks never get here: see `services/custom-headers.ts`.
     * Retries resend the same set.
     */
    headers: jsonb<CustomHeaders | null>("headers"),

    /** Email subject line */
    subject: varchar("subject", { length: 500 }).notNull(),

    /** HTML body of the email (nullable: at least one of html/text required) */
    html: text("html"),

    /** Plain text body of the email (nullable: fallback for non-HTML clients) */
    textContent: text("text_content"),

    /**
     * Current delivery status:
     * - queued:   waiting to be picked up by the queue processor
     * - sending:  currently being sent via SMTP
     * - sent:     SMTP transaction succeeded, handed off to recipient's MX
     * - failed:   all retry attempts exhausted (we never reached an MX)
     * - bounced:  the recipient's MX accepted the message but later
     *             returned a DSN; set by `bounce-handler.service` (#24)
     *             when the bounce is parsed and the suppression is filed
     */
    status: varchar("status", { length: 20 }).notNull().default("queued"),

    /**
     * Ingress channel this email arrived through (#137):
     *   - `api`: REST `POST /api/v1/emails/send`
     *   - `smtp`: the SMTP submission server (#120)
     * Both funnel through `createEmail()`; this column is what lets the
     * dashboard tell them apart. Defaults to `api`: the submission server
     * is newer than every pre-existing row, so backfilled rows are all API.
     */
    source: varchar("source", { length: 10 }).notNull().default("api"),

    /**
     * `transactional` or `marketing` (#250), set by the caller. Null keeps
     * the default behaviour. `transactional` mail carries no
     * `List-Unsubscribe`; `marketing` mail was accepted only because it can
     * carry the per-recipient one-click link (#249). See `EmailCategory`.
     */
    category: varchar("category", { length: 20 }),

    /**
     * Labels set by the caller (#189), key to value; null when none. Not
     * message content: they are never sent to the recipient, only stored,
     * returned, filtered on (`GET /api/v1/emails?tag=key:value`) and put
     * in the `email.*` webhook payloads. See `services/tags.ts`.
     */
    tags: jsonb<EmailTags | null>("tags"),

    /**
     * Whether opens and clicks of this email are tracked (#187), decided
     * once by `createEmail` (`services/tracking-decision.ts`): every gate
     * must allow it (`TRACKING_ENABLED`, the sender domain's opt-in, the
     * send not opting out, one recipient, an https `APP_BASE_URL`).
     * Stored so retries are identical and a later domain change does not
     * alter mail already queued. False on every row from before #187.
     */
    trackOpens: boolean("track_opens").notNull().default(false),
    trackClicks: boolean("track_clicks").notNull().default(false),

    /**
     * When the first open and the first click were recorded (#187); null
     * until then. For list badges and filters: the events themselves are
     * in `email_events`.
     */
    firstOpenedAt: timestamp("first_opened_at", { withTimezone: true }),
    firstClickedAt: timestamp("first_clicked_at", { withTimezone: true }),

    /** Number of send attempts so far (retries stop when the email is
     *  older than `MAIL_RETRY_MAX_AGE_HOURS`, not after a fixed count) */
    attempts: integer("attempts").notNull().default(0),

    /**
     * Earliest time the queue may try this email (#180). `now()` on
     * insert; after a temporary failure it is pushed out by the backoff
     * schedule (5 m, 15 m, 30 m, 1 h, 2 h, then every 4 h), so deferrals
     * such as greylisting are retried later instead of within seconds.
     */
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .notNull()
      .defaultNow(),

    /**
     * When the caller asked for the email to be sent (#539); null for a
     * normal send. `next_attempt_at` starts at the same time and moves with
     * every retry, while this stays: the retry window counts from it, and
     * the send checks run again when it is due.
     */
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),

    /** Worker that holds the row while it is `sending` (#180). */
    lockedBy: varchar("locked_by", { length: 64 }),

    /**
     * Claim expiry for a `sending` row (#180). The worker renews it while
     * it sends; if the worker dies, the row becomes claimable again once
     * this passes. Replaces the unscoped reset of every `sending` row on
     * boot, which could resend another replica's in-flight email.
     */
    leaseUntil: timestamp("lease_until", { withTimezone: true }),

    /** Last SMTP error message (stored on failure for debugging) */
    lastError: text("last_error"),

    /** SMTP Message-ID header returned by the recipient's mail server */
    messageId: varchar("message_id", { length: 255 }),

    /** When the email was successfully sent (null if still queued/failed) */
    sentAt: timestamp("sent_at"),

    /**
     * Per-MX-group delivery state for multi-MX sends (#97). Keyed by
     * destination MX hostname. Each group records its own outcome
     * (`sent` / `retry` / `failed`), the recipient addresses on that
     * group, the per-group attempt count, the last error, and the
     * canonical `Message-ID` once accepted. Null on legacy rows that
     * predate this column: the mailer treats null as "no prior
     * state" and submits to every group from scratch.
     *
     * The whole point of this column is the retry path: when a mixed-
     * outcome send goes back through the queue, the mailer reads this
     * field and **skips groups already in `sent` state**, so a Gmail
     * group that succeeded on attempt 1 never receives a duplicate on
     * attempt 2 even if Outlook 4xx'd. See `docs/emails.md`.
     */
    deliveryState: jsonb<DeliveryState | null>("delivery_state"),

    /** When this email was first queued */
    createdAt: timestamp("created_at").notNull().defaultNow(),

    /** Last status change timestamp */
    updatedAt: timestamp("updated_at").notNull().defaultNow(),

    /**
     * Soft-delete marker, when set, the email is in "trash".
     * The trash purge service permanently removes rows where
     * `deleted_at < NOW() - TRASH_RETENTION_DAYS`. Normal list/get queries
     * filter `deleted_at IS NULL` to hide trashed rows.
     */
    deletedAt: timestamp("deleted_at"),
  },
  (table) => [
    /** Composite index: the queue processor queries by status + created_at */
    index("idx_emails_status_created").on(table.status, table.createdAt),

    /** Index for filtering emails by API key (list emails endpoint) */
    index("idx_emails_api_key_id").on(table.apiKeyId),

    /**
     * The scheduled emails still waiting (#539): the per-key limit, and the
     * list in due order. Partial, so ordinary sends never touch it.
     */
    index("idx_emails_scheduled")
      .on(table.apiKeyId, table.scheduledAt)
      .where(
        sql`scheduled_at IS NOT NULL AND status = 'queued' AND attempts = 0 AND deleted_at IS NULL`,
      ),

    /** Index for trash list and purge queries (api_key + deleted_at) */
    index("idx_emails_api_key_deleted").on(table.apiKeyId, table.deletedAt),

    /**
     * Queue claim: queued rows per API key in due order (#258, replaces
     * the global `idx_emails_due` of #180). The fair claim walks each key's
     * first due rows through this index, so one key's backlog costs the
     * other keys nothing. Expired leases use `idx_emails_lease`.
     */
    index("idx_emails_due_per_key")
      .on(table.apiKeyId, table.nextAttemptAt, table.createdAt)
      .where(sql`status = 'queued' AND deleted_at IS NULL`),
    /**
     * Message-ID lookups (#192): linking an inbound reply to the email it
     * answers, and the bounce and complaint handlers' joins.
     */
    index("idx_emails_message_id").on(table.messageId),
    index("idx_emails_lease")
      .on(table.leaseUntil)
      .where(sql`status = 'sending'`),
    /**
     * Tag filter (#189): `tags @> jsonb_build_object(key, value)` per
     * filter. `jsonb_path_ops` indexes only containment, which is the one
     * operator the filter uses, and is smaller than the default class.
     */
    index("idx_emails_tags").using("gin", table.tags.op("jsonb_path_ops")),
    /**
     * Keyset walk of the live list, newest first (#430): the CSV export's
     * `ORDER BY created_at DESC, id DESC` under `deleted_at IS NULL`, and
     * the email list page's own order.
     */
    index("idx_emails_live_created_id")
      .on(table.createdAt.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(sql`deleted_at IS NULL`),
    /** Keyset walk of the trash, most recently trashed first (#430). */
    index("idx_emails_trash_deleted_id")
      .on(table.deletedAt.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(sql`deleted_at IS NOT NULL`),
  ],
);
