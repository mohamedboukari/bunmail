import { db } from "../../../db/index.ts";
import { inboundEmails } from "../models/inbound-email.schema.ts";
import { enqueueEvent } from "../../webhooks/services/webhook-dispatch.service.ts";
import { logger } from "../../../utils/logger.ts";
import { loggableError } from "../../../utils/db-error.ts";

/** A row to store: its id and workspace are always explicit. */
export type NewInboundEmail = typeof inboundEmails.$inferInsert & {
  id: string;
  workspaceId: string;
};

/**
 * Stores a received message, one row per workspace it was received for
 * (#521), and enqueues `email.received` for each row to the webhooks of
 * that workspace's admin keys, all in one transaction (#184): the rows and
 * their events commit together, or none does. A failure is thrown; the
 * receiver then answers `451`, so the sending MTA delivers the message
 * again later, and no workspace ends up with two copies.
 */
export async function storeInboundEmails(
  rows: readonly NewInboundEmail[],
): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      for (const row of rows) {
        await tx.insert(inboundEmails).values(row);
        await enqueueEvent(
          tx,
          "email.received",
          {
            inboundEmailId: row.id,
            from: row.fromAddress,
            /** The first `To:` header address, display only (#506). */
            to: row.toAddress,
            /** Who the message was really for: route on this (#506). */
            envelopeRecipients: row.envelopeRecipients ?? [],
            subject: row.subject ?? null,
          },
          { adminOnly: true, workspaceId: row.workspaceId },
        );
      }
    });
  } catch (error) {
    logger.error("Inbound email not stored: transaction rolled back", {
      ids: rows.map((row) => row.id),
      error: loggableError(error),
    });
    throw error;
  }
}
