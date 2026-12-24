/**
 * Bounce and complaint rates, usage and metrics per workspace (#560),
 * against a real Postgres:
 *
 * - Bounces found while sending (the queue, with an injected mailer), and
 *   bounces and complaints that come back later (the real handlers).
 * - What is sent again is not counted again.
 * - Purging the emails and removing the suppressions changes nothing.
 * - Who sees which numbers, on the pages and in the metrics.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { and, eq, sql } from "drizzle-orm";
import { withRequestContext } from "../../src/middleware/request-context.ts";
import {
  handleParsedBounce,
  resolveReturnPath,
} from "../../src/modules/bounces/services/bounce-handler.service.ts";
import {
  mintReturnPath,
  recipientOrder,
} from "../../src/modules/bounces/services/return-path.ts";
import { countedBounces } from "../../src/modules/bounces/models/counted-bounce.schema.ts";
import type { ParsedBounce } from "../../src/modules/bounces/types/bounce.types.ts";
import type { DeliveryGroup } from "../../src/modules/emails/models/email.schema.ts";
import { createEmail } from "../../src/modules/emails/services/email.service.ts";
import type { sendMail } from "../../src/modules/emails/services/mailer.service.ts";
import { runQueueCycle } from "../../src/modules/emails/services/queue.service.ts";
import { getDashboardStats } from "../../src/modules/emails/services/stats.service.ts";
import { handleInboundFeedbackReport } from "../../src/modules/inbound/services/feedback-handler.service.ts";
import {
  dbSnapshot,
  renderMetrics,
} from "../../src/modules/metrics/services/metrics.service.ts";
import { runTrashPurge } from "../../src/modules/trash/services/purge.service.ts";
import { workspaceUsage } from "../../src/modules/workspaces/models/workspace-usage.schema.ts";
import { workspaces } from "../../src/modules/workspaces/models/workspace.schema.ts";
import {
  NOTHING_SENT,
  readSending,
} from "../../src/modules/workspaces/services/workspace-usage.service.ts";
import type { SendingCounts } from "../../src/modules/workspaces/types/workspace-sending.types.ts";
import { pagesPlugin } from "../../src/pages/pages.plugin.tsx";
import {
  db,
  emails,
  failWritesWhere,
  removeInjectedFailures,
  seed,
  suppressions,
  truncateAll,
} from "./_helpers.ts";

const WS_A = "ws_default";
const WS_B = "ws_test_b";
const FROM = "hello@b.example.net";

const dashboard = new Elysia().wrap(withRequestContext).use(pagesPlugin);

let keyB = "";

/** Leaves the shared workspaces as the other files expect them. */
async function reset(): Promise<void> {
  await truncateAll();
  await seed.workspace({ id: WS_B, slug: "test-b" });
  await db
    .update(workspaces)
    .set({ limitDailyRecipients: null, limitMonthlyRecipients: null });
}

beforeEach(async () => {
  await reset();
  keyB = (await seed.apiKey({ name: "b", workspaceId: WS_B })).id;
  await seed.domain({ name: "b.example.net", workspaceId: WS_B });
});
afterEach(removeInjectedFailures);
afterAll(reset);

/* ─── Helpers ─── */

/** What the last 30 days hold for a workspace. */
async function counted(workspaceId = WS_B): Promise<SendingCounts> {
  return (await getDashboardStats(workspaceId)).sending.last30Days;
}

const people = (n: number, prefix = "p"): string =>
  Array.from({ length: n }, (_, i) => `${prefix}${i}@example.org`).join(", ");

/** An email of workspace B, sent already. */
const sent = (toAddress: string, over: { messageId?: string; apiKeyId?: string } = {}) =>
  seed.email({ apiKeyId: keyB, toAddress, status: "sent", ...over });

