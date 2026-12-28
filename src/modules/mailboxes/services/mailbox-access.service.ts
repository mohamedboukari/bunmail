import { eq } from "drizzle-orm";
import { config } from "../../../config.ts";
import { db } from "../../../db/index.ts";
import { workspaces } from "../../workspaces/models/workspace.schema.ts";

/**
 * Where the Mailboxes page exists (#574). One mailbox server belongs to one
 * workspace (`MAILBOX_WORKSPACE_ID`): for every other workspace, and
 * without a mailbox server, the page and its routes do not exist.
 */

/** Whether `workspaceId` is the workspace of the configured mailbox server. */
export function hasMailboxServer(workspaceId: string): boolean {
  return config.mailbox !== null && config.mailbox.workspaceId === workspaceId;
}

/**
 * The configured workspace when it does not exist, for a boot warning: the
 * page would then show in no workspace, with no hint why. `null` when all
 * is well, or without a mailbox server.
 */
export async function missingMailboxWorkspace(): Promise<string | null> {
  if (config.mailbox === null) return null;
  const { workspaceId } = config.mailbox;
  const [found] = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  return found ? null : workspaceId;
}
