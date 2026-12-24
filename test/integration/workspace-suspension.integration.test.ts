/**
 * Suspending and reactivating a workspace (#558), on a real Postgres:
 *
 * - Nothing new is accepted for sending, over REST, a batch, SMTP
 *   submission (a real client) or the dashboard, while everything can
 *   still be read.
 * - The queue holds what was already accepted, whatever its state, and
 *   sends it after the reactivation, unless it is past the retry window.
 * - Only the instance owner does it, never to the default workspace.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { eq, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { createTransport } from "nodemailer";
import { config } from "../../src/config.ts";
import { withRequestContext } from "../../src/middleware/request-context.ts";
import { apiPlugins } from "../../src/modules/api-plugins.ts";
import { auditEvents } from "../../src/modules/audit/models/audit-event.schema.ts";
import type { DeliveryGroup } from "../../src/modules/emails/models/email.schema.ts";
import { serializeSendError } from "../../src/modules/emails/serializations/send-error.serialization.ts";
import type { sendMail } from "../../src/modules/emails/services/mailer.service.ts";
import { claimNextEmails } from "../../src/modules/emails/services/queue-claim.service.ts";
import { runQueueCycle } from "../../src/modules/emails/services/queue.service.ts";
import { readQueueSnapshot } from "../../src/modules/metrics/services/db-gauges.service.ts";
import * as smtpSubmission from "../../src/modules/smtp-submission/services/smtp-submission.service.ts";
import { webhookDeliveries } from "../../src/modules/webhooks/models/webhook-delivery.schema.ts";
import { workspaces } from "../../src/modules/workspaces/models/workspace.schema.ts";
import { setWorkspaceSuspended } from "../../src/modules/workspaces/services/workspace-admin.service.ts";
import { pagesPlugin } from "../../src/pages/pages.plugin.tsx";
import { flashOfResponse } from "../flash-of.ts";
import { boundTestPort } from "../listen-port.ts";
import { db, emails, seed, truncateAll } from "./_helpers.ts";

const WS_A = "ws_default";
const WS_B = "ws_test_b";
const FROM = "hello@b.example.net";

/** The error mapping of `src/app.ts` for a refused send. */
const api = new Elysia()
  .onError(({ error, set }) => {
    const refusal = serializeSendError(error);
    if (!refusal) return undefined;
    set.status = refusal.status;
    return refusal.body;
  })
  .use(apiPlugins);
const dashboard = new Elysia().wrap(withRequestContext).use(pagesPlugin);

let submissionPort = 0;
let ownerId = "";
let owner = "";
/** Member of B only. */
let memberB = "";
let keyA = { id: "", rawKey: "" };
let keyB = { id: "", rawKey: "" };

/** Every address the injected mailer was asked to send to. */
const sent: string[] = [];
const mailer: typeof sendMail = async (options) => {
  sent.push(options.to);
  const group: DeliveryGroup = {
    status: "sent",
    recipients: [options.to],
    attempts: 1,
    domain: "example.org",
  };
  return { messageId: options.messageId, deliveryState: { "example.org": group } };
};
const cycle = (): Promise<void> =>
  runQueueCycle({ sendMail: mailer, signedReturnPath: async () => false });

/** Leaves the shared workspaces as the other files expect them. */
async function reset(): Promise<void> {
  await truncateAll();
  await seed.workspace({ id: WS_B, slug: "test-b" });
  await db.update(workspaces).set({ status: "active", statusChangedAt: null });
}

const admin = (userId = ownerId) => ({
  userId,
  actor: { type: "user" as const, id: userId, label: "instance@example.com" },
  ip: null,
  userAgent: null,
});

async function suspend(): Promise<void> {
  expect((await setWorkspaceSuspended(admin(), WS_B, true)).ok).toBe(true);
}
async function reactivate(): Promise<void> {
  expect((await setWorkspaceSuspended(admin(), WS_B, false)).ok).toBe(true);
}

