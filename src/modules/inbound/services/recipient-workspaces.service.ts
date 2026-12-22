import { findWorkspaceOfDomain } from "../../domains/services/domain-workspace.service.ts";
import { DEFAULT_WORKSPACE_ID } from "../../workspaces/types/workspace.types.ts";

/**
 * Splits the envelope recipients of a received message by the workspace
 * that owns each recipient's domain (#521), keeping their order. A message
 * sent to addresses of two workspaces was received by both: each gets its
 * own copy, listing only its own recipients, so a BCC recipient never shows
 * to the other workspace. The message's own `To:` and `Cc:` headers stay
 * readable in both, as in any copy of an email.
 *
 * A recipient on a domain that is not registered (accepted only with
 * `SMTP_RECIPIENT_VALIDATION` off) belongs to the default workspace, as
 * does a message left with no recipient at all: received mail is never
 * dropped here.
 *
 * Each distinct domain is looked up once.
 */
export async function groupRecipientsByWorkspace(
  recipients: readonly string[],
  workspaceOf: (domain: string) => Promise<string | undefined> = findWorkspaceOfDomain,
): Promise<Map<string, string[]>> {
  const workspaceByDomain = new Map<string, string>();
  const groups = new Map<string, string[]>();
  for (const recipient of recipients) {
    const domain = recipient.slice(recipient.lastIndexOf("@") + 1);
    let workspaceId = workspaceByDomain.get(domain);
    if (workspaceId === undefined) {
      workspaceId = (await workspaceOf(domain)) ?? DEFAULT_WORKSPACE_ID;
      workspaceByDomain.set(domain, workspaceId);
    }
    const group = groups.get(workspaceId);
    if (group) group.push(recipient);
    else groups.set(workspaceId, [recipient]);
  }
  if (groups.size === 0) groups.set(DEFAULT_WORKSPACE_ID, []);
  return groups;
}
