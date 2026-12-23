import { attachmentsFor } from "../services/email.service.ts";
import type { Email } from "../types/email.types.ts";
import { serializeEmail, type SerializedEmail } from "./email.serialization.ts";

/**
 * Serializes emails with their attachment metadata (#181), read in one
 * query for the whole page and never with the bytes.
 */
export async function serializeEmails(rows: Email[]): Promise<SerializedEmail[]> {
  const attachments = await attachmentsFor(rows.map((row) => row.id));
  return rows.map((row) => serializeEmail(row, attachments.get(row.id) ?? []));
}

/** One email with its attachment metadata (#181). */
export async function serializeOneEmail(row: Email): Promise<SerializedEmail> {
  const attachments = await attachmentsFor([row.id]);
  return serializeEmail(row, attachments.get(row.id) ?? []);
}
