import { sql } from "drizzle-orm";
import { check, date, integer, pgTable, primaryKey, smallint } from "drizzle-orm/pg-core";
import { workspaceIdColumn } from "./workspace.schema.ts";

/**
 * What a workspace sent, per UTC day (#559), and what came back (#560).
 * Counted for every workspace, with or without a limit, so a limit set in
 * the middle of a month knows what was already sent.
 *
 * A day's count is the SUM of its rows, one per shard: with a single row,
 * every send of a workspace would wait for the commit of the one before.
 * Shard 0 is for workspaces with a send limit, which need exactly that
 * wait to be exact; the others spread over the rest (`countSend`), and so do all
 * bounces and complaints.
 */
export const workspaceUsage = pgTable(
  "workspace_usage",
  {
    workspaceId: workspaceIdColumn(),

    /** UTC day (YYYY-MM-DD), on the database clock. */
    day: date("day").notNull(),

    /** 0 when the workspace has a send limit, else picked at random per email. */
    shard: smallint("shard").notNull(),

    /** Recipients of the emails accepted that day (to, cc and bcc), in this shard. */
    recipients: integer("recipients").notNull().default(0),

    /** Recipients whose bounce arrived that day, whenever the email was sent. */
    bounces: integer("bounces").notNull().default(0),

    /** Spam complaints that arrived that day, whenever the email was sent. */
    complaints: integer("complaints").notNull().default(0),
  },
  (table) => [
    /** Also the index of the month's sum. */
    primaryKey({ columns: [table.workspaceId, table.day, table.shard] }),
    check("workspace_usage_recipients_check", sql`${table.recipients} >= 0`),
    check(
      "workspace_usage_feedback_check",
      sql`${table.bounces} >= 0 AND ${table.complaints} >= 0`,
    ),
  ],
);
