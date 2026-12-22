import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  sql,
  type SQL,
} from "drizzle-orm";
import { db } from "../../../db/index.ts";
import { inboundEmails } from "../models/inbound-email.schema.ts";
import { InboundCursorNotFoundError } from "../errors.ts";
import { logger } from "../../../utils/logger.ts";
import type { InboundEmail, InboundEmailSummary } from "../types/inbound.types.ts";

/**
 * Every inbound column except the raw message (#504). A row's raw message
 * (`raw_message_bytes`, up to the message size cap, or the legacy
 * `raw_message` text) is only needed by the single-email read, `/raw` and
 * the attachment paths; selecting it in a list pulled every message whole
 * out of PostgreSQL to show subjects. Built from the table, so a column
 * added later is listed too unless it is left out here.
 */
const {
  rawMessage: _rawMessage,
  rawMessageBytes: _rawMessageBytes,
  ...summaryColumns
} = getTableColumns(inboundEmails);
export const INBOUND_SUMMARY_COLUMNS = summaryColumns;

/**
 * Pagination filters used by inbound list endpoints.
 */
export interface ListInboundFilters {
  page: number;
  limit: number;
  /** Only this workspace's mail (#521); see {@link inWorkspace}. */
  workspaceId?: string;
}

/**
 * Limits a query to one workspace's received mail (#521). The REST API
 * always passes the calling key's workspace, so another workspace's email
 * reads as missing. The dashboard passes none until it is scoped (#522).
 */
function inWorkspace(workspaceId: string | undefined): SQL | undefined {
  return workspaceId === undefined
    ? undefined
    : eq(inboundEmails.workspaceId, workspaceId);
}

/* ─── Reads (exclude trashed by default) ─── */

/**
 * Lists non-trashed inbound emails, newest first.
 */
