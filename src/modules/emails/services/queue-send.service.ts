import { randomBytes } from "crypto";
import { sql } from "drizzle-orm";
import { db } from "../../../db/index.ts";
import type { DeliveryState, DeliveryGroup } from "../models/email.schema.ts";
import {
  DkimSigningFailedError,
  type sendMail,
  type DkimOptions,
  type OutboundAttachment,
} from "./mailer.service.ts";
import { attachmentStorage } from "./attachment-storage.ts";
import { listUnsubscribeOptions, oneClickBlocker } from "./list-unsubscribe.ts";
import { isEmailCategory } from "../types/email.types.ts";
import { logger } from "../../../utils/logger.ts";
import { loggableError } from "../../../utils/db-error.ts";
import { redactEmail } from "../../../utils/redact.ts";
import { config } from "../../../config.ts";
import { UnsendableEmailError } from "../errors.ts";
import { nextRetryDelayMs } from "./retry-schedule.ts";
import { splitToList } from "./recipient-limits.ts";
import { findById as findApiKeyById } from "../../api-keys/services/api-key.service.ts";
import { isSuppressed } from "../../suppressions/services/suppression.service.ts";
import { signedReturnPathEnabled } from "../../bounces/services/return-path-mx.ts";
import { emailsFinished } from "../../metrics/services/metrics.service.ts";
import {
  queryDomainById,
  queryDomainByName,
  resolveDomainForEmail,
} from "./queue-domain.service.ts";
import { releaseRow, type Claim, type ClaimedEmail } from "./queue-claim.service.ts";
import {
  classifySendError,
  retryMaxAgeMs,
  type SentAttempt,
} from "./queue-decision.service.ts";
import {
  metricSource,
  recordSendOutcome,
  releaseRowWithEvents,
} from "./queue-outcome.service.ts";
import { checkScheduledEmail } from "./scheduled-check.service.ts";
import { wasHeldBySuspension } from "./workspace-suspension.service.ts";
import { trackingForEmail } from "../../tracking/services/tracking-injection.ts";

/** The mailer, injectable so tests can drive the queue without SMTP. */
export interface QueueDeps {
  sendMail: typeof sendMail;
  /**
   * Whether an email from this address gets signed return paths (#236):
   * inbound SMTP on and the sender domain's MX pointing here. Injectable so
   * tests need no DNS; defaults to {@link signedReturnPathEnabled}.
   */
  signedReturnPath?: (fromAddress: string) => Promise<boolean>;
}

