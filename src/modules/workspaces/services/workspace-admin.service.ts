import { and, eq, ne, sql } from "drizzle-orm";
import { db } from "../../../db/index.ts";
import { generateId } from "../../../utils/id.ts";
import { logger } from "../../../utils/logger.ts";
import { recordAuditEvent } from "../../audit/services/audit.service.ts";
import type { AuditContext } from "../../audit/types/audit.types.ts";
import { withSanitizedErrors } from "../../users/errors.ts";
import { users } from "../../users/models/user.schema.ts";
import { withOwnerLock } from "../../users/services/owner.service.ts";
import type { Tx } from "../../users/types/user.types.ts";
import { workspaceMembers, workspaces } from "../models/workspace.schema.ts";
import {
  DEFAULT_WORKSPACE_ID,
  type WorkspaceActionResult,
  type WorkspaceRefusal,
  type WorkspaceSummary,
} from "../types/workspace.types.ts";
import type { WorkspaceLimitsForm } from "../types/workspace-limits.types.ts";
import { setMembership } from "./membership.service.ts";
import { changedLimits, parseWorkspaceLimits } from "./workspace-limit-values.ts";
import { NOTHING_SENT, readSending } from "./workspace-usage.service.ts";
import {
  normalizeWorkspaceName,
  slugFromName,
  uniqueSlug,
} from "./workspace-name.service.ts";

/**
 * The workspaces of the instance, for the instance owner (#534): list
 * them, create one, rename one, suspend or reactivate one (#558), limit
 * one (#559). It says which workspaces exist, never what is in them:
 * numbers aside (#560),
 * opening one takes a membership, like for everyone else.
 *
 * Every change runs under the `bunmail:owner` advisory lock, like
 * every account and member action: two requests never take the same name,
 * and a transfer of the instance never interleaves with them.
 *
 * Logs every outcome once, with IDs only. Database errors leave this
 * module as `UserStoreError` (SQLSTATE only).
 */

/** The instance owner acting, for the audit log. */
export interface WorkspaceAdmin extends AuditContext {
  /** `users.id`. */
  userId: string;
}

/** The limits of a workspace, as a selection of its columns (#559). */
const LIMIT_COLUMNS = {
  limitDailyRecipients: workspaces.limitDailyRecipients,
  limitMonthlyRecipients: workspaces.limitMonthlyRecipients,
  limitDomains: workspaces.limitDomains,
  limitApiKeys: workspaces.limitApiKeys,
  limitMembers: workspaces.limitMembers,
  limitAttachmentMb: workspaces.limitAttachmentMb,
};

/** Every workspace, by name, with its usage and rates (#560). `viewerId` decides `isMember`. */
export async function listWorkspaces(viewerId: string): Promise<WorkspaceSummary[]> {
  const rows = db
    .select({
      id: workspaces.id,
      name: workspaces.name,
      createdAt: workspaces.createdAt,
      suspended: sql<boolean>`${workspaces.status} = 'suspended'`,
      statusChangedAt: workspaces.statusChangedAt,
      members: sql<number>`count(${workspaceMembers.userId})::int`,
      isMember: sql<boolean>`coalesce(bool_or(${workspaceMembers.userId} = ${viewerId}), false)`,
      limits: LIMIT_COLUMNS,
    })
    .from(workspaces)
    .leftJoin(workspaceMembers, eq(workspaceMembers.workspaceId, workspaces.id))
    .groupBy(workspaces.id)
    .orderBy(sql`lower(${workspaces.name})`, workspaces.id);
  return withSanitizedErrors(async () => {
    const [list, sending] = await Promise.all([rows, readSending()]);
    return list.map((workspace) =>
      Object.assign(workspace, { sending: sending.get(workspace.id) ?? NOTHING_SENT }),
    );
  });
}

