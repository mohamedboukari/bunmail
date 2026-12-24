import { and, eq } from "drizzle-orm";
import { db } from "../../../db/index.ts";
import { logger } from "../../../utils/logger.ts";
import { recordAuditEvent } from "../../audit/services/audit.service.ts";
import type { AuditContext } from "../../audit/types/audit.types.ts";
import { withSanitizedErrors } from "../../users/errors.ts";
import { sessions } from "../../users/models/session.schema.ts";
import { workspaceMembers, workspaces } from "../models/workspace.schema.ts";

/** The session that switches, with who acts for the audit log. */
export interface SwitchingSession extends AuditContext {
  /** `users.id` of the signed-in account. */
  userId: string;
  sessionId: string;
  /** The workspace it works in now. */
  workspaceId: string;
}

/**
 * Makes `targetId` the workspace this one session works in (#534); the
 * account's other sessions stay where they are.
 *
 * A workspace the account does not belong to and one that does not exist
 * are the same `not_found`: the answer never tells which workspaces the
 * instance has. The membership row is locked while the session is written,
 * so a removal at the same moment comes before or after, never between.
 *
 * Recorded in the workspace that is entered, without the one that was
 * left: its admins must not learn where else the account belongs.
 */
export async function switchWorkspace(
  session: SwitchingSession,
  targetId: string,
): Promise<"switched" | "unchanged" | "not_found"> {
  const { userId, sessionId, workspaceId: from, ...audit } = session;
  const result = await withSanitizedErrors(() =>
    db.transaction(async (tx) => {
      const [target] = await tx
        .select({ id: workspaces.id, name: workspaces.name })
        .from(workspaceMembers)
        .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
        .where(
          and(
            eq(workspaceMembers.userId, userId),
            eq(workspaceMembers.workspaceId, targetId),
          ),
        )
        .for("share", { of: workspaceMembers });
      if (!target) return "not_found";
      if (target.id === from) return "unchanged";

      await tx
        .update(sessions)
        .set({ workspaceId: target.id })
        .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)));
      await recordAuditEvent(
        {
          ...audit,
          workspaceId: target.id,
          action: "workspace.switched",
          target: { type: "workspace", id: target.id, label: target.name },
        },
        tx,
      );
      return "switched";
    }),
  );
  if (result === "not_found") {
    logger.warn("Workspace switch refused", { userId, sessionId, reason: result });
  } else if (result === "switched") {
    logger.info("Workspace switched", { userId, sessionId, from, workspaceId: targetId });
  }
  return result;
}
