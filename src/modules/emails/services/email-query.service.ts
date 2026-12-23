import { asc, eq, desc, and, sql, isNull, type SQL } from "drizzle-orm";
import { db } from "../../../db/index.ts";
import { emails } from "../models/email.schema.ts";
import { describeTagProblem, parseTagFilters, type TagFilter } from "./tags.ts";
import { InvalidTagError } from "../errors.ts";
import {
  attachmentStorage,
  listAttachmentMeta,
  type AttachmentMeta,
  type LoadedAttachment,
} from "./attachment-storage.ts";
import { waitingScheduled } from "./email-schedule.service.ts";
import { logger } from "../../../utils/logger.ts";
import type { ListEmailsFilters, Email } from "../types/email.types.ts";

/**
 * Attachment metadata of these emails (#181), by email id, for
 * serializing them: one query, never reading the bytes. An email without
 * attachments is absent from the map.
 */
export async function attachmentsFor(
  emailIds: readonly string[],
): Promise<Map<string, AttachmentMeta[]>> {
  return listAttachmentMeta(db, emailIds);
}

/**
 * One attachment of an email, with its bytes (`null` once dropped), for
 * the dashboard download (#181); undefined when the email has no
 * attachment at that position. Unscoped, like the dashboard's email page;
 * an email in trash still has its attachments.
 */
export async function findAttachmentForDownload(
  emailId: string,
  position: number,
  workspaceId: string,
): Promise<LoadedAttachment | undefined> {
  /** Only an email of this workspace (#527): its attachments are asked for by id alone. */
  const [email] = await db
    .select({ id: emails.id })
    .from(emails)
    .where(and(eq(emails.id, emailId), eq(emails.workspaceId, workspaceId)));
  if (!email) return undefined;
  const [found] = await attachmentStorage.loadAttachments(db, emailId, position);
  return found;
}

/**
 * Retrieves a single email by its ID, scoped to the requesting API key.
 *
 * The apiKeyId filter ensures users can only access emails they created:
 * prevents cross-tenant data leakage.
 *
 * @param id - The email ID (e.g. "msg_a1b2c3...")
 * @param apiKeyId - The authenticated API key ID (scope filter)
 * @returns The email row, or undefined if not found or not owned by this key
 */
export async function getEmailById(
  id: string,
  apiKeyId: string,
): Promise<Email | undefined> {
  logger.debug("Fetching email by ID", { id, apiKeyId });

  /** Excludes trashed rows: they're only accessible via the trash endpoints */
  const [email] = await db
    .select()
    .from(emails)
    .where(
      and(eq(emails.id, id), eq(emails.apiKeyId, apiKeyId), isNull(emails.deletedAt)),
    );

  if (!email) {
    logger.debug("Email not found", { id, apiKeyId });
  }

  return email;
}

/**
 * One containment condition per tag filter (#189), so an email must carry
 * them all (AND). The jsonb value is built in SQL from two text
 * parameters: a stringified `::jsonb` parameter would be bound as a jsonb
 * string by bun-sql and match nothing (#261). `@>` is what the GIN index
 * `idx_emails_tags` (`jsonb_path_ops`) serves.
 */
function tagClauses(filters: TagFilter[] | undefined) {
  return (filters ?? []).map(
    ({ key, value }) =>
      sql`${emails.tags} @> jsonb_build_object(${key}::text, ${value}::text)`,
  );
}

/** The waiting scheduled emails alone (#539), all others, or no condition. */
function scheduledClauses(scheduled: boolean | undefined): SQL[] {
  if (scheduled === undefined) return [];
  return [scheduled ? waitingScheduled() : sql`not ${waitingScheduled()}`];
}

/** Newest first; scheduled emails (#539) in the order they will be sent. */
function listOrder(filters: ListEmailsFilters): SQL {
  return filters.scheduled ? asc(emails.scheduledAt) : desc(emails.createdAt);
}

/** List filters as logged: tag keys only, never values (#189). */
function loggableFilters(filters: ListEmailsFilters) {
  const { tags, ...rest } = filters;
  return { ...rest, tagKeys: tags?.map((t) => t.key) };
}

/**
 * Checks the raw `tag` filters of a list request (#189) and returns them,
 * or logs the refusal (key and rule only) and throws `InvalidTagError`
 * (`422 VALIDATION_ERROR`, path `/tag`).
 */
export function checkTagFilters(raws: readonly string[], apiKeyId: string): TagFilter[] {
  const parsed = parseTagFilters(raws);
  if (parsed.ok) return parsed.filters;
  logger.warn("Email list refused: invalid tag filter", {
    apiKeyId,
    tag: parsed.key,
    problem: parsed.problem,
  });
  throw new InvalidTagError(
    parsed.problem,
    "/tag",
    describeTagProblem(parsed, "tag filter"),
  );
}

