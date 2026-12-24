import { and, eq, gte, sql, type SQL } from "drizzle-orm";
import { db, type Tx } from "../../../db/index.ts";
import { workspaceUsage } from "../models/workspace-usage.schema.ts";
import { workspaces } from "../models/workspace.schema.ts";
import type {
  SendingCounts,
  WorkspaceSending,
} from "../types/workspace-sending.types.ts";
import { keyWorkspace } from "./key-workspace.service.ts";

/**
 * The daily counters of a workspace (`workspace_usage`): recipients
 * accepted (#559), bounces and complaints (#560). They are kept apart from
 * the emails and the suppressions on purpose: purging an email or removing
 * a suppression changes neither the usage nor the rates.
 */

/** Today in UTC, on the database clock. */
export const TODAY = sql`(NOW() AT TIME ZONE 'UTC')::date`;

/** The first day of the current month in UTC. */
export const MONTH_START = sql`date_trunc('month', ${TODAY})::date`;

/** The first of the 30 days the rates cover, today included. */
const RATES_START = sql`(${TODAY} - 29)`;

/** The shard whose row every send of a limited workspace locks. */
export const LIMITED_SHARD = 0;

/** How many shards everything else spreads over. */
const FREE_SHARDS = 16;

/** A shard picked at random, so that writers do not wait for each other. */
export function freeShard(): number {
  return 1 + Math.floor(Math.random() * FREE_SHARDS);
}

/** A counter summed over rows, as a number (`sum` of integers is a bigint). */
export function sumOf(
  column:
    | typeof workspaceUsage.recipients
    | typeof workspaceUsage.bounces
    | typeof workspaceUsage.complaints,
  filter?: SQL,
): SQL<number> {
  const where = filter === undefined ? sql`` : sql` filter (where ${filter})`;
  return sql`coalesce(sum(${column})${where}, 0)::float8`.mapWith(Number);
}

/** Adds to one row of today, creating it if needed. */
export async function addUsage(
  tx: Tx,
  workspaceId: string | SQL,
  shard: number,
  counts: Partial<SendingCounts>,
): Promise<void> {
  await tx
    .insert(workspaceUsage)
    .values({ workspaceId, day: TODAY, shard, ...counts })
    .onConflictDoUpdate({
      target: [workspaceUsage.workspaceId, workspaceUsage.day, workspaceUsage.shard],
      set: {
        recipients: sql`${workspaceUsage.recipients} + excluded.recipients`,
        bounces: sql`${workspaceUsage.bounces} + excluded.bounces`,
        complaints: sql`${workspaceUsage.complaints} + excluded.complaints`,
      },
    });
}

/**
 * Counts bounced recipients for the workspace of the key that sent to
 * them, in the transaction that records the bounces. Never the shard of
 * the limited sends: a bounce must not make one wait.
 */
export async function countBounces(
  tx: Tx,
  apiKeyId: string,
  recipients: number,
): Promise<void> {
  if (recipients === 0) return;
  await addUsage(tx, keyWorkspace(apiKeyId), freeShard(), { bounces: recipients });
}

/** {@link countBounces} for one spam complaint. */
export async function countComplaint(tx: Tx, apiKeyId: string): Promise<void> {
  await addUsage(tx, keyWorkspace(apiKeyId), freeShard(), { complaints: 1 });
}

/**
 * The usage and reputation of each workspace, by id: of `workspaceId`
 * only, or of all of them when it is left out (the instance owner's page).
 */
export async function readSending(
  workspaceId?: string,
): Promise<Map<string, WorkspaceSending>> {
  const inRates = gte(workspaceUsage.day, RATES_START);
  const rows = await db
    .select({
      id: workspaces.id,
      dailyLimit: workspaces.limitDailyRecipients,
      monthlyLimit: workspaces.limitMonthlyRecipients,
      today: sumOf(workspaceUsage.recipients, eq(workspaceUsage.day, TODAY)),
      thisMonth: sumOf(workspaceUsage.recipients, gte(workspaceUsage.day, MONTH_START)),
      recipients: sumOf(workspaceUsage.recipients, inRates),
      bounces: sumOf(workspaceUsage.bounces, inRates),
      complaints: sumOf(workspaceUsage.complaints, inRates),
    })
    .from(workspaces)
    .leftJoin(
      workspaceUsage,
      and(
        eq(workspaceUsage.workspaceId, workspaces.id),
        gte(workspaceUsage.day, sql`least(${MONTH_START}, ${RATES_START})`),
      ),
    )
    .where(workspaceId === undefined ? undefined : eq(workspaces.id, workspaceId))
    .groupBy(workspaces.id);
  return new Map(
    rows.map(({ id, recipients, bounces, complaints, ...usage }) => [
      id,
      { ...usage, last30Days: { recipients, bounces, complaints } },
    ]),
  );
}

/** What {@link readSending} answers for a workspace that does not exist (any more). */
export const NOTHING_SENT: WorkspaceSending = {
  today: 0,
  thisMonth: 0,
  dailyLimit: null,
  monthlyLimit: null,
  last30Days: { recipients: 0, bounces: 0, complaints: 0 },
};

/** The totals of every workspace since counting started, for the metrics. */
export async function readUsageTotals(): Promise<
  ({ workspaceId: string } & SendingCounts)[]
> {
  return db
    .select({
      workspaceId: workspaces.id,
      recipients: sumOf(workspaceUsage.recipients),
      bounces: sumOf(workspaceUsage.bounces),
      complaints: sumOf(workspaceUsage.complaints),
    })
    .from(workspaces)
    .leftJoin(workspaceUsage, eq(workspaceUsage.workspaceId, workspaces.id))
    .groupBy(workspaces.id)
    .orderBy(workspaces.id);
}
