import { BaseLayout } from "../layouts/base.tsx";
import { FlashMessage } from "../components/flash-message.tsx";
import { TimeDisplay } from "../components/time-display.tsx";
import { SwitchForm } from "../components/workspace-switcher.tsx";
import {
  DEFAULT_WORKSPACE_ID,
  type WorkspaceSummary,
} from "../../modules/workspaces/types/workspace.types.ts";
import {
  WORKSPACE_LIMIT_NAMES,
  type WorkspaceLimitName,
} from "../../modules/workspaces/types/workspace-limits.types.ts";
import { maxOfLimit } from "../../modules/workspaces/services/workspace-limit-values.ts";
import {
  formatRate,
  sendingRates,
} from "../../modules/workspaces/services/sending-rates.ts";
import { INVITE_NAME_MAX_LENGTH } from "../../modules/users/services/invite-policy.service.ts";

/** Props for the Workspaces page (#534). */
interface WorkspacesPageProps {
  /** Every workspace, by name. */
  workspaces: WorkspaceSummary[];
  /** The one the viewer works in. */
  currentId: string;
  /** Optional flash message (after an action). */
  flash?: { message: string; type: "success" | "error" };
}

/** Shared table header cell styling. */
const TH_CLASS = "text-left px-4 py-3 font-medium text-gray-500 dark:text-gray-400";

/** Small text button inside a row. */
const ACTION_BUTTON =
  "text-xs font-medium text-gray-600 dark:text-gray-300 hover:text-gray-900 dark:hover:text-gray-100";

/** Opens a workspace the viewer belongs to; the others only say why not. */
function OpenAction({
  workspace,
  currentId,
}: {
  workspace: WorkspaceSummary;
  currentId: string;
}) {
  if (workspace.id === currentId) {
    return <span class="text-xs text-gray-400 dark:text-gray-500">Current</span>;
  }
  if (!workspace.isMember) {
    return <span class="text-xs text-gray-400 dark:text-gray-500">Not a member</span>;
  }
  return <SwitchForm workspaceId={workspace.id} label="Open" class={ACTION_BUTTON} />;
}

/**
 * Suspends a workspace, or reactivates it (#558). The default one has no
 * button: it is never suspended.
 */
function StatusAction({ workspace }: { workspace: WorkspaceSummary }) {
  if (workspace.id === DEFAULT_WORKSPACE_ID) return "";
  const path = `/dashboard/workspaces/${encodeURIComponent(workspace.id)}`;
  if (workspace.suspended) {
    return (
      <form method="POST" action={`${path}/reactivate`}>
        <button
          type="submit"
          class={ACTION_BUTTON}
          data-confirm="Reactivate this workspace? It can send again. The emails held meanwhile are sent, except those too old to be useful."
        >
          Reactivate
        </button>
      </form>
    );
  }
  return (
    <form method="POST" action={`${path}/suspend`}>
      <button
        type="submit"
        class="text-xs font-medium text-red-600 dark:text-red-400 hover:text-red-800 dark:hover:text-red-300"
        data-confirm="Suspend this workspace? It cannot send any more, and its waiting emails are held. Its data stays, and it still receives mail."
      >
        Suspend
      </button>
    </form>
  );
}

/** What each limit is called on the page. */
const LIMIT_LABELS: Record<WorkspaceLimitName, string> = {
  limitDailyRecipients: "Recipients per day (UTC)",
  limitMonthlyRecipients: "Recipients per month (UTC)",
  limitDomains: "Domains",
  limitApiKeys: "Active API keys",
  limitMembers: "Members and pending invitations",
  limitAttachmentMb: "Attachments per email, in MB",
};

/** Shows and sets the limits of a workspace (#559). An empty field is no limit. */
function LimitsForm({ workspace }: { workspace: WorkspaceSummary }) {
  const set = WORKSPACE_LIMIT_NAMES.filter((name) => workspace.limits[name] !== null);
  return (
    <details>
      <summary class={`${ACTION_BUTTON} cursor-pointer`} safe>
        {set.length === 0 ? "Limits" : `Limits (${set.length})`}
      </summary>
      <form
        method="POST"
        action={`/dashboard/workspaces/${encodeURIComponent(workspace.id)}/limits`}
        class="mt-2 grid gap-2 w-80"
      >
        {WORKSPACE_LIMIT_NAMES.map((name) => (
          <label class="flex items-center justify-between gap-3 text-xs text-gray-600 dark:text-gray-300">
            <span safe>{LIMIT_LABELS[name]}</span>
            <input
              type="number"
              name={name}
              min="1"
              max={maxOfLimit(name)}
              step="1"
              inputmode="numeric"
              autocomplete="off"
              placeholder="No limit"
              value={workspace.limits[name]?.toString() ?? ""}
              class="w-28 px-2 py-1 rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs"
            />
          </label>
        ))}
        <p class="text-xs text-gray-500 dark:text-gray-400">
          Empty means no limit. A limit below what the workspace already has removes
          nothing: it refuses the next one.
        </p>
        <button type="submit" class={`${ACTION_BUTTON} justify-self-start`}>
          Save limits
        </button>
      </form>
    </details>
  );
}

