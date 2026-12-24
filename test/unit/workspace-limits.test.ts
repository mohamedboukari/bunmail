/** The pure parts of the workspace limits (#559): the form, the changes, the restart times. */
import { describe, expect, test } from "bun:test";
import { SendLimitReachedError } from "../../src/modules/emails/errors.ts";
import { serializeSendError } from "../../src/modules/emails/serializations/send-error.serialization.ts";
import { secondsUntilRestart } from "../../src/modules/emails/services/send-period.ts";
import { WorkspaceLimitReachedError } from "../../src/modules/workspaces/errors.ts";
import {
  changedLimits,
  parseWorkspaceLimits,
} from "../../src/modules/workspaces/services/workspace-limit-values.ts";
import type {
  WorkspaceLimits,
  WorkspaceLimitsForm,
} from "../../src/modules/workspaces/types/workspace-limits.types.ts";

const EMPTY: WorkspaceLimitsForm = {
  limitDailyRecipients: "",
  limitMonthlyRecipients: "",
  limitDomains: "",
  limitApiKeys: "",
  limitMembers: "",
  limitAttachmentMb: "",
};
const NONE: WorkspaceLimits = {
  limitDailyRecipients: null,
  limitMonthlyRecipients: null,
  limitDomains: null,
  limitApiKeys: null,
  limitMembers: null,
  limitAttachmentMb: null,
};

describe("parseWorkspaceLimits", () => {
  test("empty is no limit, a whole number is one, spaces around it are fine", () => {
    expect(parseWorkspaceLimits(EMPTY)).toEqual(NONE);
    expect(
      parseWorkspaceLimits({ ...EMPTY, limitDomains: " 3 ", limitMembers: "  " }),
    ).toEqual({ ...NONE, limitDomains: 3 });
  });

  test("each limit accepts 1 and its highest value, and nothing past either", () => {
    const daily = (value: string) =>
      parseWorkspaceLimits({ ...EMPTY, limitDailyRecipients: value })
        ?.limitDailyRecipients;
    const megabytes = (value: string) =>
      parseWorkspaceLimits({ ...EMPTY, limitAttachmentMb: value })?.limitAttachmentMb;
    expect(daily("1")).toBe(1);
    expect(daily("1000000000")).toBe(1_000_000_000);
    expect(daily("1000000001")).toBeUndefined();
    expect(megabytes("18")).toBe(18);
    expect(megabytes("19")).toBeUndefined();
  });

  test.each(["0", "-1", "1.5", "1e3", "0x10", "+5", "1,000", "ten", "1 0", "٣"])(
    "%p is refused, whichever field it is in",
    (value) => {
      for (const name of Object.keys(EMPTY)) {
        expect(parseWorkspaceLimits({ ...EMPTY, [name]: value })).toBeNull();
      }
    },
  );
});

describe("changedLimits", () => {
  test("only what differs, removing a limit included", () => {
    const from = { ...NONE, limitDomains: 3, limitMembers: 5 };
    expect(changedLimits(from, { ...NONE, limitApiKeys: 2, limitMembers: 5 })).toEqual({
      limitDomains: { from: 3, to: null },
      limitApiKeys: { from: null, to: 2 },
    });
    expect(changedLimits(from, { ...from })).toBeNull();
  });
});

describe("secondsUntilRestart", () => {
  const at = (period: "day" | "month", iso: string) =>
    secondsUntilRestart(period, new Date(iso));

  test("a day ends at 00:00 UTC", () => {
    expect(at("day", "2026-12-24T00:00:00Z")).toBe(86_400);
    expect(at("day", "2026-12-24T23:59:00Z")).toBe(60);
    expect(at("day", "2026-12-31T23:59:59.999Z")).toBe(1);
  });

  test("a month ends on the 1st, over a year and in February", () => {
    expect(at("month", "2026-12-31T23:00:00Z")).toBe(3_600);
    expect(at("month", "2027-02-28T00:00:00Z")).toBe(86_400);
    expect(at("month", "2028-02-28T00:00:00Z")).toBe(2 * 86_400);
    /** The 31st of a long month before a short one is not carried past it. */
    expect(at("month", "2027-01-31T00:00:00Z")).toBe(86_400);
  });
});

describe("the refusals", () => {
  test("a send limit is a 429 with the numbers and when to retry", () => {
    const error = new SendLimitReachedError({
      period: "month",
      limit: 100,
      remaining: 2,
      recipients: 3,
      retryAfterSec: 90,
    });
    expect(serializeSendError(error)).toEqual({
      status: 429,
      retryAfterSec: 90,
      body: {
        success: false,
        code: "MONTHLY_SEND_LIMIT_REACHED",
        error:
          "This workspace may send to at most 100 recipients a month and has 2 left; this email has 3. The count restarts on the 1st at 00:00 UTC.",
      },
    });
  });

  test("the other limits are a 403 naming what is full", () => {
    const domains = new WorkspaceLimitReachedError("domains", 3);
    const keys = new WorkspaceLimitReachedError("api_keys", 4);
    expect([domains.status, domains.code]).toEqual([403, "DOMAIN_LIMIT_REACHED"]);
    expect(domains.message).toContain("at most 3 domains");
    expect([keys.status, keys.code]).toEqual([403, "API_KEY_LIMIT_REACHED"]);
    expect(keys.message).toContain("at most 4 active API keys");
  });
});
