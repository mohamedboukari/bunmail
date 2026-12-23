import { Elysia, t } from "elysia";
import { rescheduleEmailDto } from "./dtos/send-email.dto.ts";
import { serializeOneEmail } from "./serializations/stored-email.serialization.ts";
import * as emailService from "./services/email.service.ts";
import type { ScheduleResult } from "./services/email-schedule.service.ts";
import { authMiddleware } from "../../middleware/auth.ts";
import { rateLimitMiddleware } from "../../middleware/rate-limit.ts";
import { logger } from "../../utils/logger.ts";

/**
 * The answer to a change of a scheduled email: the updated email, `404`
 * when the key has no such email, or `409` when it is not waiting any more
 * (a worker has claimed it, it was cancelled) or was never scheduled.
 */
async function scheduleResponse(
  result: ScheduleResult,
): Promise<{ status: number; body: object }> {
  if (result.ok) {
    return {
      status: 200,
      body: { success: true, data: await serializeOneEmail(result.email) },
    };
  }
  if (result.reason === "not_found") {
    return { status: 404, body: { success: false, error: "Email not found" } };
  }
  return {
    status: 409,
    body: {
      success: false,
      error:
        "This email is not waiting for a scheduled time: it was never scheduled, or it is already being sent, sent, failed or cancelled.",
      code: "EMAIL_NOT_SCHEDULED",
    },
  };
}

/**
 * Scheduled emails (#539), beside `emails.plugin.ts`: an email is scheduled
 * with `scheduledAt` on `/send` or `/batch`, listed with
 * `GET /api/v1/emails?scheduled=true`, and changed here while it waits.
 *
 * - PATCH /:id/schedule → Change the time
 * - POST  /:id/send-now → Send it as soon as possible
 * - POST  /:id/cancel   → Cancel it for good
 *
 * Bearer token auth and rate limiting as on every emails route, scoped to
 * the calling key's emails.
 */
export const emailsSchedulePlugin = new Elysia({
  prefix: "/api/v1/emails",
  normalize: true,
})
  .use(authMiddleware)
  .use(rateLimitMiddleware)

  .patch(
    "/:id/schedule",
    async ({ params, body, apiKeyId, set }) => {
      logger.info("PATCH /api/v1/emails/:id/schedule", { emailId: params.id, apiKeyId });
      const response = await scheduleResponse(
        await emailService.rescheduleEmail(params.id, apiKeyId, body.scheduledAt),
      );
      set.status = response.status;
      return response.body;
    },
    {
      params: t.Object({ id: t.String() }),
      body: rescheduleEmailDto,
      detail: {
        tags: ["Emails"],
        summary: "Change the time of a scheduled email",
        description:
          "Moves a scheduled email that is still waiting to another time: a date and time with an offset, in the future and at most 30 days ahead (else 422 VALIDATION_ERROR). 409 EMAIL_NOT_SCHEDULED once the queue has started sending it. The content cannot be changed: cancel it and send a new one.",
        security: [{ bearerAuth: [] }],
      },
    },
  )

  .post(
    "/:id/send-now",
    async ({ params, apiKeyId, set }) => {
      logger.info("POST /api/v1/emails/:id/send-now", { emailId: params.id, apiKeyId });
      const response = await scheduleResponse(
        await emailService.sendScheduledNow(params.id, apiKeyId),
      );
      set.status = response.status;
      return response.body;
    },
    {
      params: t.Object({ id: t.String() }),
      detail: {
        tags: ["Emails"],
        summary: "Send a scheduled email now",
        description:
          "Makes a scheduled email that is still waiting due now, so the queue sends it as soon as possible. 409 EMAIL_NOT_SCHEDULED when it is not waiting.",
        security: [{ bearerAuth: [] }],
      },
    },
  )

  .post(
    "/:id/cancel",
    async ({ params, apiKeyId, set }) => {
      logger.info("POST /api/v1/emails/:id/cancel", { emailId: params.id, apiKeyId });
      const response = await scheduleResponse(
        await emailService.cancelScheduledEmail(params.id, apiKeyId),
      );
      set.status = response.status;
      return response.body;
    },
    {
      params: t.Object({ id: t.String() }),
      detail: {
        tags: ["Emails"],
        summary: "Cancel a scheduled email",
        description:
          "Cancels a scheduled email that is still waiting: its status becomes `cancelled`, its attachments are dropped and `email.cancelled` is sent to the key's webhooks. It cannot be undone. 409 EMAIL_NOT_SCHEDULED when it is not waiting.",
        security: [{ bearerAuth: [] }],
      },
    },
  );
