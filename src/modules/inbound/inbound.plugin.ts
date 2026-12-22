import { Elysia, t } from "elysia";
import {
  serializeInboundAttachment,
  serializeInboundEmail,
} from "./serializations/inbound.serialization.ts";
import * as inboundService from "./services/inbound.service.ts";
import { InboundListQueryError } from "./errors.ts";
import {
  getInboundAttachment,
  listInboundAttachments,
  parseAttachmentPosition,
} from "./services/inbound-attachments.service.ts";
import { rawMessageBytesOf } from "./services/raw-message.ts";
import { attachmentDownloadHeaders } from "../emails/services/attachments.ts";
import { authMiddleware, adminMiddleware } from "../../middleware/auth.ts";
import { rateLimitMiddleware } from "../../middleware/rate-limit.ts";
import { logger } from "../../utils/logger.ts";

/**
 * Inbound emails plugin: API for received emails under /api/v1/inbound.
 *
 * Routes:
 * - GET    /                  → List inbound emails (excludes trashed)
 * - GET    /trash             → List trashed inbound emails
 * - GET    /:id               → Get a single inbound email by ID (excludes trashed)
 * - GET    /:id/attachments   → List its attachments (#486)
 * - GET    /:id/attachments/:position → Download one attachment (#486)
 * - DELETE /:id               → Move inbound email to trash
 * - POST   /bulk-delete       → Bulk-trash inbound emails
 * - POST   /:id/restore       → Restore a trashed inbound email
 * - DELETE /:id/permanent     → Permanently delete a trashed inbound email
 * - POST   /trash/empty       → Permanently delete all trashed inbound emails
 */
