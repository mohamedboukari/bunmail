import type { UserRole } from "../../users/types/user.types.ts";
import type { MemberAction, MemberRefusal } from "../types/member.types.ts";
import { DEFAULT_WORKSPACE_ID } from "../types/workspace.types.ts";

/**
 * Rules for the members of one workspace (#533): who may change a role,
 * make another owner, remove a member or leave. The database side lives in
 * `member-admin.service.ts`, which applies these rules to the live rows;
 * the Members page uses them only to decide which buttons to show.
 *
 * - An owner manages everyone, other owners included; an admin removes
 *   members; a member manages nobody. Only an owner changes roles.
 * - Nobody changes their own role or removes themselves: they leave.
 * - The instance owner always owns the default workspace: it is never
 *   demoted there, removed from it, and cannot leave it. In any other
 *   workspace it is a member like the rest.
 * - A workspace always keeps an active owner. That needs the other
 *   members, so the service checks it.
 *
 * Pure: no I/O, no config, so it unit-tests without mocks.
 */

/** The member acting, or being acted on, as the rules see it. */
export interface MemberParty {
  /** `users.id`. */
  id: string;
  /** Its role in this workspace. */
  role: UserRole;
  isInstanceOwner: boolean;
  /** True when the account is deactivated. */
  disabled: boolean;
}

/** The actions one member takes on another, in the order the page shows them. */
const ACTIONS = ["change_role", "make_owner", "remove"] as const;

/** Whether `actorRole` may end the membership of a `targetRole` member. */
function canRemove(actorRole: UserRole, targetRole: UserRole): boolean {
  return actorRole === "owner" || (actorRole === "admin" && targetRole === "member");
}

/**
 * Why `actor` may not perform `action` on `target` in `workspaceId`, or
 * `null` when the rules allow it. The requested role, the password and
 * whether an active owner remains are checked by the service.
 */
export function memberActionRefusal(
  action: Exclude<MemberAction, "name_owner">,
  workspaceId: string,
  actor: MemberParty,
  target: MemberParty,
): MemberRefusal | null {
  /** Last of the checks: who may act comes first, so a refusal tells no more than that. */
  const keepsOwnership =
    workspaceId === DEFAULT_WORKSPACE_ID && target.isInstanceOwner
      ? "instance_owner"
      : null;
  if (action === "leave") return actor.id === target.id ? keepsOwnership : "self";
  if (actor.id === target.id) return "self";
  switch (action) {
    case "change_role":
      return actor.role === "owner" ? keepsOwnership : "role_not_allowed";
    case "make_owner":
      if (actor.role !== "owner") return "role_not_allowed";
      if (target.role === "owner") return "unchanged";
      return target.disabled ? "account_disabled" : null;
    case "remove":
      return canRemove(actor.role, target.role) ? keepsOwnership : "role_not_allowed";
  }
}

/**
 * The actions `actor` may use on `target` right now, for the Members page:
 * only these get a button. The service checks everything again on submit.
 */
export function allowedMemberActions(
  workspaceId: string,
  actor: MemberParty,
  target: MemberParty,
): Array<(typeof ACTIONS)[number]> {
  return ACTIONS.filter(
    (action) => memberActionRefusal(action, workspaceId, actor, target) === null,
  );
}
