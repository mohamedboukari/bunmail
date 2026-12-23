/**
 * Scheduled emails (#539) against a real Postgres: created over REST, left
 * alone by the queue until their time, changed or cancelled only while no
 * worker has claimed them, checked again when due, and retried for the
 * whole window counted from the scheduled time. No SMTP: the queue gets an
 * injected mailer.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { Elysia } from "elysia";
import { config } from "../../src/config.ts";
import { apiPlugins } from "../../src/modules/api-plugins.ts";
import { apiKeys } from "../../src/modules/api-keys/models/api-key.schema.ts";
import { domains } from "../../src/modules/domains/models/domain.schema.ts";
import { emailAttachments } from "../../src/modules/emails/models/email-attachment.schema.ts";
import type { DeliveryGroup } from "../../src/modules/emails/models/email.schema.ts";
import {
  ScheduledLimitReachedError,
  InvalidScheduledAtError,
} from "../../src/modules/emails/errors.ts";
import * as emailService from "../../src/modules/emails/services/email.service.ts";
import type { sendMail } from "../../src/modules/emails/services/mailer.service.ts";
import { claimNextEmails } from "../../src/modules/emails/services/queue-claim.service.ts";
import { runQueueCycle } from "../../src/modules/emails/services/queue.service.ts";
import { readQueueSnapshot } from "../../src/modules/metrics/services/db-gauges.service.ts";
import { webhookDeliveries } from "../../src/modules/webhooks/models/webhook-delivery.schema.ts";
import { WEBHOOK_EVENT_TYPES } from "../../src/modules/webhooks/types/webhook.types.ts";
import { db, emails, seed, truncateAll } from "./_helpers.ts";

const app = new Elysia().use(apiPlugins);
const savedConfig = {
  env: config.env,
  maxPerApiKey: config.scheduledEmails.maxPerApiKey,
  requireVerifiedDomain: config.mail.requireVerifiedDomain,
};

/** Every address the injected mailer was asked to send to, in order. */
const sent: string[] = [];
let outcome: DeliveryGroup["status"] = "sent";

const mailer: typeof sendMail = async (options) => {
  /** Nobody left to send to: the real mailer keeps the state as it is. */
  const state = options.existingState ?? {};
  const groups = Object.values(state);
  if (groups.length > 0 && groups.every((group) => group.status === "failed")) {
    return { messageId: options.messageId, deliveryState: state };
  }
  sent.push(options.to);
  const group: DeliveryGroup = {
    status: outcome,
    recipients: [options.to],
    attempts: 1,
    domain: "example.org",
    ...(outcome === "sent" ? {} : { failureKind: "soft", lastError: "451 try later" }),
  };
  return { messageId: options.messageId, deliveryState: { "example.org": group } };
};

const cycle = (): Promise<void> =>
  runQueueCycle({ sendMail: mailer, signedReturnPath: async () => false });

interface Ctx {
  apiKeyId: string;
  rawKey: string;
  from: string;
  domainId: string;
}

let ctx: Ctx;

const inHours = (hours: number): string =>
  new Date(Date.now() + hours * 3_600_000).toISOString();

