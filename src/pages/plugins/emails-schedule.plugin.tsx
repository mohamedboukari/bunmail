import { t } from "elysia";
import { logger } from "../../utils/logger.ts";
import { memberGuard } from "../guards.tsx";
import { scheduleTimeErrorFlash } from "../flash-errors.ts";
import {
  InvalidScheduledAtError,
  WorkspaceSuspendedError,
} from "../../modules/emails/errors.ts";
import * as emailService from "../../modules/emails/services/email.service.ts";
import * as apiKeyService from "../../modules/api-keys/services/api-key.service.ts";
import type { DashboardAuth } from "../../modules/users/types/user.types.ts";
import type { Email } from "../../modules/emails/types/email.types.ts";
import { recordActorOf } from "../lib/record-ownership.ts";
import { SCHEDULED_TAB } from "../lib/email-status-filter.ts";
import { flashUrl, type Flash } from "../lib/flash.ts";
import type { emailTrashPages } from "./emails-trash.plugin.tsx";

/** Where the list actions return to. */
const SCHEDULED_LIST = `/dashboard/emails?status=${SCHEDULED_TAB}`;

/**
 * Whether the viewer may change emails of this API key (#539): the keys it
 * may send with, as on the Send page. A member has its own keys, admins
 * and owners every key of the workspace.
 */
export async function mayChangeEmailsOf(
  auth: DashboardAuth,
  apiKeyId: string,
): Promise<boolean> {
  const keys = await apiKeyService.listApiKeys(recordActorOf(auth));
  return keys.some((key) => key.id === apiKeyId);
}

/** A change of one scheduled email, as `email-schedule.service.ts` answers it. */
type Change = (
  id: string,
  apiKeyId: string,
) => ReturnType<typeof emailService.cancelScheduledEmail>;

/** Makes the change for an email the viewer may change, and returns the banner. */
async function changeScheduled(
  id: string,
  auth: DashboardAuth,
  change: Change,
  done: Flash,
): Promise<{ flash: Flash; email: Email | undefined }> {
  const email = await emailService.getWorkspaceEmail(id, auth.workspaceId);
  if (!email) return { flash: "email_not_found", email: undefined };
  if (!(await mayChangeEmailsOf(auth, email.apiKeyId))) {
    logger.warn("Scheduled email change refused: another account's API key", {
      emailId: id,
      apiKeyId: email.apiKeyId,
      userId: auth.user.id,
      role: auth.user.role,
    });
    return { flash: "scheduled_not_yours", email };
  }
  const result = await change(id, email.apiKeyId).catch((error: unknown) => {
    /** The service has logged it (#558). */
    if (error instanceof WorkspaceSuspendedError) return null;
    throw error;
  });
  if (result === null) return { flash: "send_workspace_suspended", email };
  if (result.ok) {
    logger.info("Scheduled email changed via dashboard", {
      emailId: id,
      userId: auth.user.id,
      change: typeof done === "string" ? done : done.code,
    });
    return { flash: done, email };
  }
  return {
    flash: result.reason === "not_found" ? "email_not_found" : "scheduled_not_waiting",
    email,
  };
}

/**
 * Scheduled emails (#539): another time, send now, cancel. Everyday
 * sending, so members may do it, for emails sent with their own API keys
 * (see {@link mayChangeEmailsOf}). Takes the instance the trash routes were
 * registered on, so the route types chain exactly as in one `emailPages`
 * chain.
 */
export function emailSchedulePages(app: ReturnType<typeof emailTrashPages>) {
  return (
    app
      /** POST /dashboard/emails/:id/schedule: another time, from the email's page. */
      .post(
        "/emails/:id/schedule",
        async ({ params, body, set, auth }) => {
          set.status = 302;
          const page = `/dashboard/emails/${encodeURIComponent(params.id)}`;
          if (!body.scheduledAt) {
            set.headers["location"] = flashUrl(page, "schedule_needs_script");
            return "";
          }
          const { scheduledAt } = body;
          try {
            const { flash, email } = await changeScheduled(
              params.id,
              auth,
              (id, apiKeyId) => emailService.rescheduleEmail(id, apiKeyId, scheduledAt),
              "scheduled_moved",
            );
            set.headers["location"] = flashUrl(email ? page : SCHEDULED_LIST, flash);
          } catch (error) {
            if (!(error instanceof InvalidScheduledAtError)) throw error;
            set.headers["location"] = flashUrl(page, scheduleTimeErrorFlash(error));
          }
          return "";
        },
        {
          beforeHandle: memberGuard,
          params: t.Object({ id: t.String() }),
          body: t.Object({
            /** Written by `dashboard.js`; empty without it (`ScheduleField`). */
            scheduledAt: t.Optional(t.String({ maxLength: 40 })),
          }),
        },
      )

      /** POST /dashboard/emails/:id/send-now */
      .post(
        "/emails/:id/send-now",
        async ({ params, set, auth }) => {
          const { flash } = await changeScheduled(
            params.id,
            auth,
            emailService.sendScheduledNow,
            "scheduled_sent_now",
          );
          set.status = 302;
          set.headers["location"] = flashUrl(SCHEDULED_LIST, flash);
          return "";
        },
        { beforeHandle: memberGuard, params: t.Object({ id: t.String() }) },
      )

      /** POST /dashboard/emails/:id/cancel */
      .post(
        "/emails/:id/cancel",
        async ({ params, set, auth }) => {
          const { flash } = await changeScheduled(
            params.id,
            auth,
            emailService.cancelScheduledEmail,
            "scheduled_cancelled",
          );
          set.status = 302;
          set.headers["location"] = flashUrl(SCHEDULED_LIST, flash);
          return "";
        },
        { beforeHandle: memberGuard, params: t.Object({ id: t.String() }) },
      )
  );
}
