import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { config } from "../../../config.ts";
import { db } from "../../../db/index.ts";
import { logger } from "../../../utils/logger.ts";
import { apiKeys } from "../../api-keys/models/api-key.schema.ts";
import { emailsFinished } from "../../metrics/services/metrics.service.ts";
import { enqueueEvent } from "../../webhooks/services/webhook-dispatch.service.ts";
import { InvalidScheduledAtError, ScheduledLimitReachedError } from "../errors.ts";
import { emails } from "../models/email.schema.ts";
import type { Email, Tx } from "../types/email.types.ts";
import { attachmentStorage } from "./attachment-storage.ts";
import { describeScheduleProblem, parseScheduledAt } from "./schedule-time.ts";
import { assertWorkspaceMaySend } from "./workspace-suspension.service.ts";

/**
 * Scheduled emails (#539): a `queued` row whose `next_attempt_at` is the
 * scheduled time, so the queue needs no second mechanism and a restart
 * loses nothing. The email is waiting until a worker claims it, which is
 * the first time `attempts` leaves 0; only a waiting email can be changed.
 */

/**
 * The live emails that wait for their scheduled time (or are due and not
 * claimed yet). Literals, not parameters, so Postgres can always match it
 * to the partial index `idx_emails_scheduled`.
 */
export function waitingScheduled(): SQL {
  return sql`(${emails.scheduledAt} IS NOT NULL AND ${emails.status} = 'queued' AND ${emails.attempts} = 0 AND ${emails.deletedAt} IS NULL)`;
}

/** Checks a `scheduledAt`, or logs which rule it broke and throws. */
export function checkScheduledAt(
  raw: string,
  ids: { id?: string; apiKeyId: string },
): Date {
  const parsed = parseScheduledAt(raw, new Date());
  if (parsed.ok) return parsed.at;
  logger.warn("Schedule refused: invalid scheduledAt", {
    ...ids,
    problem: parsed.problem,
  });
  throw new InvalidScheduledAtError(
    parsed.problem,
    describeScheduleProblem(parsed.problem),
  );
}

/**
 * Refuses one more scheduled email for a key that already holds
 * `SCHEDULED_EMAILS_MAX_PER_API_KEY` waiting ones. Runs in the transaction
 * that inserts the email, holding a lock on the key's row, so parallel
 * sends cannot all pass the count (the lock leaves the foreign-key checks
 * of ordinary sends unblocked).
 */
export async function assertScheduleCapacity(tx: Tx, apiKeyId: string): Promise<void> {
  const limit = config.scheduledEmails.maxPerApiKey;
  await tx
    .select({ id: apiKeys.id })
    .from(apiKeys)
    .where(eq(apiKeys.id, apiKeyId))
    .for("no key update");
  const [counted] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(emails)
    .where(and(eq(emails.apiKeyId, apiKeyId), waitingScheduled()));
  const waiting = counted?.count ?? 0;
  if (waiting < limit) return;
  logger.warn("Send blocked: API key at its scheduled emails limit", {
    apiKeyId,
    waiting,
    limit,
  });
  throw new ScheduledLimitReachedError(limit);
}

/* ─── Changing a waiting email ─── */

/** Why a scheduled email could not be changed. */
export type ScheduleRefusal = "not_found" | "not_scheduled";

/** The result of a change: the updated email, or why it was refused. */
export type ScheduleResult =
  { ok: true; email: Email } | { ok: false; reason: ScheduleRefusal };

/**
 * Tells an email that does not exist for this key (or is in the trash)
 * from one that is not waiting: sent, being sent, cancelled or never
 * scheduled.
 */
async function refusalFor(id: string, apiKeyId: string): Promise<ScheduleResult> {
  const [email] = await db
    .select({ status: emails.status })
    .from(emails)
    .where(
      and(eq(emails.id, id), eq(emails.apiKeyId, apiKeyId), isNull(emails.deletedAt)),
    );
  const reason = email ? "not_scheduled" : "not_found";
  logger.warn("Scheduled email not changed", {
    emailId: id,
    apiKeyId,
    reason,
    status: email?.status,
  });
  return { ok: false, reason };
}

/** One waiting email of this key. */
function waitingById(id: string, apiKeyId: string): SQL | undefined {
  return and(eq(emails.id, id), eq(emails.apiKeyId, apiKeyId), waitingScheduled());
}

