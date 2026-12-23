import { HtmlEditorScript } from "../static-assets.tsx";
import { LiveHtmlPreview, LiveHtmlPreviewData, previewCsp } from "./html-preview.tsx";

/** One toolbar control of the visual editor; `label` is its accessible name and tooltip. */
interface Tool {
  /** Read by `html-editor.js`. */
  command: string;
  label: string;
  /** Text shown on the button, for a tool without an icon. */
  text?: string;
  textClass?: string;
  /** SVG path data on a 24x24 grid. */
  icon?: string;
  /** Has an on/off state (`aria-pressed`). */
  toggles?: boolean;
}

/** The tools in groups; the colour picker follows `foreColor`. */
const TOOL_GROUPS: Tool[][] = [
  [
    { command: "bold", label: "Bold", text: "B", textClass: "font-bold", toggles: true },
    {
      command: "italic",
      label: "Italic",
      text: "I",
      textClass: "italic font-serif",
      toggles: true,
    },
    {
      command: "underline",
      label: "Underline",
      text: "U",
      textClass: "underline",
      toggles: true,
    },
  ],
  [
    { command: "h1", label: "Heading 1", text: "H1", toggles: true },
    { command: "h2", label: "Heading 2", text: "H2", toggles: true },
    { command: "h3", label: "Heading 3", text: "H3", toggles: true },
  ],
  [{ command: "foreColor", label: "Apply the text color", text: "A" }],
  [
    {
      command: "insertUnorderedList",
      label: "Bulleted list",
      icon: "M9 6h12M9 12h12M9 18h12M4 6h.01M4 12h.01M4 18h.01",
      toggles: true,
    },
    {
      command: "insertOrderedList",
      label: "Numbered list",
      icon: "M10 6h11M10 12h11M10 18h11M4 4v4M3 8h2M3 14h2.5L3 18h2.5",
      toggles: true,
    },
  ],
  [
    {
      command: "justifyLeft",
      label: "Align left",
      icon: "M3 6h18M3 12h12M3 18h15",
      toggles: true,
    },
    {
      command: "justifyCenter",
      label: "Align center",
      icon: "M3 6h18M6 12h12M5 18h14",
      toggles: true,
    },
    {
      command: "justifyRight",
      label: "Align right",
      icon: "M3 6h18M9 12h12M6 18h15",
      toggles: true,
    },
  ],
  [
    {
      command: "link",
      label: "Link",
      icon: "M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7",
      toggles: true,
    },
    {
      command: "clear",
      label: "Clear formatting",
      icon: "M4 7V4h16v3M9 20h4M12 4l-2 16M15 15l5 5M20 15l-5 5",
    },
  ],
];

/** Classes of a small bordered button (the link panel). */
const PANEL_BUTTON =
  "px-2.5 py-1 rounded-md border border-gray-300 dark:border-gray-700 text-xs font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-gray-400 dark:focus-visible:ring-gray-500";

interface HtmlEditorProps {
  /** Label of the field, e.g. "HTML". */
  label: string;
  placeholder: string;
  /** The HTML to start with. */
  value?: string | null;
  previewTitle: string;
  /** Text under the field. */
  hint: string;
  /** Show `{{variable}}` with sample values in the preview (templates). */
  samples?: boolean;
  /** The HTML is not all the operator's own: see {@link LiveHtmlPreview}. */
  untrusted?: boolean;
  /**
   * Where the quoted email starts in `value` (the reply form): Visual mode
   * edits what is before it and keeps the rest exactly as it is.
   */
  quoteFrom?: number;
}

/**
 * HtmlEditor (#540): the HTML field of the send, reply and template forms,
 * posted as `html`, with a live preview beside it.
 *
 * The `<textarea>` is the form field and works without JavaScript.
 * `assets/html-editor.js` adds a Visual mode over it: a toolbar and an
 * editable frame, both hidden until the script has started. Use once per
 * page (the field's id is `html`).
 */
