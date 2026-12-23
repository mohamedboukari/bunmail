import { MAX_SCHEDULE_DAYS } from "../../modules/emails/services/schedule-time.ts";

/**
 * A date and time field for a scheduled email (#539), in the viewer's time
 * zone. A `datetime-local` input has no zone and the server cannot know
 * the viewer's, so `dashboard.js` ("Schedule field") writes the instant
 * into the hidden `scheduledAt` and shows the time with its zone. The
 * visible value is posted too, as `scheduledLocal`: without the script the
 * server sees a time and no instant, and refuses instead of sending at once.
 */
export function ScheduleField({
  id,
  label,
  hint,
  value,
  required = false,
}: {
  id: string;
  label: string;
  /** Shown while no time is chosen. */
  hint: string;
  /** The current time, when changing one. */
  value?: Date | null;
  required?: boolean;
}) {
  return (
    <div data-schedule-field data-schedule-max-days={String(MAX_SCHEDULE_DAYS)}>
      <label
        for={id}
        class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
        safe
      >
        {label}
      </label>
      <input
        type="datetime-local"
        id={id}
        name="scheduledLocal"
        required={required}
        data-schedule-local={value ? value.toISOString() : ""}
        class="px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 text-sm focus:outline-hidden focus:ring-2 focus:ring-gray-400 dark:focus:ring-gray-500 dark:[color-scheme:dark]"
      />
      <input type="hidden" name="scheduledAt" value="" data-schedule-at />
      <p
        class="mt-1 text-xs text-gray-500 dark:text-gray-400"
        data-schedule-summary
        aria-live="polite"
        safe
      >
        {hint}
      </p>
    </div>
  );
}
