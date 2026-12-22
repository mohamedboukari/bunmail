import type { DashboardAuth, UserRole } from "../../modules/users/types/user.types.ts";
import { maskEmail } from "../../utils/redact.ts";
import type { CreatorNames } from "../components/created-by.tsx";
import { roleAtLeast } from "../guards.tsx";
import { workspaceAdminIds } from "../../modules/workspaces/services/membership.service.ts";
import * as memberAdminService from "../../modules/workspaces/services/member-admin.service.ts";

/* ─── Record ownership helpers (#219) ─── */

/**
 * The signed-in account acting on API keys and templates (#219): id, role
 * and workspace from the guard's `auth`. The services scope a member to
 * its own records and admins and the owner to their workspace's (#527).
 */
export function recordActorOf(auth: DashboardAuth): {
  id: string;
  role: UserRole;
  workspaceId: string;
} {
  return { id: auth.user.id, role: auth.user.role, workspaceId: auth.workspaceId };
}

/** Admins and the owner manage every key and template (#219). */
export function managesAll(auth: DashboardAuth): boolean {
  return roleAtLeast(auth.user.role, "admin");
}

/** What the pages need to know about the accounts that created records (#219). */
interface CreatorDirectory {
  /** "Created by" labels by `users.id`. */
  names: CreatorNames;
  /** Active admins and owners of the current workspace (#532): only their keys may be made admin. */
  adminIds: ReadonlySet<string>;
}

/**
 * The members of the current workspace, for the "Created by" columns and
 * the admin toggle (#219). Accounts of other workspaces are never read
 * (#533): a creator who left shows as a former member. The label is the account's name; without one, admins and the
 * owner see the email and a member a masked one (`a***@example.com`), so
 * members do not learn teammates' full addresses.
 */
export async function creatorDirectory(auth: DashboardAuth): Promise<CreatorDirectory> {
  const [members, adminIds] = await Promise.all([
    memberAdminService.listMembers(auth.workspaceId),
    workspaceAdminIds(auth.workspaceId),
  ]);
  const fullEmails = managesAll(auth);
  return {
    names: new Map(
      members.map((member) => [
        member.id,
        member.name ?? (fullEmails ? member.email : maskEmail(member.email)),
      ]),
    ),
    adminIds,
  };
}

/** The "Created by" labels alone (see `creatorDirectory`). */
export async function creatorNames(auth: DashboardAuth): Promise<CreatorNames> {
  return (await creatorDirectory(auth)).names;
}
