import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  pgTable,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import { users } from "../../users/models/user.schema.ts";
import { workspaceIdColumn } from "../../workspaces/models/workspace.schema.ts";

/**
 * Setup links of mailboxes (#574): one link adds one device to one mailbox
 * and shows its passwords to whoever confirms. Only the SHA-256 hash of the
 * link's token is stored, never a password.
 *
 * A link is spent by setting `used_at`, withdrawn by setting `revoked_at`,
 * and dead once `expires_at` has passed.
 */
export const mailboxSetupLinks = pgTable(
  "mailbox_setup_links",
  {
    /** Unique identifier, prefixed with `msl_` */
    id: varchar("id", { length: 36 }).primaryKey(),

    workspaceId: workspaceIdColumn(),

    /** The mailbox server's own number for the mailbox. */
    mailboxId: bigint("mailbox_id", { mode: "number" }).notNull(),

    /**
     * Its address when the link was made. Checked again when the link is
     * used: after the mailbox server was reinstalled, the same number may
     * be somebody else's mailbox.
     */
    address: varchar("address", { length: 320 }).notNull(),

    /** SHA-256 (hex) of the token in the link; the token itself is never stored. */
    tokenHash: varchar("token_hash", { length: 64 }).notNull().unique(),

    /** The admin who made it. The link works only while they are an active admin. */
    createdBy: varchar("created_by", { length: 36 }).references(() => users.id, {
      onDelete: "set null",
    }),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),

    /** The name given to the device, once used. */
    deviceName: varchar("device_name", { length: 64 }),

    /**
     * The confirmation at work, so two at once make one device. A claim
     * older than the lease was left by a process that died.
     */
    claimId: varchar("claim_id", { length: 36 }),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),

    /**
     * A device that was asked for and whose passwords nobody has seen: its
     * name, and the highest device number before it. The next confirmation
     * removes it first.
     */
    attemptName: varchar("attempt_name", { length: 64 }),
    attemptAfterDeviceId: bigint("attempt_after_device_id", { mode: "number" }),
  },
  (table) => [
    /** One link per mailbox can be waiting: a new one replaces it. */
    uniqueIndex("mailbox_setup_links_open_unique")
      .on(table.workspaceId, table.mailboxId)
      .where(sql`${table.usedAt} IS NULL AND ${table.revokedAt} IS NULL`),

    /** The latest link of a mailbox, for its page. */
    index("mailbox_setup_links_mailbox_idx").on(
      table.workspaceId,
      table.mailboxId,
      table.createdAt,
    ),

    check(
      "mailbox_setup_links_attempt_check",
      sql`(${table.attemptName} IS NULL) = (${table.attemptAfterDeviceId} IS NULL)`,
    ),
  ],
);
