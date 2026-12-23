/**
 * The time a send asks for with `scheduledAt` (#539). Pure: the caller
 * passes the current time.
 */

/** How far ahead an email may be scheduled, in days. */
export const MAX_SCHEDULE_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Which rule a `scheduledAt` broke. */
export type ScheduleProblem = "format" | "past" | "too_far";

/**
 * An RFC 3339 date and time. The offset is required: a time without one
 * would be read in the server's zone, which the caller cannot know.
 */
const DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/**
 * Checks a `scheduledAt`: an existing date and time with an offset, after
 * `now` and at most {@link MAX_SCHEDULE_DAYS} days ahead.
 */
export function parseScheduledAt(
  raw: string,
  now: Date,
): { ok: true; at: Date } | { ok: false; problem: ScheduleProblem } {
  const match = DATE_TIME.exec(raw);
  if (!match) return { ok: false, problem: "format" };
  /** `Date` turns 30 February into 2 March: the day must exist in its month. */
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth) {
    return { ok: false, problem: "format" };
  }
  const at = new Date(raw);
  if (Number.isNaN(at.getTime())) return { ok: false, problem: "format" };
  if (at.getTime() <= now.getTime()) return { ok: false, problem: "past" };
  if (at.getTime() > now.getTime() + MAX_SCHEDULE_DAYS * DAY_MS) {
    return { ok: false, problem: "too_far" };
  }
  return { ok: true, at };
}

/** The refusal's text; never echoes the submitted value. */
export function describeScheduleProblem(problem: ScheduleProblem): string {
  switch (problem) {
    case "format":
      return "scheduledAt must be a date and time with an offset, for example 2027-01-31T08:00:00+01:00.";
    case "past":
      return "scheduledAt must be in the future.";
    case "too_far":
      return `scheduledAt must be at most ${MAX_SCHEDULE_DAYS} days ahead.`;
  }
}

/**
 * Whether an email still waits for its scheduled time (#539), so it can be
 * moved, sent now or cancelled. The same rule as `waitingScheduled` in
 * `email-schedule.service.ts`, for a row already read.
 */
export function isWaitingScheduled(email: {
  scheduledAt: Date | null;
  status: string;
  attempts: number;
  deletedAt: Date | null;
}): boolean {
  return (
    email.scheduledAt !== null &&
    email.status === "queued" &&
    email.attempts === 0 &&
    email.deletedAt === null
  );
}