/** Sends one claimed email and records the outcome (see {@link runQueueCycle}). */
export async function sendClaimedEmail(
  email: ClaimedEmail,
  claim: Claim,
  deps: QueueDeps,
): Promise<void> {
  const emailId = email.id;
  /**
   * The row arrives already in `sending` state with `attempts` incremented:
   * `claimNextEmails` did both atomically (#20). So `email.attempts` is
   * the count for *this* attempt, not the previous one.
   */
  const attempt = email.attempts;

  /** The first `to` address and the count only, never the list (#178). */
  const toList = splitToList(email.toAddress);
  logger.info("Processing email", {
    emailId,
    attempt,
    to: redactEmail(toList[0]),
    toCount: toList.length,
  });

  /**
   * Retries can run for up to `MAIL_RETRY_MAX_AGE_HOURS` after the send
   * was accepted, so check that the sending key is still active: a key
   * revoked in the meantime (#239) must not keep sending.
   */
  const key = await findApiKeyById(email.apiKeyId);
  if (!key?.isActive) {
    /** A final status: the attachment bytes are dropped with it (#181). */
    await db.transaction((tx) =>
      releaseRow(
        claim,
        { status: "failed", lastError: "API key revoked before delivery" },
        tx,
      ),
    );
    logger.warn("Email not sent: API key revoked", { emailId, apiKeyId: email.apiKeyId });
    return;
  }

  /**
   * An email held while its workspace was suspended (#558) and past the
   * retry window by now: a password reset from three weeks ago helps
   * nobody. Any other old email is still attempted, as before.
   */
  if (email.ageMs > retryMaxAgeMs() && (await wasHeldBySuspension(emailId))) {
    await failHeldTooLong(email, claim);
    return;
  }

  /** Set once the mailer has run; the outcome is recorded after the try. */
  let sent: SentAttempt;
  try {
    /** A scheduled email (#539) is checked again now that it is due. */
    const verdict = await checkScheduledEmail(email, key.allowedSenders);
    if (verdict.action !== "send") {
      await refuseScheduled(email, claim, verdict.action, verdict.error);
      return;
    }

    /**
     * Look up DKIM keys + unsubscribe overrides for the sender's domain.
     * Both fall back gracefully.
     */
    const domain = await resolveDomainForEmail(email, {
      byId: queryDomainById,
      byName: queryDomainByName,
    });

    /**
     * A stored key that does not decrypt (#244): in production, never send
     * unsigned. Hold the email on the normal retry backoff, so fixing
     * `DKIM_ENCRYPTION_KEY` within the retry window still delivers it.
     */
    if (domain?.dkimKeyUnreadable && config.env === "production") {
      await holdForDkimKey(email, claim, domain.name, "unreadable");
      return;
    }
    if (domain?.dkimKeyUnreadable) {
      logger.warn("DKIM key unreadable: sending unsigned (development only)", {
        emailId,
        domain: domain.name,
      });
    }

    let dkim: DkimOptions | undefined;

    if (domain?.dkimPrivateKey) {
      dkim = {
        domainName: domain.name,
        keySelector: domain.dkimSelector,
        privateKey: domain.dkimPrivateKey,
      };
      logger.debug("DKIM signing enabled", {
        domain: domain.name,
        selector: domain.dkimSelector,
      });
    }

    /**
     * `List-Unsubscribe` (#249): a per-recipient one-click link (and
     * `unsub+<token>` mailto) when the email names one recipient and
     * `APP_BASE_URL` is HTTPS, else the domain's static settings. Rebuilt
     * on every attempt; the token is deterministic, so retries match.
     */
    const category = isEmailCategory(email.category) ? email.category : null;
    const unsubscribe =
      category === "transactional" ? undefined : listUnsubscribeOptions(email, domain);
    /**
     * Marketing mail was accepted because it could carry the one-click link
     * (#250). If it no longer can, `APP_BASE_URL` changed since: the email
     * goes out with the static header rather than being held, and the
     * operator sees this line.
     */
    if (category === "marketing" && oneClickBlocker(email) !== null) {
      logger.warn("Marketing email sent without a one-click unsubscribe link", {
        emailId,
        apiKeyId: email.apiKeyId,
      });
    }

    /**
     * Canonical Message-ID: locked in on first attempt, reused on
     * retries. Stable identifier is what bounce / complaint feedback
     * loops join on: minting a new one per attempt would break
     * correlation entirely. (#97)
     */
    const messageId =
      email.messageId ?? `<${randomBytes(16).toString("hex")}@${config.mail.hostname}>`;

    /**
     * Retry passes re-check the suppression list (#262): a recipient
     * suppressed since the email was accepted (a bounce or complaint from
     * another email, an unsubscribe, a manual entry) is not sent to.
     */
    const existingState = email.deliveryState
      ? await dropSuppressedRecipients(email.deliveryState, email.apiKeyId, emailId)
      : email.deliveryState;
    /** Capture pre-attempt status per group so we can detect
     *  transitions (retry → failed via hard 5xx) for bounce webhooks. */
    const priorStatuses = new Map<string, DeliveryGroup["status"]>();
    if (existingState) {
      for (const [mx, g] of Object.entries(existingState)) {
        priorStatuses.set(mx, g.status);
      }
    }

    /**
     * Signed per-recipient return paths (#236): only with inbound SMTP on
     * (the only setup where a DSN can reach BunMail) and when the sender
     * domain's MX points at this server, so its DSNs actually arrive here.
     * Other domains keep the From address as envelope sender. Decided once
     * per attempt, for every recipient; never throws (a DNS error answers
     * no).
     */
    const signReturnPath = await (deps.signedReturnPath ?? signedReturnPathEnabled)(
      email.fromAddress,
    );

    /**
     * Attachments (#181), loaded for this attempt only: the claim never
     * reads them. Their bytes are kept until the email reaches a final
     * state, so a missing one means a broken row; it is refused (the
     * catch below marks the email failed) rather than sent without it.
     */
    const attachments = await loadOutboundAttachments(emailId);

    /**
     * Open and click tracking (#187): decided at create and stored on the
     * row; applied only while `TRACKING_ENABLED` is still on. Deterministic
     * tokens, so a retry carries the same body (click tokens carry the
     * domain's current tracking epoch, #424).
     */
    const tracking = trackingForEmail(email, domain ?? null);

    const result = await deps.sendMail({
      from: email.fromAddress,
      /** Display name (#250): `From:` header only. */
      fromName: email.fromName,
      to: email.toAddress,
      cc: email.cc,
      bcc: email.bcc,
      replyTo: email.replyTo,
      subject: email.subject,
      html: email.html,
      text: email.textContent,
      messageId,
      /** Custom headers (#177): the stored set, the same on every retry. */
      headers: email.headers,
      /** Attachments (#181): the same on every transaction and retry. */
      attachments,
      existingState,
      dkim,
      unsubscribe,
      /** `transactional`: no `List-Unsubscribe` (#250). */
      category,
      /** Feedback-ID (#250): how the mail entered BunMail, and for which key. */
      feedback: {
        source: email.source === "smtp" ? "smtp" : "api",
        apiKeyId: email.apiKeyId,
      },
      returnPath: signReturnPath ? { emailId } : undefined,
      tracking,
    });
    sent = {
      deliveryState: result.deliveryState,
      messageId,
      priorStatuses,
      deferred: result.deferred,
    };
  } catch (error) {
    /**
     * A DKIM key that decrypts but cannot sign (#345): nothing was sent,
     * and never unsigned. Held on the retry backoff like a key that does
     * not decrypt (#244), in every environment: no delivery state change,
     * no failure counted against a recipient, no suppression.
     */
    if (error instanceof DkimSigningFailedError) {
      await holdForDkimKey(email, claim, error.domain, "unusable");
      return;
    }
    /**
     * Anything else was thrown before a send reached an MX host: `sendMail`
     * returns transport and SMTP failures as `failed`/`retry` entries in
     * its state, never as a throw. Only an input error (#474,
     * {@link UnsendableEmailError}) fails the email at once; a database or
     * connection error (the domain lookup, the suppression re-check, the
     * attachments load) or an unexpected one goes back on the retry
     * backoff instead of losing the mail.
     *
     * A database error's message embeds the query parameters (a recipient,
     * the sender). The stored `last_error`, the `email.failed` payload and
     * the log line all carry `loggableError`'s text (#458): the SQLSTATE
     * for a database error, the fixed message of an input error.
     */
    const errorMessage = loggableError(error);
    const kind = classifySendError(error);
    if (kind !== "input") {
      await retryAfterSendError(email, claim, kind, errorMessage);
      return;
    }
    await failBeforeSend(email, claim, errorMessage);
    logger.error("Email permanently failed (input error)", {
      emailId,
      attempt,
      error: errorMessage,
    });
    emailsFinished.inc({ status: "failed", source: metricSource(email) });
    return;
  }

  /**
   * The send happened. Its outcome (inline bounce suppressions, the row's
   * status, and every webhook event they raise) is one transaction (#184),
   * with no network call inside, retried and then saved without its events
   * (see {@link recordSendOutcome}), so a webhook problem never sends the
   * mail twice. Only when even the status cannot be saved (the database is
   * unavailable) does the row stay `sending` under this claim's lease, to
   * be claimed and sent again once the lease expires: at-least-once, as
   * when the status update failed before the outbox.
   */
  try {
    await recordSendOutcome(email, claim, sent);
  } catch (error) {
    logger.error(
      "Email outcome not saved: transaction rolled back, retried after the lease",
      {
        emailId,
        attempt,
        error: loggableError(error),
      },
    );
  }
}

