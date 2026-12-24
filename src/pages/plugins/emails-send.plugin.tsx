import { t } from "elysia";
import { logger } from "../../utils/logger.ts";
import { loggableError } from "../../utils/db-error.ts";
import { redactEmail } from "../../utils/redact.ts";
import { serializeSendError } from "../../modules/emails/serializations/send-error.serialization.ts";
import { SendEmailPage } from "../routes/send-email.tsx";
import { sendFormAttachmentLimits } from "../lib/attachment-limits.ts";
import { config } from "../../config.ts";
import {
  MAX_ATTACHMENTS,
  type AttachmentInput,
} from "../../modules/emails/services/attachments.ts";
import {
  AttachmentsTooLargeError,
  TooManyAttachmentsError,
} from "../../modules/emails/errors.ts";
import { memberGuard } from "../guards.tsx";
import { sendSuccessFlash } from "../send-warnings.ts";
import { sendErrorFlash } from "../flash-errors.ts";
import * as emailService from "../../modules/emails/services/email.service.ts";
import * as apiKeyService from "../../modules/api-keys/services/api-key.service.ts";
import * as replyThreading from "../../modules/inbound/services/reply-threading.service.ts";
import { recordActorOf } from "../lib/record-ownership.ts";
import type { GuardedDashboard } from "../lib/session-guard.ts";
import { FLASH_QUERY, flashUrl, toFlash } from "../lib/flash.ts";

/**
 * The send form and its POST. The first group of `emailPages`
 * (`emails.plugin.tsx`).
 */
