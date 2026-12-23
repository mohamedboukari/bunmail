import { BaseLayout } from "../layouts/base.tsx";
import { FlashMessage } from "../components/flash-message.tsx";
import { EmailChipInput } from "../components/email-chip-input.tsx";
import { ScheduleField } from "../components/schedule-field.tsx";
import { LiveHtmlPreview, LiveHtmlPreviewData } from "../components/html-preview.tsx";
import type { ApiKey } from "../../modules/api-keys/types/api-key.types.ts";

/**
 * Props for the send email page.
 */
interface SendEmailPageProps {
  flash?: { message: string; type: "success" | "error" };
  /** Active API keys the operator can choose to send "as" (#89). */
  apiKeys: ApiKey[];
  /** Key id pre-selected in the dropdown: default-first-active matches
   *  the pre-#89 silent behaviour but now it's visible and overridable. */
  defaultApiKeyId?: string;
  /** Attachment limits shown under the file field (#488). */
  attachmentLimits: { maxFiles: number; maxTotalMb: number };
  /**
   * Pre-fill values for the compose form (#86). Set by callers like
   * the "Reply to inbound" route; the operator can still edit each
   * field before sending. All optional, when omitted the form
   * renders with placeholders only.
   */
  prefill?: {
    from?: string;
    to?: string;
    subject?: string;
    html?: string;
    text?: string;
    /**
     * The inbound email this is a reply to (#192): posted back as an opaque
     * id, from which the server computes `In-Reply-To` and `References`.
     * Header values never come from the form.
     */
    inboundId?: string;
  };
}

/**
 * Send Email page: compose and send emails via the dashboard.
 */