export async function listInboundEmails(
  filters: ListInboundFilters,
): Promise<{ data: InboundEmailSummary[]; total: number }> {
  const offset = (filters.page - 1) * filters.limit;
  logger.debug("Listing inbound emails", { ...filters, offset });

  const conditions = and(
    isNull(inboundEmails.deletedAt),
    inWorkspace(filters.workspaceId),
  );

  const [data, [countRow]] = await Promise.all([
    db
      .select(INBOUND_SUMMARY_COLUMNS)
      .from(inboundEmails)
      .where(conditions)
      .orderBy(desc(inboundEmails.receivedAt))
      .limit(filters.limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(inboundEmails)
      .where(conditions),
  ]);

  return { data, total: countRow?.count ?? 0 };
}

/**
 * Cursor filters for catch-up polling (#507): exactly one of `after` and
 * `since` is set (the route enforces it).
 */
export interface ListInboundAfterFilters {
  limit: number;
  /** The id of the last inbound email the caller processed (exclusive). */
  after?: string;
  /** Only mail received after this instant. */
  since?: Date;
  /** Only this workspace's mail (#521); a cursor of another one does not exist. */
  workspaceId?: string;
}

/**
 * Lists non-trashed inbound emails received after a cursor, **oldest
 * first** (#507), for a consumer catching up on mail it missed.
 *
 * Ordered by `(received_at, id)`, so mail received in the same instant is
 * still returned once each, in a stable order. With `after`, the
 * comparison against the cursor row happens in SQL: `received_at` keeps
 * microseconds, which a JS `Date` would cut to milliseconds. The cursor row
 * is looked up whether it is trashed or not; a cursor that no longer exists
 * throws {@link InboundCursorNotFoundError}. With `since`, rows received
 * after that instant (millisecond precision: a row in the same millisecond
 * can be included; consumers de-duplicate on the id).
 *
 * `nextAfter` is the id of the last row when more rows follow, else `null`.
 */
export async function listInboundAfter(
  filters: ListInboundAfterFilters,
): Promise<{ data: InboundEmailSummary[]; nextAfter: string | null }> {
  logger.debug("Listing inbound emails after a cursor", {
    limit: filters.limit,
    after: filters.after,
    since: filters.since?.toISOString(),
  });

  let position: SQL | undefined;
  if (filters.after !== undefined) {
    const [cursor] = await db
      .select({ id: inboundEmails.id })
      .from(inboundEmails)
      .where(and(eq(inboundEmails.id, filters.after), inWorkspace(filters.workspaceId)));
    if (!cursor) {
      logger.warn("Inbound cursor not found", { after: filters.after });
      throw new InboundCursorNotFoundError();
    }
    position = sql`(${inboundEmails.receivedAt}, ${inboundEmails.id}) > (select ${inboundEmails.receivedAt}, ${inboundEmails.id} from ${inboundEmails} where ${inboundEmails.id} = ${filters.after})`;
  } else if (filters.since !== undefined) {
    position = gt(inboundEmails.receivedAt, filters.since);
  }

  /** One row more than the page tells whether another page follows. */
  const rows = await db
    .select(INBOUND_SUMMARY_COLUMNS)
    .from(inboundEmails)
    .where(
      and(isNull(inboundEmails.deletedAt), inWorkspace(filters.workspaceId), position),
    )
    .orderBy(asc(inboundEmails.receivedAt), asc(inboundEmails.id))
    .limit(filters.limit + 1);

  const data = rows.slice(0, filters.limit);
  const nextAfter = rows.length > filters.limit ? (data.at(-1)?.id ?? null) : null;
  return { data, nextAfter };
}

/**
 * Returns a single inbound email by id, excluding trashed rows.
 */
export async function getInboundEmailById(
  id: string,
  workspaceId?: string,
): Promise<InboundEmail | undefined> {
  const [email] = await db
    .select()
    .from(inboundEmails)
    .where(
      and(
        eq(inboundEmails.id, id),
        isNull(inboundEmails.deletedAt),
        inWorkspace(workspaceId),
      ),
    );
  return email;
}

/* ─── Trash / Soft-Delete ─── */

/**
 * Moves an inbound email to trash. Idempotent.
 */
export async function trashInboundEmail(
  id: string,
  workspaceId?: string,
): Promise<InboundEmailSummary | undefined> {
  logger.info("Trashing inbound email", { id });
  const [email] = await db
    .update(inboundEmails)
    .set({ deletedAt: new Date() })
    .where(
      and(
        eq(inboundEmails.id, id),
        isNull(inboundEmails.deletedAt),
        inWorkspace(workspaceId),
      ),
    )
    .returning(INBOUND_SUMMARY_COLUMNS);
  return email;
}

/**
 * Bulk-trash inbound emails. Returns count actually trashed.
 */
export async function trashInboundEmails(
  ids: string[],
  workspaceId?: string,
): Promise<number> {
  if (ids.length === 0) return 0;
  logger.info("Bulk-trashing inbound emails", { count: ids.length });
  const rows = await db
    .update(inboundEmails)
    .set({ deletedAt: new Date() })
    .where(
      and(
        inArray(inboundEmails.id, ids),
        isNull(inboundEmails.deletedAt),
        inWorkspace(workspaceId),
      ),
    )
    .returning({ id: inboundEmails.id });
  return rows.length;
}

/**
 * Lists trashed inbound emails (deleted_at IS NOT NULL), newest-trashed first.
 */
export async function listTrashedInboundEmails(
  filters: ListInboundFilters,
): Promise<{ data: InboundEmailSummary[]; total: number }> {
  const offset = (filters.page - 1) * filters.limit;
  const conditions = and(
    isNotNull(inboundEmails.deletedAt),
    inWorkspace(filters.workspaceId),
  );

  const [data, [countRow]] = await Promise.all([
    db
      .select(INBOUND_SUMMARY_COLUMNS)
      .from(inboundEmails)
      .where(conditions)
      .orderBy(desc(inboundEmails.deletedAt))
      .limit(filters.limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(inboundEmails)
      .where(conditions),
  ]);

  return { data, total: countRow?.count ?? 0 };
}

/**
 * Returns a trashed inbound email by id (deleted_at IS NOT NULL).
 */
export async function getTrashedInboundEmailById(
  id: string,
  workspaceId?: string,
): Promise<InboundEmail | undefined> {
  const [email] = await db
    .select()
    .from(inboundEmails)
    .where(
      and(
        eq(inboundEmails.id, id),
        isNotNull(inboundEmails.deletedAt),
        inWorkspace(workspaceId),
      ),
    );
  return email;
}

/**
 * Restores a trashed inbound email: clears deleted_at.
 */
export async function restoreInboundEmail(
  id: string,
  workspaceId?: string,
): Promise<InboundEmailSummary | undefined> {
  logger.info("Restoring inbound email", { id });
  const [email] = await db
    .update(inboundEmails)
    .set({ deletedAt: null })
    .where(
      and(
        eq(inboundEmails.id, id),
        isNotNull(inboundEmails.deletedAt),
        inWorkspace(workspaceId),
      ),
    )
    .returning(INBOUND_SUMMARY_COLUMNS);
  return email;
}

/**
 * Permanently deletes a trashed inbound email. Only works on already-trashed
 * rows: protects against bypassing the trash workflow.
 */
export async function permanentDeleteInboundEmail(
  id: string,
  workspaceId?: string,
): Promise<InboundEmailSummary | undefined> {
  logger.info("Permanently deleting inbound email", { id });
  const [email] = await db
    .delete(inboundEmails)
    .where(
      and(
        eq(inboundEmails.id, id),
        isNotNull(inboundEmails.deletedAt),
        inWorkspace(workspaceId),
      ),
    )
    .returning(INBOUND_SUMMARY_COLUMNS);
  return email;
}

/**
 * Empties the inbound trash: permanently deletes all trashed inbound rows
 * (of `workspaceId` only, when given, #521).
 * Returns count purged.
 */
export async function emptyInboundTrash(workspaceId?: string): Promise<number> {
  logger.info("Emptying inbound trash");
  const rows = await db
    .delete(inboundEmails)
    .where(and(isNotNull(inboundEmails.deletedAt), inWorkspace(workspaceId)))
    .returning({ id: inboundEmails.id });
  return rows.length;
}
