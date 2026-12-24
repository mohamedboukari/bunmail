import { boolean, integer, pgTable, primaryKey, varchar } from "drizzle-orm/pg-core";
import { emails } from "../../emails/models/email.schema.ts";

/**
 * The recipients of an email whose bounce message (DSN) was counted for
 * the workspace (#564). Whoever received an email can send its DSN again;
 * the primary key makes each count once, whatever happens to the
 * suppression meanwhile. Goes with the email: without it, its return path
 * no longer resolves, so nothing can be counted for it either.
 *
 * `email.bounced` follows the same row (#566): it fires when the row is
 * created and when `hard` turns true, never for any other repeat.
 */
export const countedBounces = pgTable(
  "counted_bounces",
  {
    emailId: varchar("email_id", { length: 36 })
      .notNull()
      .references(() => emails.id, { onDelete: "cascade" }),

    /** Position in the email's recipients (`recipientOrder`), never the address. */
    recipientIndex: integer("recipient_index").notNull(),

    /** A hard (permanent) bounce was reported for this recipient. */
    hard: boolean("hard").notNull().default(false),
  },
  (table) => [primaryKey({ columns: [table.emailId, table.recipientIndex] })],
);
