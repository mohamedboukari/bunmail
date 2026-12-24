import { and, eq, lt } from "drizzle-orm";
import { db } from "../../../db/index.ts";
import { logger } from "../../../utils/logger.ts";
import { apiKeys } from "../../api-keys/models/api-key.schema.ts";
import { workspaces } from "../../workspaces/models/workspace.schema.ts";
import { WorkspaceSuspendedError } from "../errors.ts";
import { emails } from "../models/email.schema.ts";

/**
 * What a suspended workspace (#558) means for sending. The other half is
 * in the queue's claim (`fairDueEmailIds`), which leaves the emails of a
 * suspended workspace where they are.
 */

/**
 * Refuses a new send, or a change that sends, when the key's workspace is
 * suspended. Read just before the insert, without a lock: a send that
 * races the suspension is stored, but the queue then holds it.
 *
 * @throws WorkspaceSuspendedError
 */
export async function assertWorkspaceMaySend(
  apiKeyId: string,
  ids: { id: string },
): Promise<void> {
  const [workspace] = await db
    .select({ id: workspaces.id, status: workspaces.status })
    .from(apiKeys)
    .innerJoin(workspaces, eq(workspaces.id, apiKeys.workspaceId))
    .where(eq(apiKeys.id, apiKeyId));
  if (workspace?.status !== "suspended") return;
  logger.warn("Send blocked: workspace suspended", {
    ...ids,
    apiKeyId,
    workspaceId: workspace.id,
  });
  throw new WorkspaceSuspendedError();
}

/**
 * Whether a claimed email was due while its workspace was suspended, so it
 * is only sent now because the workspace was reactivated. `next_attempt_at`
 * is still the time it was due: a claim does not change it.
 */
export async function wasHeldBySuspension(emailId: string): Promise<boolean> {
  const [held] = await db
    .select({ id: emails.id })
    .from(emails)
    .innerJoin(workspaces, eq(workspaces.id, emails.workspaceId))
    .where(
      and(
        eq(emails.id, emailId),
        eq(workspaces.status, "active"),
        lt(emails.nextAttemptAt, workspaces.statusChangedAt),
      ),
    );
  return held !== undefined;
}
