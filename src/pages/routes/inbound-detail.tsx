import { BaseLayout } from "../layouts/base.tsx";
import { HtmlPreview } from "../components/html-preview.tsx";
import { TimeDisplay } from "../components/time-display.tsx";
import { BackArrowIcon } from "../assets/icons.tsx";
import { AttachmentsTable } from "../components/attachments-table.tsx";
import type {
  InboundAttachmentMeta,
  InboundEmail,
} from "../../modules/inbound/types/inbound.types.ts";
import type { RepliedEmail } from "../../modules/inbound/services/reply-threading.service.ts";

/**
 * Props for the inbound email detail page.
 */
interface InboundDetailPageProps {
  email: InboundEmail;
  /** When true, the email is in trash: show Restore + Delete forever instead. */
  isTrashed: boolean;
  /** The email of ours this message replies to (#192), when linked. */
  repliedTo?: RepliedEmail;
  /** True when the viewer asked for remote images in the HTML preview (`?images=1`, #419). */
  remoteImages?: boolean;
  /** Attachments parsed from the raw message (#486); always downloadable. */
  attachments?: InboundAttachmentMeta[];
}

/**
 * Inbound email detail page: shows full metadata, HTML preview, text content,
 * and a destructive action button that varies based on trash state.
 */
export function InboundDetailPage({
  email,
  isTrashed,
  repliedTo,
  remoteImages = false,
  attachments = [],
}: InboundDetailPageProps) {
  const backHref = isTrashed ? "/dashboard/inbound/trash" : "/dashboard/inbound";
  const backLabel = isTrashed ? "Back to trash" : "Back to inbound";

  return (
    <BaseLayout title="Inbound Email" activeNav="inbound">
      <a
        href={backHref}
        class="text-sm text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300 inline-flex items-center gap-1 mb-4"
      >
        <BackArrowIcon />
        {backLabel}
      </a>

      <div class="flex items-center justify-between gap-3 mb-6">
        <div class="flex items-center gap-3 min-w-0">
          <h1 class="text-xl font-semibold truncate" safe>
            {email.subject ?? "(No subject)"}
          </h1>
          {isTrashed && (
            <span class="px-2 py-0.5 text-xs font-medium rounded-full bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
              In trash
            </span>
          )}
        </div>

        <div class="flex items-center gap-2 shrink-0">
          {isTrashed ? (
            <>
              <form
                method="POST"
                action={`/dashboard/inbound/${email.id}/restore`}
                class="inline"
              >
                <button
                  type="submit"
                  class="px-3 py-1.5 rounded-md bg-gray-900 hover:bg-gray-800 text-white dark:bg-gray-100 dark:hover:bg-gray-200 dark:text-gray-900 text-sm font-medium"
                >
                  Restore
                </button>
              </form>
              <form
                method="POST"
                action={`/dashboard/inbound/${email.id}/permanent`}
                class="inline"
                data-confirm="Permanently delete this email? This cannot be undone."
              >
                <button
                  type="submit"
                  class="px-3 py-1.5 rounded-md bg-red-600 hover:bg-red-700 text-white text-sm font-medium"
                >
                  Delete forever
                </button>
              </form>
            </>
          ) : (
            <>
              {/* Reply (#86): links to the send form pre-populated by the
                  /dashboard/inbound/:id/reply route. Plain anchor, not a form,
                  because the route is GET: no side effects to confirm. */}
              <a
                href={`/dashboard/inbound/${email.id}/reply`}
                class="px-3 py-1.5 rounded-md bg-gray-900 hover:bg-gray-800 text-white dark:bg-gray-100 dark:hover:bg-gray-200 dark:text-gray-900 text-sm font-medium inline-flex items-center"
              >
                Reply
              </a>
              <form
                method="POST"
                action={`/dashboard/inbound/${email.id}/trash`}
                class="inline"
                data-confirm="Move this email to trash?"
              >
                <button
                  type="submit"
                  class="px-3 py-1.5 rounded-md bg-red-600 hover:bg-red-700 text-white text-sm font-medium"
                >
                  Move to trash
                </button>
              </form>
            </>
          )}
        </div>
      </div>

      {/* Details card */}
      <div class="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-lg p-5 mb-6">
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
          <DetailField label="From" value={email.fromAddress} />
          <DetailField label="To" value={email.toAddress} />
          {/* Who it was really for (#506): BCC and aliases show only here.
              Empty on mail received before BunMail stored it. */}
          {email.envelopeRecipients.length > 0 && (
            <DetailField
              label="Delivered to"
              value={email.envelopeRecipients.join(", ")}
            />
          )}
          <DetailField label="Subject" value={email.subject ?? "(No subject)"} />
          <div>
            <p class="text-gray-500 dark:text-gray-400 text-xs uppercase tracking-wide mb-0.5">
              Received At
            </p>
            <p class="text-gray-900 dark:text-gray-100 break-all">
              <TimeDisplay value={email.receivedAt} />
            </p>
          </div>
          {repliedTo !== undefined && (
            <div class="sm:col-span-2">
              <p class="text-gray-500 dark:text-gray-400 text-xs uppercase tracking-wide mb-0.5">
                In reply to
              </p>
              <p class="text-gray-900 dark:text-gray-100 break-all">
                <a
                  href={`/dashboard/emails/${encodeURIComponent(repliedTo.id)}`}
                  class="underline hover:text-gray-600 dark:hover:text-gray-300"
                  safe
                >
                  {repliedTo.subject}
                </a>{" "}
                <span class="text-gray-500 dark:text-gray-400">sent</span>{" "}
                <TimeDisplay value={repliedTo.sentAt} />
              </p>
            </div>
          )}
        </div>
      </div>

      <AttachmentsTable
        attachments={attachments.map((attachment) => ({
          ...attachment,
          available: true,
        }))}
        downloadHref={(position) =>
          `/dashboard/inbound/${encodeURIComponent(email.id)}/attachments/${position}`
        }
      />

      {/* HTML content */}
      {!!email.html && (
        <div class="mb-6">
          <h2 class="text-sm font-medium text-gray-500 dark:text-gray-400 mb-2">
            HTML Content
          </h2>
          <div class="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-lg p-4 overflow-auto">
            <HtmlPreview
              html={email.html}
              pageHref={`/dashboard/inbound/${encodeURIComponent(email.id)}`}
              remoteImages={remoteImages}
              title="Inbound email HTML preview"
            />
          </div>
        </div>
      )}

      {/* Text content */}
      {!!email.textContent && (
        <div>
          <h2 class="text-sm font-medium text-gray-500 dark:text-gray-400 mb-2">
            Text Content
          </h2>
          <pre
            class="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-lg p-4 text-sm text-gray-700 dark:text-gray-300 whitespace-pre-wrap"
            safe
          >
            {email.textContent}
          </pre>
        </div>
      )}

      {!email.html && !email.textContent && (
        <p class="text-sm text-gray-500 dark:text-gray-400">No body content.</p>
      )}
    </BaseLayout>
  );
}

/**
 * Detail field: label + value pair used in the details grid.
 */
function DetailField({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p
        class="text-gray-500 dark:text-gray-400 text-xs uppercase tracking-wide mb-0.5"
        safe
      >
        {label}
      </p>
      <p class="text-gray-900 dark:text-gray-100 break-all" safe>
        {value}
      </p>
    </div>
  );
}
