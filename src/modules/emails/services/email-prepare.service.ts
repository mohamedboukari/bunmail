import { eq, and } from "drizzle-orm";
import { db } from "../../../db/index.ts";
import type { emails } from "../models/email.schema.ts";
import { templates } from "../../templates/models/template.schema.ts";
import {
  MAX_RENDERED_SUBJECT_LENGTH,
  renderTemplate,
} from "../../templates/services/template.service.ts";
import { findById as findApiKeyById } from "../../api-keys/services/api-key.service.ts";
import { InactiveApiKeyError } from "../../api-keys/errors.ts";
import { checkSenderDomain } from "./sender-domain.service.ts";
import {
  assertRecipientsNotSuppressed,
  assertSenderAllowed,
} from "./send-policy.service.ts";
import { checkScheduledAt } from "./email-schedule.service.ts";
import { assertWorkspaceMaySend } from "./workspace-suspension.service.ts";
import { validateCustomHeaders } from "./custom-headers.ts";
import { checkFromName, describeFromNameProblem } from "./from-name.ts";
import { checkTags, describeTagProblem } from "./tags.ts";
import { oneClickBlocker } from "./list-unsubscribe.ts";
import { decideTracking } from "./tracking-decision.ts";
import {
  InvalidCustomHeaderError,
  SubjectRequiredError,
  TemplateNotFoundError,
  BodyRequiredError,
  InvalidFromAddressError,
  InvalidFromNameError,
  InvalidTagError,
  MarketingRequiresOneClickError,
  EmailSendRejectedError,
  InvalidAttachmentError,
  AttachmentTypeNotAllowedError,
  TooManyRecipientsError,
} from "../errors.ts";
import {
  joinToList,
  MAX_TO_RECIPIENTS,
  MAX_TOTAL_RECIPIENTS,
  normalizeToList,
  recipientCapProblem,
} from "./recipient-limits.ts";
import { prepareAttachments, type PreparedAttachment } from "./attachments.ts";
import { attachmentBytesOfKey } from "./workspace-send-limit.service.ts";
import { config } from "../../../config.ts";
import { generateId } from "../../../utils/id.ts";
import { logger } from "../../../utils/logger.ts";
import { redactEmail } from "../../../utils/redact.ts";
import { isEmailAddress } from "../../../utils/recipients.ts";
import type { SendEmailInput, EmailSource, SendWarning } from "../types/email.types.ts";

/** A send that passed every check, ready to insert. */
export interface PreparedEmail {
  /** The `emails` row to insert. */
  values: typeof emails.$inferInsert & { id: string };
  /** The sender-domain warnings (#245). */
  warnings: SendWarning[];
  /** The sender domain, for the warnings log line. */
  senderDomain: string | undefined;
  /** The attachments that passed every rule (#181), in order; empty when none. */
  attachments: PreparedAttachment[];
}

/**
 * Every check `createEmail` runs before it inserts (custom headers,
 * display name, tags, marketing one-click, attachments, suppression, API
 * key, suspended workspace and allowed senders, template, subject, body, sender domain), and
 * the open and click tracking decision (#187), returning the row and the
 * attachments to insert. The text alternative
 * and the HTML document wrapper (#250) are not made here: the mailer adds
 * them per send, so the row keeps what the caller sent. Throws the same
 * errors `createEmail` documents. Reads through the shared pool and
 * writes nothing.
 */
