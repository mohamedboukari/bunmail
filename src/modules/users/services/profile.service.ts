import { eq, sql } from "drizzle-orm";
import { db } from "../../../db/index.ts";
import { recordAuditEvent } from "../../audit/services/audit.service.ts";
import type { AuditClient } from "../../audit/types/audit.types.ts";
import { withSanitizedErrors } from "../errors.ts";
import { users } from "../models/user.schema.ts";
import { inviteNameProblem } from "./invite-policy.service.ts";

/** What saving a name did, or why it was refused. */
export type SaveNameResult = "saved" | "removed" | "unchanged" | "invalid_name";

/** The account's display name, `null` when it has none. */
export async function getOwnName(userId: string): Promise<string | null> {
  const [row] = await withSanitizedErrors(() =>
    db.select({ name: users.name }).from(users).where(eq(users.id, userId)).limit(1),
  );
  return row?.name ?? null;
}

/**
 * Sets the account's own display name (#546), under the rules of the
 * invitation form; a blank one removes it, and the email address is shown
 * instead. Only for the signed-in account: the caller passes its own id.
 *
 * The change and its audit event commit together. The event never carries
 * the name, old or new; saving the same name again records nothing.
 */
export async function saveOwnName(
  userId: string,
  input: string,
  client: AuditClient,
): Promise<SaveNameResult> {
  const name = input.trim() || null;
  if (name !== null && inviteNameProblem(name) !== null) return "invalid_name";

  return withSanitizedErrors(() =>
    db.transaction(async (tx) => {
      const [current] = await tx
        .select({ name: users.name })
        .from(users)
        .where(eq(users.id, userId))
        .for("no key update");
      if (!current || current.name === name) return "unchanged";

      await tx
        .update(users)
        .set({ name, updatedAt: sql`now()` })
        .where(eq(users.id, userId));
      await recordAuditEvent(
        {
          action: "user.name.changed",
          actor: { type: "user", id: userId },
          ...client,
          target: { type: "user", id: userId },
          metadata: { removed: name === null },
        },
        tx,
      );
      return name === null ? "removed" : "saved";
    }),
  );
}