/** One queue pass whose sends end with these groups. */
const cycle = (
  groups: Record<string, Partial<DeliveryGroup>>,
  during?: () => unknown,
) => {
  const send: typeof sendMail = async (options) => {
    await during?.();
    return {
      messageId: options.messageId,
      deliveryState: Object.fromEntries(
        Object.entries(groups).map(([key, group]) => [
          key,
          { status: "sent", recipients: [], attempts: 1, domain: key, ...group },
        ]),
      ),
    };
  };
  return runQueueCycle({ sendMail: send, signedReturnPath: async () => false });
};
const HARD = {
  status: "failed",
  failureKind: "hard",
  failureCode: "5.1.1",
  lastError: "550 5.1.1 No such user",
} as const;

const dueAgain = () =>
  db.update(emails).set({ nextAttemptAt: sql`NOW() - interval '1 second'` });

/** A DSN at the return path of `recipient` in `emailId`. */
async function bounce(
  emailId: string,
  recipient: string,
  kind: ParsedBounce["kind"] = "hard",
): Promise<unknown> {
  const status = { hard: "5.1.1", soft: "4.4.7", policy: "5.7.1" }[kind];
  const [row] = await db.select().from(emails).where(eq(emails.id, emailId));
  if (!row) throw new Error("no such email");
  const recipientIndex = recipientOrder(row.toAddress, row.cc, row.bcc).indexOf(
    recipient,
  );
  return handleParsedBounce(
    { kind, recipient, status, diagnostic: "no", source: "rfc3464" },
    { email: { id: emailId, apiKeyId: keyB, tags: null }, recipient, recipientIndex },
  );
}

/** An ARF report about the email with this Message-ID. */
async function complain(messageId: string, rcptTo?: string): Promise<string> {
  const raw = `From: feedback@isp.example.net
To: fbl@example.com
Subject: report
MIME-Version: 1.0
Content-Type: multipart/report; report-type=feedback-report; boundary="b"

--b
Content-Type: text/plain

This is an abuse report.

--b
Content-Type: message/feedback-report

Feedback-Type: abuse
User-Agent: Example/1.0
Version: 1
${rcptTo === undefined ? "" : `Original-Rcpt-To: ${rcptTo}\n`}
--b
Content-Type: text/rfc822-headers

Message-ID: <${messageId}>

--b--
`.replaceAll("\n", "\r\n");
  return (await handleInboundFeedbackReport(raw, Buffer.from(raw), null)).outcome;
}

/* ─── Counting ─── */

describe("bounces found while sending", () => {
  test("each refused recipient once, not again when the rest is retried", async () => {
    const { id } = await seed.email({ apiKeyId: keyB, toAddress: people(4) });
    const refused = { ...HARD, recipients: ["p0@example.org", "p1@example.org"] };
    await cycle({ "a.test": refused, "b.test": { status: "retry" } });
    expect((await counted()).bounces).toBe(2);

    await dueAgain();
    await cycle({ "a.test": refused, "b.test": { status: "sent" } });
    const [row] = await db.select().from(emails).where(eq(emails.id, id));
    expect(row?.status).toBe("sent");
    expect((await counted()).bounces).toBe(2);
  });

  test("a second email refused for the same address counts too", async () => {
    await seed.email({ apiKeyId: keyB, toAddress: "p0@example.org" });
    await cycle({ "a.test": { ...HARD, recipients: ["p0@example.org"] } });
    await db.delete(suppressions);
    await seed.email({ apiKeyId: keyB, toAddress: "p0@example.org" });
    await cycle({ "a.test": { ...HARD, recipients: ["p0@example.org"] } });
    expect((await counted()).bounces).toBe(2);
  });

  test("a refusal of the sender and a temporary failure are not bounces", async () => {
    await seed.email({ apiKeyId: keyB, toAddress: people(2) });
    await cycle({
      "a.test": {
        status: "failed",
        failureKind: "policy",
        failureCode: "5.7.1",
        recipients: ["p0@example.org"],
        blocked: true,
      },
      "b.test": { status: "retry", failureKind: "soft", recipients: ["p1@example.org"] },
    });
    expect((await counted()).bounces).toBe(0);
  });

  test("a claim that lost its lease does not count: the next one will", async () => {
    await seed.email({ apiKeyId: keyB, toAddress: "p0@example.org" });
    await cycle({ "a.test": { ...HARD, recipients: ["p0@example.org"] } }, () =>
      db.update(emails).set({ lockedBy: "another-worker" }),
    );
    expect(await db.$count(suppressions)).toBe(1);
    expect((await counted()).bounces).toBe(0);
  });

  test("a counter that cannot be written never makes the email go out again", async () => {
    const { id } = await seed.email({ apiKeyId: keyB, toAddress: "p0@example.org" });
    await failWritesWhere("workspace_usage", { workspace_id: WS_B });
    await cycle({ "a.test": { ...HARD, recipients: ["p0@example.org"] } });
    const [row] = await db.select().from(emails).where(eq(emails.id, id));
    expect(row?.status).toBe("bounced");
    expect(await db.$count(suppressions)).toBe(1);
  });
});

