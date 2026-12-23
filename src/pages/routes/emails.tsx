import { BaseLayout } from "../layouts/base.tsx";
import { ExportCsvLink } from "../components/export-csv-link.tsx";
import { EmailStatusBadge } from "../components/status-badge.tsx";
import { EngagementBadges } from "../components/email-tracking.tsx";
import { KeptLimitInput, Pagination } from "../components/pagination.tsx";
import { keptLimit } from "../pagination.ts";
import { EmptyState } from "../components/empty-state.tsx";
import { FlashMessage } from "../components/flash-message.tsx";
import { TimeDisplay } from "../components/time-display.tsx";
import { RecipientSummary } from "../components/recipient-summary.tsx";
import type { Email } from "../../modules/emails/types/email.types.ts";
import { isWaitingScheduled } from "../../modules/emails/services/schedule-time.ts";
import { SCHEDULED_TAB } from "../lib/email-status-filter.ts";
import { trashConfirmText } from "../lib/trash-confirm.ts";

/**
 * Props for the emails list page.
 */
interface EmailsPageProps {
  /** The list of email rows to display */
  emails: Email[];
  /** Total count across all pages (for pagination) */
  total: number;
  /** Current page number */
  page: number;
  /** Items per page */
  limit: number;
  /** Currently active status tab: an email status or `scheduled` (#539) (undefined = "all") */
  status?: string;
  /** Currently active source filter: "api" | "smtp" (undefined = "all") (#137) */
  source?: string;
  /** Currently active API-key filter (undefined = "all keys") (#137) */
  apiKeyId?: string;
  /** Currently active tag filter, `key:value` (undefined = none) (#189) */
  tag?: string;
  /**
   * API keys for the filter dropdown (operator/cross-key view) (#137): the
   * viewer's own ones for a member, whose scheduled emails alone it may
   * change (#539).
   */
  apiKeys?: { id: string; name: string; keyPrefix: string }[];
  /** Optional flash message shown after redirect (e.g. "Email moved to trash") */
  flash?: { message: string; type: "success" | "error" };
}

/**
 * Builds a `/dashboard/emails` URL that preserves the current filters while
 * overriding one of them (#137). Passing `null` for a key drops it. Keeps
 * status tabs, the two dropdowns, and pagination composable.
 *
 * `current.limit` is the rows-per-page size to keep (#435), already reduced
 * by `keptLimit` to undefined at the default. No `page` is ever set, so a
 * filter change starts on page 1.
 */
function emailsUrl(
  current: {
    status?: string;
    source?: string;
    apiKeyId?: string;
    tag?: string;
    limit?: string;
  },
  override: { status?: string | null; source?: string | null; apiKeyId?: string | null },
): string {
  const merged = { ...current, ...override };
  const params = new URLSearchParams();
  if (merged.status) params.set("status", merged.status);
  if (merged.source) params.set("source", merged.source);
  if (merged.apiKeyId) params.set("apiKeyId", merged.apiKeyId);
  if (merged.tag) params.set("tag", merged.tag);
  if (merged.limit) params.set("limit", merged.limit);
  const qs = params.toString();
  return qs ? `/dashboard/emails?${qs}` : "/dashboard/emails";
}

/** Small per-row badge distinguishing API vs SMTP-submitted mail (#137). */
function SourceBadge({ source }: { source: string }) {
  const isSmtp = source === "smtp";
  return (
    <span
      class={`px-2 py-0.5 text-xs rounded font-medium ${
        isSmtp
          ? "bg-purple-100 text-purple-800 dark:bg-purple-950 dark:text-purple-300"
          : "bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300"
      }`}
    >
      {isSmtp ? "SMTP" : "API"}
    </span>
  );
}

/**
 * What the viewer can do with a scheduled email that waits (#539). The
 * buttons submit the row's own hidden forms, like Trash; the time is
 * changed on the email's page.
 */
function ScheduledRowActions({ id }: { id: string }) {
  const style =
    "text-xs text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100";
  return (
    <>
      <a href={`/dashboard/emails/${id}#schedule`} class={style}>
        Change time
      </a>
      <button
        type="submit"
        form={`emails-send-now-${id}`}
        class={style}
        data-confirm="Send this email now?"
      >
        Send now
      </button>
      <button
        type="submit"
        form={`emails-cancel-${id}`}
        class={style}
        data-confirm="Cancel this email? This cannot be undone."
      >
        Cancel
      </button>
    </>
  );
}

/**
 * Emails list page: shows a filterable, bulk-selectable table of emails.
 * Includes status filter tabs, a Trash link, per-row checkboxes, a bulk
 * "Move to trash" action bar, and pagination.
 */