export function emailSendPages(app: GuardedDashboard) {
  return (
    app
      /**
       * GET /dashboard/send
       * Send email page: compose form with flash message support. Includes
       * an explicit "Sending as" api-key picker (#89) so the operator
       * always knows which key is charged with the send and any resulting
       * auto-suppressions.
       */
      .get(
        "/send",
        async ({ query, auth }) => {
          /** A member picks only from the keys it created (#219); admins and the owner from every key. */
          const keys = await apiKeyService.listApiKeys(recordActorOf(auth));
          /** Only active keys are eligible: disabled keys are filtered out
           *  so the dropdown reflects what's actually usable. */
          const activeKeys = keys.filter((k) => k.isActive);
          const defaultApiKeyId = activeKeys[0]?.id;

          const flash = toFlash(query.flash, query.flashN);

          return (
            <SendEmailPage
              flash={flash}
              apiKeys={activeKeys}
              defaultApiKeyId={defaultApiKeyId}
              attachmentLimits={await sendFormAttachmentLimits(auth.workspaceId)}
            />
          );
        },
        {
          beforeHandle: memberGuard,
          query: t.Object({
            ...FLASH_QUERY,
          }),
        },
      )

      /**
       * POST /dashboard/send
       * Sends an email via form submission. The operator picks the api key
       * explicitly via the form (#89). We re-validate that the key is
       * still active before sending so a stale form fails loud instead of
       * silently falling back to a different key. A member may send only with
       * a key it created (#219): any other key id, an admin's or the owner's
       * included, is "not available" like a missing key, and nothing is sent.
       */
      .post(
        "/send",
        async ({ body, set, auth }) => {
          const keys = await apiKeyService.listApiKeys(recordActorOf(auth));
          /** Match exactly what the form submitted: no implicit fallback. */
          const chosenKey = keys.find((k) => k.id === body.apiKeyId);

          if (!chosenKey || !chosenKey.isActive) {
            logger.warn("Dashboard send refused: API key not available to the user", {
              apiKeyId: body.apiKeyId,
              userId: auth.user.id,
              role: auth.user.role,
            });
            set.status = 302;
            set.headers["location"] = flashUrl("/dashboard/send", "send_key_unavailable");
            return "";
          }

          /**
           * A picked time whose instant is missing (#539): the page's script
           * did not run. Refused, or the email would go out at once.
           */
          if (body.scheduledLocal && !body.scheduledAt) {
            logger.warn("Dashboard send refused: scheduled time without its instant", {
              apiKeyId: chosenKey.id,
              userId: auth.user.id,
            });
            set.status = 302;
            set.headers["location"] = flashUrl(
              "/dashboard/send",
              "schedule_needs_script",
            );
            return "";
          }

          try {
            /**
             * A reply to an inbound email (#192): the form names the email
             * by id and the threading headers are computed here from its
             * validated, stored ids, then go through the custom-header
             * rules like any other (#177).
             */
            const attachments = await formAttachments(body.attachments);
            const headers = body.inboundId
              ? await replyThreading.replyHeadersForInbound(
                  body.inboundId,
                  auth.workspaceId,
                )
              : undefined;
            const { warnings } = await emailService.createEmail(
              {
                from: body.from,
                to: body.to,
                cc: body.cc || undefined,
                bcc: body.bcc || undefined,
                replyTo: body.replyTo || undefined,
                subject: body.subject,
                html: body.html || undefined,
                text: body.text || undefined,
                ...(headers ? { headers } : {}),
                ...(attachments.length > 0 ? { attachments } : {}),
                ...(body.scheduledAt ? { scheduledAt: body.scheduledAt } : {}),
                /**
                 * Never tracked (#187): a message written by hand (often a
                 * reply) and the form has no opt-out, so it always opts out.
                 */
                tracking: { opens: false, clicks: false },
              },
              chosenKey.id,
            );

            logger.info("Email sent via dashboard", {
              to: redactEmail(body.to),
              apiKeyId: chosenKey.id,
              attachmentCount: attachments.length,
              scheduledAt: body.scheduledAt || undefined,
            });
            set.status = 302;
            /** Unverified sender-domain records are named in the flash (#245). */
            set.headers["location"] = flashUrl(
              "/dashboard/send",
              sendSuccessFlash(warnings, Boolean(body.scheduledAt)),
            );
          } catch (error) {
            /**
             * A refusal the API would answer with a code (#245: the input, the
             * suppression list, the allowed senders, a revoked key) is
             * expected: logged at `warn` with that code only, since some of
             * those errors carry the sender or the recipient (#448). Anything
             * else is unexpected, and a database error's message embeds the
             * query parameters (recipients, subject), so it goes through
             * `loggableError`.
             */
            const refusal = serializeSendError(error);
            if (refusal) {
              logger.warn("Dashboard send refused", {
                apiKeyId: chosenKey.id,
                userId: auth.user.id,
                code: refusal.body.code,
              });
            } else {
              logger.error("Failed to send email via dashboard", {
                apiKeyId: chosenKey.id,
                userId: auth.user.id,
                error: loggableError(error),
              });
            }
            set.status = 302;
            set.headers["location"] = flashUrl("/dashboard/send", sendErrorFlash(error));
          }
          return "";
        },
        {
          beforeHandle: memberGuard,
          body: t.Object({
            apiKeyId: t.String(),
            from: t.String({ format: "email" }),
            to: t.String({ format: "email" }),
            /**
             * Same header-injection guard as the REST `sendEmailDto` (#133):
             * length cap + CR/LF rejected. The dashboard path previously took
             * cc/bcc/subject unrestricted (#202).
             */
            cc: t.Optional(
              t.String({ maxLength: 1000, pattern: "^[^\\u000d\\u000a]*$" }),
            ),
            bcc: t.Optional(
              t.String({ maxLength: 1000, pattern: "^[^\\u000d\\u000a]*$" }),
            ),
            /** Same guard as the API DTO: length cap + CR/LF rejected (#169). */
            replyTo: t.Optional(
              t.String({ maxLength: 1000, pattern: "^[^\\u000d\\u000a]*$" }),
            ),
            subject: t.String({ maxLength: 500, pattern: "^[^\\u000d\\u000a]*$" }),
            html: t.Optional(t.String()),
            text: t.Optional(t.String()),
            /** The inbound email a reply answers (#192): an id, never header text. */
            inboundId: t.Optional(t.String({ maxLength: 36 })),
            /**
             * Send later (#539): the instant `dashboard.js` computed from the
             * picked local time, and that time as typed (see `ScheduleField`).
             */
            scheduledAt: t.Optional(t.String({ maxLength: 40 })),
            scheduledLocal: t.Optional(t.String({ maxLength: 40 })),
            /**
             * Files to attach (#488). Count, size, type and filename are
             * checked by `createEmail`, as for a REST send.
             */
            attachments: t.Optional(t.Files()),
          }),
          /**
           * Multipart bodies are read here, not by Elysia's default parser,
           * which JSON-parses any field that looks like JSON (`{...}`,
           * `[...]`): a subject or text body such as `[1]` would then
           * fail `t.String()`.
           */
          parse: async ({ request, contentType }) => {
            if (!contentType.startsWith("multipart/form-data")) return;
            const form = await request.formData();
            const fields: Record<string, string> = {};
            const attachments: File[] = [];
            for (const [key, value] of form.entries()) {
              if (typeof value === "string") fields[key] = value;
              else if (key === "attachments") attachments.push(value);
            }
            return attachments.length > 0 ? { ...fields, attachments } : fields;
          },
        },
      )
  );
}

/**
 * The files of the Send form as attachments (#488). A browser posts one
 * empty, unnamed part when no file is chosen: it is dropped, not sent as an
 * empty attachment. One file may arrive as a single `File`, not a list. A
 * nameless part with content is kept with an empty filename, which the
 * attachment rules refuse with their own flash. The count and total size
 * are checked before any file is read into memory; `createEmail` checks
 * them again with the other attachment rules.
 */
async function formAttachments(
  files: File | File[] | undefined,
): Promise<AttachmentInput[]> {
  const list = files === undefined ? [] : Array.isArray(files) ? files : [files];
  /** Bun parses `filename=""` as a File whose name is undefined, despite its type. */
  const named = list.map((file) => ({
    file,
    filename: typeof file.name === "string" ? file.name : "",
  }));
  const chosen = named.filter(({ file, filename }) => filename !== "" || file.size > 0);
  if (chosen.length > MAX_ATTACHMENTS) throw new TooManyAttachmentsError(MAX_ATTACHMENTS);
  const totalBytes = chosen.reduce((sum, { file }) => sum + file.size, 0);
  if (totalBytes > config.attachments.maxTotalBytes) {
    throw new AttachmentsTooLargeError(config.attachments.maxTotalBytes);
  }
  return Promise.all(
    chosen.map(async ({ file, filename }) => ({
      filename,
      content: new Uint8Array(await file.arrayBuffer()),
    })),
  );
}
