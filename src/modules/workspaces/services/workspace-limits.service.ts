import { and, count, eq, sql } from "drizzle-orm";
import { logger } from "../../../utils/logger.ts";
import { apiKeys } from "../../api-keys/models/api-key.schema.ts";
import { domains } from "../../domains/models/domain.schema.ts";
import type { Tx } from "../../users/types/user.types.ts";
import { WorkspaceLimitReachedError, type LimitedResource } from "../errors.ts";
import { workspaceMembers, workspaces } from "../models/workspace.schema.ts";
import type { WorkspaceLimitName } from "../types/workspace-limits.types.ts";

/**
 * The limits on what a workspace may have (#559): domains, active API keys
 * and members. Each check locks the workspace's row in the transaction that
 * adds the item, so parallel requests are counted one after the other. The
 * lock does not block sends: their foreign-key checks take a weaker one.
 *
 * A limit below what the workspace already has removes nothing; it only
 * refuses the next addition. The limits on sending are in the emails
 * module (`workspace-send-limit.service.ts`).
 */

/** Locks the workspace's row and reads one limit of it. */
async function lockLimit(
  tx: Tx,
  workspaceId: string,
  name: Extract<WorkspaceLimitName, "limitDomains" | "limitApiKeys" | "limitMembers">,
): Promise<number | null> {
  const [row] = await tx
    .select({ limit: workspaces[name] })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .for("no key update");
  return row?.limit ?? null;
}

/** Logs the refusal and throws it. */
function refuse(resource: LimitedResource, workspaceId: string, limit: number): never {
  logger.warn("Workspace limit reached", { workspaceId, resource, limit });
  throw new WorkspaceLimitReachedError(resource, limit);
}

/** Refuses one more domain when the workspace is at its limit. */
export async function assertDomainCapacity(tx: Tx, workspaceId: string): Promise<void> {
  const limit = await lockLimit(tx, workspaceId, "limitDomains");
  if (limit === null) return;
  const [row] = await tx
    .select({ n: count() })
    .from(domains)
    .where(eq(domains.workspaceId, workspaceId));
  if ((row?.n ?? 0) >= limit) refuse("domains", workspaceId, limit);
}

/** Refuses one more API key when the workspace is at its limit; revoked keys do not count. */
export async function assertApiKeyCapacity(tx: Tx, workspaceId: string): Promise<void> {
  const limit = await lockLimit(tx, workspaceId, "limitApiKeys");
  if (limit === null) return;
  const [row] = await tx
    .select({ n: count() })
    .from(apiKeys)
    .where(and(eq(apiKeys.workspaceId, workspaceId), eq(apiKeys.isActive, true)));
  if ((row?.n ?? 0) >= limit) refuse("api_keys", workspaceId, limit);
}

/**
 * The member limit when the workspace has no place for one more account,
 * else `null`. `reserved` is the number of places held by pending
 * invitations; accepting one passes 0, its place was counted when it was
 * sent. It answers instead of throwing: an invitation refusal is a result.
 */
export async function memberLimitReached(
  tx: Tx,
  workspaceId: string,
  reserved: () => Promise<number> = async () => 0,
): Promise<number | null> {
  const limit = await lockLimit(tx, workspaceId, "limitMembers");
  if (limit === null) return null;
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(workspaceMembers)
    .where(eq(workspaceMembers.workspaceId, workspaceId));
  return (row?.n ?? 0) + (await reserved()) >= limit ? limit : null;
}
