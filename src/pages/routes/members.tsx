import { BaseLayout } from "../layouts/base.tsx";
import { ExportCsvLink } from "../components/export-csv-link.tsx";
import { FlashMessage } from "../components/flash-message.tsx";
import { TimeDisplay } from "../components/time-display.tsx";
import {
  allowedMemberActions,
  memberActionRefusal,
  type MemberParty,
} from "../../modules/workspaces/services/member-policy.service.ts";
import type { MemberSummary } from "../../modules/workspaces/types/member.types.ts";

/** Props for the Members page (#533). */
interface MembersPageProps {
  /** The members of the current workspace, first joined first. */
  members: MemberSummary[];
  /** The current workspace, which the rules depend on. */
  workspaceId: string;
  /** The signed-in member: each row gets only the buttons it may use. */
  viewer: MemberParty;
  /** Whether the Invitations page is open here (the default workspace only, for now). */
  canInvite: boolean;
  /** Optional flash message (after an action). */
  flash?: { message: string; type: "success" | "error" };
}

/** Shared table header cell styling. */
const TH_CLASS = "text-left px-4 py-3 font-medium text-gray-500 dark:text-gray-400";

/** Small text button inside a row's action forms. */
const ACTION_BUTTON =
  "text-xs font-medium text-gray-600 dark:text-gray-300 hover:text-gray-900 dark:hover:text-gray-100";

/** Small destructive text button. */
const DANGER_BUTTON =
  "text-xs font-medium text-red-600 dark:text-red-400 hover:text-red-800 dark:hover:text-red-300";

/** The role badge's colors. */
const ROLE_CLASS: Record<MemberSummary["role"], string> = {
  owner: "bg-violet-50 text-violet-700 dark:bg-violet-950 dark:text-violet-300",
  admin: "bg-blue-50 text-blue-700 dark:bg-blue-950 dark:text-blue-300",
  member: "bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400",
};

/** The forms of what the viewer may do to one member. */
function MemberActions({
  member,
  viewer,
  workspaceId,
}: {
  member: MemberSummary;
  viewer: MemberParty;
  workspaceId: string;
}) {
  const actions = allowedMemberActions(workspaceId, viewer, member);
  if (actions.length === 0) {
    return <span class="text-xs text-gray-400 dark:text-gray-500">None</span>;
  }
  const base = `/dashboard/members/${member.id}`;
  /** An owner can become either; an admin or a member the other one. */
  const roles = (["admin", "member"] as const).filter((role) => role !== member.role);
  return (
    <div class="flex flex-wrap items-start gap-3">
      {actions.includes("change_role") &&
        roles.map((role) => (
          <form method="POST" action={`${base}/role`}>
            <input type="hidden" name="role" value={role} />
            <button type="submit" class={ACTION_BUTTON}>
              {role === "admin" ? "Make admin" : "Make member"}
            </button>
          </form>
        ))}
      {actions.includes("make_owner") && (
        <details>
          <summary class={`${ACTION_BUTTON} cursor-pointer`}>Make owner</summary>
          <form method="POST" action={`${base}/owner`} class="mt-2 space-y-2">
            <p class="text-xs text-gray-500 dark:text-gray-400 max-w-xs">
              Owners manage every member, you included. Confirm with your password.
            </p>
            <input
              type="password"
              name="password"
              required
              autocomplete="current-password"
              aria-label="Your password"
              placeholder="Your password"
              class="w-56 px-2 py-1 rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs"
            />
            <button type="submit" class={`${DANGER_BUTTON} block`}>
              Make owner
            </button>
          </form>
        </details>
      )}
      {actions.includes("remove") && (
        <form method="POST" action={`${base}/remove`}>
          <button
            type="submit"
            class={DANGER_BUTTON}
            data-confirm="Remove this member from the workspace? The API keys they created here stop working. Their account and other workspaces are not affected."
          >
            Remove
          </button>
        </form>
      )}
    </div>
  );
}

/**
 * Members page (#533, admins and owners): who belongs to the current
 * workspace, with which role, and the actions the viewer may take on each.
 * Every dynamic value is escaped.
 */
export function MembersPage({
  members,
  workspaceId,
  viewer,
  canInvite,
  flash,
}: MembersPageProps) {
  const canLeave = memberActionRefusal("leave", workspaceId, viewer, viewer) === null;
  return (
    <BaseLayout title="Members" activeNav="members">
      <div class="flex items-center justify-between mb-6">
        <h1 class="text-xl font-semibold">Members</h1>
        <div class="flex items-center gap-4">
          <ExportCsvLink path="/dashboard/members/export.csv" />
          {canInvite && (
            <a
              href="/dashboard/invitations"
              class="px-4 py-2 bg-gray-900 dark:bg-gray-100 text-white dark:text-gray-900 text-sm font-medium rounded-lg hover:bg-gray-800 dark:hover:bg-gray-200 transition-colors"
            >
              Invitations
            </a>
          )}
        </div>
      </div>

      {flash != null && <FlashMessage message={flash.message} type={flash.type} />}

      <p class="text-xs text-gray-500 dark:text-gray-400 mb-4">
        Who can work in this workspace. Owners manage everyone and are the only ones who
        change roles; admins remove members. A workspace always keeps at least one active
        owner.
      </p>

      <div class="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-lg overflow-hidden">
        <table class="w-full text-sm">
          <thead>
            <tr class="border-b border-gray-200 dark:border-gray-800">
              <th class={TH_CLASS}>Name</th>
              <th class={TH_CLASS}>Email</th>
              <th class={TH_CLASS}>Role</th>
              <th class={TH_CLASS}>Joined</th>
              <th class={TH_CLASS}>Actions</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-gray-100 dark:divide-gray-800">
            {members.map((member) => (
              <tr class="hover:bg-gray-50 dark:hover:bg-gray-800/50 transition-colors align-top">
                <td class="px-4 py-3 font-medium text-gray-900 dark:text-gray-100">
                  <span safe>{member.name ?? "(no name)"}</span>
                  {member.id === viewer.id && (
                    <span class="ml-2 text-xs font-normal text-gray-500 dark:text-gray-400">
                      (you)
                    </span>
                  )}
                </td>
                <td class="px-4 py-3 text-gray-600 dark:text-gray-300" safe>
                  {member.email}
                </td>
                <td class="px-4 py-3">
                  <span
                    class={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${ROLE_CLASS[member.role]}`}
                  >
                    {member.role}
                  </span>
                  {member.disabled && (
                    <span class="ml-2 inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300">
                      Deactivated
                    </span>
                  )}
                </td>
                <td class="px-4 py-3 text-gray-500 dark:text-gray-400 whitespace-nowrap">
                  <TimeDisplay value={member.joinedAt} />
                </td>
                <td class="px-4 py-3">
                  <MemberActions
                    member={member}
                    viewer={viewer}
                    workspaceId={workspaceId}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {canLeave && (
        <form method="POST" action="/dashboard/members/leave" class="mt-6">
          <button
            type="submit"
            class={DANGER_BUTTON}
            data-confirm="Leave this workspace? You lose access to it at once, and the API keys you created here stop working."
          >
            Leave workspace
          </button>
        </form>
      )}
    </BaseLayout>
  );
}