/**
 * An email's attachments with their bytes, for the mailer (#181). Throws
 * when one has lost its bytes while the email is still being sent, which
 * only a broken row can cause: the send must not go out without it.
 */
async function loadOutboundAttachments(emailId: string): Promise<OutboundAttachment[]> {
  const loaded = await attachmentStorage.loadAttachments(db, emailId);
  const outbound: OutboundAttachment[] = [];
  for (const attachment of loaded) {
    if (attachment.content === null) {
      logger.error("Attachment bytes missing on an email being sent", {
        emailId,
        position: attachment.position,
      });
      throw new UnsendableEmailError(
        `Attachment ${attachment.position} is no longer stored`,
      );
    }
    outbound.push({
      filename: attachment.filename,
      contentType: attachment.contentType,
      contentId: attachment.contentId,
      content: attachment.content,
    });
  }
  return outbound;
}

/** `last_error` of a group whose every recipient was suppressed before a retry (#262). */
const SUPPRESSED_BEFORE_RETRY = "All recipients were suppressed before this retry";

/**
 * Removes recipients suppressed since the email was accepted from every
 * group still in `retry` (#262). A group left with nobody becomes
 * `failed` (keeping its recipients for the record), so the row reaches
 * its terminal state without sending; other groups and other recipients
 * are untouched. Logs counts only, never addresses.
 */