export function SendEmailPage({
  flash,
  apiKeys,
  defaultApiKeyId,
  attachmentLimits,
  prefill,
}: SendEmailPageProps) {
  /** A reply carries the inbound email's quoted HTML (#86). */
  const isReply = prefill?.inboundId !== undefined;

  return (
    <BaseLayout title="Send Email" activeNav="send">
      <h1 class="text-xl font-semibold mb-6">Send Email</h1>

      {/* Flash message */}
      {flash != null && <FlashMessage message={flash.message} type={flash.type} />}

      {/* Compose form */}
      <div class="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-lg p-4 mb-6">
        <form
          method="POST"
          action="/dashboard/send"
          enctype="multipart/form-data"
          class="space-y-4"
          data-upload-form
        >
          {prefill?.inboundId !== undefined && (
            <input type="hidden" name="inboundId" value={prefill.inboundId} />
          )}
          {/* "Sending as": explicit api-key picker (#89). Pre-#89 the
              dashboard picked the first active key silently, which made
              auto-suppressions get filed against an invisible key. The
              picker keeps the default but makes it overridable and
              shows the operator exactly which key is signing the row. */}
          <div>
            <label
              for="apiKeyId"
              class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
            >
              Sending as
            </label>
            {apiKeys.length === 0 ? (
              <p class="text-sm text-red-600 dark:text-red-400">
                No active API keys. Create one in the API Keys section before sending.
              </p>
            ) : (
              <select
                id="apiKeyId"
                name="apiKeyId"
                required
                class="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 text-sm focus:outline-hidden focus:ring-2 focus:ring-gray-400 dark:focus:ring-gray-500"
              >
                {apiKeys.map((k) => (
                  <option value={k.id} selected={k.id === defaultApiKeyId} safe>
                    {`${k.name}: ${k.id.slice(0, 12)}…`}
                  </option>
                ))}
              </select>
            )}
            <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
              Determines which key the send (and any auto-suppression) is filed under.
            </p>
          </div>

          {/* from / to */}
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label
                for="from"
                class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
              >
                From
              </label>
              <input
                type="email"
                id="from"
                name="from"
                required
                value={prefill?.from ?? ""}
                placeholder="hello@yourdomain.com"
                class="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 text-sm focus:outline-hidden focus:ring-2 focus:ring-gray-400 dark:focus:ring-gray-500 focus:border-transparent"
              />
            </div>
            <div>
              <label
                for="to"
                class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
              >
                To
              </label>
              <input
                type="email"
                id="to"
                name="to"
                required
                value={prefill?.to ?? ""}
                placeholder="recipient@example.com"
                class="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 text-sm focus:outline-hidden focus:ring-2 focus:ring-gray-400 dark:focus:ring-gray-500 focus:border-transparent"
              />
            </div>
          </div>

          {/* cc / bcc: chip input (#85): type and press comma/space/Enter to add */}
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label
                for="cc"
                class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
              >
                CC
              </label>
              <EmailChipInput name="cc" id="cc" placeholder="cc@example.com" />
              <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                Press comma, space, or Enter after each address.
              </p>
            </div>
            <div>
              <label
                for="bcc"
                class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
              >
                BCC
              </label>
              <EmailChipInput name="bcc" id="bcc" placeholder="bcc@example.com" />
              <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                Press comma, space, or Enter after each address.
              </p>
            </div>
          </div>

          {/* Reply-To (#169): replies go here instead of the From address */}
          <div>
            <label
              for="replyTo"
              class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
            >
              Reply-To
            </label>
            <EmailChipInput
              name="replyTo"
              id="replyTo"
              placeholder="support@example.com"
            />
            <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
              Optional. Where replies go instead of the From address.
            </p>
          </div>

          {/* subject */}
          <div>
            <label
              for="subject"
              class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
            >
              Subject
            </label>
            <input
              type="text"
              id="subject"
              name="subject"
              required
              maxlength={500}
              value={prefill?.subject ?? ""}
              placeholder="Email subject"
              class="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 text-sm focus:outline-hidden focus:ring-2 focus:ring-gray-400 dark:focus:ring-gray-500 focus:border-transparent"
            />
          </div>

          {/* html */}
          <div>
            <label
              for="html"
              class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
            >
              HTML Body
            </label>
            <div class="grid grid-cols-1 lg:grid-cols-2 gap-3">
              <textarea
                id="html"
                name="html"
                rows="12"
                placeholder="<p>Hello, world!</p>"
                class="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 text-sm focus:outline-hidden focus:ring-2 focus:ring-gray-400 dark:focus:ring-gray-500 focus:border-transparent font-mono"
                safe
              >
                {prefill?.html ?? ""}
              </textarea>
              {/* Live preview. A reply quotes the inbound email, whose HTML
                  is not the operator's: its remote images stay blocked (#419). */}
              <div class="border border-gray-200 dark:border-gray-800 rounded-lg bg-white dark:bg-gray-900 p-3 overflow-auto">
                <LiveHtmlPreview
                  textareaId="html"
                  initialHtml={prefill?.html}
                  title="Email HTML preview"
                  samples={false}
                  untrusted={isReply}
                />
              </div>
            </div>
            <p class="mt-1 text-xs text-gray-400 dark:text-gray-500">
              {isReply
                ? "Live preview. Remote images are not loaded here: the quoted email could track the open."
                : "Live preview of the HTML body."}
            </p>
          </div>

          {/* text */}
          <div>
            <label
              for="text"
              class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
            >
              Plain Text (optional)
            </label>
            <textarea
              id="text"
              name="text"
              rows="4"
              placeholder="Plain text fallback"
              class="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 text-sm focus:outline-hidden focus:ring-2 focus:ring-gray-400 dark:focus:ring-gray-500 focus:border-transparent"
              safe
            >
              {prefill?.text ?? ""}
            </textarea>
          </div>

          {/* Attachments (#488): checked on the server like a REST send. */}
          <div>
            <label
              for="attachments"
              class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
            >
              Attachments (optional)
            </label>
            <input
              type="file"
              id="attachments"
              name="attachments"
              multiple
              data-max-files={String(attachmentLimits.maxFiles)}
              data-max-total-mb={String(attachmentLimits.maxTotalMb)}
              class="block w-full text-sm text-gray-700 dark:text-gray-300 file:mr-3 file:px-3 file:py-1.5 file:rounded-md file:border-0 file:bg-gray-100 dark:file:bg-gray-800 file:text-gray-900 dark:file:text-gray-100 file:text-sm file:font-medium"
            />
            <p class="text-xs text-gray-500 dark:text-gray-400 mt-1" safe>
              {`Up to ${attachmentLimits.maxFiles} files, ${attachmentLimits.maxTotalMb} MB in total. Executables and scripts are refused.`}
            </p>
            {/* Filled by `dashboard.js`: each chosen file with a Remove button. */}
            <ul
              class="hidden mt-2 border border-gray-200 dark:border-gray-800 rounded-lg divide-y divide-gray-200 dark:divide-gray-800"
              data-attachment-list
            ></ul>
            {/* Filled by `dashboard.js` with the count and size of the chosen files. */}
            <p
              class="text-xs text-gray-500 dark:text-gray-400 mt-1"
              data-attachment-summary
              aria-live="polite"
            ></p>
          </div>

          {/* Send later (#539): the button says "Schedule Email" once a time is picked. */}
          <ScheduleField
            id="scheduledLocal"
            label="Send later (optional)"
            hint="Leave empty to send now. The time is in your time zone."
          />

          {/* A refusal from before the route ran (a proxy's 413), written by `dashboard.js`. */}
          <p
            class="hidden px-3 py-2 text-sm rounded-lg border border-red-200 bg-red-50 text-red-800 dark:border-red-900/60 dark:bg-red-900/20 dark:text-red-200"
            data-upload-error
            role="alert"
          ></p>

          <button
            type="submit"
            data-schedule-label="Schedule Email"
            class="px-4 py-2 bg-gray-900 dark:bg-gray-100 text-white dark:text-gray-900 text-sm font-medium rounded-lg hover:bg-gray-800 dark:hover:bg-gray-200 transition-colors"
          >
            Send Email
          </button>
        </form>
      </div>
      <LiveHtmlPreviewData />
    </BaseLayout>
  );
}