/**
 * Moves a waiting email to another time. A single conditional update: if
 * a worker claims the row first, its `attempts` is no longer 0 and nothing
 * is updated; if this comes first, the claim sees the new time and leaves
 * the row alone. Refused while the workspace is suspended (#558), like a
 * new send; cancelling is not.
 */
export async function rescheduleEmail(
  id: string,
  apiKeyId: string,
  scheduledAt: string,
): Promise<ScheduleResult> {
  const at = checkScheduledAt(scheduledAt, { id, apiKeyId });
  await assertWorkspaceMaySend(apiKeyId, { id });
  const [email] = await db
    .update(emails)
    .set({ scheduledAt: at, nextAttemptAt: at, updatedAt: new Date() })
    .where(waitingById(id, apiKeyId))
    .returning();
  if (!email) return refusalFor(id, apiKeyId);
  logger.info("Email rescheduled", { emailId: id, apiKeyId, scheduledAt: at });
  return { ok: true, email };
}

/**
 * Makes a waiting email due now. It stays a scheduled email (its time is
 * now), so it goes through the checks of one. Refused while the workspace
 * is suspended (#558).
 */
export async function sendScheduledNow(
  id: string,
  apiKeyId: string,
): Promise<ScheduleResult> {
  await assertWorkspaceMaySend(apiKeyId, { id });
  const [email] = await db
    .update(emails)
    .set({ scheduledAt: sql`NOW()`, nextAttemptAt: sql`NOW()`, updatedAt: new Date() })
    .where(waitingById(id, apiKeyId))
    .returning();
  if (!email) return refusalFor(id, apiKeyId);
  logger.info("Scheduled email released to the queue", { emailId: id, apiKeyId });
  return { ok: true, email };
}

/** Cancels a waiting email for good (see {@link cancelWaiting}). */
export async function cancelScheduledEmail(
  id: string,
  apiKeyId: string,
): Promise<ScheduleResult> {
  const { cancelled, email } = await db.transaction(async (tx) => {
    const rows = await cancelWaiting(tx, waitingById(id, apiKeyId));
    if (rows.length === 0) return { cancelled: rows, email: undefined };
    const [row] = await tx.select().from(emails).where(eq(emails.id, id));
    return { cancelled: rows, email: row };
  });
  noteCancelled(cancelled, "cancelled");
  if (!email) return refusalFor(id, apiKeyId);
  return { ok: true, email };
}

/** What the event and the log of a cancelled email need: never its body. */
const CANCELLED_COLUMNS = {
  id: emails.id,
  apiKeyId: emails.apiKeyId,
  fromAddress: emails.fromAddress,
  toAddress: emails.toAddress,
  subject: emails.subject,
  tags: emails.tags,
  source: emails.source,
  scheduledAt: emails.scheduledAt,
};

/** A cancelled email, without its content. */
type CancelledEmail = Pick<Email, keyof typeof CANCELLED_COLUMNS>;

/**
 * Cancels the waiting emails that match `where`: the final status
 * `cancelled`, the attachment bytes dropped as for every final status
 * (#181), and one `email.cancelled` event each, all in `tx`. Rows a worker
 * has claimed are left alone. The caller reports them with
 * {@link noteCancelled} once the transaction has committed.
 */
export async function cancelWaiting(
  tx: Tx,
  where: SQL | undefined,
): Promise<CancelledEmail[]> {
  const cancelled = await tx
    .update(emails)
    .set({ status: "cancelled", updatedAt: new Date() })
    .where(and(where, waitingScheduled()))
    .returning(CANCELLED_COLUMNS);
  if (cancelled.length === 0) return cancelled;
  await attachmentStorage.dropAttachmentBytes(
    tx,
    cancelled.map((email) => email.id),
  );
  for (const email of cancelled) {
    await enqueueEvent(
      tx,
      "email.cancelled",
      {
        emailId: email.id,
        from: email.fromAddress,
        to: email.toAddress,
        subject: email.subject,
        tags: email.tags,
        scheduledAt: email.scheduledAt?.toISOString() ?? null,
      },
      { apiKeyId: email.apiKeyId },
    );
  }
  return cancelled;
}

/** Logs and counts emails cancelled by a committed transaction. */
export function noteCancelled(
  cancelled: readonly CancelledEmail[],
  cause: "cancelled" | "trashed",
): void {
  for (const email of cancelled) {
    logger.info("Scheduled email cancelled", {
      emailId: email.id,
      apiKeyId: email.apiKeyId,
      cause,
    });
    emailsFinished.inc({
      status: "cancelled",
      source: email.source === "smtp" ? "smtp" : "api",
    });
  }
}
