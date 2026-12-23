/**
 * Scheduled emails in the dashboard (#539): the pure parts. The routes are
 * covered by `dashboard-scheduled-emails.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import {
  InvalidScheduledAtError,
  ScheduledLimitReachedError,
} from "../../src/modules/emails/errors.ts";
import { isWaitingScheduled } from "../../src/modules/emails/services/schedule-time.ts";
import { EmailStatusBadge } from "../../src/pages/components/status-badge.tsx";
import { ScheduleField } from "../../src/pages/components/schedule-field.tsx";
import { TimeDisplay } from "../../src/pages/components/time-display.tsx";
import { sendErrorFlash } from "../../src/pages/flash-errors.ts";
import { emailStatusFilter } from "../../src/pages/lib/email-status-filter.ts";
import { flashUrl, type Flash } from "../../src/pages/lib/flash.ts";
import { trashConfirmText } from "../../src/pages/lib/trash-confirm.ts";
import { sendSuccessFlash } from "../../src/pages/send-warnings.ts";
import { flashOfLocation } from "../flash-of.ts";

const AT = new Date("2027-01-31T07:00:00.000Z");
const waiting = { scheduledAt: AT, status: "queued", attempts: 0, deletedAt: null };

/** Rows that are not waiting: each differs from `waiting` in one field. */
const NOT_WAITING = [
  { ...waiting, scheduledAt: null },
  { ...waiting, status: "cancelled" },
  { ...waiting, attempts: 1 },
  { ...waiting, deletedAt: AT },
];

const banner = (flash: Flash): string | undefined =>
  flashOfLocation(flashUrl("/dashboard/send", flash))?.message;

describe("a waiting scheduled email", () => {
  test("is told from every other email", () => {
    expect(isWaitingScheduled(waiting)).toBe(true);
    for (const email of NOT_WAITING) expect(isWaitingScheduled(email)).toBe(false);
  });

  test("has its own badge and trash question", async () => {
    expect(await EmailStatusBadge({ email: waiting })).toContain("scheduled");
    expect(trashConfirmText(waiting)).toContain("cancelled for good");
    const retried = { ...waiting, attempts: 1 };
    expect(await EmailStatusBadge({ email: retried })).toContain("queued");
    expect(trashConfirmText(retried)).toBe("Move this email to trash?");
  });
});

describe("emailStatusFilter", () => {
  test.each<[string | undefined, ReturnType<typeof emailStatusFilter>]>([
    ["scheduled", { tab: "scheduled", filters: { scheduled: true } }],
    ["queued", { tab: "queued", filters: { status: "queued", scheduled: false } }],
    ["sent", { tab: "sent", filters: { status: "sent" } }],
    ["cancelled", { tab: "cancelled", filters: { status: "cancelled" } }],
    ["nonsense", { tab: undefined, filters: {} }],
    [undefined, { tab: undefined, filters: {} }],
  ])("%p", (raw, expected) => {
    expect(emailStatusFilter(raw)).toEqual(expected);
  });
});

describe("the send banners", () => {
  test("a scheduled send says so, with the domain warnings", () => {
    expect(banner(sendSuccessFlash([], true))).toStartWith("Email scheduled.");
    expect(banner(sendSuccessFlash(["dkim_unverified"], true))).toStartWith(
      "Email scheduled. Warning: the sender domain's DKIM record is not verified",
    );
    expect(banner(sendSuccessFlash(["domain_unregistered"], true))).toStartWith(
      "Email scheduled. Warning: the sender domain is not registered",
    );
  });

  test("each refusal has its text", () => {
    expect(banner(sendErrorFlash(new InvalidScheduledAtError("past", "")))).toBe(
      "Choose a time in the future.",
    );
    expect(banner(sendErrorFlash(new InvalidScheduledAtError("too_far", "")))).toBe(
      "Choose a time at most 30 days ahead.",
    );
    expect(banner(sendErrorFlash(new InvalidScheduledAtError("format", "")))).toBe(
      "Choose a valid date and time.",
    );
    expect(banner(sendErrorFlash(new ScheduledLimitReachedError(7)))).toContain(
      "already has 7 scheduled emails",
    );
  });
});

describe("times", () => {
  test("a time to act on asks the script for the zone; others do not", async () => {
    expect(await TimeDisplay({ value: AT, zone: true })).toContain('data-bm-time="zone"');
    expect(await TimeDisplay({ value: AT })).not.toContain("zone");
  });

  test("the field posts the typed time beside the instant the script fills in", async () => {
    const html = await ScheduleField({
      id: "at",
      label: "Goes out",
      hint: "Pick",
      value: AT,
    });
    expect(html).toContain('name="scheduledLocal"');
    expect(html).toContain('name="scheduledAt"');
    expect(html).toContain('data-schedule-local="2027-01-31T07:00:00.000Z"');
    expect(html).toContain('data-schedule-max-days="30"');
  });
});
