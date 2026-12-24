import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "../../../db/index.ts";
import { emails } from "../models/email.schema.ts";
import { apiKeys } from "../../api-keys/models/api-key.schema.ts";
import { domains } from "../../domains/models/domain.schema.ts";
import { templates } from "../../templates/models/template.schema.ts";
import { webhooks } from "../../webhooks/models/webhook.schema.ts";
import { inboundEmails } from "../../inbound/models/inbound-email.schema.ts";
import { logger } from "../../../utils/logger.ts";
import {
  NOTHING_SENT,
  readSending,
} from "../../workspaces/services/workspace-usage.service.ts";
import type { WorkspaceSending } from "../../workspaces/types/workspace-sending.types.ts";
import { deliveryRates } from "./delivery-rates.ts";
import { waitingScheduled } from "./email-schedule.service.ts";

/**
 * Dashboard stats: aggregated counts for the home page.
 *
 * All "live" counts exclude soft-deleted (trashed) rows. The trash counts
 * are explicitly trashed-only so the home page can surface them as their
 * own metric.
 */
export interface DashboardStats {
  /** Total non-trashed outbound emails */
  totalEmails: number;
  /** Outbound emails currently with status "sent" */
  sentCount: number;
  /** Outbound emails currently with status "failed" */
  failedCount: number;
  /** Outbound emails in the queue, without the scheduled ones still waiting */
  queuedCount: number;
  /** Scheduled emails (#539) waiting for their time */
  scheduledCount: number;
  /** Outbound emails currently with status "bounced" (#250) */
  bouncedCount: number;
  /** Outbound emails sent within the last 24h (status = sent) */
  sentLast24h: number;
  /** Outbound emails that failed within the last 24h */
  failedLast24h: number;
  /** Outbound emails that bounced within the last 24h (#250) */
  bouncedLast24h: number;
  /**
   * Success rate as a fraction in [0, 1]: sent / (sent + failed + bounced)
   * (#250; bounced rows were left out before). When no email has reached a
   * terminal state yet, this is `null`.
   */
  successRate: number | null;
  /**
   * Bounce rate as a fraction in [0, 1]: bounced / (sent + bounced) (#250),
   * the share of delivered-or-bounced mail that bounced. 0 when there is
   * neither.
   */
  bounceRate: number;
  /** Recipients, bounces and complaints from the daily counters (#560). */
  sending: WorkspaceSending;
  /** Total inbound emails (non-trashed) */
  inboundTotal: number;
  /** Inbound emails received within the last 24h */
  inboundLast24h: number;
  /** Outbound emails currently in trash */
  emailsInTrash: number;
  /** Inbound emails currently in trash */
  inboundInTrash: number;
  /** Total API keys (active + revoked) */
  totalApiKeys: number;
  /** Active API keys (not revoked) */
  activeApiKeys: number;
  /** Total registered domains */
  totalDomains: number;
  /** Total saved email templates */
  totalTemplates: number;
  /** Total registered webhooks */
  totalWebhooks: number;
}

/**
 * Fetches every stat displayed on the dashboard home page, for one
 * workspace (#527).
 *
 * Runs all the count queries in parallel so the page renders quickly.
 * The 24h cutoff is computed once and reused across queries to keep
 * the numbers consistent within a single request.
 */
