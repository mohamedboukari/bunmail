import { BaseLayout } from "../layouts/base.tsx";
import { ExportCsvLink } from "../components/export-csv-link.tsx";
import { Pagination } from "../components/pagination.tsx";
import { EmptyState } from "../components/empty-state.tsx";
import { FlashMessage } from "../components/flash-message.tsx";
import { TimeDisplay } from "../components/time-display.tsx";
import { BackArrowIcon } from "../assets/icons.tsx";
import { deliveredToLabel } from "../lib/inbound-recipients.ts";
import type { InboundEmailSummary } from "../../modules/inbound/types/inbound.types.ts";

interface InboundTrashPageProps {
  emails: InboundEmailSummary[];
  total: number;
  page: number;
  limit: number;
  retentionDays: number;
  flash?: { message: string; type: "success" | "error" };
}

/**
 * Trashed inbound emails page: bulk-select Restore / Delete-forever / Empty.
 */
export function InboundTrashPage({
  emails,
  total,
  page,
  limit,
  retentionDays,
  flash,
}: InboundTrashPageProps) {
  return (
    <BaseLayout title="Trashed Inbound" activeNav="inbound">
      <a
        href="/dashboard/inbound"
        class="text-sm text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300 inline-flex items-center gap-1 mb-4"
      >
        <BackArrowIcon />
        Back to inbound
      </a>

      <div class="flex items-center justify-between mb-2">
        <h1 class="text-xl font-semibold">Trashed Inbound</h1>
        <div class="flex items-center gap-4">
          <ExportCsvLink path="/dashboard/inbound/trash/export.csv" />
          {emails.length > 0 && (
            <form
              method="POST"
              action="/dashboard/inbound/trash/empty"
              data-confirm="Permanently delete every trashed inbound email? This cannot be undone."
            >
              <button
                type="submit"
                class="px-3 py-1.5 rounded-md bg-red-600 hover:bg-red-700 text-white text-sm font-medium"
              >
                Empty trash
              </button>
            </form>
          )}
        </div>
      </div>
      <p class="text-xs text-gray-500 dark:text-gray-400 mb-6">
        Trashed emails are permanently deleted after {retentionDays} day
        {retentionDays === 1 ? "" : "s"}.
      </p>

      {flash != null && <FlashMessage message={flash.message} type={flash.type} />}

      {emails.length === 0 ? (
        <EmptyState message="Trash is empty." />
      ) : (
        <>
          <form
            id="inbound-trash-form"
            data-bulk
            method="POST"
            action="/dashboard/inbound/trash/bulk-restore"
          >
            <div
              id="inbound-trash-bar"
              data-bulk-bar
              class="hidden mb-3 flex items-center justify-between bg-gray-100 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg px-4 py-2 text-sm"
            >
              <span>
                <span id="inbound-trash-count" data-bulk-count>
                  0
                </span>{" "}
                selected
              </span>
              <div class="flex items-center gap-2">
                <button
                  type="submit"
                  formaction="/dashboard/inbound/trash/bulk-restore"
                  class="px-3 py-1.5 rounded-md bg-gray-900 hover:bg-gray-800 text-white dark:bg-gray-100 dark:hover:bg-gray-200 dark:text-gray-900 text-sm font-medium"
                >
                  Restore
                </button>
                <button
                  type="submit"
                  formaction="/dashboard/inbound/trash/bulk-permanent"
                  class="px-3 py-1.5 rounded-md bg-red-600 hover:bg-red-700 text-white text-sm font-medium"
                  data-confirm="Permanently delete selected emails? This cannot be undone."
                >
                  Delete forever
                </button>
              </div>
            </div>

            <div class="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-lg overflow-hidden">
              <table class="w-full text-sm">
                <thead>
                  <tr class="border-b border-gray-200 dark:border-gray-800">
                    <th class="px-4 py-3 w-10">
                      <input
                        type="checkbox"
                        id="inbound-trash-select-all"
                        data-bulk-all
                        class="h-4 w-4 rounded border-gray-300 dark:border-gray-700"
                      />
                    </th>
                    <th class="text-left px-4 py-3 font-medium text-gray-500 dark:text-gray-400">
                      From
                    </th>
                    <th class="text-left px-4 py-3 font-medium text-gray-500 dark:text-gray-400">
                      To
                    </th>
                    <th class="text-left px-4 py-3 font-medium text-gray-500 dark:text-gray-400">
                      Subject
                    </th>
                    <th class="text-left px-4 py-3 font-medium text-gray-500 dark:text-gray-400">
                      Trashed
                    </th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-gray-100 dark:divide-gray-800">
                  {emails.map((email) => (
                    <tr class="hover:bg-gray-50 dark:hover:bg-gray-800/50 transition-colors">
                      <td class="px-4 py-3">
                        <input
                          type="checkbox"
                          name="ids"
                          value={email.id}
                          data-bulk-row
                          class="inbound-trash-row-check h-4 w-4 rounded border-gray-300 dark:border-gray-700"
                        />
                      </td>
                      <td class="px-4 py-3 font-medium text-gray-900 dark:text-gray-100 truncate max-w-[150px]">
                        <a
                          href={`/dashboard/inbound/${email.id}`}
                          class="hover:underline"
                          safe
                        >
                          {email.fromAddress}
                        </a>
                      </td>
                      <td
                        class="px-4 py-3 text-gray-700 dark:text-gray-300 truncate max-w-[150px]"
                        safe
                      >
                        {deliveredToLabel(email)}
                      </td>
                      <td
                        class="px-4 py-3 text-gray-700 dark:text-gray-300 truncate max-w-[200px]"
                        safe
                      >
                        {email.subject}
                      </td>
                      <td class="px-4 py-3 text-gray-500 dark:text-gray-400 whitespace-nowrap">
                        <TimeDisplay value={email.deletedAt} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </form>

          <Pagination
            page={page}
            limit={limit}
            total={total}
            baseUrl="/dashboard/inbound/trash"
          />
        </>
      )}
    </BaseLayout>
  );
}
