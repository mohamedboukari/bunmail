import { eq, desc, and, sql, inArray, isNull, isNotNull, type SQL } from "drizzle-orm";
import { db } from "../../../db/index.ts";
import { emails } from "../models/email.schema.ts";
import { deleteEmailsWithTombstones } from "./tombstone.service.ts";
import { cancelWaiting, noteCancelled } from "./email-schedule.service.ts";
import { logger } from "../../../utils/logger.ts";
import type { ListEmailsFilters, Email } from "../types/email.types.ts";

/* ─── Trash / Soft-Delete ─── */

/**
 * Moves the matching live emails to trash and returns their ids (never the
 * rows: a bulk call would load up to 100 bodies). A scheduled email that is
 * still waiting is cancelled first (#539): restored after its time, it
 * would otherwise be sent at once.
 */
async function moveToTrash(where: SQL | undefined): Promise<{ id: string }[]> {
  const live = and(where, isNull(emails.deletedAt));
  const { trashed, cancelled } = await db.transaction(async (tx) => ({
    cancelled: await cancelWaiting(tx, live),
    trashed: await tx
      .update(emails)
      .set({ deletedAt: new Date() })
      .where(live)
      .returning({ id: emails.id }),
  }));
  noteCancelled(cancelled, "trashed");
  return trashed;
}

/**
 * Moves an email to trash by setting `deletedAt = NOW()`. Scoped to apiKeyId
 * so users can only trash their own emails. Idempotent: calling twice is
 * harmless (deleted_at is just overwritten with NOW()).
 *
 * @returns The updated email row, or undefined if not found / wrong owner.
 */
export async function trashEmail(
  id: string,
  apiKeyId: string,
): Promise<Email | undefined> {
  logger.info("Trashing email", { id, apiKeyId });

  const [moved] = await moveToTrash(
    and(eq(emails.id, id), eq(emails.apiKeyId, apiKeyId)),
  );
  if (!moved) return undefined;

  const [email] = await db.select().from(emails).where(eq(emails.id, moved.id));
  return email;
}

/**
 * Bulk-trash variant: moves many emails to trash in one query.
 * Returns the count of rows actually trashed (already-trashed and
 * not-owned rows are silently ignored).
 */
export async function trashEmails(ids: string[], apiKeyId: string): Promise<number> {
  if (ids.length === 0) return 0;
  logger.info("Bulk-trashing emails", { count: ids.length, apiKeyId });

  const rows = await moveToTrash(
    and(inArray(emails.id, ids), eq(emails.apiKeyId, apiKeyId)),
  );

  return rows.length;
}

/**
 * Lists trashed emails (deleted_at IS NOT NULL), scoped to apiKeyId.
 * Newest-trashed first.
 */