export function EmailsPage({
  emails,
  total,
  page,
  limit,
  status,
  source,
  apiKeyId,
  tag,
  apiKeys = [],
  flash,
}: EmailsPageProps) {
  /** Available status filter tabs */
  const filters = [
    { label: "All", value: "" },
    { label: "Scheduled", value: SCHEDULED_TAB },
    { label: "Queued", value: "queued" },
    { label: "Sending", value: "sending" },
    { label: "Sent", value: "sent" },
    { label: "Failed", value: "failed" },
    { label: "Bounced", value: "bounced" },
    { label: "Cancelled", value: "cancelled" },
  ];

  /**
   * Current filter state: used to build filter-preserving links. Includes
   * the chosen rows-per-page size when it is not the default (#435).
   */
  const activeFilters = { status, source, apiKeyId, tag, limit: keptLimit(limit) };

  /** The Scheduled tab shows when each email goes out, and what can be done until then. */
  const scheduledTab = status === SCHEDULED_TAB;
  const keyIds = new Set(apiKeys.map((key) => key.id));
  const changeable = (email: Email): boolean =>
    scheduledTab && isWaitingScheduled(email) && keyIds.has(email.apiKeyId);

  return (
    <BaseLayout title="Emails" activeNav="emails">
      <div class="flex items-center justify-between mb-6">
        <h1 class="text-xl font-semibold">Emails</h1>
        <div class="flex items-center gap-4">
          <ExportCsvLink
            path="/dashboard/emails/export.csv"
            params={{ status, source, apiKeyId, tag }}
          />
          <a
            href="/dashboard/emails/trash"
            class="text-sm font-medium text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100"
          >
            Trash →
          </a>
        </div>
      </div>

      {flash != null && <FlashMessage message={flash.message} type={flash.type} />}

      {/* Filter bar: status tabs (primary axis) + Source / API-key
          dropdowns (#137). All three compose: each control preserves the
          others via emailsUrl(). */}
      <div class="flex flex-wrap items-center gap-3 mb-4">
        {/* Status tabs */}
        <div class="flex gap-1">
          {filters.map((filter) => {
            const isActive = (status ?? "") === filter.value;
            return (
              <a
                href={emailsUrl(activeFilters, { status: filter.value || null })}
                class={`px-3 py-1.5 text-sm font-medium rounded-lg transition-colors ${
                  isActive
                    ? "bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900"
                    : "text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800"
                }`}
                safe
              >
                {filter.label}
              </a>
            );
          })}
        </div>

        <div class="flex items-center gap-3 ml-auto">
          {/* Source dropdown: navigates on change, preserving other filters. */}
          <label class="flex items-center gap-1.5 text-sm text-gray-600 dark:text-gray-400">
            Source
            <select
              class="rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 py-1 text-sm"
              data-navigate-on-change
            >
              <option
                value={emailsUrl(activeFilters, { source: null })}
                selected={!source}
              >
                All
              </option>
              <option
                value={emailsUrl(activeFilters, { source: "api" })}
                selected={source === "api"}
              >
                API
              </option>
              <option
                value={emailsUrl(activeFilters, { source: "smtp" })}
                selected={source === "smtp"}
              >
                SMTP
              </option>
            </select>
          </label>

          {/* API-key dropdown: operator/cross-key view (#137). */}
          <label class="flex items-center gap-1.5 text-sm text-gray-600 dark:text-gray-400">
            API key
            <select
              class="rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 py-1 text-sm max-w-[220px]"
              data-navigate-on-change
            >
              <option
                value={emailsUrl(activeFilters, { apiKeyId: null })}
                selected={!apiKeyId}
              >
                All keys
              </option>
              {apiKeys.map((k) => (
                <option
                  safe
                  value={emailsUrl(activeFilters, { apiKeyId: k.id })}
                  selected={apiKeyId === k.id}
                >
                  {`${k.name} (${k.keyPrefix}…)`}
                </option>
              ))}
            </select>
          </label>

          {/* Tag filter (#189): a GET form that keeps the other filters. */}
          <form method="GET" action="/dashboard/emails" class="flex items-center gap-1.5">
            {!!status && <input type="hidden" name="status" value={status} />}
            {!!source && <input type="hidden" name="source" value={source} />}
            {!!apiKeyId && <input type="hidden" name="apiKeyId" value={apiKeyId} />}
            <KeptLimitInput limit={limit} />
            <label class="flex items-center gap-1.5 text-sm text-gray-600 dark:text-gray-400">
              Tag
              <input
                type="text"
                name="tag"
                value={tag ?? ""}
                placeholder="key:value"
                class="w-40 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 py-1 text-sm"
              />
            </label>
            <button
              type="submit"
              class="px-2 py-1 text-sm font-medium rounded-lg text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800"
            >
              Filter
            </button>
          </form>
        </div>
      </div>

      {emails.length === 0 ? (
        <EmptyState
          message={
            scheduledTab
              ? "No scheduled emails. Pick a time on the Send page, or set scheduledAt over the API."
              : "No emails found. Send your first email via the API."
          }
        />
      ) : (
        <>
          {/* Form wraps the table so the action bar can submit selected ids */}
          <form
            method="POST"
            action="/dashboard/emails/bulk-trash"
            id="emails-bulk-form"
            data-bulk
          >
            {/* Bulk action bar: visible only when at least one row is checked */}
            <div
              id="emails-bulk-bar"
              data-bulk-bar
              class="hidden mb-3 flex items-center justify-between bg-gray-100 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg px-4 py-2 text-sm"
            >
              <span>
                <span id="emails-bulk-count" data-bulk-count>
                  0
                </span>{" "}
                selected
              </span>
              <button
                type="submit"
                class="px-3 py-1.5 rounded-md bg-red-600 hover:bg-red-700 text-white text-sm font-medium"
                data-confirm="Move selected emails to trash? Scheduled ones are cancelled."
              >
                Move to trash
              </button>
            </div>

            {/* Emails table: scrolls sideways when narrower than its columns */}
            <div class="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-lg overflow-x-auto">
              <table class="w-full text-sm">
                <thead>
                  <tr class="border-b border-gray-200 dark:border-gray-800">
                    <th class="px-4 py-3 w-10">
                      <input
                        type="checkbox"
                        id="emails-select-all"
                        data-bulk-all
                        class="h-4 w-4 rounded border-gray-300 dark:border-gray-700"
                      />
                    </th>
                    <th class="text-left px-4 py-3 font-medium text-gray-500 dark:text-gray-400">
                      Status
                    </th>
                    {/* Scheduled gives this column's room to the actions. */}
                    {!scheduledTab && (
                      <th class="text-left px-4 py-3 font-medium text-gray-500 dark:text-gray-400">
                        Source
                      </th>
                    )}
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
                      {scheduledTab ? "Goes out" : "Created"}
                    </th>
                    <th class="text-right px-4 py-3 font-medium text-gray-500 dark:text-gray-400 w-24">
                      Actions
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
                          class="emails-row-check h-4 w-4 rounded border-gray-300 dark:border-gray-700"
                        />
                      </td>
                      <td class="px-4 py-3">
                        <EmailStatusBadge email={email} />
                        <EngagementBadges email={email} />
                      </td>
                      {!scheduledTab && (
                        <td class="px-4 py-3">
                          <SourceBadge source={email.source} />
                        </td>
                      )}
                      <td class="px-4 py-3 text-gray-700 dark:text-gray-300 truncate max-w-[150px]">
                        <a
                          href={`/dashboard/emails/${email.id}`}
                          class="hover:underline"
                          safe
                        >
                          {email.fromAddress}
                        </a>
                      </td>
                      <td class="px-4 py-3 text-gray-700 dark:text-gray-300 truncate max-w-[150px]">
                        <RecipientSummary toAddress={email.toAddress} />
                      </td>
                      <td
                        class="px-4 py-3 text-gray-700 dark:text-gray-300 truncate max-w-[200px]"
                        safe
                      >
                        {email.subject}
                      </td>
                      <td
                        class={`px-4 py-3 text-gray-500 dark:text-gray-400 ${scheduledTab ? "min-w-32" : "whitespace-nowrap"}`}
                      >
                        {scheduledTab ? (
                          <TimeDisplay value={email.scheduledAt} zone />
                        ) : (
                          <TimeDisplay value={email.createdAt} />
                        )}
                      </td>
                      <td class="px-4 py-3 text-right">
                        <div
                          class={
                            scheduledTab
                              ? "flex flex-wrap justify-end gap-x-3 gap-y-1 w-36 ml-auto"
                              : ""
                          }
                        >
                          {changeable(email) && <ScheduledRowActions id={email.id} />}
                          {/* Per-row trash submits its own one-id form */}
                          <button
                            type="submit"
                            form={`emails-trash-${email.id}`}
                            class="text-xs text-red-600 hover:text-red-800 dark:text-red-400 dark:hover:text-red-300"
                            data-confirm={trashConfirmText(email)}
                          >
                            Trash
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </form>

          {/* Hidden one-id forms for the per-row "Trash" buttons.
              Kept outside the bulk form so a per-row click doesn't sweep up
              unrelated checkboxes. */}
          {emails.map((email) => (
            <form
              method="POST"
              action={`/dashboard/emails/${email.id}/trash`}
              id={`emails-trash-${email.id}`}
              class="hidden"
            />
          ))}
          {emails.filter(changeable).map((email) => (
            <>
              <form
                method="POST"
                action={`/dashboard/emails/${email.id}/send-now`}
                id={`emails-send-now-${email.id}`}
                class="hidden"
              />
              <form
                method="POST"
                action={`/dashboard/emails/${email.id}/cancel`}
                id={`emails-cancel-${email.id}`}
                class="hidden"
              />
            </>
          ))}

          {/* Pagination: carry all active filters across pages (#137). */}
          <Pagination
            page={page}
            limit={limit}
            total={total}
            baseUrl="/dashboard/emails"
            extraParams={
              [
                status ? `status=${encodeURIComponent(status)}` : "",
                source ? `source=${encodeURIComponent(source)}` : "",
                apiKeyId ? `apiKeyId=${encodeURIComponent(apiKeyId)}` : "",
                tag ? `tag=${encodeURIComponent(tag)}` : "",
              ]
                .filter(Boolean)
                .join("&") || undefined
            }
          />
        </>
      )}
    </BaseLayout>
  );
}
