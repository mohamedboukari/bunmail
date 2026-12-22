import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { db } from "../../../db/index.ts";
import { suppressions } from "../models/suppression.schema.ts";
import { logger } from "../../../utils/logger.ts";
import type { Suppression } from "../types/suppression.types.ts";

/**
 * Unscoped suppression reads and deletes for the dashboard (#89), across
 * every API key. Split out of `suppression.service.ts` (the key-scoped
 * CRUD, the send gate and the automatic writers) to keep each file to one
 * concern. Only the dashboard, behind its session and role guards, calls
 * these: the REST API stays key-scoped.
 */

/**
 * The WHERE clause of the dashboard's unscoped suppression list: the
 * `email` substring (ILIKE, case-insensitive: the dashboard's "find
 * anything with gmail.com" expectation) and the exact `apiKeyId`. Shared
 * with the CSV export (#430), so the export follows the page's filters.
 */
export function workspaceSuppressionsWhere(filters: {
  workspaceId: string;
  email?: string;
  apiKeyId?: string;
}): SQL | undefined {
  const conditions: SQL[] = [eq(suppressions.workspaceId, filters.workspaceId)];
  if (filters.email) {
    conditions.push(
      sql`${suppressions.email} ILIKE ${"%" + filters.email.toLowerCase() + "%"}`,
    );
  }
  if (filters.apiKeyId) {
    conditions.push(eq(suppressions.apiKeyId, filters.apiKeyId));
  }
  return and(...conditions);
}

/**
 * Paginated list across all API keys **of one workspace** (#527), used by
 * `/dashboard/suppressions`. The scoped `listSuppressions` (`suppression.service.ts`) is
 * useless to the dashboard operator: auto-suppressions get filed
 * under whichever key the failing send happened to use, and the
 * operator's Bearer token usually isn't that key. Without this
 * workspace-wide read, recovering from a bad bounce means SSHing into the
 * DB. (#89)
 *
 * Filters:
 *   - `email`: case-insensitive *substring* match. The scoped variant
 *     uses exact match (it serves the hot-path send gate). The dashboard
 *     wants "find anything containing 'gmail.com'" UX, so we use ILIKE.
 *   - `apiKeyId`: exact match. Lets the operator drill into a single
 *     key's suppressions after spotting them in the global view.
 */
export async function listWorkspaceSuppressions(filters: {
  workspaceId: string;
  page: number;
  limit: number;
  email?: string;
  apiKeyId?: string;
}): Promise<{ data: Suppression[]; total: number }> {
  const offset = (filters.page - 1) * filters.limit;

  logger.debug("Listing workspace suppressions", { ...filters, offset });

  const where = workspaceSuppressionsWhere(filters);

  const [data, [countRow]] = await Promise.all([
    db
      .select()
      .from(suppressions)
      .where(where)
      .orderBy(desc(suppressions.createdAt))
      .limit(filters.limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(suppressions)
      .where(where),
  ]);

  return { data, total: countRow?.count ?? 0 };
}

/**
 * Hard delete by ID, whichever API key of the workspace it belongs to
 * (#527); another workspace's suppression reads as missing. Returns the deleted row
 * (for logging / serialisation) or `undefined` when nothing matched.
 */
export async function deleteWorkspaceSuppression(
  id: string,
  workspaceId: string,
): Promise<Suppression | undefined> {
  logger.info("Deleting suppression", { id, workspaceId });
  const [row] = await db
    .delete(suppressions)
    .where(and(eq(suppressions.id, id), eq(suppressions.workspaceId, workspaceId)))
    .returning();
  return row;
}
