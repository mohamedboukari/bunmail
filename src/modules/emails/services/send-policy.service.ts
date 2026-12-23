import { logger } from "../../../utils/logger.ts";
import { parseRecipients } from "../../../utils/recipients.ts";
import { redactEmail } from "../../../utils/redact.ts";
import { UnauthorizedSenderError } from "../../api-keys/errors.ts";
import { SuppressedRecipientError } from "../../suppressions/errors.ts";
import { isSuppressed } from "../../suppressions/services/suppression.service.ts";

/**
 * Checks of a send whose answer can change after the email was accepted.
 * `prepareEmail` runs them when a send is accepted, and the queue runs them
 * again when a scheduled email is due (#539).
 */

/** IDs carried into every log line of the checks. */
interface SendIds {
  id: string;
  apiKeyId: string;
}

/**
 * Suppression gate (#25). Rejects sends to addresses on the per-API-key
 * suppression list (and, with `SUPPRESSIONS_SHARED_HARD=true`, the
 * shared hard suppressions, #250). The error class is
 * mapped to HTTP 422 by the global `onError` handler in `src/app.ts`,
 * with the `suppressionId` surfaced in the body so callers can pivot
 * directly to `DELETE /api/v1/suppressions/:id` when they want to undo
 * (`null` for a shared suppression, which is not theirs to lift).
 *
 * **Covers `to`, `cc`, and `bcc`** (#87). Pre-multi-MX, suppressed
 * CC/BCC addresses were silently dropped by the single-MX send anyway:
 * the suppression list was effective by accident. Now that
 * multi-MX delivery actually reaches CC/BCC, unchecked CC/BCC would
 * let suppressed addresses receive mail. We iterate the parsed
 * recipient list (every `to` address included, #178) and reject on the
 * first match.
 */
export async function assertRecipientsNotSuppressed(
  recipients: { to: string; cc: string | null; bcc: string | null },
  ids: SendIds,
): Promise<void> {
  for (const rcpt of parseRecipients(recipients.to, recipients.cc, recipients.bcc)) {
    const match = await isSuppressed(ids.apiKeyId, rcpt.address);
    if (!match) continue;
    /**
     * A shared suppression (#250) is another key's row: its id and reason
     * are neither logged nor returned, only that the address is suppressed.
     */
    const own = match.shared ? null : match.suppression;
    logger.warn("Send blocked by suppression list", {
      ...ids,
      recipient: redactEmail(rcpt.address),
      kind: rcpt.kind,
      suppressionId: own?.id ?? null,
      reason: own?.reason,
      shared: match.shared,
    });
    throw new SuppressedRecipientError({
      suppressionId: own?.id ?? null,
      recipient: rcpt.address,
    });
  }
}

/**
 * Sender-authorization gate (#126). If the sending key carries a
 * non-empty `allowedSenders` allowlist, the message's `From` must be on
 * it, otherwise a key could spoof any identity on any registered domain
 * (DKIM-signed, so it passes auth). Empty list = unrestricted (the
 * default), so this is a no-op for keys that haven't opted in. Runs for
 * both the REST send API and the SMTP submission server, since both call
 * `createEmail`.
 */
export function assertSenderAllowed(
  allowedSenders: readonly string[],
  from: string,
  ids: SendIds,
): void {
  if (allowedSenders.length === 0) return;
  if (allowedSenders.includes(from.trim().toLowerCase())) return;
  logger.warn("Send blocked by allowed-senders list", {
    ...ids,
    from: redactEmail(from),
  });
  throw new UnauthorizedSenderError(from);
}
