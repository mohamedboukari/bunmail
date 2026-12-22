import { BaseLayout } from "../layouts/base.tsx";
import { ExportCsvLink } from "../components/export-csv-link.tsx";
import { FlashMessage } from "../components/flash-message.tsx";
import { EmptyState } from "../components/empty-state.tsx";
import { TimeDisplay } from "../components/time-display.tsx";
import {
  allowedAccountActions,
  type AccountParty,
} from "../../modules/users/services/user-admin-policy.service.ts";
import type {
  AccountAction,
  AccountSummary,
} from "../../modules/users/types/user.types.ts";
import type { OwnerlessWorkspace } from "../../modules/workspaces/types/member.types.ts";
import { DEFAULT_WORKSPACE_ID } from "../../modules/workspaces/types/workspace.types.ts";

/** Props for the Users page (#218). */
interface UsersPageProps {
  /** Every account, oldest first. */
  accounts: AccountSummary[];
  /**
   * The signed-in instance owner: its row is marked, and each row gets only
   * the buttons `allowedAccountActions` grants it. The service checks again.
   */
  viewerId: string;
  /** Workspaces without an active owner (#533). */
  ownerless: OwnerlessWorkspace[];
  /** Optional flash message (after an action). */
  flash?: { message: string; type: "success" | "error" };
  /**
   * A password reset link (#277), shown once right after the viewer
   * issued it (one-time reveal bound to the viewer's session).
   */
  revealedResetLink?: string;
}

/** Shared table header cell styling. */
const TH_CLASS = "text-left px-4 py-3 font-medium text-gray-500 dark:text-gray-400";

/** Small text button inside a row's action forms. */
const ACTION_BUTTON =
  "text-xs font-medium text-gray-600 dark:text-gray-300 hover:text-gray-900 dark:hover:text-gray-100";

/** Small destructive text button. */
const DANGER_BUTTON =
  "text-xs font-medium text-red-600 dark:text-red-400 hover:text-red-800 dark:hover:text-red-300";

/** Text input inside an expanded action (password, removal confirmation). */
const INPUT_CLASS =
  "w-56 px-2 py-1 rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs";

/** An account as the rules see it. */
function partyOf(account: AccountSummary): AccountParty {
  return {
    id: account.id,
    isInstanceOwner: account.isInstanceOwner,
    disabled: account.disabled,
    defaultRole:
      account.memberships.find((m) => m.workspaceId === DEFAULT_WORKSPACE_ID)?.role ??
      null,
  };
}

/**
 * Workspaces none of whose owners is active (#533), each with a form to
 * name one. Nothing when every workspace has one, the normal case.
 */
function OwnerlessWorkspaces({
  workspaces,
  accounts,
}: {
  workspaces: OwnerlessWorkspace[];
  accounts: AccountSummary[];
}) {
  if (workspaces.length === 0) return "";
  const active = accounts.filter((account) => !account.disabled);
  return (
    <div class="bg-amber-50 text-amber-900 border border-amber-200 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-800 rounded-lg px-4 py-3 text-sm mb-4 space-y-3">
      <p class="font-medium">
        These workspaces have no active owner. Name one so they can be managed again:
      </p>
      {workspaces.map((workspace) => (
        <form
          method="POST"
          action={`/dashboard/workspaces/${encodeURIComponent(workspace.id)}/owner`}
          class="flex flex-wrap items-center gap-2"
        >
          <span class="font-medium" safe>
            {workspace.name}
          </span>
          <select name="userId" required aria-label="New owner" class={INPUT_CLASS}>
            {active.map((account) => (
              <option value={account.id} safe>
                {account.email}
              </option>
            ))}
          </select>
          <input
            type="password"
            name="password"
            required
            autocomplete="current-password"
            aria-label="Your password"
            placeholder="Your password"
            class={INPUT_CLASS}
          />
          <button type="submit" class={ACTION_BUTTON}>
            Make owner
          </button>
        </form>
      ))}
    </div>
  );
}

/** The forms of one account's allowed actions. */
function AccountActions({
  account,
  actions,
}: {
  account: AccountSummary;
  actions: AccountAction[];
}) {
  if (actions.length === 0) {
    return <span class="text-xs text-gray-400 dark:text-gray-500">None</span>;
  }
  const base = `/dashboard/users/${account.id}`;
  return (
    <div class="flex flex-wrap items-start gap-3">
      {actions.includes("reset_password") && (
        <form method="POST" action={`${base}/reset-password`}>
          <button
            type="submit"
            class={ACTION_BUTTON}
            data-confirm="Create a one-time password reset link for this account? It is shown to you once and works for one hour; any earlier link stops working."
          >
            Reset password
          </button>
        </form>
      )}
      {actions.includes("deactivate") && (
        <form method="POST" action={`${base}/deactivate`}>
          <button
            type="submit"
            class={DANGER_BUTTON}
            data-confirm="Deactivate this account? It is signed out everywhere and cannot sign in until reactivated."
          >
            Deactivate
          </button>
        </form>
      )}
      {actions.includes("reactivate") && (
        <form method="POST" action={`${base}/reactivate`}>
          <button type="submit" class={ACTION_BUTTON}>
            Reactivate
          </button>
        </form>
      )}
      {actions.includes("transfer_ownership") && (
        <details>
          <summary class={`${ACTION_BUTTON} cursor-pointer`}>Transfer instance</summary>
          <form method="POST" action={`${base}/transfer`} class="mt-2 space-y-2">
            <p class="text-xs text-gray-500 dark:text-gray-400 max-w-xs">
              This account becomes the owner of the BunMail instance and you become an
              admin of the default workspace. Confirm with your password.
            </p>
            <input
              type="password"
              name="password"
              required
              autocomplete="current-password"
              aria-label="Your password"
              placeholder="Your password"
              class={INPUT_CLASS}
            />
            <button type="submit" class={`${DANGER_BUTTON} block`}>
              Transfer ownership
            </button>
          </form>
        </details>
      )}
      {actions.includes("remove") && (
        <details>
          <summary class={`${DANGER_BUTTON} cursor-pointer`}>Remove</summary>
          <form method="POST" action={`${base}/remove`} class="mt-2 space-y-2">
            <p class="text-xs text-gray-500 dark:text-gray-400 max-w-xs">
              Deletes the account for good. Type{" "}
              <span class="font-mono" safe>
                {account.email}
              </span>{" "}
              to confirm.
            </p>
            <input
              type="text"
              name="confirm"
              required
              autocomplete="off"
              aria-label="Email of the account to remove"
              class={INPUT_CLASS}
            />
            <button type="submit" class={`${DANGER_BUTTON} block`}>
              Remove account
            </button>
          </form>
        </details>
      )}
    </div>
  );
}