describe("bounces that come back later", () => {
  test("a DSN counts once, however often it is sent again", async () => {
    const { id } = await sent("p0@example.org");
    for (let i = 0; i < 3; i += 1) await bounce(id, "p0@example.org");
    expect((await counted()).bounces).toBe(1);
  });

  test("the same for a temporary one, which files a suppression each time", async () => {
    const { id } = await sent("p0@example.org");
    for (let i = 0; i < 4; i += 1) await bounce(id, "p0@example.org", "soft");
    expect((await counted()).bounces).toBe(1);
  });

  test("nor when its suppression was removed, or a temporary one expired (#564)", async () => {
    const { id } = await sent("p0@example.org");
    await bounce(id, "p0@example.org", "soft");
    await db.update(suppressions).set({ expiresAt: sql`NOW() - interval '1 hour'` });
    await bounce(id, "p0@example.org", "soft");
    await db.delete(suppressions);
    await bounce(id, "p0@example.org");
    expect(await db.$count(suppressions)).toBe(1);
    expect((await counted()).bounces).toBe(1);
  });

  test("nor when copies arrive at the same moment", async () => {
    const { id } = await sent("p0@example.org");
    await Promise.all(Array.from({ length: 8 }, () => bounce(id, "p0@example.org")));
    expect((await counted()).bounces).toBe(1);
  });

  test("the position comes from the return path: two recipients, two counts", async () => {
    const { id: emailId } = await sent("p0@example.org, p1@example.org");
    for (const index of [0, 1, 1, 0]) {
      const recipient = `p${index}@example.org`;
      const address = mintReturnPath({ emailId, index, recipient }, "example.com");
      const binding = await resolveReturnPath(address ?? "");
      if (!binding) throw new Error("the return path does not resolve");
      await handleParsedBounce(
        { kind: "hard", recipient, status: "5.1.1", diagnostic: "no", source: "rfc3464" },
        binding,
      );
    }
    expect((await counted()).bounces).toBe(2);
  });

  test("a bounce that could not be recorded counts when it is delivered again", async () => {
    const { id } = await sent("p0@example.org");
    await failWritesWhere("workspace_usage", { workspace_id: WS_B });
    const failed = await bounce(id, "p0@example.org").then(
      () => false,
      () => true,
    );
    expect(failed).toBe(true);
    await removeInjectedFailures();
    await bounce(id, "p0@example.org");
    expect((await counted()).bounces).toBe(1);
  });

  test("what was counted goes with the email, the count stays", async () => {
    const { id } = await sent("p0@example.org");
    await bounce(id, "p0@example.org");
    expect(await db.$count(countedBounces)).toBe(1);
    await db.delete(emails);
    expect(await db.$count(countedBounces)).toBe(0);
    expect((await counted()).bounces).toBe(1);
  });

  test("every recipient of an email counts, and every email to an address", async () => {
    const both = await sent("p0@example.org, p1@example.org");
    const other = await sent("p0@example.org");
    for (let i = 0; i < 2; i += 1) {
      await bounce(both.id, "p0@example.org");
      await bounce(both.id, "p1@example.org");
      await bounce(other.id, "p0@example.org");
    }
    expect((await counted()).bounces).toBe(3);
  });

  test("a DSN for an email still being retried counts once, then and later", async () => {
    const { id } = await seed.email({ apiKeyId: keyB, toAddress: people(2) });
    await bounce(id, "p0@example.org");
    expect((await counted()).bounces).toBe(1);
    await db.update(emails).set({ status: "sent" });
    await bounce(id, "p0@example.org");
    expect((await counted()).bounces).toBe(1);
    await bounce(id, "p1@example.org");
    expect((await counted()).bounces).toBe(2);
  });

  test("a DSN about the sender does not count", async () => {
    const { id } = await sent("p0@example.org");
    await bounce(id, "p0@example.org", "policy");
    expect((await counted()).bounces).toBe(0);
  });
});