async function dropSuppressedRecipients(
  state: DeliveryState,
  apiKeyId: string,
  emailId: string,
): Promise<DeliveryState> {
  const next: DeliveryState = { ...state };
  let dropped = 0;
  for (const [mxHost, group] of Object.entries(state)) {
    if (group.status !== "retry") continue;
    const kept: string[] = [];
    for (const recipient of group.recipients) {
      if (await isSuppressed(apiKeyId, recipient)) dropped += 1;
      else kept.push(recipient);
    }
    if (kept.length === group.recipients.length) continue;
    next[mxHost] =
      kept.length === 0
        ? {
            ...group,
            status: "failed",
            lastError: SUPPRESSED_BEFORE_RETRY,
            updatedAt: new Date().toISOString(),
          }
        : { ...group, recipients: kept };
  }
  if (dropped > 0) {
    logger.info("Suppressed recipients dropped before retry", { emailId, dropped });
  }
  return next;
}

/**
 * Holds an email whose sender domain's DKIM key cannot sign it: a key that
 * does not decrypt (#244, `unreadable`, production only) or one that
 * decrypts but the signer cannot use (#345, `unusable`: does not parse,
 * another type than RSA or ed25519, an invalid domain or selector). Back to
 * `queued` on the retry backoff (#180), or `failed` with `email.failed`
 * once the email is too old to retry. Nothing is sent, so no delivery state
 * changes.
 */
async function holdForDkimKey(
  email: ClaimedEmail,
  claim: Claim,
  domainName: string,
  problem: "unreadable" | "unusable",
): Promise<void> {
  const lastError =
    problem === "unreadable"
      ? `DKIM key for ${domainName} cannot be decrypted with DKIM_ENCRYPTION_KEY: not sent unsigned`
      : `DKIM key for ${domainName} cannot be used to sign: not sent unsigned`;
  const what = problem === "unreadable" ? "DKIM key unreadable" : "DKIM signing failed";
  const retrySeconds = await requeueOnBackoff(email, claim, lastError);
  if (retrySeconds !== null) {
    logger.error(`Email held: ${what}`, {
      emailId: email.id,
      domain: domainName,
      attempt: claim.attempt,
      retryInSeconds: retrySeconds,
    });
    return;
  }
  await failBeforeSend(email, claim, lastError);
  logger.error(`Email failed: ${what} for the whole retry window`, {
    emailId: email.id,
    domain: domainName,
    attempt: claim.attempt,
  });
}

/**
 * A due scheduled email that may not be sent (#539, see
 * {@link checkScheduledEmail}). `fail`: `failed` with `email.failed`.
 * `retry`: back on the retry backoff, `failed` once the retry window,
 * which counts from the scheduled time, is over. Nothing was sent.
 */
async function refuseScheduled(
  email: ClaimedEmail,
  claim: Claim,
  action: "fail" | "retry",
  lastError: string,
): Promise<void> {
  if (action === "retry") {
    const retrySeconds = await requeueOnBackoff(email, claim, lastError);
    if (retrySeconds !== null) {
      logger.warn("Scheduled email held: sender domain not verified", {
        emailId: email.id,
        attempt: claim.attempt,
        retryInSeconds: retrySeconds,
      });
      return;
    }
  }
  await failBeforeSend(email, claim, lastError);
  logger.warn("Scheduled email failed: a send check no longer passes", {
    emailId: email.id,
    apiKeyId: email.apiKeyId,
    attempt: claim.attempt,
  });
  emailsFinished.inc({ status: "failed", source: metricSource(email) });
}

/** `last_error` of an email not sent because of a suspension (#558). */
const HELD_TOO_LONG =
  "Not sent within the retry window: the workspace was suspended (MAIL_RETRY_MAX_AGE_HOURS)";

