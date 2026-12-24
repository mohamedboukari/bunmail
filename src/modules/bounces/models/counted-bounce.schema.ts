import { integer, pgTable, primaryKey, varchar } from "drizzle-orm/pg-core";
import { emails } from "../../emails/models/email.schema.ts";

/**
 * The recipients of an email whose bounce message (DSN) was counted for
 * the workspace (#564). Whoever received an email can send its DSN again;
 * the primary key makes each count once, whatever happens to the
 * suppression meanwhile. Goes with the email: without it, its return path
 * no longer resolves, so nothing can be counted for it either.
 */
export const countedBounces = pgTable(
  "counted_bounces",
  {
    emailId: varchar("email_id", { length: 36 })
      .notNull()
      .references(() => emails.id, { onDelete: "cascade" }),

    /** Position in the email's recipients (`recipientOrder`), never the address. */
    recipientIndex: integer("recipient_index").notNull(),
  },
  (table) => [primaryKey({ columns: [table.emailId, table.recipientIndex] })],
);