async function request(
  method: string,
  path: string,
  body?: unknown,
  key = ctx.rawKey,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await app.handle(
    new Request(`http://localhost/api/v1/emails${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  const parsed: unknown = await response.json().catch(() => null);
  return {
    status: response.status,
    body: typeof parsed === "object" && parsed !== null ? { ...parsed } : {},
  };
}

const message = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  from: ctx.from,
  to: "user@example.org",
  subject: "Hello",
  text: "hi",
  ...over,
});

/** Schedules one email through the service and returns its id. */
async function schedule(hours = 2, to = "user@example.org"): Promise<string> {
  const { email } = await emailService.createEmail(
    { from: ctx.from, to, subject: "Hello", text: "hi", scheduledAt: inHours(hours) },
    ctx.apiKeyId,
  );
  return email.id;
}

async function row(id: string) {
  const [found] = await db.select().from(emails).where(eq(emails.id, id));
  if (!found) throw new Error(`no email ${id}`);
  return found;
}

/** The scheduled time has come (`ago` in the past). */
async function makeDue(id: string, ago = "1 second"): Promise<void> {
  const at = sql`NOW() - interval ${sql.raw(`'${ago}'`)}`;
  await db
    .update(emails)
    .set({ scheduledAt: at, nextAttemptAt: at })
    .where(eq(emails.id, id));
}

async function events(event: string): Promise<Record<string, unknown>[]> {
  const rows = await db
    .select({ payload: webhookDeliveries.payload })
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.event, event));
  return rows.map(({ payload }) => {
    const body: { data: Record<string, unknown> } = JSON.parse(payload);
    return body.data;
  });
}

beforeEach(async () => {
  await truncateAll();
  sent.length = 0;
  outcome = "sent";
  Object.assign(config, { env: "production" });
  Object.assign(config.scheduledEmails, { maxPerApiKey: savedConfig.maxPerApiKey });
  Object.assign(config.mail, {
    requireVerifiedDomain: savedConfig.requireVerifiedDomain,
  });
  const { id: apiKeyId, rawKey } = await seed.apiKey();
  const domain = await seed.domain();
  await seed.webhook({
    apiKeyId,
    url: "https://hooks.example.com/bunmail",
    events: [...WEBHOOK_EVENT_TYPES].filter((event) => event.startsWith("email.")),
  });
  ctx = { apiKeyId, rawKey, from: `hello@${domain.name}`, domainId: domain.id };
});

afterAll(() => {
  Object.assign(config, { env: savedConfig.env });
  Object.assign(config.scheduledEmails, { maxPerApiKey: savedConfig.maxPerApiKey });
  Object.assign(config.mail, {
    requireVerifiedDomain: savedConfig.requireVerifiedDomain,
  });
});

describe("scheduling", () => {
  test("a scheduled send is stored, announced and left alone until its time", async () => {
    const at = inHours(24);
    const answer = await request("POST", "/send", message({ scheduledAt: at }));
    expect(answer.status).toBe(200);
    expect(answer.body["data"]).toMatchObject({
      status: "queued",
      scheduledAt: at,
      nextAttemptAt: at,
      attempts: 0,
    });
    expect(await events("email.queued")).toMatchObject([{ scheduledAt: at }]);

    await cycle();
    expect(sent).toEqual([]);

    const [stored] = await db.select().from(emails);
    await makeDue(stored?.id ?? "");
    await cycle();
    expect(sent).toEqual(["user@example.org"]);
    expect(await row(stored?.id ?? "")).toMatchObject({ status: "sent", attempts: 1 });
  });

  test("a normal send has no scheduled time and goes out at once", async () => {
    const answer = await request("POST", "/send", message());
    expect(answer.body["data"]).toMatchObject({ scheduledAt: null });
    expect(await events("email.queued")).toMatchObject([{ scheduledAt: null }]);
    await cycle();
    expect(sent).toHaveLength(1);
  });

  test("an invalid time is refused with its rule, and nothing is stored", async () => {
    for (const [scheduledAt, problem] of [
      ["2027-02-30T08:00:00Z", "format"],
      ["2020-01-01T08:00:00Z", "past"],
      [inHours(24 * 30 + 1), "too_far"],
    ] as const) {
      const error = await emailService
        .createEmail(
          { from: ctx.from, to: "a@example.org", subject: "x", text: "x", scheduledAt },
          ctx.apiKeyId,
        )
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(InvalidScheduledAtError);
      expect(error).toMatchObject({ problem, status: 422, code: "VALIDATION_ERROR" });
    }
    expect(await db.select().from(emails)).toHaveLength(0);
  });

  test("a batch schedules each item on its own", async () => {
    const at = inHours(5);
    const { body } = await request("POST", "/batch", {
      emails: [
        message({ scheduledAt: at }),
        message(),
        message({ scheduledAt: "2020-01-01T08:00:00Z" }),
      ],
    });
    expect(body["data"]).toMatchObject([
      { success: true, data: { scheduledAt: at } },
      { success: true, data: { scheduledAt: null } },
      {
        success: false,
        code: "VALIDATION_ERROR",
        details: [{ path: "/scheduledAt" }],
      },
    ]);
  });

  test("a key may hold only so many waiting emails, also with parallel sends", async () => {
    Object.assign(config.scheduledEmails, { maxPerApiKey: 3 });
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => schedule()));
    const refused = results.filter((r) => r.status === "rejected");
    expect(refused).toHaveLength(5);
    for (const r of refused) {
      expect(r.reason).toBeInstanceOf(ScheduledLimitReachedError);
    }
    /** Normal sends and other keys are not limited by it. */
    expect((await request("POST", "/send", message())).status).toBe(200);
    const other = await seed.apiKey();
    const theirs = await request(
      "POST",
      "/send",
      message({ scheduledAt: inHours(1) }),
      other.rawKey,
    );
    expect(theirs.status).toBe(200);

    /** Cancelling one makes room for another. */
    const [waiting] = await db
      .select({ id: emails.id })
      .from(emails)
      .where(and(eq(emails.apiKeyId, ctx.apiKeyId), sql`scheduled_at IS NOT NULL`));
    await request("POST", `/${waiting?.id}/cancel`);
    expect(await schedule()).toStartWith("msg_");
  });

  test("the list filter returns waiting emails only, the next one first", async () => {
    const later = await schedule(9);
    const sooner = await schedule(1);
    const cancelled = await schedule(2);
    await request("POST", `/${cancelled}/cancel`);
    await request("POST", "/send", message());
    const { body } = await request("GET", "/?scheduled=true");
    expect(body["data"]).toMatchObject([{ id: sooner }, { id: later }]);
    expect(body["pagination"]).toMatchObject({ total: 2 });
    const byStatus = await request("GET", "/?status=cancelled");
    expect(byStatus.body["data"]).toMatchObject([{ id: cancelled }]);
  });

  test("metrics count an email before its time as scheduled, not as queue work", async () => {
    await schedule();
    const due = await schedule();
    await makeDue(due);
    expect(await readQueueSnapshot()).toMatchObject({ queued: 1, scheduled: 1, due: 1 });
  });
});

describe("changing a waiting email", () => {
  test("a new time replaces the old one, earlier or later", async () => {
    const id = await schedule(5);
    for (const at of [inHours(1), inHours(48)]) {
      const { status, body } = await request("PATCH", `/${id}/schedule`, {
        scheduledAt: at,
      });
      expect(status).toBe(200);
      expect(body["data"]).toMatchObject({ scheduledAt: at, nextAttemptAt: at });
    }
    await cycle();
    expect(sent).toEqual([]);
  });

  test("an invalid new time changes nothing", async () => {
    const id = await schedule(5);
    const before = await row(id);
    const { status } = await request("PATCH", `/${id}/schedule`, {
      scheduledAt: "2020-01-01T00:00:00Z",
    });
    expect(status).toBeGreaterThanOrEqual(400);
    expect(await row(id)).toEqual(before);
  });

  test("send now makes it due", async () => {
    const id = await schedule(5);
    expect((await request("POST", `/${id}/send-now`)).status).toBe(200);
    await cycle();
    expect(await row(id)).toMatchObject({ status: "sent" });
  });

  test("cancel is final: the status, the event, the attachments, no send", async () => {
    const at = inHours(3);
    const { body } = await request(
      "POST",
      "/send",
      message({
        scheduledAt: at,
        tags: { order: "42" },
        attachments: [{ filename: "a.txt", content: "aGVsbG8=" }],
      }),
    );
    const id = (await db.select({ id: emails.id }).from(emails))[0]?.id ?? "";
    expect(body["success"]).toBe(true);

    const answer = await request("POST", `/${id}/cancel`);
    expect(answer.status).toBe(200);
    expect(answer.body["data"]).toMatchObject({
      status: "cancelled",
      nextAttemptAt: null,
      attachments: [{ filename: "a.txt", available: false }],
    });
    const [attachment] = await db.select().from(emailAttachments);
    expect(attachment?.content).toBeNull();
    expect(await events("email.cancelled")).toEqual([
      {
        emailId: id,
        from: ctx.from,
        to: "user@example.org",
        subject: "Hello",
        tags: { order: "42" },
        scheduledAt: at,
      },
    ]);

    await makeDue(id);
    await cycle();
    expect(sent).toEqual([]);
    for (const [method, path, payload] of [
      ["POST", "cancel", undefined],
      ["POST", "send-now", undefined],
      ["PATCH", "schedule", { scheduledAt: inHours(1) }],
    ] as const) {
      const again = await request(method, `/${id}/${path}`, payload);
      expect(again.status).toBe(409);
      expect(again.body["code"]).toBe("EMAIL_NOT_SCHEDULED");
    }
    expect(await events("email.cancelled")).toHaveLength(1);
  });

  test("a normal, a claimed and a retried email are not scheduled ones", async () => {
    const { email: normal } = await emailService.createEmail(
      { from: ctx.from, to: "a@example.org", subject: "x", text: "x" },
      ctx.apiKeyId,
    );
    await db
      .update(emails)
      .set({ nextAttemptAt: sql`NOW() + interval '1 day'` })
      .where(eq(emails.id, normal.id));
    const claimed = await schedule();
    await makeDue(claimed);
    await claimNextEmails(10);
    const retried = await schedule();
    await makeDue(retried);
    outcome = "retry";
    await cycle();
    expect(await row(retried)).toMatchObject({ status: "queued", attempts: 1 });
    for (const id of [normal.id, claimed, retried]) {
      expect((await request("POST", `/${id}/cancel`)).status).toBe(409);
      expect((await request("POST", `/${id}/send-now`)).status).toBe(409);
    }
    expect(await row(claimed)).toMatchObject({ status: "sending" });
  });

  test("another key's email reads as missing", async () => {
    const id = await schedule();
    const other = await seed.apiKey({ isAdmin: true });
    expect((await request("POST", `/${id}/cancel`, undefined, other.rawKey)).status).toBe(
      404,
    );
    expect((await request("POST", "/msg_missing/cancel")).status).toBe(404);
    expect(await row(id)).toMatchObject({ status: "queued" });
  });
});

describe("races with the queue", () => {
  test("a cancel that waits for a claim is refused once the claim commits", async () => {
    const id = await schedule();
    await makeDue(id);
    let cancel: Promise<{ status: number }> | undefined;
    await db.transaction(async (tx) => {
      /** What a claim does to the row, held open while the cancel arrives. */
      await tx
        .update(emails)
        .set({ status: "sending", attempts: 1 })
        .where(eq(emails.id, id));
      cancel = request("POST", `/${id}/cancel`);
      await Bun.sleep(150);
    });
    expect((await cancel)?.status).toBe(409);
    expect(await row(id)).toMatchObject({ status: "sending" });
    expect(await events("email.cancelled")).toHaveLength(0);
  });

  test("a claim skips an email that is being moved to a later time", async () => {
    const id = await schedule();
    await makeDue(id);
    await db.transaction(async (tx) => {
      const later = sql`NOW() + interval '1 day'`;
      await tx
        .update(emails)
        .set({ scheduledAt: later, nextAttemptAt: later })
        .where(eq(emails.id, id));
      expect(await claimNextEmails(10)).toHaveLength(0);
    });
    expect(await claimNextEmails(10)).toHaveLength(0);
  });

  test("every email is either claimed or cancelled, never both", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 30; i += 1) ids.push(await schedule());
    await db.update(emails).set({ scheduledAt: sql`NOW()`, nextAttemptAt: sql`NOW()` });
    const [claims, cancels] = await Promise.all([
      Promise.all(Array.from({ length: 6 }, () => claimNextEmails(5))),
      Promise.all(ids.map((id) => emailService.cancelScheduledEmail(id, ctx.apiKeyId))),
    ]);
    const claimed = new Set(claims.flat().map((email) => email.id));
    const cancelled = new Set(ids.filter((_, i) => cancels[i]?.ok === true));
    expect(claimed.intersection(cancelled).size).toBe(0);
    expect(await events("email.cancelled")).toHaveLength(cancelled.size);
    for (const id of ids) {
      const { status } = await row(id);
      const expected = claimed.has(id)
        ? "sending"
        : cancelled.has(id)
          ? "cancelled"
          : "queued";
      expect(status).toBe(expected);
    }
  });
});

describe("when it is due", () => {
  /** Runs the email's time and returns the row. */
  async function runDue(id: string): Promise<Awaited<ReturnType<typeof row>>> {
    await makeDue(id);
    await cycle();
    return row(id);
  }

  test("a recipient suppressed meanwhile: failed with email.failed, not sent", async () => {
    const id = await schedule();
    await seed.suppression({ apiKeyId: ctx.apiKeyId, email: "user@example.org" });
    const after = await runDue(id);
    expect(after.status).toBe("failed");
    expect(after.lastError).toMatch(/suppression list/);
    expect(sent).toEqual([]);
    expect(await events("email.failed")).toMatchObject([{ emailId: id }]);
  });

  test("a suppressed cc or bcc address refuses it too", async () => {
    await seed.suppression({ apiKeyId: ctx.apiKeyId, email: "later@example.org" });
    for (const field of ["cc", "bcc"]) {
      const id = await schedule();
      await db
        .update(emails)
        .set({ [field]: "ok@example.org, later@example.org" })
        .where(eq(emails.id, id));
      expect(await runDue(id)).toMatchObject({ status: "failed" });
    }
    expect(sent).toEqual([]);
  });

  /** The key may only use another sender from now on. */
  async function restrictSender(): Promise<void> {
    await db
      .update(apiKeys)
      .set({ allowedSenders: ["other@example.com"] })
      .where(eq(apiKeys.id, ctx.apiKeyId));
  }

  test("a sender the key may no longer use: failed", async () => {
    const id = await schedule();
    await restrictSender();
    expect(await runDue(id)).toMatchObject({ status: "failed" });
    expect(sent).toEqual([]);
  });

  test("only a scheduled email, before its first attempt, is checked again", async () => {
    outcome = "retry";
    const tried = await schedule();
    await runDue(tried);
    const { email: normal } = await emailService.createEmail(
      { from: ctx.from, to: "now@example.org", subject: "Hello", text: "hi" },
      ctx.apiKeyId,
    );
    await restrictSender();
    outcome = "sent";
    await db.update(emails).set({ nextAttemptAt: sql`NOW()` });
    await cycle();
    expect(await row(tried)).toMatchObject({ status: "sent", attempts: 2 });
    expect(await row(normal.id)).toMatchObject({ status: "sent" });
  });

  test("a deleted sender domain: failed, never sent unsigned", async () => {
    const id = await schedule();
    await db.delete(domains).where(eq(domains.id, ctx.domainId));
    const after = await runDue(id);
    expect(after.status).toBe("failed");
    expect(after.lastError).toMatch(/not registered/);
    expect(sent).toEqual([]);
  });

  test("a revoked key: failed, not sent", async () => {
    const id = await schedule();
    await db.update(apiKeys).set({ isActive: false }).where(eq(apiKeys.id, ctx.apiKeyId));
    expect(await runDue(id)).toMatchObject({
      status: "failed",
      lastError: "API key revoked before delivery",
    });
    expect(sent).toEqual([]);
  });

  test("a domain that does not verify right now waits, then fails after the window", async () => {
    const id = await schedule();
    await db.update(domains).set({ dkimVerified: false });
    Object.assign(config.mail, { requireVerifiedDomain: true });
    const held = await runDue(id);
    expect(held).toMatchObject({ status: "queued", attempts: 1 });
    expect(held.lastError).toMatch(/no verified DKIM record/);
    expect(held.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    expect(sent).toEqual([]);

    await db.update(emails).set({ createdAt: sql`NOW() - interval '20 days'` });
    await makeDue(id, "49 hours");
    await cycle();
    expect(await row(id)).toMatchObject({ status: "failed" });
    expect(await events("email.failed")).toHaveLength(1);
  });

  test("the retry window counts from the scheduled time, not from the send", async () => {
    outcome = "retry";
    const fresh = await schedule();
    const old = await schedule(3, "old@example.org");
    await db.update(emails).set({ createdAt: sql`NOW() - interval '20 days'` });
    await makeDue(fresh);
    await makeDue(old, "49 hours");
    await cycle();
    expect(await row(fresh)).toMatchObject({ status: "queued", attempts: 1 });
    expect(await row(old)).toMatchObject({ status: "failed" });
  });

  test("a retry drops recipients suppressed since the first attempt", async () => {
    outcome = "retry";
    const id = await schedule();
    await runDue(id);
    expect(sent).toHaveLength(1);
    await seed.suppression({ apiKeyId: ctx.apiKeyId, email: "user@example.org" });
    outcome = "sent";
    await db.update(emails).set({ nextAttemptAt: sql`NOW()` });
    await cycle();
    expect(sent).toHaveLength(1);
    expect(await row(id)).toMatchObject({ status: "failed" });
  });
});

describe("trash", () => {
  test("trashing a waiting email cancels it: restored, it is never sent", async () => {
    const id = await schedule();
    const { email: normal } = await emailService.createEmail(
      { from: ctx.from, to: "a@example.org", subject: "x", text: "x" },
      ctx.apiKeyId,
    );
    expect((await request("DELETE", `/${id}`)).body["data"]).toMatchObject({
      status: "cancelled",
    });
    await request("DELETE", `/${normal.id}`);
    expect(await events("email.cancelled")).toMatchObject([{ emailId: id }]);

    await request("POST", `/${id}/restore`);
    await makeDue(id);
    await cycle();
    expect(sent).toEqual([]);
    expect(await row(id)).toMatchObject({ status: "cancelled", deletedAt: null });
    /** A normal queued email keeps its behaviour. */
    expect(await row(normal.id)).toMatchObject({ status: "queued" });
  });

  test("bulk trash, over REST and in the dashboard, cancels too", async () => {
    const [a, b, c, d] = [
      await schedule(),
      await schedule(),
      await schedule(),
      await schedule(),
    ];
    await request("POST", "/bulk-delete", { ids: [a, b] });
    expect(await emailService.trashWorkspaceEmails([c], "ws_default")).toBe(1);
    await emailService.trashWorkspaceEmail(d, "ws_default");
    for (const id of [a, b, c, d]) {
      expect(await row(id)).toMatchObject({ status: "cancelled" });
    }
    expect(await events("email.cancelled")).toHaveLength(4);
  });
});

describe("idempotency", () => {
  test("a repeat gives the same email; another time is another request", async () => {
    const at = inHours(6);
    const send = async (scheduledAt: string): Promise<Response> =>
      app.handle(
        new Request("http://localhost/api/v1/emails/send", {
          method: "POST",
          headers: {
            authorization: `Bearer ${ctx.rawKey}`,
            "content-type": "application/json",
            "idempotency-key": "order-42",
          },
          body: JSON.stringify(message({ scheduledAt })),
        }),
      );
    expect((await send(at)).status).toBe(200);
    expect((await send(at)).headers.get("idempotent-replayed")).toBe("true");
    expect((await send(inHours(7))).ok).toBe(false);
    expect(await db.select().from(emails)).toHaveLength(1);
  });
});