export const inboundPlugin = new Elysia({
  prefix: "/api/v1/inbound",
  normalize: true,
})
  .use(authMiddleware)
  /**
   * Inbound mail is unscoped (every domain's received mail) and operator-level,
   * so it's admin-only (#130). Restricted keys get 403 rather than being able to
   * read/delete everyone's inbound. Dashboard reads inbound via the service
   * directly under operator session auth, unaffected by this gate.
   */
  .use(adminMiddleware)
  .use(rateLimitMiddleware)

  /**
   * GET /api/v1/inbound
   * Returns a paginated list of received emails (newest first, no trashed).
   */
  .get(
    "/",
    async ({ query, apiKeyWorkspaceId }) => {
      const limit = query.limit ?? 20;

      /**
       * Catch-up mode (#507): `after` (an inbound id) or `since` (a
       * timestamp), oldest first with a `nextAfter` cursor. One way to page
       * at a time, so neither combines with the other or with `page`.
       */
      if (query.after !== undefined || query.since !== undefined) {
        if (query.after !== undefined && query.since !== undefined) {
          /** Names which parameters clashed, never their values. */
          logger.warn("Inbound list query rejected", { reason: "after_and_since" });
          throw new InboundListQueryError("Use either `after` or `since`, not both.");
        }
        if (query.page !== undefined) {
          logger.warn("Inbound list query rejected", { reason: "page_with_cursor" });
          throw new InboundListQueryError(
            "`page` cannot be combined with `after` or `since`: page forward with `nextAfter`.",
          );
        }
        logger.info("GET /api/v1/inbound (cursor)", {
          limit,
          after: query.after,
          since: query.since,
        });
        const { data, nextAfter } = await inboundService.listInboundAfter({
          limit,
          workspaceId: apiKeyWorkspaceId,
          after: query.after,
          since: query.since === undefined ? undefined : new Date(query.since),
        });
        return {
          success: true,
          data: data.map((email) => serializeInboundEmail(email)),
          pagination: { limit, nextAfter },
        };
      }

      const page = query.page ?? 1;
      logger.info("GET /api/v1/inbound", { page, limit });

      const { data, total } = await inboundService.listInboundEmails({
        page,
        limit,
        workspaceId: apiKeyWorkspaceId,
      });

      return {
        success: true,
        data: data.map((email) => serializeInboundEmail(email)),
        pagination: { page, limit, total },
      };
    },
    {
      query: t.Object({
        page: t.Optional(t.Number({ minimum: 1, maximum: 1_000_000 })),
        limit: t.Optional(t.Number({ minimum: 1, maximum: 100 })),
        /** The last inbound id processed: list what came after it (#507). */
        after: t.Optional(t.String({ pattern: "^inb_[a-z0-9]{1,32}$", maxLength: 36 })),
        /** List what was received after this ISO 8601 instant (#507). */
        since: t.Optional(t.String({ format: "date-time", maxLength: 40 })),
      }),
      detail: {
        tags: ["Inbound"],
        summary: "List inbound emails",
        description:
          "Returns a paginated list of received emails, newest first. For catch-up polling (#507), pass `after` (the last inbound id processed) or `since` (an ISO 8601 timestamp) instead of `page`: results come oldest first, and `pagination.nextAfter` is the cursor for the next page (`null` when there are no more).",
        security: [{ bearerAuth: [] }],
      },
    },
  )

  /**
   * GET /api/v1/inbound/trash
   * Trashed inbound emails: auto-purged after TRASH_RETENTION_DAYS days.
   * Defined before /:id so the segment doesn't match it.
   */
  .get(
    "/trash",
    async ({ query, apiKeyWorkspaceId }) => {
      const page = query.page ?? 1;
      const limit = query.limit ?? 20;

      logger.info("GET /api/v1/inbound/trash", { page, limit });

      const { data, total } = await inboundService.listTrashedInboundEmails({
        workspaceId: apiKeyWorkspaceId,
        page,
        limit,
      });

      return {
        success: true,
        data: data.map((email) => serializeInboundEmail(email)),
        pagination: { page, limit, total },
      };
    },
    {
      query: t.Object({
        page: t.Optional(t.Number({ minimum: 1, maximum: 1_000_000 })),
        limit: t.Optional(t.Number({ minimum: 1, maximum: 100 })),
      }),
      detail: {
        tags: ["Inbound"],
        summary: "List trashed inbound emails",
        description:
          "Trashed inbound emails are permanently purged after TRASH_RETENTION_DAYS days.",
        security: [{ bearerAuth: [] }],
      },
    },
  )

  .get(
    "/:id",
    async ({ params, set, apiKeyWorkspaceId }) => {
      logger.info("GET /api/v1/inbound/:id", { id: params.id });

      const email = await inboundService.getInboundEmailById(
        params.id,
        apiKeyWorkspaceId,
      );

      if (!email) {
        set.status = 404;
        return { success: false, error: "Inbound email not found" };
      }

      const attachments = await listInboundAttachments(email);
      return { success: true, data: serializeInboundEmail(email, attachments) };
    },
    {
      params: t.Object({ id: t.String() }),
      detail: {
        tags: ["Inbound"],
        summary: "Get inbound email by ID",
        description:
          "Returns a single inbound email by its ID, with its attachment metadata.",
        security: [{ bearerAuth: [] }],
      },
    },
  )

  /**
   * GET /api/v1/inbound/:id/attachments (#486)
   * Attachment metadata, parsed from the stored raw message. Trashed
   * emails are excluded, like GET /:id.
   */
  .get(
    "/:id/attachments",
    async ({ params, set, apiKeyWorkspaceId }) => {
      const email = await inboundService.getInboundEmailById(
        params.id,
        apiKeyWorkspaceId,
      );
      if (!email) {
        logger.warn("Inbound attachments: email not found", {
          inboundEmailId: params.id,
        });
        set.status = 404;
        return { success: false, error: "Inbound email not found" };
      }

      const attachments = await listInboundAttachments(email);
      logger.info("Inbound attachments listed", {
        inboundEmailId: email.id,
        count: attachments.length,
      });
      return { success: true, data: attachments.map(serializeInboundAttachment) };
    },
    {
      params: t.Object({ id: t.String() }),
      detail: {
        tags: ["Inbound"],
        summary: "List attachments of an inbound email",
        description:
          "Returns the attachments of a received email: position, filename, content type, size and inline Content-ID.",
        security: [{ bearerAuth: [] }],
      },
    },
  )

  /**
   * GET /api/v1/inbound/:id/attachments/:position (#486)
   * Downloads one attachment. Always served as an `application/octet-stream`
   * attachment with a sandbox CSP: the sender chose the bytes and the type.
   */
  .get(
    "/:id/attachments/:position",
    async ({ params, set, apiKeyWorkspaceId }) => {
      const position = parseAttachmentPosition(params.position);
      const email =
        position === null
          ? undefined
          : await inboundService.getInboundEmailById(params.id, apiKeyWorkspaceId);
      const attachment =
        email === undefined || position === null
          ? undefined
          : await getInboundAttachment(email, position);

      if (!attachment) {
        logger.warn("Inbound attachment download: not found", {
          inboundEmailId: params.id,
          position,
        });
        set.status = 404;
        return { success: false, error: "Attachment not found" };
      }

      /** Size only: the filename may carry personal data. */
      logger.info("Inbound attachment downloaded", {
        inboundEmailId: params.id,
        position,
        sizeBytes: attachment.sizeBytes,
      });
      return new Response(attachment.content, {
        headers: attachmentDownloadHeaders(attachment.filename),
      });
    },
    {
      params: t.Object({ id: t.String(), position: t.String() }),
      detail: {
        tags: ["Inbound"],
        summary: "Download an attachment of an inbound email",
        description:
          "Returns the attachment bytes as application/octet-stream with a forced attachment disposition.",
        security: [{ bearerAuth: [] }],
      },
    },
  )

  /**
   * GET /api/v1/inbound/:id/raw (#513)
   * The received message exactly as it arrived (`raw_message_bytes`, or the
   * legacy text for rows from before #493), for a consumer that keeps its
   * own copy: signatures, headers and MIME parts survive. Served as a
   * `message/rfc822` attachment with the same sandbox headers as an
   * attachment download, so a browser never renders it. Trashed mail is
   * excluded, like GET /:id.
   */
  .get(
    "/:id/raw",
    async ({ params, set, apiKeyWorkspaceId }) => {
      const email = await inboundService.getInboundEmailById(
        params.id,
        apiKeyWorkspaceId,
      );
      const raw = email ? rawMessageBytesOf(email) : null;
      if (!email || raw === null) {
        logger.warn("Inbound raw message: not found", {
          inboundEmailId: params.id,
          /** A row without any raw message is unexpected: tell it apart. */
          rowFound: email !== undefined,
        });
        set.status = 404;
        return { success: false, error: "Inbound email not found" };
      }

      /** Size only: the message is content. */
      logger.info("Inbound raw message downloaded", {
        inboundEmailId: email.id,
        sizeBytes: raw.length,
      });
      return new Response(raw, {
        headers: {
          ...attachmentDownloadHeaders(`${email.id}.eml`),
          "content-type": "message/rfc822",
        },
      });
    },
    {
      params: t.Object({ id: t.String() }),
      detail: {
        tags: ["Inbound"],
        summary: "Download the raw message of an inbound email",
        description:
          "Returns the received message exactly as it arrived (RFC 5322 source, every header and MIME part) as a message/rfc822 attachment. Use it to keep a byte-exact copy; the parsed html and text are in GET /:id.",
        security: [{ bearerAuth: [] }],
      },
    },
  )

  /**
   * DELETE /api/v1/inbound/:id
   * Soft-deletes (moves to trash). Auto-purged after retention window.
   */
  .delete(
    "/:id",
    async ({ params, set, apiKeyWorkspaceId }) => {
      logger.info("DELETE /api/v1/inbound/:id", { id: params.id });

      const email = await inboundService.trashInboundEmail(params.id, apiKeyWorkspaceId);

      if (!email) {
        set.status = 404;
        return { success: false, error: "Inbound email not found" };
      }

      return { success: true, data: serializeInboundEmail(email) };
    },
    {
      params: t.Object({ id: t.String() }),
      detail: {
        tags: ["Inbound"],
        summary: "Move inbound email to trash",
        description: "Soft-deletes; restorable within the retention window.",
        security: [{ bearerAuth: [] }],
      },
    },
  )

  /**
   * POST /api/v1/inbound/bulk-delete
   * Bulk soft-delete by IDs. POST so request bodies aren't stripped.
   */
  .post(
    "/bulk-delete",
    async ({ body, apiKeyWorkspaceId }) => {
      logger.info("POST /api/v1/inbound/bulk-delete", { count: body.ids.length });

      const deleted = await inboundService.trashInboundEmails(
        body.ids,
        apiKeyWorkspaceId,
      );

      return { success: true, deleted };
    },
    {
      body: t.Object({
        ids: t.Array(t.String(), { minItems: 1, maxItems: 100 }),
      }),
      detail: {
        tags: ["Inbound"],
        summary: "Bulk move inbound emails to trash",
        description: "Soft-deletes up to 100 inbound emails in one call.",
        security: [{ bearerAuth: [] }],
      },
    },
  )

  /**
   * POST /api/v1/inbound/:id/restore
   * Restores a trashed inbound email.
   */
  .post(
    "/:id/restore",
    async ({ params, set, apiKeyWorkspaceId }) => {
      logger.info("POST /api/v1/inbound/:id/restore", { id: params.id });

      const email = await inboundService.restoreInboundEmail(
        params.id,
        apiKeyWorkspaceId,
      );

      if (!email) {
        set.status = 404;
        return { success: false, error: "Trashed inbound email not found" };
      }

      return { success: true, data: serializeInboundEmail(email) };
    },
    {
      params: t.Object({ id: t.String() }),
      detail: {
        tags: ["Inbound"],
        summary: "Restore a trashed inbound email",
        description: "Clears the deletion marker.",
        security: [{ bearerAuth: [] }],
      },
    },
  )

  /**
   * DELETE /api/v1/inbound/:id/permanent
   * Hard-deletes a trashed inbound email immediately.
   */
  .delete(
    "/:id/permanent",
    async ({ params, set, apiKeyWorkspaceId }) => {
      logger.info("DELETE /api/v1/inbound/:id/permanent", { id: params.id });

      const email = await inboundService.permanentDeleteInboundEmail(
        params.id,
        apiKeyWorkspaceId,
      );

      if (!email) {
        set.status = 404;
        return { success: false, error: "Trashed inbound email not found" };
      }

      return { success: true, data: serializeInboundEmail(email) };
    },
    {
      params: t.Object({ id: t.String() }),
      detail: {
        tags: ["Inbound"],
        summary: "Permanently delete a trashed inbound email",
        description: "Irreversible.",
        security: [{ bearerAuth: [] }],
      },
    },
  )

  /**
   * POST /api/v1/inbound/trash/empty
   * Permanently deletes every trashed inbound email.
   */
  .post(
    "/trash/empty",
    async ({ apiKeyWorkspaceId }) => {
      logger.info("POST /api/v1/inbound/trash/empty");

      const deleted = await inboundService.emptyInboundTrash(apiKeyWorkspaceId);

      return { success: true, deleted };
    },
    {
      detail: {
        tags: ["Inbound"],
        summary: "Empty the inbound trash",
        description: "Permanently deletes all trashed inbound emails.",
        security: [{ bearerAuth: [] }],
      },
    },
  );