/** Whether the account still owns the instance, read under the lock. */
async function ownsInstance(tx: Tx, userId: string): Promise<boolean> {
  const [row] = await tx
    .select({ isInstanceOwner: users.isInstanceOwner, disabledAt: users.disabledAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row !== undefined && row.isInstanceOwner && row.disabledAt === null;
}

/** Whether another workspace has this name: two alike could not be told apart in the switcher. */
async function nameTaken(tx: Tx, name: string, exceptId?: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(
      and(
        sql`lower(${workspaces.name}) = lower(${name})`,
        exceptId === undefined ? undefined : ne(workspaces.id, exceptId),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** The name's slug, with a random suffix when it is empty or taken. */
async function freeSlug(tx: Tx, name: string): Promise<string> {
  const slug = slugFromName(name);
  if (slug === "") return uniqueSlug(slug);
  const [row] = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.slug, slug))
    .limit(1);
  return row ? uniqueSlug(slug) : slug;
}

/** Logs a refusal at `warn`, IDs and the reason only, and answers it. */
function refuse(
  action: "create" | "rename" | "suspend" | "reactivate" | "limit",
  admin: WorkspaceAdmin,
  reason: WorkspaceRefusal,
  workspaceId?: string,
): WorkspaceActionResult {
  logger.warn("Workspace action refused", {
    action,
    actorId: admin.userId,
    workspaceId,
    reason,
  });
  return { ok: false, reason };
}

/** Creates a workspace owned by the instance owner, who is its first member. */
export async function createWorkspace(
  admin: WorkspaceAdmin,
  input: string,
): Promise<WorkspaceActionResult> {
  const { userId, ...audit } = admin;
  const name = normalizeWorkspaceName(input);
  if (name === null) return refuse("create", admin, "invalid_name");

  const workspaceId = generateId("ws");
  const refusal = await withOwnerLock(async (tx): Promise<WorkspaceRefusal | null> => {
    if (!(await ownsInstance(tx, userId))) return "not_instance_owner";
    if (await nameTaken(tx, name)) return "name_taken";
    await tx
      .insert(workspaces)
      .values({ id: workspaceId, name, slug: await freeSlug(tx, name) });
    await setMembership(tx, { workspaceId, userId, role: "owner" });
    await recordAuditEvent(
      {
        ...audit,
        workspaceId,
        action: "workspace.created",
        target: { type: "workspace", id: workspaceId, label: name },
      },
      tx,
    );
    return null;
  });
  if (refusal) return refuse("create", admin, refusal);
  logger.info("Workspace created", { workspaceId, actorId: userId });
  return { ok: true, workspaceId };
}

/**
 * Renames a workspace, one the instance owner does not belong to included:
 * its members see the event in their audit log. The slug never changes.
 */
export async function renameWorkspace(
  admin: WorkspaceAdmin,
  workspaceId: string,
  input: string,
): Promise<WorkspaceActionResult> {
  const { userId, ...audit } = admin;
  const name = normalizeWorkspaceName(input);
  if (name === null) return refuse("rename", admin, "invalid_name", workspaceId);

  const refusal = await withOwnerLock(async (tx): Promise<WorkspaceRefusal | null> => {
    if (!(await ownsInstance(tx, userId))) return "not_instance_owner";
    const [current] = await tx
      .select({ name: workspaces.name })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1);
    if (!current) return "not_found";
    if (current.name === name) return "unchanged";
    if (await nameTaken(tx, name, workspaceId)) return "name_taken";
    await tx.update(workspaces).set({ name }).where(eq(workspaces.id, workspaceId));
    await recordAuditEvent(
      {
        ...audit,
        workspaceId,
        action: "workspace.renamed",
        target: { type: "workspace", id: workspaceId, label: name },
        metadata: { from: current.name },
      },
      tx,
    );
    return null;
  });
  if (refusal) return refuse("rename", admin, refusal, workspaceId);
  logger.info("Workspace renamed", { workspaceId, actorId: userId });
  return { ok: true, workspaceId };
}

/**
 * Suspends a workspace, or reactivates it (#558), one the instance owner
 * does not belong to included. While suspended, every new send is refused
 * (`assertWorkspaceMaySend`) and the queue holds the emails it already
 * accepted (`fairDueEmailIds`); nothing is deleted and everything can
 * still be read. The default workspace is never suspended: it is the
 * instance owner's own.
 */
export async function setWorkspaceSuspended(
  admin: WorkspaceAdmin,
  workspaceId: string,
  suspended: boolean,
): Promise<WorkspaceActionResult> {
  const { userId, ...audit } = admin;
  const action = suspended ? "suspend" : "reactivate";
  if (workspaceId === DEFAULT_WORKSPACE_ID) {
    return refuse(action, admin, "default_workspace", workspaceId);
  }

  const status = suspended ? "suspended" : "active";
  const refusal = await withOwnerLock(async (tx): Promise<WorkspaceRefusal | null> => {
    if (!(await ownsInstance(tx, userId))) return "not_instance_owner";
    const [current] = await tx
      .select({ name: workspaces.name, status: workspaces.status })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1);
    if (!current) return "not_found";
    if (current.status === status) return "status_unchanged";
    await tx
      .update(workspaces)
      .set({ status, statusChangedAt: sql`NOW()` })
      .where(eq(workspaces.id, workspaceId));
    await recordAuditEvent(
      {
        ...audit,
        workspaceId,
        action: suspended ? "workspace.suspended" : "workspace.reactivated",
        target: { type: "workspace", id: workspaceId, label: current.name },
      },
      tx,
    );
    return null;
  });
  if (refusal) return refuse(action, admin, refusal, workspaceId);
  logger.info(suspended ? "Workspace suspended" : "Workspace reactivated", {
    workspaceId,
    actorId: userId,
  });
  return { ok: true, workspaceId };
}

/**
 * Sets every limit of a workspace at once (#559), one the instance owner
 * does not belong to included, and the default one too. An empty field is
 * no limit. A limit below what the workspace already has removes nothing:
 * it refuses the next addition. The audit event holds only the limits that
 * changed, with their old and new values.
 */
export async function setWorkspaceLimits(
  admin: WorkspaceAdmin,
  workspaceId: string,
  form: WorkspaceLimitsForm,
): Promise<WorkspaceActionResult> {
  const { userId, ...audit } = admin;
  const limits = parseWorkspaceLimits(form);
  if (limits === null) return refuse("limit", admin, "invalid_limits", workspaceId);

  const refusal = await withOwnerLock(async (tx): Promise<WorkspaceRefusal | null> => {
    if (!(await ownsInstance(tx, userId))) return "not_instance_owner";
    const [current] = await tx
      .select({ name: workspaces.name, limits: LIMIT_COLUMNS })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1);
    if (!current) return "not_found";
    const changes = changedLimits(current.limits, limits);
    if (changes === null) return "limits_unchanged";
    await tx.update(workspaces).set(limits).where(eq(workspaces.id, workspaceId));
    await recordAuditEvent(
      {
        ...audit,
        workspaceId,
        action: "workspace.limits_changed",
        target: { type: "workspace", id: workspaceId, label: current.name },
        metadata: changes,
      },
      tx,
    );
    return null;
  });
  if (refusal) return refuse("limit", admin, refusal, workspaceId);
  logger.info("Workspace limits changed", { workspaceId, actorId: userId, ...limits });
  return { ok: true, workspaceId };
}