export async function prepareEmail(
  input: SendEmailInput,
  apiKeyId: string,
  source: EmailSource,
): Promise<PreparedEmail> {
  const id = generateId("msg");

  /**
   * The sender address first: every check below, the sender domain above
   * all, reads the domain after its one `@`. The REST DTO validates `from`,
   * but SMTP submission and internal callers pass an address parsed from a
   * header, which could hold a second `@` or a quoted local part; the
   * domain then checked would not be the domain the mail is sent from.
   */
  if (!isEmailAddress(input.from)) {
    logger.warn("Send blocked: invalid From address", { id, apiKeyId, source });
    throw new InvalidFromAddressError();
  }
  /** Exactly one `@` (checked above), so this is the address's domain. */
  /** The time to send at (#539); null for a normal send. */
  const scheduledAt =
    input.scheduledAt === undefined
      ? null
      : checkScheduledAt(input.scheduledAt, { id, apiKeyId });
  const senderDomain = input.from.slice(input.from.indexOf("@") + 1);
  /** The `to` list (#178), normalized once: everything below reads it. */
  const toList = normalizeToList(input.to);
  const toAddress = joinToList(toList);

  /** The first recipient and the counts only: never the whole list (#178). */
  logger.info("Creating email", {
    id,
    from: redactEmail(input.from),
    to: redactEmail(toList[0]),
    toCount: toList.length,
    apiKeyId,
    attachmentCount: input.attachments?.length ?? 0,
  });

  /**
   * Recipient caps (#178), the first input rule: at most 50 addresses in
   * `to` and 100 unique recipients with `cc` and `bcc`. Every ingress
   * shares them; SMTP submission also caps `RCPT TO` at 50.
   */
  const capProblem = recipientCapProblem(toList, input.cc, input.bcc);
  if (capProblem !== null) {
    logger.warn("Send blocked: too many recipients", {
      id,
      apiKeyId,
      source,
      cap: capProblem,
      toCount: toList.length,
    });
    throw capProblem === "to"
      ? new TooManyRecipientsError("to", MAX_TO_RECIPIENTS)
      : new TooManyRecipientsError("recipients", MAX_TOTAL_RECIPIENTS);
  }

  /**
   * Custom headers (#177), checked first: it is pure input validation,
   * so a refused header costs no database work. Shared by every ingress
   * (REST, dashboard, SMTP submission) because they all call this
   * function. The log line names the header and the rule, never the value.
   */
  let headers: Record<string, string> | null = null;
  if (input.headers && Object.keys(input.headers).length > 0) {
    try {
      headers = validateCustomHeaders(input.headers);
    } catch (error) {
      if (error instanceof InvalidCustomHeaderError) {
        logger.warn("Send blocked: invalid custom header", {
          id,
          apiKeyId,
          source,
          header: error.header,
          problem: error.problem,
        });
      }
      throw error;
    }
  }

  /**
   * Display name (#250), checked with the other pure input rules. The log
   * line names the rule, never the value.
   */
  let fromName: string | null = null;
  if (input.fromName !== undefined) {
    const checked = checkFromName(input.fromName);
    if (!checked.ok) {
      logger.warn("Send blocked: invalid fromName", {
        id,
        apiKeyId,
        source,
        field: "fromName",
        problem: checked.problem,
      });
      throw new InvalidFromNameError(
        checked.problem,
        describeFromNameProblem(checked.problem),
      );
    }
    fromName = checked.name;
  }

  /**
   * Tags (#189), pure input rules too. They apply to template sends as
   * well: a template renders the content, the tags label the send. The
   * log line names the key and the rule, never the value.
   */
  let tags: Record<string, string> | null = null;
  if (input.tags && Object.keys(input.tags).length > 0) {
    const checked = checkTags(Object.entries(input.tags));
    if (!checked.ok) {
      logger.warn("Send blocked: invalid tag", {
        id,
        apiKeyId,
        source,
        field: "tags",
        tag: checked.key,
        problem: checked.problem,
      });
      throw new InvalidTagError(
        checked.problem,
        checked.key === null ? "/tags" : `/tags/${checked.key}`,
        describeTagProblem(checked, "tags"),
      );
    }
    tags = checked.tags;
  }

  /**
   * Marketing mail must carry the per-recipient one-click link (#250,
   * #249): one recipient and an https `APP_BASE_URL`. Refused before any
   * database work, so nothing is queued without it. The same conditions
   * gate open and click tracking (#187), decided below.
   */
  const blocker = oneClickBlocker({
    toAddress,
    cc: input.cc ?? null,
    bcc: input.bcc ?? null,
  });
  if (input.category === "marketing") {
    if (blocker !== null) {
      logger.warn("Send blocked: marketing email cannot carry one-click unsubscribe", {
        id,
        apiKeyId,
        source,
        reason: blocker,
      });
      throw new MarketingRequiresOneClickError(blocker);
    }
  }

  /**
   * Attachments (#181), the last input rules (the workspace's size limit,
   * #559, is the one thing read from the database): count, total size, filename, `contentId`, strict base64, and blocked
   * executable types by extension and by sniffed content. They apply to
   * template sends too. The log line holds the rule and the index, never
   * a filename (it may carry personal data) or any content.
   */
  let attachments: PreparedAttachment[] = [];
  if (input.attachments && input.attachments.length > 0) {
    try {
      attachments = await prepareAttachments(
        input.attachments,
        await attachmentBytesOfKey(apiKeyId),
      );
    } catch (error) {
      if (error instanceof EmailSendRejectedError) {
        logger.warn("Send blocked: attachment refused", {
          id,
          apiKeyId,
          source,
          code: error.code,
          count: input.attachments.length,
          ...(error instanceof InvalidAttachmentError
            ? { path: error.path, problem: error.problem }
            : {}),
          ...(error instanceof AttachmentTypeNotAllowedError
            ? { index: error.index, reason: error.reason }
            : {}),
        });
      }
      throw error;
    }
  }

  /**
   * Suppression gate (#25), before any other work: no template lookup, no
   * domain check, no INSERT into `emails`.
   */
  await assertRecipientsNotSuppressed(
    { to: toAddress, cc: input.cc ?? null, bcc: input.bcc ?? null },
    { id, apiKeyId },
  );

  const key = await findApiKeyById(apiKeyId);
  /**
   * The key must still be active. REST auth already rejects revoked keys,
   * but an SMTP submission session authenticates once and then sends many
   * messages, so a key revoked mid-session would otherwise keep sending.
   */
  if (!key || !key.isActive) {
    logger.warn("Send blocked: API key revoked or missing", { id, apiKeyId });
    throw new InactiveApiKeyError();
  }
  /** Nothing new is accepted from a suspended workspace (#558). */
  await assertWorkspaceMaySend(apiKeyId, { id });
  /** Sender-authorization gate (#126). */
  assertSenderAllowed(key.allowedSenders, input.from, { id, apiKeyId });

  let subject = input.subject ?? "";
  let htmlContent = input.html ?? null;
  let textContent = input.text ?? null;

  if (input.templateId) {
    const [tpl] = await db
      .select()
      .from(templates)
      .where(and(eq(templates.id, input.templateId), eq(templates.apiKeyId, apiKeyId)));

    if (!tpl) {
      logger.warn("Send blocked: template not found", { id, apiKeyId });
      throw new TemplateNotFoundError();
    }

    const vars = input.variables ?? {};
    subject = renderTemplate(tpl.subject, vars, MAX_RENDERED_SUBJECT_LENGTH);
    /** HTML body: `{{var}}` escaped, `{{{var}}}` raw (#250). */
    htmlContent = tpl.html
      ? renderTemplate(tpl.html, vars, undefined, { html: true })
      : null;
    /** A template without a text body keeps the caller's inline text (#250). */
    textContent = tpl.textContent
      ? renderTemplate(tpl.textContent, vars)
      : (input.text ?? null);
  }

  if (!subject) {
    logger.warn("Send blocked: subject missing", { id, apiKeyId });
    throw new SubjectRequiredError();
  }

  /** Neither part has content: an empty email is refused (#250). */
  if (!htmlContent?.trim() && !textContent?.trim()) {
    logger.warn("Send blocked: body missing", { id, apiKeyId });
    throw new BodyRequiredError();
  }

  let domainId: string | null = null;
  let warnings: SendWarning[] = [];
  let domainTracking: { opens: boolean; clicks: boolean } | null = null;

  /**
   * Sender-domain gate (#245): registration, the opt-in
   * `REQUIRE_VERIFIED_DOMAIN` check, and the warnings for records that
   * are not verified. See `sender-domain.service.ts`. It also reads the
   * domain's tracking opt-in (#187).
   */
  if (senderDomain) {
    ({
      domainId,
      warnings,
      tracking: domainTracking,
    } = await checkSenderDomain(senderDomain, { id, apiKeyId }));
  }

  /**
   * Open and click tracking (#187), decided once here and stored on the
   * row. A `true` the gates cannot honour adds `tracking_disabled` to the
   * warnings; the email is queued either way.
   */
  const tracking = decideTracking(input.tracking, {
    enabled: config.tracking.enabled,
    source,
    category: input.category ?? null,
    domain: domainTracking,
    oneClickBlocker: blocker,
  });
  if (tracking.refusedBy !== null) {
    warnings = [...warnings, "tracking_disabled"];
    logger.warn("Tracking requested but not enabled for this send", {
      id,
      apiKeyId,
      source,
      domainId,
      reason: tracking.refusedBy,
      opensRequested: input.tracking?.opens === true,
      clicksRequested: input.tracking?.clicks === true,
    });
  }
  logger.debug("Tracking decided", {
    id,
    trackOpens: tracking.opens,
    trackClicks: tracking.clicks,
  });

  return {
    values: {
      id,
      apiKeyId,
      /** An email belongs to its key's workspace (#521). */
      workspaceId: key.workspaceId,
      domainId,
      fromAddress: input.from,
      fromName,
      toAddress,
      cc: input.cc ?? null,
      bcc: input.bcc ?? null,
      replyTo: input.replyTo ?? null,
      headers,
      subject,
      html: htmlContent,
      textContent,
      source,
      category: input.category ?? null,
      tags,
      trackOpens: tracking.opens,
      trackClicks: tracking.clicks,
      scheduledAt,
      /** The queue claims a row once this has passed; unset = now. */
      ...(scheduledAt === null ? {} : { nextAttemptAt: scheduledAt }),
    },
    warnings,
    senderDomain,
    attachments,
  };
}
