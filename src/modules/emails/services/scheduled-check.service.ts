import { logger } from "../../../utils/logger.ts";
import { UnauthorizedSenderError } from "../../api-keys/errors.ts";
import { SuppressedRecipientError } from "../../suppressions/errors.ts";
import {
  SenderDomainNotRegisteredError,
  SenderDomainUnverifiedError,
} from "../errors.ts";
import type { Email } from "../types/email.types.ts";
import {
  assertRecipientsNotSuppressed,
  assertSenderAllowed,
} from "./send-policy.service.ts";
import { checkSenderDomain } from "./sender-domain.service.ts";

/**
 * What to do with a scheduled email that is due (#539):
 *   - `send`: every check passed
 *   - `fail`: refused for good, with the reason
 *   - `retry`: the sender domain's DKIM record is not verified right now,
 *     which a DNS error can cause too, so the email waits on the backoff
 */
export type ScheduledVerdict =
  { action: "send" } | { action: "fail" | "retry"; error: string };

/**
 * Checks a due scheduled email again, as when it was accepted: up to 30
 * days have passed, in which its recipient may have been suppressed, its
 * key limited to other senders, or its domain removed (the email would
 * then go out unsigned). The key itself was checked by the caller. Only
 * before the first delivery attempt: later ones follow the rules of any
 * retry. Anything unexpected, a database error included, is thrown.
 */
export async function checkScheduledEmail(
  email: Email,
  allowedSenders: readonly string[],
): Promise<ScheduledVerdict> {
  if (email.scheduledAt === null || email.deliveryState !== null) {
    return { action: "send" };
  }
  const ids = { id: email.id, apiKeyId: email.apiKeyId };
  try {
    assertSenderAllowed(allowedSenders, email.fromAddress, ids);
    await assertRecipientsNotSuppressed(
      { to: email.toAddress, cc: email.cc, bcc: email.bcc },
      ids,
    );
    const domain = email.fromAddress.slice(email.fromAddress.indexOf("@") + 1);
    await checkSenderDomain(domain, ids);
    return { action: "send" };
  } catch (error) {
    if (error instanceof SenderDomainUnverifiedError) {
      return { action: "retry", error: error.message };
    }
    if (
      error instanceof SuppressedRecipientError ||
      error instanceof UnauthorizedSenderError ||
      error instanceof SenderDomainNotRegisteredError
    ) {
      logger.warn("Scheduled email refused when due", {
        emailId: email.id,
        apiKeyId: email.apiKeyId,
        reason: error.name,
      });
      return { action: "fail", error: error.message };
    }
    throw error;
  }
}
