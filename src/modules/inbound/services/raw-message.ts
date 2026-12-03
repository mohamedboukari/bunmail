import type { InboundEmail } from "../types/inbound.types.ts";

/** The two raw-message columns of an inbound row. */
type RawMessageColumns = Pick<InboundEmail, "rawMessage" | "rawMessageBytes">;

/**
 * The raw RFC 822 message of an inbound email (#493).
 *
 * Rows received since #493 hold the message exactly as it arrived
 * (`raw_message_bytes`). Older rows hold it as UTF-8 text
 * (`raw_message`), in which every byte sequence that was not valid UTF-8
 * had already been replaced with U+FFFD: those are returned re-encoded, as
 * close to the original as what was kept allows.
 *
 * @returns The message bytes, or `null` when the row has no raw message.
 */
export function rawMessageBytesOf(email: RawMessageColumns): Buffer | null {
  if (email.rawMessageBytes !== null && email.rawMessageBytes.length > 0) {
    const bytes = email.rawMessageBytes;
    /** A view on the same memory, never a copy of a 10 MB message. */
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  if (email.rawMessage !== null && email.rawMessage !== "") {
    return Buffer.from(email.rawMessage, "utf-8");
  }
  return null;
}