export async function getDashboardStats(workspaceId: string): Promise<DashboardStats> {
  logger.debug("Fetching dashboard stats", { workspaceId });

  /** Cutoff for "last 24h" metrics: computed once for consistency */
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);

  /**
   * Email aggregates (non-trashed): total + per-status + last-24h breakdown.
   * Single query using PostgreSQL `count(*) filter (where ...)` to avoid
   * multiple table scans.
   */
  const emailStatsQuery = db
    .select({
      total: sql<number>`count(*)::int`,
      sent: sql<number>`count(*) filter(where ${emails.status} = 'sent')::int`,
      failed: sql<number>`count(*) filter(where ${emails.status} = 'failed')::int`,
      queued: sql<number>`count(*) filter(where ${emails.status} = 'queued' and not ${waitingScheduled()})::int`,
      scheduled: sql<number>`count(*) filter(where ${waitingScheduled()})::int`,
      bounced: sql<number>`count(*) filter(where ${emails.status} = 'bounced')::int`,
      sentLast24h: sql<number>`count(*) filter(where ${emails.status} = 'sent' and ${emails.sentAt} >= ${since24h})::int`,
      failedLast24h: sql<number>`count(*) filter(where ${emails.status} = 'failed' and ${emails.updatedAt} >= ${since24h})::int`,
      bouncedLast24h: sql<number>`count(*) filter(where ${emails.status} = 'bounced' and ${emails.updatedAt} >= ${since24h})::int`,
    })
    .from(emails)
    .where(and(eq(emails.workspaceId, workspaceId), isNull(emails.deletedAt)));

  /** Trash counts: single query, both tables */
  const emailsTrashQuery = db
    .select({ count: sql<number>`count(*)::int` })
    .from(emails)
    .where(and(eq(emails.workspaceId, workspaceId), isNotNull(emails.deletedAt)));

  const inboundTrashQuery = db
    .select({ count: sql<number>`count(*)::int` })
    .from(inboundEmails)
    .where(
      and(eq(inboundEmails.workspaceId, workspaceId), isNotNull(inboundEmails.deletedAt)),
    );

  /** Inbound stats: total + last 24h */
  const inboundStatsQuery = db
    .select({
      total: sql<number>`count(*)::int`,
      last24h: sql<number>`count(*) filter(where ${inboundEmails.receivedAt} >= ${since24h})::int`,
    })
    .from(inboundEmails)
    .where(
      and(eq(inboundEmails.workspaceId, workspaceId), isNull(inboundEmails.deletedAt)),
    );

  const apiKeyStatsQuery = db
    .select({
      total: sql<number>`count(*)::int`,
      active: sql<number>`count(*) filter(where ${apiKeys.isActive} = true)::int`,
    })
    .from(apiKeys)
    .where(eq(apiKeys.workspaceId, workspaceId));

  const domainCountQuery = db
    .select({ total: sql<number>`count(*)::int` })
    .from(domains)
    .where(eq(domains.workspaceId, workspaceId));

  const templateCountQuery = db
    .select({ total: sql<number>`count(*)::int` })
    .from(templates)
    .where(eq(templates.workspaceId, workspaceId));

  const webhookCountQuery = db
    .select({ total: sql<number>`count(*)::int` })
    .from(webhooks)
    .where(eq(webhooks.workspaceId, workspaceId));

  const [
    emailStats,
    [emailsTrashRow],
    [inboundTrashRow],
    [inboundStats],
    apiKeyStats,
    domainCount,
    templateCount,
    webhookCount,
    sending,
  ] = await Promise.all([
    emailStatsQuery,
    emailsTrashQuery,
    inboundTrashQuery,
    inboundStatsQuery,
    apiKeyStatsQuery,
    domainCountQuery,
    templateCountQuery,
    webhookCountQuery,
    readSending(workspaceId),
  ]);

  const sent = emailStats[0]?.sent ?? 0;
  const failed = emailStats[0]?.failed ?? 0;
  const bounced = emailStats[0]?.bounced ?? 0;
  const { successRate, bounceRate } = deliveryRates({ sent, failed, bounced });

  const stats: DashboardStats = {
    totalEmails: emailStats[0]?.total ?? 0,
    sentCount: sent,
    failedCount: failed,
    queuedCount: emailStats[0]?.queued ?? 0,
    scheduledCount: emailStats[0]?.scheduled ?? 0,
    bouncedCount: bounced,
    sentLast24h: emailStats[0]?.sentLast24h ?? 0,
    failedLast24h: emailStats[0]?.failedLast24h ?? 0,
    bouncedLast24h: emailStats[0]?.bouncedLast24h ?? 0,
    successRate,
    bounceRate,
    sending: sending.get(workspaceId) ?? NOTHING_SENT,
    inboundTotal: inboundStats?.total ?? 0,
    inboundLast24h: inboundStats?.last24h ?? 0,
    emailsInTrash: emailsTrashRow?.count ?? 0,
    inboundInTrash: inboundTrashRow?.count ?? 0,
    totalApiKeys: apiKeyStats[0]?.total ?? 0,
    activeApiKeys: apiKeyStats[0]?.active ?? 0,
    totalDomains: domainCount[0]?.total ?? 0,
    totalTemplates: templateCount[0]?.total ?? 0,
    totalWebhooks: webhookCount[0]?.total ?? 0,
  };

  logger.debug("Dashboard stats fetched", { ...stats });

  return stats;
}