beforeAll(async () => {
  smtpSubmission.start(0);
  submissionPort = await boundTestPort(smtpSubmission.listeningPort(), "SMTP submission");
});
beforeEach(async () => {
  await reset();
  sent.length = 0;
  ownerId = (await seed.owner({ email: "instance@example.com" })).id;
  owner = (await seed.session({ userId: ownerId })).token;
  const { id } = await seed.user({ email: "b@example.com", role: "member" });
  await seed.role(id, "member", WS_B);
  memberB = (await seed.session({ userId: id, workspaceId: WS_B })).token;
  keyA = await seed.apiKey({ name: "a" });
  keyB = await seed.apiKey({ name: "b", workspaceId: WS_B });
  await seed.domain({ name: "b.example.net", workspaceId: WS_B });
});
afterAll(async () => {
  smtpSubmission.stop();
  await reset();
});

/* ─── Helpers ─── */

async function rest(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await api.handle(
    new Request(`http://localhost/api/v1/emails${path}`, {
      method,
      headers: {
        authorization: `Bearer ${keyB.rawKey}`,
        "content-type": "application/json",
        ...headers,
      },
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
  from: FROM,
  to: "user@example.org",
  subject: "Hello",
  text: "hi",
  ...over,
});

const inHours = (hours: number): Date => new Date(Date.now() + hours * 3_600_000);

function page(path: string, token: string, form?: Record<string, string>) {
  return dashboard.handle(
    new Request(`http://localhost${path}`, {
      method: form ? "POST" : "GET",
      headers: {
        cookie: `bm_session=${token}`,
        origin: "http://localhost",
        ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
      },
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
    }),
  );
}

/** Submits one email over SMTP; the server's reply when it refused it. */
async function submit(): Promise<string> {
  const transport = createTransport({
    host: "127.0.0.1",
    port: submissionPort,
    secure: false,
    ignoreTLS: true,
    auth: { user: "apikey", pass: keyB.rawKey },
  });
  try {
    await transport.sendMail({
      from: FROM,
      to: "user@example.org",
      subject: "Hello",
      text: "hi",
    });
    return "accepted";
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
}

const countEmails = async (): Promise<number> => db.$count(emails);
const rowOf = async (id: string) => {
  const [row] = await db.select().from(emails).where(eq(emails.id, id));
  if (!row) throw new Error(`no email ${id}`);
  return row;
};

/** An email of B due `hoursAgo`, accepted at the same moment. */
async function dueEmail(
  hoursAgo: number,
  over: PgUpdateSetSource<typeof emails> = {},
): Promise<string> {
  const { id } = await seed.email({ apiKeyId: keyB.id, toAddress: `${hoursAgo}@x.org` });
  await db
    .update(emails)
    .set({
      createdAt: sql`(NOW() AT TIME ZONE 'UTC') - ${`${hoursAgo} hours`}::interval`,
      nextAttemptAt: inHours(-hoursAgo),
      ...over,
    })
    .where(eq(emails.id, id));
  return id;
}

/* ─── New sends ─── */

describe("a suspended workspace cannot send (#558)", () => {
  test("REST, a batch and a scheduled email: 403, and nothing is stored", async () => {
    await suspend();
    const refused = { success: false, code: "WORKSPACE_SUSPENDED" };
    const plain = await rest("POST", "/send", message());
    expect(plain.status).toBe(403);
    expect(plain.body).toMatchObject(refused);

    const later = await rest(
      "POST",
      "/send",
      message({ scheduledAt: inHours(2).toISOString() }),
    );
    expect(later.status).toBe(403);

    const batch = await rest("POST", "/batch", {
      emails: [message(), message({ to: "second@example.org" })],
    });
    expect(batch.status).toBe(200);
    expect(JSON.stringify(batch.body).match(/WORKSPACE_SUSPENDED/g)).toHaveLength(2);
    expect(await countEmails()).toBe(0);
  });

  test("SMTP submission: a permanent 550, accepted again after the reactivation", async () => {
    await suspend();
    const reply = await submit();
    expect(reply).toContain("550");
    expect(reply).toContain("suspended");
    expect(await countEmails()).toBe(0);
    await reactivate();
    expect(await submit()).toBe("accepted");
  });

  test("the dashboard says why, on every page of that workspace", async () => {
    const BANNER = "This workspace is suspended and cannot send email.";
    expect(await (await page("/dashboard/emails", memberB)).text()).not.toContain(BANNER);
    await suspend();
    expect(await (await page("/dashboard/emails", memberB)).text()).toContain(BANNER);
    /** The instance owner works in the default workspace. */
    expect(await (await page("/dashboard/emails", owner)).text()).not.toContain(BANNER);
  });

  test("other workspaces are not touched", async () => {
    await suspend();
    const response = await api.handle(
      new Request("http://localhost/api/v1/emails/send", {
        method: "POST",
        headers: {
          authorization: `Bearer ${keyA.rawKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(message({ from: "hello@a.example.net" })),
      }),
    );
    expect(response.status).toBeLessThan(300);
  });

  test("a retry with the same Idempotency-Key still gets its first answer", async () => {
    const headers = { "idempotency-key": "order-1" };
    const first = await rest("POST", "/send", message(), headers);
    expect(first.status).toBeLessThan(300);
    await suspend();
    expect(await rest("POST", "/send", message(), headers)).toEqual(first);
    expect(await countEmails()).toBe(1);
  });

  test("a scheduled email cannot be moved or sent now, only cancelled", async () => {
    const at = inHours(2);
    const { body } = await rest(
      "POST",
      "/send",
      message({ scheduledAt: at.toISOString() }),
    );
    const data = body["data"];
    const id =
      typeof data === "object" && data !== null && "id" in data ? String(data.id) : "";
    await suspend();
    expect((await rest("POST", `/${id}/send-now`)).status).toBe(403);
    const moved = await rest("PATCH", `/${id}/schedule`, {
      scheduledAt: inHours(5).toISOString(),
    });
    expect(moved.status).toBe(403);
    expect((await rowOf(id)).scheduledAt).toEqual(at);
    expect((await rest("POST", `/${id}/cancel`)).status).toBe(200);
    expect((await rowOf(id)).status).toBe("cancelled");
  });

  test("everything can still be read", async () => {
    const { id } = await seed.email({ apiKeyId: keyB.id });
    await suspend();
    expect((await rest("GET", "")).status).toBe(200);
    expect((await rest("GET", `/${id}`)).status).toBe(200);
    for (const path of ["/dashboard", `/dashboard/emails/${id}`, "/dashboard/inbound"]) {
      expect((await page(path, memberB)).status).toBe(200);
    }
  });
});

/* ─── Dashboard sends ─── */

describe("the dashboard's own sends (#558)", () => {
  let admin2 = "";
  beforeEach(async () => {
    const { id } = await seed.user({ email: "admin-b@example.com", role: "member" });
    await seed.role(id, "admin", WS_B);
    admin2 = (await seed.session({ userId: id, workspaceId: WS_B })).token;
  });

  test("the send form and Send now go back with the reason", async () => {
    const waiting = await dueEmail(0, {
      scheduledAt: inHours(2),
      nextAttemptAt: inHours(2),
    });
    await suspend();
    const form = await page("/dashboard/send", admin2, {
      apiKeyId: keyB.id,
      from: FROM,
      to: "user@example.org",
      subject: "Hello",
      text: "hi",
    });
    const reason = "Nothing was sent: this workspace is suspended.";
    expect(flashOfResponse(form)?.message).toContain(reason);
    const now = await page(`/dashboard/emails/${waiting}/send-now`, admin2, {});
    expect(flashOfResponse(now)?.message).toContain(reason);
    const moved = await page(`/dashboard/emails/${waiting}/schedule`, admin2, {
      scheduledAt: inHours(9).toISOString(),
    });
    expect(flashOfResponse(moved)?.message).toContain(reason);
    expect(await countEmails()).toBe(1);
  });
});

/* ─── The queue ─── */

describe("the queue holds what was accepted (#558)", () => {
  test("queued, retrying, scheduled and abandoned emails wait, then go out", async () => {
    const plain = await dueEmail(1);
    const retrying = await dueEmail(2, { attempts: 2 });
    const scheduled = await dueEmail(3, { scheduledAt: inHours(-3) });
    const abandoned = await dueEmail(4, {
      status: "sending",
      attempts: 1,
      lockedBy: "dead-worker",
      leaseUntil: inHours(-1),
    });
    const other = await seed.email({ apiKeyId: keyA.id, toAddress: "other@x.org" });

    await suspend();
    await cycle();
    expect(sent).toEqual(["other@x.org"]);
    expect((await rowOf(other.id)).status).toBe("sent");
    for (const id of [plain, retrying, scheduled]) {
      expect((await rowOf(id)).status).toBe("queued");
    }
    expect((await rowOf(retrying)).attempts).toBe(2);
    expect((await rowOf(abandoned)).attempts).toBe(1);

    await reactivate();
    await cycle();
    expect(sent.toSorted()).toEqual([
      "1@x.org",
      "2@x.org",
      "3@x.org",
      "4@x.org",
      "other@x.org",
    ]);
  });

  test("a backlog of a suspended workspace takes no place in a batch", async () => {
    for (let i = 0; i < 5; i += 1) await dueEmail(5);
    const { id } = await seed.email({ apiKeyId: keyA.id });
    await suspend();
    expect((await claimNextEmails(3)).map((email) => email.id)).toEqual([id]);
  });

  test("past the retry window it fails with the reason, inside it goes out", async () => {
    const hours = config.mail.retryMaxAgeHours;
    await seed.webhook({
      apiKeyId: keyB.id,
      url: "https://93.184.216.34/hook",
      events: ["email.failed"],
    });
    const old = await dueEmail(hours + 1);
    const recent = await dueEmail(hours - 1);
    await suspend();
    await reactivate();
    await cycle();
    expect(sent).toEqual([`${hours - 1}@x.org`]);
    expect((await rowOf(recent)).status).toBe("sent");
    expect(await rowOf(old)).toMatchObject({
      status: "failed",
      lastError: expect.stringContaining("the workspace was suspended"),
    });
    const deliveries = await db.select().from(webhookDeliveries);
    expect(deliveries.map((delivery) => delivery.event)).toEqual(["email.failed"]);
  });

  test("one already delivered to some of its recipients ends as sent, the rest failed", async () => {
    const group = (status: DeliveryGroup["status"], to: string): DeliveryGroup => ({
      status,
      recipients: [to],
      attempts: 1,
      domain: to,
    });
    const id = await dueEmail(config.mail.retryMaxAgeHours + 1, {
      attempts: 1,
      messageId: "<partial@example.net>",
      deliveryState: {
        "done.org": group("sent", "a@done.org"),
        "slow.org": group("retry", "b@slow.org"),
      },
    });
    await suspend();
    await reactivate();
    await cycle();
    expect(sent).toEqual([]);
    const row = await rowOf(id);
    expect(row.status).toBe("sent");
    expect(row.deliveryState?.["done.org"]?.status).toBe("sent");
    expect(row.deliveryState?.["slow.org"]).toMatchObject({
      status: "failed",
      lastError: expect.stringContaining("the workspace was suspended"),
    });
  });

  test("an old email that no suspension held is still attempted, as before", async () => {
    const hours = config.mail.retryMaxAgeHours + 1;
    /** Never suspended. */
    await dueEmail(hours);
    await cycle();
    expect(sent).toEqual([`${hours}@x.org`]);
    /** Suspended once, but this email only became due after the reactivation. */
    await suspend();
    await reactivate();
    await dueEmail(hours + 1, { nextAttemptAt: sql`NOW()` });
    await cycle();
    expect(sent).toEqual([`${hours}@x.org`, `${hours + 1}@x.org`]);
  });

  test("held emails do not look like a stuck queue", async () => {
    await dueEmail(5);
    await dueEmail(1, { scheduledAt: inHours(2), nextAttemptAt: inHours(2) });
    expect(await readQueueSnapshot()).toMatchObject({
      queued: 1,
      scheduled: 1,
      held: 0,
      due: 1,
    });
    await suspend();
    expect(await readQueueSnapshot()).toEqual({
      queued: 0,
      scheduled: 0,
      sending: 0,
      held: 2,
      due: 0,
      oldestDueAgeSeconds: 0,
    });
  });
});

/* ─── Who, and which workspace ─── */

describe("suspending and reactivating (#558)", () => {
  const eventsOf = async () =>
    (await db.select().from(auditEvents).orderBy(auditEvents.occurredAt))
      .filter((event) => event.action.startsWith("workspace."))
      .map(({ action, workspaceId, actorId, targetLabel }) => ({
        action,
        workspaceId,
        actorId,
        targetLabel,
      }));

  test("from the page, by an owner who is not a member of it; recorded there", async () => {
    const before = await (await page("/dashboard/workspaces", owner)).text();
    expect(before).toContain(`/dashboard/workspaces/${WS_B}/suspend`);
    /** The default workspace has no button. */
    expect(before).not.toContain(`/dashboard/workspaces/${WS_A}/suspend`);

    const done = await page(`/dashboard/workspaces/${WS_B}/suspend`, owner, {});
    expect(flashOfResponse(done)?.message).toStartWith("Workspace suspended.");
    const [row] = await db.select().from(workspaces).where(eq(workspaces.id, WS_B));
    expect(row?.status).toBe("suspended");
    expect(row?.statusChangedAt).toBeInstanceOf(Date);
    const during = await (await page("/dashboard/workspaces", owner)).text();
    expect(during).toContain(`/dashboard/workspaces/${WS_B}/reactivate`);
    expect(during).toContain("Suspended");

    const undone = await page(`/dashboard/workspaces/${WS_B}/reactivate`, owner, {});
    expect(flashOfResponse(undone)?.message).toStartWith("Workspace reactivated.");
    const event = { workspaceId: WS_B, actorId: ownerId, targetLabel: "test-b" };
    expect(await eventsOf()).toEqual([
      { action: "workspace.suspended", ...event },
      { action: "workspace.reactivated", ...event },
    ]);
  });

  test("refused for the default one, an unknown one, and one already in that state", async () => {
    const attempt = (id: string, suspended: boolean) =>
      setWorkspaceSuspended(admin(), id, suspended);
    expect(await attempt(WS_A, true)).toEqual({ ok: false, reason: "default_workspace" });
    expect(await attempt("ws_nope", true)).toEqual({ ok: false, reason: "not_found" });
    expect(await attempt(WS_B, false)).toEqual({ ok: false, reason: "status_unchanged" });
    expect(await eventsOf()).toEqual([]);
  });

  test("an account that no longer owns the instance changes nothing", async () => {
    const { id } = await seed.user({ email: "former@example.com", role: "admin" });
    expect(await setWorkspaceSuspended(admin(id), WS_B, true)).toEqual({
      ok: false,
      reason: "not_instance_owner",
    });
  });

  test("the same request twice at once is done and recorded once", async () => {
    const results = await Promise.all(
      [1, 2, 3].map(() => setWorkspaceSuspended(admin(), WS_B, true)),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(await eventsOf()).toHaveLength(1);
  });
});
