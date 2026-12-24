/**
 * The bounce and complaint rates of a workspace (#560): the math, when
 * they warn, and how the home page and the Workspaces page show them.
 */
import { describe, expect, test } from "bun:test";
import {
  formatRate,
  sendingRates,
} from "../../src/modules/workspaces/services/sending-rates.ts";
import { NOTHING_SENT } from "../../src/modules/workspaces/services/workspace-usage.service.ts";
import type { WorkspaceSending } from "../../src/modules/workspaces/types/workspace-sending.types.ts";
import type { DashboardStats } from "../../src/modules/emails/services/stats.service.ts";
import { HomePage } from "../../src/pages/routes/home.tsx";
import { WorkspacesPage } from "../../src/pages/routes/workspaces.tsx";

describe("sendingRates", () => {
  test("nothing sent: no rate, whatever arrived", () => {
    expect(sendingRates({ recipients: 0, bounces: 3, complaints: 1 })).toEqual({
      bounceRate: null,
      complaintRate: null,
      bounceRateHigh: false,
      complaintRateHigh: false,
    });
  });

  test("bounces and complaints per recipient, never over 1", () => {
    expect(sendingRates({ recipients: 400, bounces: 10, complaints: 2 })).toMatchObject({
      bounceRate: 0.025,
      complaintRate: 0.005,
    });
    expect(sendingRates({ recipients: 2, bounces: 5, complaints: 4 })).toMatchObject({
      bounceRate: 1,
      complaintRate: 1,
    });
  });

  test.each([
    ["bounces at 2%", 1000, 20, 0, false, false],
    ["bounces over 2%", 1000, 21, 0, true, false],
    ["complaints under 0.1%", 1001, 0, 1, false, false],
    ["complaints at 0.1%", 1000, 0, 1, false, true],
    ["too few recipients to say", 99, 99, 99, false, false],
    ["just enough recipients", 100, 3, 1, true, true],
  ])("%s", (_name, recipients, bounces, complaints, bounceHigh, complaintHigh) => {
    expect(sendingRates({ recipients, bounces, complaints })).toMatchObject({
      bounceRateHigh: bounceHigh,
      complaintRateHigh: complaintHigh,
    });
  });

  test("as text", () => {
    expect(formatRate(null, 1)).toBe("n/a");
    expect(formatRate(0.025, 1)).toBe("2.5%");
    expect(formatRate(0.0012, 2)).toBe("0.12%");
  });
});

const SENDING: WorkspaceSending = {
  today: 12,
  thisMonth: 3456,
  dailyLimit: 500,
  monthlyLimit: null,
  last30Days: { recipients: 4000, bounces: 10, complaints: 1 },
};
const BAD: WorkspaceSending = {
  ...SENDING,
  last30Days: { recipients: 1000, bounces: 45, complaints: 2 },
};

const home = async (sending: WorkspaceSending): Promise<string> => {
  const stats: DashboardStats = {
    totalEmails: 0,
    sentCount: 0,
    failedCount: 0,
    queuedCount: 0,
    scheduledCount: 0,
    bouncedCount: 0,
    sentLast24h: 0,
    failedLast24h: 0,
    bouncedLast24h: 0,
    successRate: null,
    bounceRate: 0,
    sending,
    inboundTotal: 0,
    inboundLast24h: 0,
    emailsInTrash: 0,
    inboundInTrash: 0,
    totalApiKeys: 0,
    activeApiKeys: 0,
    totalDomains: 0,
    totalTemplates: 0,
    totalWebhooks: 0,
  };
  return await HomePage({ stats });
};

describe("home page: usage and reputation", () => {
  test("usage next to its limits, and both rates without a warning", async () => {
    const html = await home(SENDING);
    expect(html).toContain("3,456");
    expect(html).toContain("since 00:00 UTC, limit 500");
    expect(html).toContain("0.3%");
    expect(html).toContain("10 bounced");
    expect(html).toContain("0.03%");
    expect(html).toContain("1 reported as spam");
    expect(html).not.toContain('role="alert"');
  });

  test("high rates warn, each with what to do", async () => {
    const html = await home(BAD);
    expect(html).toContain("4.5%");
    expect(html).toContain("Above 2%: remove bounced and stale addresses");
    expect(html).toContain("0.20%");
    expect(html).toContain("0.1% or more: send only to people who asked for it");
  });

  test("nothing sent yet: n/a, not 0%", async () => {
    expect((await home(NOTHING_SENT)).match(/n\/a/g)).toHaveLength(3);
  });
});

test("Workspaces page: the numbers of each, high ones marked", async () => {
  const workspace = {
    id: "ws_1",
    name: "Alpha",
    suspended: false,
    createdAt: new Date(),
    statusChangedAt: null,
    members: 1,
    isMember: true,
    limits: {
      limitDailyRecipients: null,
      limitMonthlyRecipients: null,
      limitDomains: null,
      limitApiKeys: null,
      limitMembers: null,
      limitAttachmentMb: null,
    },
  };
  const page = async (sending: WorkspaceSending): Promise<string> =>
    await WorkspacesPage({
      workspaces: [{ ...workspace, sending }],
      currentId: "ws_1",
    });
  const good = await page(SENDING);
  expect(good).toContain("4,000 recipients");
  expect(good).toContain("Bounces 0.3%");
  expect(good).toContain("Complaints 0.03%");
  expect(good).toContain("Today 12, this month 3,456");
  expect(good).not.toContain("(high)");
  const bad = await page(BAD);
  expect(bad).toContain("Bounces 4.5% (high)");
  expect(bad).toContain("Complaints 0.20% (high)");
});