export async function listTrashedEmails(
  apiKeyId: string,
  filters: ListEmailsFilters,
): Promise<{ data: Email[]; total: number }> {
  const offset = (filters.page - 1) * filters.limit;

  const conditions = and(eq(emails.apiKeyId, apiKeyId), isNotNull(emails.deletedAt));

  const [data, [countRow]] = await Promise.all([
    db
      .select()
      .from(emails)
      .where(conditions)
      .orderBy(desc(emails.deletedAt))
      .limit(filters.limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(emails)
      .where(conditions),
  ]);

  return { data, total: countRow?.count ?? 0 };
}

/**
 * Restores a trashed email: clears `deletedAt`. Scoped to apiKeyId.
 */
export async function restoreEmail(
  id: string,
  apiKeyId: string,
): Promise<Email | undefined> {
  logger.info("Restoring email", { id, apiKeyId });

  const [email] = await db
    .update(emails)
    .set({ deletedAt: null })
    .where(
      and(eq(emails.id, id), eq(emails.apiKeyId, apiKeyId), isNotNull(emails.deletedAt)),
    )
    .returning();

  return email;
}

/**
 * Permanently deletes a trashed email. Only works on rows that are already
 * in trash: protects against accidentally bypassing the trash workflow.
 *
 * Routes through {@link deleteEmailsWithTombstones} (#34) so a snapshot
 * of identifiers + status is preserved past the hard-delete for late
 * complaint / bounce trace-back. Returns the deleted email's `id` only;
 * the rest of the row is gone, exactly as before, but `id` matches the
 * tombstone's id so callers can immediately fetch the snapshot if they
 * want to.
 */
export async function permanentDeleteEmail(
  id: string,
  apiKeyId: string,
): Promise<{ id: string } | undefined> {
  logger.info("Permanently deleting email", { id, apiKeyId });

  const rows = await deleteEmailsWithTombstones(
    and(eq(emails.id, id), eq(emails.apiKeyId, apiKeyId), isNotNull(emails.deletedAt)),
  );

  return rows[0];
}

/**
 * Empties the trash for a given API key: permanently deletes all
 * trashed emails for that key. Returns the count purged. Tombstones
 * are written for every deleted row (#34).
 */
export async function emptyEmailsTrash(apiKeyId: string): Promise<number> {
  logger.info("Emptying emails trash", { apiKeyId });

  const rows = await deleteEmailsWithTombstones(
    and(eq(emails.apiKeyId, apiKeyId), isNotNull(emails.deletedAt)),
  );

  return rows.length;
}

/* ─── Workspace variants for the dashboard (#527) ─── */

/**
 * Lists a workspace's trashed emails, across its API keys: the dashboard trash view.
 */
export async function listWorkspaceTrashedEmails(
  workspaceId: string,
  filters: ListEmailsFilters,
): Promise<{ data: Email[]; total: number }> {
  const offset = (filters.page - 1) * filters.limit;
  const conditions = and(
    eq(emails.workspaceId, workspaceId),
    isNotNull(emails.deletedAt),
  );

  const [data, [countRow]] = await Promise.all([
    db
      .select()
      .from(emails)
      .where(conditions)
      .orderBy(desc(emails.deletedAt))
      .limit(filters.limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(emails)
      .where(conditions),
  ]);

  return { data, total: countRow?.count ?? 0 };
}

/**
 * Variant of `getWorkspaceEmail` that explicitly returns
 * trashed rows: used to render the trashed email's detail view.
 */
export async function getWorkspaceTrashedEmail(
  id: string,
  workspaceId: string,
): Promise<Email | undefined> {
  const [email] = await db
    .select()
    .from(emails)
    .where(
      and(
        eq(emails.id, id),
        eq(emails.workspaceId, workspaceId),
        isNotNull(emails.deletedAt),
      ),
    );
  return email;
}

/** Dashboard: trash an email by id (any key of the workspace). */
export async function trashWorkspaceEmail(
  id: string,
  workspaceId: string,
): Promise<{ id: string } | undefined> {
  logger.info("Trashing email", { workspaceId, id });
  const [email] = await moveToTrash(
    and(eq(emails.id, id), eq(emails.workspaceId, workspaceId)),
  );
  return email;
}

/** Dashboard: bulk trash many ids (any key of the workspace). */
export async function trashWorkspaceEmails(
  ids: string[],
  workspaceId: string,
): Promise<number> {
  if (ids.length === 0) return 0;
  logger.info("Bulk-trashing emails", { workspaceId, count: ids.length });
  const rows = await moveToTrash(
    and(inArray(emails.id, ids), eq(emails.workspaceId, workspaceId)),
  );
  return rows.length;
}

/** Dashboard: restore a trashed email (any key of the workspace). */
export async function restoreWorkspaceEmail(
  id: string,
  workspaceId: string,
): Promise<Email | undefined> {
  logger.info("Restoring email", { workspaceId, id });
  const [email] = await db
    .update(emails)
    .set({ deletedAt: null })
    .where(
      and(
        eq(emails.id, id),
        eq(emails.workspaceId, workspaceId),
        isNotNull(emails.deletedAt),
      ),
    )
    .returning();
  return email;
}

/** Dashboard: permanently delete a trashed email (any key of the workspace).
 *  Tombstone is recorded under the original email's apiKey via
 *  {@link deleteEmailsWithTombstones} (#34). */
export async function permanentDeleteWorkspaceEmail(
  id: string,
  workspaceId: string,
): Promise<{ id: string } | undefined> {
  logger.info("Permanently deleting email", { workspaceId, id });
  const rows = await deleteEmailsWithTombstones(
    and(
      eq(emails.id, id),
      eq(emails.workspaceId, workspaceId),
      isNotNull(emails.deletedAt),
    ),
  );
  return rows[0];
}

/** Dashboard: empty the workspace's trash. Tombstones recorded for
 *  every deleted row (#34). */
export async function emptyWorkspaceEmailsTrash(workspaceId: string): Promise<number> {
  logger.info("Emptying emails trash", { workspaceId });
  const rows = await deleteEmailsWithTombstones(
    and(eq(emails.workspaceId, workspaceId), isNotNull(emails.deletedAt)),
  );
  return rows.length;
}
