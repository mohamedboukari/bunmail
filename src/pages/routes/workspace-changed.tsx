import { BaseLayout } from "../layouts/base.tsx";

/**
 * 409 page for a form shown in one workspace and submitted while the
 * session works in another (#534): switched in another tab, or the account
 * was removed from the first one.
 */
export function WorkspaceChangedPage() {
  return (
    <BaseLayout title="Workspace changed">
      <h1 class="text-xl font-semibold mb-6">Nothing was saved</h1>
      <div class="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-lg p-8">
        <p class="text-sm text-gray-700 dark:text-gray-300 mb-3">
          That page was opened in another workspace than the one you work in now, probably
          because you switched in another tab.
        </p>
        <p class="text-sm text-gray-500 dark:text-gray-400">
          The current workspace is shown under the logo. Switch back to continue there, or
          open the page again to do it here.
        </p>
        <a
          href="/dashboard"
          class="inline-block mt-6 text-sm font-medium px-4 py-2 rounded-lg bg-gray-900 dark:bg-gray-100 text-white dark:text-gray-900 hover:bg-gray-800 dark:hover:bg-gray-200 transition-colors"
        >
          Back to the dashboard
        </a>
      </div>
    </BaseLayout>
  );
}