/**
 * Users page (#218, the instance owner only since #533): every account
 * with its workspaces and status, and the actions it may take on each. Every dynamic
 * value is escaped; no event handler attribute carries a dynamic value.
 */
export function UsersPage({
  accounts,
  viewerId,
  ownerless,
  flash,
  revealedResetLink,
}: UsersPageProps) {
  /** The page is the instance owner's: its guard let nobody else in. */
  const viewer: AccountParty = {
    id: viewerId,
    isInstanceOwner: true,
    defaultRole: "owner",
    disabled: false,
  };
  return (
    <BaseLayout title="Users" activeNav="users">
      <div class="flex items-center justify-between mb-6">
        <h1 class="text-xl font-semibold">Users</h1>
        <ExportCsvLink path="/dashboard/users/export.csv" instance />
      </div>

      {flash != null && <FlashMessage message={flash.message} type={flash.type} />}

      {/* Password reset link (#277), shown once to whoever issued it */}
      {!!revealedResetLink && (
        <div class="bg-amber-50 text-amber-900 border border-amber-200 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-800 rounded-lg px-4 py-3 text-sm mb-4">
          <p class="font-medium mb-1">
            Copy this password reset link now and give it to the account holder yourself.
            It won't be shown again:
          </p>
          <code
            class="block bg-amber-100 dark:bg-amber-900 px-3 py-2 rounded font-mono text-xs break-all select-all"
            safe
          >
            {revealedResetLink}
          </code>
          <p class="text-xs mt-2">
            Anyone with this link can set the account's password, so share it privately.
            It works once, for one hour. Lost it? Create a new one: the old link stops
            working.
          </p>
        </div>
      )}

      <p class="text-xs text-gray-500 dark:text-gray-400 mb-4">
        Every account of this BunMail instance. What you do here reaches every workspace
        the account belongs to; roles change on each workspace's Members page. You cannot
        change your own account here: transfer the instance first, or use reset-owner for
        your password.
      </p>

      <OwnerlessWorkspaces workspaces={ownerless} accounts={accounts} />

      {accounts.length === 0 ? (
        <EmptyState message="No accounts." />
      ) : (
        <div class="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-lg overflow-hidden">
          <table class="w-full text-sm">
            <thead>
              <tr class="border-b border-gray-200 dark:border-gray-800">
                <th class={TH_CLASS}>Name</th>
                <th class={TH_CLASS}>Email</th>
                <th class={TH_CLASS}>Workspaces</th>
                <th class={TH_CLASS}>Status</th>
                <th class={TH_CLASS}>Created</th>
                <th class={TH_CLASS}>Actions</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-gray-100 dark:divide-gray-800">
              {accounts.map((account) => (
                <tr class="hover:bg-gray-50 dark:hover:bg-gray-800/50 transition-colors align-top">
                  <td class="px-4 py-3 font-medium text-gray-900 dark:text-gray-100">
                    <span safe>{account.name ?? "(no name)"}</span>
                    {account.id === viewerId && (
                      <span class="ml-2 text-xs font-normal text-gray-500 dark:text-gray-400">
                        (you)
                      </span>
                    )}
                  </td>
                  <td class="px-4 py-3 text-gray-600 dark:text-gray-300" safe>
                    {account.email}
                  </td>
                  <td class="px-4 py-3">
                    {account.isInstanceOwner && (
                      <p class="text-xs font-medium text-violet-700 dark:text-violet-300">
                        Instance owner
                      </p>
                    )}
                    {account.memberships.length === 0 ? (
                      <span class="text-xs text-gray-400 dark:text-gray-500">None</span>
                    ) : (
                      account.memberships.map((membership) => (
                        <p class="text-xs text-gray-600 dark:text-gray-300" safe>
                          {`${membership.workspaceName} (${membership.role})`}
                        </p>
                      ))
                    )}
                  </td>
                  <td class="px-4 py-3">
                    {account.disabled ? (
                      <span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300">
                        Disabled
                      </span>
                    ) : (
                      <span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
                        Active
                      </span>
                    )}
                  </td>
                  <td class="px-4 py-3 text-gray-500 dark:text-gray-400 whitespace-nowrap">
                    <TimeDisplay value={account.createdAt} />
                  </td>
                  <td class="px-4 py-3">
                    <AccountActions
                      account={account}
                      actions={allowedAccountActions(viewer, partyOf(account))}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </BaseLayout>
  );
}