describe("complaints", () => {
  test("one per address and key, however many reports arrive", async () => {
    await sent("p0@example.org", { messageId: "<one@example.com>" });
    await sent("p0@example.org", { messageId: "<two@example.com>" });
    expect(await complain("one@example.com")).toBe("complained");
    expect(await complain("one@example.com")).toBe("already-complained");
    expect(await complain("two@example.com")).toBe("already-complained");
    expect((await counted()).complaints).toBe(1);
  });

  test("a report that names no recipient cannot be told from a repeat: not counted", async () => {
    await sent(people(2), { messageId: "<one@example.com>" });
    expect(await complain("one@example.com")).toBe("complained-no-recipient");
    expect((await counted()).complaints).toBe(0);
    expect(await complain("one@example.com", "p1@example.org")).toBe("complained");
    expect((await counted()).complaints).toBe(1);
  });
});

test("counts of a limited workspace stay off the row its sends lock", async () => {
  await db
    .update(workspaces)
    .set({ limitDailyRecipients: 5 })
    .where(eq(workspaces.id, WS_B));
  const mail = { from: FROM, to: people(3), subject: "s", text: "t" };
  await createEmail(mail, keyB);
  await bounce((await sent("x@example.org")).id, "x@example.org");
  await sent("y@example.org", { messageId: "<y@example.com>" });
  await complain("y@example.com");
  const [locked] = await db
    .select()
    .from(workspaceUsage)
    .where(and(eq(workspaceUsage.workspaceId, WS_B), eq(workspaceUsage.shard, 0)));
  expect(locked).toMatchObject({ recipients: 3, bounces: 0, complaints: 0 });
  expect(await counted()).toEqual({ recipients: 3, bounces: 1, complaints: 1 });
});

test("one row holds several: with 16 of them, 17 must share one", async () => {
  const all = people(17).split(", ");
  const { id } = await sent(all.join(", "), { messageId: "<many@example.com>" });
  for (const address of all) {
    await bounce(id, address);
    await complain("many@example.com", address);
  }
  expect(await counted()).toMatchObject({ bounces: 17, complaints: 17 });
});

/* ─── The numbers ─── */