export function HtmlEditor({
  label,
  placeholder,
  value,
  previewTitle,
  hint,
  samples = true,
  untrusted = false,
  quoteFrom,
}: HtmlEditorProps) {
  return (
    <div
      data-html-editor
      data-editor-csp={previewCsp(false)}
      data-quote-from={quoteFrom === undefined ? undefined : String(quoteFrom)}
    >
      <div class="flex items-end gap-3 mb-1">
        <label
          for="html"
          class="block text-sm font-medium text-gray-700 dark:text-gray-300"
          safe
        >
          {label}
        </label>
        <div
          class="hidden inline-flex rounded-lg border border-gray-300 dark:border-gray-700 overflow-hidden"
          role="group"
          aria-label="Editing mode"
          data-editor-modes
        >
          <ModeButton mode="visual" text="Visual" />
          <ModeButton mode="html" text="HTML" />
        </div>
      </div>
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <div class="min-w-0 flex flex-col">
          <div
            class="hidden flex-1 rounded-lg border border-gray-300 dark:border-gray-700 overflow-hidden focus-within:ring-2 focus-within:ring-gray-400 dark:focus-within:ring-gray-500"
            data-editor-visual
          >
            <Toolbar />
            <LinkPanel />
            {/* `allow-scripts` lets WebKit run the page's own listeners on the
                frame; its policy allows no script (see `html-editor.js`). */}
            <iframe
              class="block w-full bg-white"
              style="height:256px"
              sandbox="allow-same-origin allow-scripts"
              title={`${label}, visual editor`}
              data-editor-frame
            ></iframe>
          </div>
          <textarea
            id="html"
            name="html"
            rows="12"
            placeholder={placeholder}
            class="flex-1 w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 text-sm focus:outline-hidden focus:ring-2 focus:ring-gray-400 dark:focus:ring-gray-500 focus:border-transparent font-mono"
            safe
          >
            {value ?? ""}
          </textarea>
        </div>
        <div class="border border-gray-200 dark:border-gray-800 rounded-lg bg-white dark:bg-gray-900 p-3 overflow-auto">
          <LiveHtmlPreview
            textareaId="html"
            initialHtml={value}
            title={previewTitle}
            samples={samples}
            untrusted={untrusted}
          />
        </div>
      </div>
      <p
        class="hidden mt-1 text-xs text-amber-700 dark:text-amber-400"
        role="status"
        data-editor-note
      ></p>
      <p class="mt-1 text-xs text-gray-400 dark:text-gray-500" safe>
        {hint}
      </p>
      <LiveHtmlPreviewData />
      <HtmlEditorScript />
    </div>
  );
}

/** One half of the Visual / HTML switch. */
function ModeButton({ mode, text }: { mode: "visual" | "html"; text: string }) {
  return (
    <button
      type="button"
      data-editor-mode={mode}
      aria-pressed="false"
      class="px-3 py-1 text-xs font-medium text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 aria-pressed:bg-gray-900 aria-pressed:text-white dark:aria-pressed:bg-gray-100 dark:aria-pressed:text-gray-900 aria-disabled:opacity-50 aria-disabled:cursor-not-allowed focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-gray-400"
      safe
    >
      {text}
    </button>
  );
}

/** The formatting buttons: one Tab stop, arrow keys between them. */
function Toolbar() {
  return (
    <div
      role="toolbar"
      aria-label="Formatting"
      aria-controls="html"
      class="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1.5 border-b border-gray-200 dark:border-gray-800 bg-gray-50 dark:bg-gray-900"
    >
      {TOOL_GROUPS.map((group) => (
        <div class="flex items-center gap-0.5">
          {group.map((tool) => (
            <ToolButton tool={tool} />
          ))}
          {group.some((tool) => tool.command === "foreColor") && (
            <input
              type="color"
              value="#c81e1e"
              aria-label="Text color"
              title="Text color"
              data-editor-colour
              class="h-6 w-7 rounded cursor-pointer bg-transparent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-gray-400"
            />
          )}
        </div>
      ))}
    </div>
  );
}

/** One toolbar button. */
function ToolButton({ tool }: { tool: Tool }) {
  return (
    <button
      type="button"
      data-editor-command={tool.command}
      aria-label={tool.label}
      title={tool.label}
      aria-pressed={tool.toggles === true ? "false" : undefined}
      class="h-8 min-w-8 px-1.5 inline-flex items-center justify-center rounded text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-800 aria-pressed:bg-gray-300 dark:aria-pressed:bg-gray-700 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-gray-400"
    >
      {tool.icon !== undefined ? (
        <svg
          viewBox="0 0 24 24"
          class="w-4 h-4"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d={tool.icon} />
        </svg>
      ) : (
        <span class={tool.textClass} safe>
          {tool.text ?? ""}
        </span>
      )}
    </button>
  );
}

/** The link address, asked under the toolbar. Its field has no name, so it is never posted. */
function LinkPanel() {
  return (
    <div
      class="hidden flex flex-wrap items-center gap-2 px-2 py-1.5 border-b border-gray-200 dark:border-gray-800 bg-gray-50 dark:bg-gray-900"
      role="group"
      aria-label="Link"
      data-editor-link
    >
      <input
        type="text"
        inputmode="url"
        autocomplete="off"
        aria-label="Link address"
        placeholder={"https://example.com or {{link}}"}
        data-editor-link-address
        class="flex-1 min-w-40 px-2 py-1 rounded-md border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 text-xs focus:outline-hidden focus:ring-2 focus:ring-gray-400 dark:focus:ring-gray-500 aria-invalid:border-red-500"
      />
      <button type="button" class={PANEL_BUTTON} data-editor-link-apply>
        Apply
      </button>
      <button type="button" class={PANEL_BUTTON} data-editor-link-remove>
        Remove link
      </button>
      <button type="button" class={PANEL_BUTTON} data-editor-link-cancel>
        Cancel
      </button>
    </div>
  );
}
