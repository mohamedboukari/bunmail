import { t } from "elysia";
import { logger } from "../../utils/logger.ts";
import { EmailDetailPage } from "../routes/email-detail.tsx";
import { AttachmentGonePage } from "../routes/attachment-gone.tsx";
import { attachmentDownloadHeaders } from "../../modules/emails/services/attachments.ts";
import { memberGuard } from "../guards.tsx";
import * as emailService from "../../modules/emails/services/email.service.ts";
import { listEmailEvents } from "../../modules/emails/services/email-events.service.ts";
import { isWaitingScheduled } from "../../modules/emails/services/schedule-time.ts";
import { FLASH_QUERY, toFlash } from "../lib/flash.ts";
import { mayChangeEmailsOf, type emailSchedulePages } from "./emails-schedule.plugin.tsx";

/**
 * The email detail and its attachment downloads (#181). Takes the
 * instance the schedule routes were registered on, so the route types
 * chain exactly as in one `emailPages` chain.
 */
export function emailDetailPages(app: ReturnType<typeof emailSchedulePages>) {
  return (
    app
      /**
       * GET /dashboard/emails/:id
       * Single email detail view. Falls back to the trashed copy if the email
       * is in trash so users can navigate to it from the trash list.
       */
      .get(
        "/emails/:id",
        async ({ params, query, set, auth }) => {
          const live = await emailService.getWorkspaceEmail(params.id, auth.workspaceId);
          const email =
            live ??
            (await emailService.getWorkspaceTrashedEmail(params.id, auth.workspaceId));

          if (!email) {
            set.status = 404;
            return "Email not found";
          }

          /** Attachment metadata (#181), read without the bytes. */
          const attachments = (await emailService.attachmentsFor([email.id])).get(
            email.id,
          );
          /** Opens and clicks (#187): at most 70 per email (the caps), so one page holds them all. */
          const events = await listEmailEvents(email.id, null, { page: 1, limit: 100 });
          const canChangeSchedule =
            isWaitingScheduled(email) && (await mayChangeEmailsOf(auth, email.apiKeyId));
          return (
            <EmailDetailPage
              email={email}
              isTrashed={live === undefined}
              attachments={attachments ?? []}
              events={events?.data ?? []}
              canChangeSchedule={canChangeSchedule}
              flash={toFlash(query.flash, query.flashN)}
              remoteImages={query.images === "1"}
            />
          );
        },
        {
          beforeHandle: memberGuard,
          params: t.Object({
            id: t.String(),
          }),
          /** `?images=1` loads remote images in the HTML preview (#419); anything else keeps them blocked. */
          query: t.Object({
            images: t.Optional(t.String()),
            ...FLASH_QUERY,
          }),
        },
      )

      /**
       * GET /dashboard/emails/:id/attachments/:position (#181)
       * Downloads one attachment of an email, live or in trash, with the
       * email page's guard. Always a forced download that no browser
       * renders or sniffs: `application/octet-stream`, `Content-Disposition:
       * attachment` with the RFC 5987 encoded name, `nosniff`, a sandbox
       * CSP and `no-store`. Once the email reached a final state the bytes
       * are gone: 410 with a page that says so.
       */
      .get(
        "/emails/:id/attachments/:position",
        async ({ params, set, auth }) => {
          const position = /^\d{1,3}$/.test(params.position)
            ? Number(params.position)
            : null;
          const found =
            position === null
              ? undefined
              : await emailService.findAttachmentForDownload(
                  params.id,
                  position,
                  auth.workspaceId,
                );

          if (!found) {
            set.status = 404;
            return "Attachment not found";
          }
          if (found.content === null) {
            logger.info("Dashboard attachment download: no longer stored", {
              emailId: params.id,
              position,
              userId: auth.user.id,
            });
            set.status = 410;
            return <AttachmentGonePage emailId={params.id} />;
          }

          /** Size only: the filename may carry personal data. */
          logger.info("Dashboard attachment downloaded", {
            emailId: params.id,
            position,
            sizeBytes: found.sizeBytes,
            userId: auth.user.id,
          });
          return new Response(found.content, {
            headers: attachmentDownloadHeaders(found.filename),
          });
        },
        {
          beforeHandle: memberGuard,
          params: t.Object({
            id: t.String(),
            position: t.String(),
          }),
        },
      )
  );
}

/** @public Moved to the emails service (#486) so the inbound API shares it. */
export { attachmentDownloadHeaders };
