import { describe, expect, test } from "bun:test";
import { readScheduledEmailsMaxPerApiKey } from "../../src/config.ts";
import {
  describeScheduleProblem,
  parseScheduledAt,
} from "../../src/modules/emails/services/schedule-time.ts";

/** `scheduledAt` (#539): which times a send may ask for. */

const NOW = new Date("2027-01-31T10:00:00.000Z");

describe("parseScheduledAt", () => {
  test.each([
    ["2027-01-31T10:00:01Z", "2027-01-31T10:00:01.000Z"],
    ["2027-02-01T08:00Z", "2027-02-01T08:00:00.000Z"],
    ["2027-02-01T08:00:00.123456Z", "2027-02-01T08:00:00.123Z"],
    ["2027-02-01T08:00:00+01:00", "2027-02-01T07:00:00.000Z"],
    ["2027-02-01T08:00:00-05:30", "2027-02-01T13:30:00.000Z"],
    /** Earlier on the clock, later in time: only the instant counts. */
    ["2027-01-31T09:30:00-01:00", "2027-01-31T10:30:00.000Z"],
    /** Exactly 30 days ahead. */
    ["2027-03-02T10:00:00Z", "2027-03-02T10:00:00.000Z"],
  ])("%s is %s", (raw, iso) => {
    const parsed = parseScheduledAt(raw, NOW);
    expect(parsed.ok ? parsed.at.toISOString() : parsed.problem).toBe(iso);
  });

  test.each([
    ["", "format"],
    ["tomorrow", "format"],
    ["2027-02-01", "format"],
    ["2027-02-01T08:00:00", "format"],
    ["2027-02-01 08:00:00Z", "format"],
    ["2027-02-01T08:00:00+0100", "format"],
    ["2027-02-01T08:00:00+24:00", "format"],
    ["2027-02-01T24:00:00Z", "format"],
    ["2027-02-01T08:60:00Z", "format"],
    ["2027-02-29T08:00:00Z", "format"],
    ["2027-02-30T08:00:00Z", "format"],
    ["2027-02-00T08:00:00Z", "format"],
    ["2027-13-01T08:00:00Z", "format"],
    ["2027-00-01T08:00:00Z", "format"],
    [" 2027-02-01T08:00:00Z", "format"],
    ["2027-02-01T08:00:00Z\n", "format"],
    ["1801476000000", "format"],
    ["2027-01-31T10:00:00Z", "past"],
    ["2027-01-31T10:30:00+01:00", "past"],
    ["2020-01-01T00:00:00Z", "past"],
    ["2027-03-02T10:00:01Z", "too_far"],
    ["9999-12-31T23:59:59Z", "too_far"],
  ])("%p is refused: %s", (raw, problem) => {
    const parsed = parseScheduledAt(raw, NOW);
    expect(parsed.ok ? "accepted" : parsed.problem).toBe(problem);
  });

  test("29 February exists in a leap year", () => {
    const now = new Date("2028-02-20T00:00:00Z");
    expect(parseScheduledAt("2028-02-29T08:00:00Z", now).ok).toBe(true);
  });

  test("every refusal names the field", () => {
    for (const problem of ["format", "past", "too_far"] as const) {
      expect(describeScheduleProblem(problem)).toStartWith("scheduledAt must ");
    }
  });
});

describe("readScheduledEmailsMaxPerApiKey", () => {
  test("unset or blank: the default", () => {
    for (const raw of [undefined, "", " "]) {
      expect(readScheduledEmailsMaxPerApiKey(raw)).toBe(1000);
    }
  });

  test("1 to 100000; anything else refuses to boot", () => {
    expect(readScheduledEmailsMaxPerApiKey("1")).toBe(1);
    expect(readScheduledEmailsMaxPerApiKey("100000")).toBe(100_000);
    for (const raw of ["0", "100001", "-1", "1.5", "many", "1e3"]) {
      expect(() => readScheduledEmailsMaxPerApiKey(raw)).toThrow(
        /SCHEDULED_EMAILS_MAX_PER_API_KEY/,
      );
    }
  });
});