describe("rates over 30 days", () => {
  /** 200 recipients, 5 bounces (2.5%) and 1 complaint (0.5%) in workspace B. */
  async function knownTraffic(): Promise<void> {
    for (let i = 0; i < 4; i += 1) {
      const mail = { from: FROM, to: people(50, `r${i}-`), subject: "s", text: "t" };
      await createEmail(mail, keyB);
    }
    await db.update(emails).set({ status: "sent" });
    const [first] = await db.select({ id: emails.id }).from(emails).limit(1);
    if (!first) throw new Error("no email");
    await db
      .update(emails)
      .set({ messageId: "<known@example.com>", toAddress: people(50) })
      .where(eq(emails.id, first.id));
    for (let i = 0; i < 5; i += 1) await bounce(first.id, `p${i}@example.org`);
    await complain("known@example.com", "p9@example.org");
  }
  const KNOWN: SendingCounts = { recipients: 200, bounces: 5, complaints: 1 };

  test("known sends, bounces and complaints, before and after a purge", async () => {
    await knownTraffic();
    expect(await counted()).toEqual(KNOWN);

    await db.update(emails).set({ deletedAt: sql`NOW() - interval '400 days'` });
    await runTrashPurge();
    await db.delete(suppressions);
    expect(await db.$count(emails)).toBe(0);
    expect(await counted()).toEqual(KNOWN);
  });

  test("today and the 29 days before it, not the 30th", async () => {
    const on = (daysAgo: number, n: number) =>
      db.insert(workspaceUsage).values({
        workspaceId: WS_B,
        day: sql`(NOW() AT TIME ZONE 'UTC')::date - ${sql.raw(String(daysAgo))}`,
        shard: 1,
        recipients: n,
        bounces: n,
        complaints: n,
      });
    await on(0, 1);
    await on(29, 10);
    await on(30, 100);
    await on(200, 1000);
    expect(await counted()).toEqual({ recipients: 11, bounces: 11, complaints: 11 });
    expect((await readSending(WS_B)).get(WS_B)?.today).toBe(1);
  });

  test("the month starts on the 1st, which can be before the 30 days", async () => {
    const firstDay = sql`date_trunc('month', NOW() AT TIME ZONE 'UTC')::date`;
    for (const [day, recipients] of [
      [firstDay, 7],
      [sql`${firstDay} - 1`, 100],
    ] as const) {
      await db
        .insert(workspaceUsage)
        .values({ workspaceId: WS_B, day, shard: 1, recipients });
    }
    expect((await readSending(WS_B)).get(WS_B)?.thisMonth).toBe(7);
  });

  function page(path: string, token: string): Promise<Response> {
    const headers = { cookie: `bm_session=${token}` };
    return dashboard.handle(new Request(`http://localhost${path}`, { headers }));
  }

  test("a workspace sees its own numbers only, the instance owner those of all", async () => {
    await knownTraffic();
    expect(await counted(WS_A)).toEqual(NOTHING_SENT.last30Days);

    const { id: ownerId } = await seed.owner({ email: "instance@example.com" });
    const owner = (await seed.session({ userId: ownerId })).token;
    const login = async (
      email: string,
      role: "admin" | "member",
      workspaceId: string,
    ) => {
      const { id } = await seed.user({ email, role, workspaceId });
      return (await seed.session({ userId: id, workspaceId })).token;
    };
    const memberB = await login("b@example.com", "member", WS_B);
    const adminA = await login("a@example.com", "admin", WS_A);

    const own = await (await page("/dashboard", memberB)).text();
    expect(own).toContain("2.5%");
    expect(own).toContain("5 bounced");
    expect(own).toContain("0.50%");
    expect(own).toContain('role="alert"');

    const others = await (await page("/dashboard", adminA)).text();
    expect(others).toContain("0 bounced");
    expect(others).not.toContain("2.5%");
    expect(others).not.toContain("0.50%");

    const all = await (await page("/dashboard/workspaces", owner)).text();
    expect(all).toContain("200 recipients");
    expect(all).toContain("Bounces 2.5% (high)");
    expect(all).toContain("Complaints 0.50% (high)");
    expect(all).not.toContain("@example.org");
    for (const token of [memberB, adminA]) {
      const refused = await page("/dashboard/workspaces", token);
      expect(await refused.text()).not.toContain("200 recipients");
    }
  });

  test("metrics: totals since the start, by workspace id and never by name", async () => {
    await knownTraffic();
    await db.insert(workspaceUsage).values({
      workspaceId: WS_B,
      day: sql`(NOW() AT TIME ZONE 'UTC')::date - 90`,
      shard: 1,
      recipients: 1000,
    });
    /** Past the cache of an earlier read, in this file or another. */
    await dbSnapshot(Date.now() + 60_000);
    const text = await renderMetrics();
    expect(text).toContain("# TYPE bunmail_workspace_recipients_total counter");
    expect(text).toContain(
      `bunmail_workspace_recipients_total{workspace="${WS_B}"} 1200`,
    );
    expect(text).toContain(`bunmail_workspace_bounces_total{workspace="${WS_B}"} 5`);
    expect(text).toContain(`bunmail_workspace_complaints_total{workspace="${WS_B}"} 1`);
    expect(text).toContain(`bunmail_workspace_recipients_total{workspace="${WS_A}"} 0`);
    const [row] = await db.select().from(workspaces).where(eq(workspaces.id, WS_B));
    expect(text).not.toContain(`workspace="${row?.name}"`);
  });
});