/**
 * Ends an email its workspace's suspension held past the retry window
 * (#558), without sending. Never attempted: `failed` with `email.failed`.
 * Attempted before: only the recipients still waiting fail, so an email
 * already delivered to some of them ends as `sent`, as when the retry
 * window runs out.
 */
async function failHeldTooLong(email: ClaimedEmail, claim: Claim): Promise<void> {
  logger.warn("Email not sent: held too long by the suspension of its workspace", {
    emailId: email.id,
    apiKeyId: email.apiKeyId,
    workspaceId: email.workspaceId,
  });
  if (email.deliveryState === null || email.messageId === null) {
    await failBeforeSend(email, claim, HELD_TOO_LONG);
    emailsFinished.inc({ status: "failed", source: metricSource(email) });
    return;
  }
  const deliveryState: DeliveryState = {};
  const priorStatuses = new Map<string, DeliveryGroup["status"]>();
  for (const [mxHost, group] of Object.entries(email.deliveryState)) {
    priorStatuses.set(mxHost, group.status);
    deliveryState[mxHost] =
      group.status === "retry"
        ? {
            ...group,
            status: "failed",
            lastError: HELD_TOO_LONG,
            updatedAt: new Date().toISOString(),
          }
        : group;
  }
  await recordSendOutcome(email, claim, {
    deliveryState,
    messageId: email.messageId,
    priorStatuses,
  });
}

/**
 * An error before the send reached an MX host that is not an input error
 * (#474): a database or connection failure, or an unexpected one. Back to
 * `queued` on the normal retry backoff, the claim's `attempts` increment
 * kept as for a temporary SMTP failure, `last_error` the sanitized text and
 * no webhook; `failed` with `email.failed` once the email is too old to
 * retry. Nothing was sent, so the delivery state is untouched.
 */
async function retryAfterSendError(
  email: ClaimedEmail,
  claim: Claim,
  kind: "transient" | "unknown",
  errorMessage: string,
): Promise<void> {
  const retrySeconds = await requeueOnBackoff(email, claim, errorMessage);
  if (retrySeconds !== null) {
    const details = {
      emailId: email.id,
      attempt: claim.attempt,
      error: errorMessage,
      retryInSeconds: retrySeconds,
    };
    /** A database blip is expected now and then; anything else is not. */
    if (kind === "transient") {
      logger.warn("Email requeued: temporary error before sending", details);
    } else {
      logger.error("Email requeued: unexpected error before sending", details);
    }
    return;
  }
  await failBeforeSend(email, claim, errorMessage);
  logger.error("Email failed: error before sending for the whole retry window", {
    emailId: email.id,
    attempt: claim.attempt,
    error: errorMessage,
  });
  emailsFinished.inc({ status: "failed", source: metricSource(email) });
}

/**
 * Puts a claimed email back to `queued` on the retry backoff (#180), when
 * it is young enough for another attempt: `next_attempt_at` from
 * {@link nextRetryDelayMs} on the database clock, `last_error` set, the
 * lease released, the claim's `attempts` increment kept. Nothing else
 * changes. Returns the wait in seconds, or `null` when the email is too
 * old to retry (nothing written: the caller fails it).
 */
async function requeueOnBackoff(
  email: ClaimedEmail,
  claim: Claim,
  lastError: string,
): Promise<number | null> {
  const retryDelayMs = nextRetryDelayMs(claim.attempt, email.ageMs, retryMaxAgeMs());
  if (retryDelayMs === null) return null;
  const retrySeconds = Math.round(retryDelayMs / 1000);
  await releaseRow(
    claim,
    {
      status: "queued",
      nextAttemptAt: sql`NOW() + interval ${sql.raw(`'${retrySeconds} seconds'`)}`,
      lastError,
    },
    db,
  );
  return retrySeconds;
}

/**
 * Fails a claimed email that was never sent: `failed` with `lastError`, and
 * `email.failed` with it as `error`, committed together (#184).
 */
async function failBeforeSend(
  email: ClaimedEmail,
  claim: Claim,
  lastError: string,
): Promise<void> {
  await db.transaction((tx) =>
    releaseRowWithEvents(tx, email, claim, { status: "failed", lastError }, [
      {
        event: "email.failed",
        data: {
          emailId: email.id,
          from: email.fromAddress,
          to: email.toAddress,
          subject: email.subject,
          tags: email.tags,
          error: lastError,
        },
      },
    ]),
  );
}