/**
 * Lists emails for a given API key with pagination and optional status filter.
 *
 * Returns the matching emails (newest first) plus a total count for
 * building pagination UI.
 *
 * @param apiKeyId - Only show emails created with this API key
 * @param filters - Pagination (page, limit) and optional status filter
 * @returns Object with `data` (email rows) and `total` (count for pagination)
 */
export async function listEmails(
  apiKeyId: string,
  filters: ListEmailsFilters,
): Promise<{ data: Email[]; total: number }> {
  /** Calculate how many rows to skip based on page number */
  const offset = (filters.page - 1) * filters.limit;

  logger.debug("Listing emails", { apiKeyId, ...loggableFilters(filters), offset });

  /**
   * Build the WHERE clause: always filter by API key + exclude trashed,
   * optionally by status and/or source (#137). The `apiKeyId` *filter*
   * doesn't apply here: this list is already scoped to the calling key.
   */
  const clauses = [eq(emails.apiKeyId, apiKeyId), isNull(emails.deletedAt)];
  if (filters.status) clauses.push(eq(emails.status, filters.status));
  if (filters.source) clauses.push(eq(emails.source, filters.source));
  clauses.push(...scheduledClauses(filters.scheduled));
  clauses.push(...tagClauses(filters.tags));
  const conditions = and(...clauses);

  /** Run data query and count query in parallel for better performance */
  const [data, [countRow]] = await Promise.all([
    db
      .select()
      .from(emails)
      .where(conditions)
      .orderBy(listOrder(filters))
      .limit(filters.limit)
      .offset(offset),

    db
      .select({ count: sql<number>`count(*)::int` })
      .from(emails)
      .where(conditions),
  ]);

  const total = countRow?.count ?? 0;

  logger.debug("Emails listed", { apiKeyId, returned: data.length, total });

  return { data, total };
}

/**
 * The WHERE clause of the dashboard's email list (#527): one workspace's
 * emails, whichever of its keys sent them; exclude trashed; optionally filter by status, source, (dashboard-only) the
 * sending API key (#137) and tags (#189). Shared by `listWorkspaceEmails` and
 * the CSV export (#430), so the export follows the page's filters exactly.
 */
export function workspaceEmailsWhere(
  workspaceId: string,
  filters: Omit<ListEmailsFilters, "page" | "limit">,
): SQL | undefined {
  const clauses = [eq(emails.workspaceId, workspaceId), isNull(emails.deletedAt)];
  if (filters.status) clauses.push(eq(emails.status, filters.status));
  if (filters.source) clauses.push(eq(emails.source, filters.source));
  clauses.push(...scheduledClauses(filters.scheduled));
  if (filters.apiKeyId) clauses.push(eq(emails.apiKeyId, filters.apiKeyId));
  clauses.push(...tagClauses(filters.tags));
  return and(...clauses);
}

/**
 * Lists a workspace's emails, across all its API keys: used by the
 * dashboard (#527). Same as `listEmails` with the workspace as the scope
 * instead of one key.
 *
 * @param workspaceId - Only emails of this workspace
 * @param filters - Pagination (page, limit) and optional status filter
 * @returns Object with `data` (email rows) and `total` (count for pagination)
 */
export async function listWorkspaceEmails(
  workspaceId: string,
  filters: ListEmailsFilters,
): Promise<{ data: Email[]; total: number }> {
  const offset = (filters.page - 1) * filters.limit;

  logger.debug("Listing workspace emails", {
    workspaceId,
    ...loggableFilters(filters),
    offset,
  });

  const conditions = workspaceEmailsWhere(workspaceId, filters);

  const [data, [countRow]] = await Promise.all([
    db
      .select()
      .from(emails)
      .where(conditions)
      .orderBy(listOrder(filters))
      .limit(filters.limit)
      .offset(offset),

    db
      .select({ count: sql<number>`count(*)::int` })
      .from(emails)
      .where(conditions),
  ]);

  const total = countRow?.count ?? 0;

  logger.debug("Workspace emails listed", { returned: data.length, total });

  return { data, total };
}

/**
 * Retrieves a single email of a workspace, whichever of its API keys sent
 * it: used by the dashboard (#527). Another workspace's email reads as
 * missing.
 *
 * @param id - The email ID (e.g. "msg_a1b2c3...")
 * @returns The email row, or undefined if not found
 */
export async function getWorkspaceEmail(
  id: string,
  workspaceId: string,
): Promise<Email | undefined> {
  logger.debug("Fetching workspace email by ID", { id, workspaceId });

  /** Excludes trashed rows: dashboard hits separate trash endpoints */
  const [email] = await db
    .select()
    .from(emails)
    .where(
      and(
        eq(emails.id, id),
        eq(emails.workspaceId, workspaceId),
        isNull(emails.deletedAt),
      ),
    );

  if (!email) {
    logger.debug("Workspace email not found", { id, workspaceId });
  }

  return email;
}