/** One rate of a workspace, in red with the word "high" when it needs a look. */
function Rate({ label, value, high }: { label: string; value: string; high: boolean }) {
  return (
    <p class={high ? "font-medium text-red-600 dark:text-red-400" : ""} safe>
      {`${label} ${value}${high ? " (high)" : ""}`}
    </p>
  );
}

/** What a workspace sent and what came back (#560): counts only. */
function SendingCell({ workspace }: { workspace: WorkspaceSummary }) {
  const { today, thisMonth, last30Days } = workspace.sending;
  const rates = sendingRates(last30Days);
  return (
    <div class="text-xs space-y-0.5">
      <p safe>{`${last30Days.recipients.toLocaleString()} recipients`}</p>
      <Rate
        label="Bounces"
        value={formatRate(rates.bounceRate, 1)}
        high={rates.bounceRateHigh}
      />
      <Rate
        label="Complaints"
        value={formatRate(rates.complaintRate, 2)}
        high={rates.complaintRateHigh}
      />
      <p class="text-gray-400 dark:text-gray-500" safe>
        {`Today ${today.toLocaleString()}, this month ${thisMonth.toLocaleString()}`}
      </p>
    </div>
  );
}

/**
 * Workspaces page (#534, instance owner only): every workspace with its
 * number of members and what it sent (#560), a form to create one, and to
 * rename, suspend and limit (#559) each. What is in a workspace is never
 * shown here, only counts. Every dynamic value is escaped.
 */
export function WorkspacesPage({ workspaces, currentId, flash }: WorkspacesPageProps) {
  return (
    <BaseLayout title="Workspaces" activeNav="workspaces">
      <h1 class="text-xl font-semibold mb-6">Workspaces</h1>

      {flash != null && <FlashMessage message={flash.message} type={flash.type} />}

      <div class="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-lg p-4 mb-6">
        <form method="POST" action="/dashboard/workspaces" class="flex flex-wrap gap-3">
          <input
            type="text"
            name="name"
            required
            maxlength={INVITE_NAME_MAX_LENGTH}
            autocomplete="off"
            aria-label="Name of the new workspace"
            placeholder="Name of the new workspace"
            class="flex-1 min-w-[240px] px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 text-sm focus:outline-hidden focus:ring-2 focus:ring-gray-400 dark:focus:ring-gray-500 focus:border-transparent"
          />
          <button
            type="submit"
            class="px-4 py-2 bg-gray-900 dark:bg-gray-100 text-white dark:text-gray-900 text-sm font-medium rounded-lg hover:bg-gray-800 dark:hover:bg-gray-200 transition-colors whitespace-nowrap"
          >
            Create workspace
          </button>
        </form>
        <p class="text-xs text-gray-500 dark:text-gray-400 mt-2">
          A workspace has its own domains, API keys, emails and members, and shares none
          of them. You become its owner: open it to add a domain and invite people. A
          workspace can be renamed or suspended, but not deleted.
        </p>
      </div>

      <div class="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-lg overflow-hidden">
        <table class="w-full text-sm">
          <thead>
            <tr class="border-b border-gray-200 dark:border-gray-800">
              <th class={TH_CLASS}>Name</th>
              <th class={TH_CLASS}>Members</th>
              <th class={TH_CLASS}>Last 30 days</th>
              <th class={TH_CLASS}>Created</th>
              <th class={TH_CLASS}>Actions</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-gray-100 dark:divide-gray-800">
            {workspaces.map((workspace) => (
              <tr class="hover:bg-gray-50 dark:hover:bg-gray-800/50 transition-colors align-top">
                <td class="px-4 py-3 font-medium text-gray-900 dark:text-gray-100 break-words">
                  <span safe>{workspace.name}</span>
                  {workspace.suspended && (
                    <p class="text-xs font-normal text-red-600 dark:text-red-400 mt-0.5">
                      Suspended{" "}
                      {workspace.statusChangedAt !== null && (
                        <TimeDisplay value={workspace.statusChangedAt} />
                      )}
                    </p>
                  )}
                </td>
                <td class="px-4 py-3 text-gray-600 dark:text-gray-300">
                  {workspace.members}
                </td>
                <td class="px-4 py-3 text-gray-600 dark:text-gray-300 whitespace-nowrap">
                  <SendingCell workspace={workspace} />
                </td>
                <td class="px-4 py-3 text-gray-500 dark:text-gray-400 whitespace-nowrap">
                  <TimeDisplay value={workspace.createdAt} />
                </td>
                <td class="px-4 py-3">
                  <div class="flex flex-wrap items-baseline gap-3">
                    <OpenAction workspace={workspace} currentId={currentId} />
                    <StatusAction workspace={workspace} />
                    <details>
                      <summary class={`${ACTION_BUTTON} cursor-pointer`}>Rename</summary>
                      <form
                        method="POST"
                        action={`/dashboard/workspaces/${encodeURIComponent(workspace.id)}/rename`}
                        class="mt-2 flex flex-wrap items-center gap-2"
                      >
                        <input
                          type="text"
                          name="name"
                          required
                          maxlength={INVITE_NAME_MAX_LENGTH}
                          autocomplete="off"
                          aria-label="New name"
                          value={workspace.name}
                          class="w-56 px-2 py-1 rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs"
                        />
                        <button type="submit" class={ACTION_BUTTON}>
                          Save
                        </button>
                      </form>
                    </details>
                    <LimitsForm workspace={workspace} />
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </BaseLayout>
  );
}
