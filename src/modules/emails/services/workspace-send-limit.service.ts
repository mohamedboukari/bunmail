import { and, eq, gte, sql, type SQL } from "drizzle-orm";
import { config } from "../../../config.ts";
import { BYTES_PER_MB } from "../../../config/smtp.ts";
import { db } from "../../../db/index.ts";
import { logger } from "../../../utils/logger.ts";
import { parseRecipients } from "../../../utils/recipients.ts";
import { apiKeys } from "../../api-keys/models/api-key.schema.ts";
import { workspaceUsage } from "../../workspaces/models/workspace-usage.schema.ts";
import { workspaces } from "../../workspaces/models/workspace.schema.ts";
import { SendLimitReachedError } from "../errors.ts";
import type { Tx } from "../types/email.types.ts";
import { secondsUntilRestart } from "./send-period.ts";

/**
 * The limits of a workspace on sending (#559): recipients per UTC day and
 * per UTC month, and the size of an email's attachments.
 */

/** Today in UTC, on the database clock. */
const TODAY = sql`(NOW() AT TIME ZONE 'UTC')::date`;

/** Recipients in `workspace_usage` rows, as a number (`sum` is a bigint). */
function recipientsSum(filter?: SQL): SQL<number> {
  const where = filter === undefined ? sql`` : sql` filter (where ${filter})`;
  return sql`coalesce(sum(${workspaceUsage.recipients})${where}, 0)::float8`.mapWith(
    Number,
  );
}

/** The shard whose row every send of a limited workspace locks. */
const LIMITED_SHARD = 0;

/** How many shards the sends of a workspace without a send limit spread over. */
const FREE_SHARDS = 16;

/** The email being accepted. */
interface CountedEmail {
  id: string;
  workspaceId: string;
  apiKeyId: string;
  toAddress: string;
  cc?: string | null;
  bcc?: string | null;
}

/**
 * Counts an email's recipients for its workspace, and refuses it when that
 * goes over the daily or the monthly limit. Runs once per email, as the
 * last statement of the transaction that inserts it: a replay under an
 * `Idempotency-Key`, a delivery retry and mail BunMail sends itself never
 * get here.
 *
 * Without a send limit the count goes to a random shard, so sends do not
 * wait for each other. With one, it goes to a single row, whose lock makes
 * parallel sends count one after the other: the limit is never exceeded.
 * Being last, the lock is held for the commit only. The sum is a statement
 * of its own: under `READ COMMITTED` it then sees what the send it waited
 * for committed. A refusal throws, which rolls back the count with the
 * email.
 *
 * @throws SendLimitReachedError
 */
export async function countSend(tx: Tx, email: CountedEmail): Promise<void> {
  const { id, workspaceId, apiKeyId } = email;
  const recipients = Math.max(
    1,
    parseRecipients(email.toAddress, email.cc, email.bcc).length,
  );
  const [limits] = await tx
    .select({
      day: workspaces.limitDailyRecipients,
      month: workspaces.limitMonthlyRecipients,
    })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  const limited = limits !== undefined && (limits.day !== null || limits.month !== null);
  const shard = limited ? LIMITED_SHARD : 1 + Math.floor(Math.random() * FREE_SHARDS);
  await tx
    .insert(workspaceUsage)
    .values({ workspaceId, day: TODAY, shard, recipients })
    .onConflictDoUpdate({
      target: [workspaceUsage.workspaceId, workspaceUsage.day, workspaceUsage.shard],
      set: { recipients: sql`${workspaceUsage.recipients} + excluded.recipients` },
    });

  if (!limited) return;

  const [usage] = await tx
    .select({
      today: recipientsSum(eq(workspaceUsage.day, TODAY)),
      month: recipientsSum(),
    })
    .from(workspaceUsage)
    .where(
      and(
        eq(workspaceUsage.workspaceId, workspaceId),
        gte(workspaceUsage.day, sql`date_trunc('month', ${TODAY})::date`),
      ),
    );
  /** Unreachable: an aggregate without groups always answers one row. */
  if (!usage) throw new Error("Workspace usage sum returned no row");

  /** The month first: when both are reached, it is the one that restarts later. */
  for (const { period, limit, used } of [
    { period: "month", limit: limits.month, used: usage.month },
    { period: "day", limit: limits.day, used: usage.today },
  ] as const) {
    if (limit === null || used <= limit) continue;
    const remaining = Math.max(0, limit - (used - recipients));
    logger.warn("Send blocked: workspace send limit reached", {
      id,
      apiKeyId,
      workspaceId,
      period,
      limit,
      remaining,
      recipients,
    });
    throw new SendLimitReachedError({
      period,
      limit,
      remaining,
      recipients,
      retryAfterSec: secondsUntilRestart(period, new Date()),
    });
  }
}

/** The smaller of the instance's attachment budget and the workspace's, in bytes. */
function attachmentBytes(limitMb: number | null | undefined): number {
  const instance = config.attachments.maxTotalBytes;
  return limitMb == null ? instance : Math.min(instance, limitMb * BYTES_PER_MB);
}

/** The most one email of the workspace may attach, in bytes. */
export async function attachmentBytesOfWorkspace(workspaceId: string): Promise<number> {
  const [row] = await db
    .select({ limitMb: workspaces.limitAttachmentMb })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  return attachmentBytes(row?.limitMb);
}

/** {@link attachmentBytesOfWorkspace} for the workspace of an API key. */
export async function attachmentBytesOfKey(apiKeyId: string): Promise<number> {
  const [row] = await db
    .select({ limitMb: workspaces.limitAttachmentMb })
    .from(apiKeys)
    .innerJoin(workspaces, eq(workspaces.id, apiKeys.workspaceId))
    .where(eq(apiKeys.id, apiKeyId));
  return attachmentBytes(row?.limitMb);
}
