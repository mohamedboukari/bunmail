import { viewerWorkspace } from "../viewer.ts";

/**
 * The current workspace under the logo, on every page (#534). With several
 * workspaces it opens a menu: one form per other workspace to switch to it (a
 * form each, because dashboard.js disables a submitted form's button, and
 * a disabled button sends no value), and leaving the current one. A plain
 * `<details>`, so it works without JavaScript.
 *
 * Leaving is offered here only next to another workspace: without one it
 * would lock the account out of the dashboard.
 */
export function WorkspaceSwitcher() {
  const viewer = viewerWorkspace();
  if (!viewer) return "";
  const { current, workspaces, canLeave } = viewer;

  const others = workspaces.filter((workspace) => workspace.id !== current.id);
  if (others.length === 0) {
    return (
      <div class="px-5 py-3 border-b border-gray-200 dark:border-gray-800">
        <p class="text-xs text-gray-500 dark:text-gray-400">Workspace</p>
        <p class="text-sm font-medium truncate" title={current.name} safe>
          {current.name}
        </p>
      </div>
    );
  }

  return (
    <details class="border-b border-gray-200 dark:border-gray-800">
      <summary class="px-5 py-3 cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-800/50 transition-colors">
        <span class="text-xs text-gray-500 dark:text-gray-400">Workspace</span>
        <span class="block text-sm font-medium truncate" title={current.name} safe>
          {current.name}
        </span>
      </summary>
      <div class="px-3 pb-3 space-y-1">
        <div class="max-h-60 overflow-y-auto space-y-1">
          {others.map((workspace) => (
            <SwitchForm
              workspaceId={workspace.id}
              label={workspace.name}
              class="w-full text-left px-3 py-2 rounded-lg text-sm truncate transition-colors text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800/50 hover:text-gray-900 dark:hover:text-gray-100"
            />
          ))}
        </div>
        {canLeave && (
          <form method="POST" action="/dashboard/members/leave">
            <button
              type="submit"
              class="w-full text-left px-3 py-2 text-xs font-medium text-red-600 dark:text-red-400 hover:text-red-800 dark:hover:text-red-300"
              data-confirm="Leave this workspace? You lose access to it at once, and the API keys you created here stop working."
            >
              Leave this workspace
            </button>
          </form>
        )}
      </div>
    </details>
  );
}

/** A button that makes `workspaceId` the workspace this session works in. */
export function SwitchForm({
  workspaceId,
  label,
  class: className,
}: {
  workspaceId: string;
  label: string;
  class: string;
}) {
  return (
    <form method="POST" action="/dashboard/workspaces/switch">
      <input type="hidden" name="workspaceId" value={workspaceId} />
      <button type="submit" class={className} title={label} safe>
        {label}
      </button>
    </form>
  );
}
