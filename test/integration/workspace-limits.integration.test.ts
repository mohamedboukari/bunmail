/**
 * The limits of a workspace (#559), on a real Postgres. Each one is tested
 * at its boundary and with parallel requests:
 *
 * - Recipients per UTC day and month, over REST, a batch and SMTP
 *   submission, counted once per accepted email.
 * - Domains, active API keys and members, through the services the API and
 *   the dashboard share.
 * - The size of an email's attachments.
 * - Setting them: the instance owner only, recorded in the audit log.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { and, eq, sql } from "drizzle-orm";
import { createTransport } from "nodemailer";
import { withRequestContext } from "../../src/middleware/request-context.ts";
import { apiPlugins } from "../../src/modules/api-plugins.ts";
import { apiKeys } from "../../src/modules/api-keys/models/api-key.schema.ts";
import {
  createApiKey,
  revokeApiKey,
} from "../../src/modules/api-keys/services/api-key.service.ts";
import { auditEvents } from "../../src/modules/audit/models/audit-event.schema.ts";
import { domains } from "../../src/modules/domains/models/domain.schema.ts";
import {
  createDomain,
  deleteDomain,
} from "../../src/modules/domains/services/domain.service.ts";
import { SendLimitReachedError } from "../../src/modules/emails/errors.ts";
import { serializeSendError } from "../../src/modules/emails/serializations/send-error.serialization.ts";
import { countSend } from "../../src/modules/emails/services/workspace-send-limit.service.ts";
import * as smtpSubmission from "../../src/modules/smtp-submission/services/smtp-submission.service.ts";
import {
  acceptInvitation,
  createInvitation,
  findLiveInvitation,
  joinWorkspace,
  resendInvitation,
  revokeInvitation,
} from "../../src/modules/users/services/invite.service.ts";
import type { InviteActor } from "../../src/modules/users/types/user.types.ts";
import { WorkspaceLimitReachedError } from "../../src/modules/workspaces/errors.ts";
import { workspaceUsage } from "../../src/modules/workspaces/models/workspace-usage.schema.ts";
import {
  workspaceMembers,
  workspaces,
} from "../../src/modules/workspaces/models/workspace.schema.ts";
import {
  listWorkspaces,
  setWorkspaceLimits,
} from "../../src/modules/workspaces/services/workspace-admin.service.ts";
import type {
  WorkspaceLimits,
  WorkspaceLimitsForm,
} from "../../src/modules/workspaces/types/workspace-limits.types.ts";
import type { WorkspaceRefusal } from "../../src/modules/workspaces/types/workspace.types.ts";
import { pagesPlugin } from "../../src/pages/pages.plugin.tsx";
import { flashOfResponse } from "../flash-of.ts";
import { boundTestPort } from "../listen-port.ts";
import { db, emails, seed, truncateAll } from "./_helpers.ts";

const WS_A = "ws_default";
const WS_B = "ws_test_b";
const FROM = "hello@b.example.net";
const NONE: WorkspaceLimits = {
  limitDailyRecipients: null,
  limitMonthlyRecipients: null,
  limitDomains: null,
  limitApiKeys: null,
  limitMembers: null,
  limitAttachmentMb: null,
};

/** The error mapping of `src/app.ts` for a refused send. */
const api = new Elysia()
  .onError(({ error, set }) => {
    const refused = serializeSendError(error);
    if (!refused) return undefined;
    set.status = refused.status;
    return refused.body;
  })
  .use(apiPlugins);
const dashboard = new Elysia().wrap(withRequestContext).use(pagesPlugin);

let submissionPort = 0;
let ownerId = "";
let owner = "";
/** Owner of B. */
let ownerB = { id: "", token: "" };
let keyA = { id: "", rawKey: "" };
let keyB = { id: "", rawKey: "" };

/** Leaves the shared workspaces as the other files expect them. */
async function reset(): Promise<void> {
  await truncateAll();
  await seed.workspace({ id: WS_B, slug: "test-b" });
  await db.update(workspaces).set(NONE);
}

/** Limits workspace B, past the page and its checks. */
const limit = (limits: Partial<WorkspaceLimits>) =>
  db.update(workspaces).set(limits).where(eq(workspaces.id, WS_B));

beforeAll(async () => {
  smtpSubmission.start(0);
  submissionPort = await boundTestPort(smtpSubmission.listeningPort(), "SMTP submission");
});
beforeEach(async () => {
  await reset();
  ownerId = (await seed.owner({ email: "instance@example.com" })).id;
  owner = (await seed.session({ userId: ownerId })).token;
  const { id } = await seed.user({
    email: "b@example.com",
    role: "owner",
    workspaceId: WS_B,
  });
  ownerB = { id, token: (await seed.session({ userId: id, workspaceId: WS_B })).token };
  keyA = await seed.apiKey({ name: "a" });
  keyB = await seed.apiKey({ name: "b", workspaceId: WS_B });
  await seed.domain({ name: "b.example.net", workspaceId: WS_B });
  await seed.domain({ name: "a.example.net" });
});
afterAll(async () => {
  smtpSubmission.stop();
  await reset();
});

/* ─── Helpers ─── */

/** A list of `n` addresses. */
const people = (n: number, prefix = "p"): string[] =>
  Array.from({ length: n }, (_, i) => `${prefix}${i}@example.org`);

async function rest(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
  key = keyB.rawKey,
): Promise<{ status: number; code: unknown; body: Record<string, unknown> }> {
  const response = await api.handle(
    new Request(`http://localhost/api/v1/emails${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  );
  const parsed: unknown = await response.json().catch(() => null);
  const record = typeof parsed === "object" && parsed !== null ? { ...parsed } : {};
  return {
    status: response.status,
    code: "code" in record ? record.code : undefined,
    body: record,
  };
}

const message = (to: string[], over: Record<string, unknown> = {}) => ({
  from: FROM,
  to,
  subject: "Hello",
  text: "hi",
  ...over,
});
const send = (to: string[], over: Record<string, unknown> = {}) =>
  rest("/send", message(to, over));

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
async function submit(to: string[]): Promise<string> {
  const transport = createTransport({
    host: "127.0.0.1",
    port: submissionPort,
    secure: false,
    ignoreTLS: true,
    auth: { user: "apikey", pass: keyB.rawKey },
  });
  try {
    await transport.sendMail({ from: FROM, to, subject: "Hello", text: "hi" });
    return "accepted";
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** What B sent, over every day. */
async function counted(workspaceId = WS_B): Promise<number> {
  const rows = await db
    .select({ recipients: workspaceUsage.recipients })
    .from(workspaceUsage)
    .where(eq(workspaceUsage.workspaceId, workspaceId));
  return rows.reduce((sum, row) => sum + row.recipients, 0);
}

/** Records `recipients` of B on another day, given as SQL on today's UTC date. */
const usedOn = (day: ReturnType<typeof sql>, recipients: number) =>
  db.insert(workspaceUsage).values({ workspaceId: WS_B, day, shard: 1, recipients });
const TODAY = sql`(NOW() AT TIME ZONE 'UTC')::date`;

/** How many of the calls went through; the others must be the limit's refusal. */
async function admitted(calls: Promise<unknown>[]): Promise<number> {
  const settled = await Promise.allSettled(calls);
  for (const result of settled) {
    if (result.status === "rejected") {
      expect(result.reason).toBeInstanceOf(WorkspaceLimitReachedError);
    }
  }
  return settled.filter((result) => result.status === "fulfilled").length;
}

/** The code of the limit error a call rejects with. */
async function refusal(call: Promise<unknown>): Promise<string> {
  const error: unknown = await call.then(
    () => null,
    (reason: unknown) => reason,
  );
  return error instanceof WorkspaceLimitReachedError
    ? error.code
    : `not one: ${String(error)}`;
}

/* ─── Sending ─── */

describe("recipients per day and per month (#559)", () => {
  test("the last place is given, one more is refused with the numbers", async () => {
    await limit({ limitDailyRecipients: 5 });
    expect((await send(people(3))).status).toBe(200);
    const over = await send(people(3));
    expect(over).toMatchObject({ status: 429, code: "DAILY_SEND_LIMIT_REACHED" });
    expect(over.body["error"]).toBe(
      "This workspace may send to at most 5 recipients a day and has 2 left; this email has 3. The count restarts at 00:00 UTC.",
    );
    /** The refusal took nothing: the two places left are still there. */
    expect((await send(people(2))).status).toBe(200);
    expect((await send(people(1))).code).toBe("DAILY_SEND_LIMIT_REACHED");
    expect(await counted()).toBe(5);
    expect(await db.$count(emails)).toBe(2);
  });

  test("cc and bcc count, an address given twice counts once", async () => {
    await send(["one@example.org"], {
      cc: "two@example.org, ONE@example.org",
      bcc: "three@example.org",
    });
    expect(await counted()).toBe(3);
  });

  test("the month counts its earlier days, not the month before", async () => {
    await usedOn(sql`(date_trunc('month', ${TODAY}) - interval '1 day')::date`, 100);
    await limit({ limitMonthlyRecipients: 4 });
    expect((await send(people(2))).status).toBe(200);
    /** On the 1st there is no earlier day in the month: use the row of today. */
    await db
      .update(workspaceUsage)
      .set({ day: sql`date_trunc('month', ${TODAY})::date` })
      .where(and(eq(workspaceUsage.workspaceId, WS_B), eq(workspaceUsage.day, TODAY)));
    expect((await send(people(2))).status).toBe(200);
    const over = await send(people(1));
    expect(over).toMatchObject({ status: 429, code: "MONTHLY_SEND_LIMIT_REACHED" });
    expect(over.body["error"]).toContain("at most 4 recipients a month and has 0 left");
  });

  test("a daily limit starts again the next day", async () => {
    await usedOn(sql`${TODAY} - 1`, 50);
    await limit({ limitDailyRecipients: 1 });
    expect((await send(people(1))).status).toBe(200);
    expect((await send(people(1))).code).toBe("DAILY_SEND_LIMIT_REACHED");
  });

  test("with both reached, the answer is the month's, which restarts later", async () => {
    await limit({ limitDailyRecipients: 1, limitMonthlyRecipients: 1 });
    expect((await send(people(2))).code).toBe("MONTHLY_SEND_LIMIT_REACHED");
  });

  test("parallel sends never go over it, and none is lost", async () => {
    await limit({ limitDailyRecipients: 10 });
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => send(people(2, `r${i}-`))),
    );
    const statuses = results.map((result) => result.status).toSorted((a, b) => a - b);
    expect(statuses).toEqual([...Array(5).fill(200), ...Array(7).fill(429)]);
    expect(await counted()).toBe(10);
    expect(await db.$count(emails)).toBe(5);
  });

  test("a send waits for the uncommitted one before it, then sees its count", async () => {
    await limit({ limitDailyRecipients: 3 });
    const email = {
      id: "msg_race",
      workspaceId: WS_B,
      apiKeyId: "key_race",
      toAddress: "one@example.org, two@example.org",
    };
    const outcome = (count: Promise<void>) =>
      count.then(
        () => "accepted",
        (error: unknown) =>
          error instanceof SendLimitReachedError ? "refused" : "failed",
      );
    let second = Promise.resolve("not started");
    await db.transaction(async (first) => {
      await countSend(first, email);
      second = outcome(db.transaction((tx) => countSend(tx, email)));
      expect(await Promise.race([second, Bun.sleep(300).then(() => "waiting")])).toBe(
        "waiting",
      );
    });
    expect(await second).toBe("refused");
    expect(await counted()).toBe(2);
  });

  test("counted without a limit too, so one set later knows it", async () => {
    /** Parallel, so that several rows hold the count. */
    await Promise.all(people(4).map((to) => send([to])));
    expect(await counted()).toBe(4);
    await limit({ limitDailyRecipients: 5 });
    expect((await send(people(1))).status).toBe(200);
    expect((await send(people(1))).code).toBe("DAILY_SEND_LIMIT_REACHED");
  });

  test("a replay under an Idempotency-Key counts once, a refusal stores no key", async () => {
    await limit({ limitDailyRecipients: 1 });
    const key = { "idempotency-key": "same" };
    const first = await rest("/send", message(people(1)), key);
    const again = await rest("/send", message(people(1)), key);
    expect([first.status, again.status]).toEqual([200, 200]);
    expect(await counted()).toBe(1);

    const other = { "idempotency-key": "other" };
    expect((await rest("/send", message(people(1)), other)).status).toBe(429);
    await limit({ limitDailyRecipients: 2 });
    expect((await rest("/send", message(people(1)), other)).status).toBe(200);
  });

  test("a scheduled email counts when it is accepted, and cancelling gives nothing back", async () => {
    await limit({ limitDailyRecipients: 1 });
    const scheduledAt = new Date(Date.now() + 3_600_000).toISOString();
    const { status, body } = await send(people(1), { scheduledAt });
    expect(status).toBe(200);
    const data = body["data"];
    const id =
      typeof data === "object" && data !== null && "id" in data ? String(data.id) : "";
    expect((await rest(`/${id}/cancel`, {})).status).toBe(200);
    expect((await send(people(1))).code).toBe("DAILY_SEND_LIMIT_REACHED");
  });

  test("a batch sends what fits and names the refusal of the rest", async () => {
    await limit({ limitDailyRecipients: 3 });
    const { status, body } = await rest("/batch", {
      emails: [message(people(2)), message(people(2)), message(people(1))],
    });
    expect(status).toBe(200);
    expect(JSON.stringify(body).match(/DAILY_SEND_LIMIT_REACHED/g)).toHaveLength(1);
    expect(await counted()).toBe(3);
  });

  test("SMTP submission: a temporary 452", async () => {
    await limit({ limitDailyRecipients: 2 });
    expect(await submit(people(2))).toBe("accepted");
    const reply = await submit(people(1));
    expect(reply).toContain("452");
    expect(reply).toContain("at most 2 recipients a day");
  });

  test("the Send page says which limit", async () => {
    await limit({ limitDailyRecipients: 1 });
    const form = {
      apiKeyId: keyB.id,
      from: FROM,
      to: "one@example.org",
      cc: "two@example.org",
      subject: "hi",
      text: "hi",
    };
    const response = await page("/dashboard/send", ownerB.token, form);
    expect(flashOfResponse(response)?.message).toContain("at most 1 recipient a day");
    expect(await db.$count(emails)).toBe(0);
  });

  test("another workspace is neither limited nor counted", async () => {
    await limit({ limitDailyRecipients: 1 });
    const mail = { ...message(people(5)), from: "hello@a.example.net" };
    expect((await rest("/send", mail, {}, keyA.rawKey)).status).toBe(200);
    expect(await counted(WS_A)).toBe(5);
    expect(await counted(WS_B)).toBe(0);
  });
});

/* ─── Attachments ─── */

describe("the size of an email's attachments (#559)", () => {
  /** `bytes` of text as one attachment. */
  const file = (bytes: number) => ({
    attachments: [
      { filename: "a.txt", content: Buffer.alloc(bytes, "a").toString("base64") },
    ],
  });

  test("exactly the limit is sent, one byte more is not", async () => {
    await limit({ limitAttachmentMb: 1 });
    expect((await send(people(1), file(1_000_000))).status).toBe(200);
    const over = await send(people(1), file(1_000_001));
    expect(over).toMatchObject({ status: 422, code: "ATTACHMENTS_TOO_LARGE" });
    expect(over.body["error"]).toContain("at most 1 MB");
  });

  test("a limit above the instance's own changes nothing", async () => {
    await limit({ limitAttachmentMb: 18 });
    const over = await send(people(1), file(5_000_001));
    expect(over.code).toBe("ATTACHMENTS_TOO_LARGE");
    expect(over.body["error"]).toContain("at most 5 MB");
  });

  test("the Send page shows it", async () => {
    expect(await (await page("/dashboard/send", ownerB.token)).text()).toContain("5 MB");
    await limit({ limitAttachmentMb: 2 });
    const html = await (await page("/dashboard/send", ownerB.token)).text();
    expect(html).toContain("2 MB");
    expect(html).not.toContain("5 MB");
  });
});

/* ─── Domains and API keys ─── */

describe("domains and API keys (#559)", () => {
  const domain = (name: string, workspaceId = WS_B) =>
    createDomain({ name, workspaceId });
  const key = (name: string, workspaceId = WS_B) =>
    createApiKey({ name }, { workspaceId });

  test("domains: the last place, then a refusal until one is deleted", async () => {
    await limit({ limitDomains: 2 });
    const second = await domain("two.example.net");
    expect(await refusal(domain("three.example.net"))).toBe("DOMAIN_LIMIT_REACHED");
    await domain("other.example.net", WS_A);
    await deleteDomain(second.id, WS_B);
    await domain("three.example.net");
    expect(await db.$count(domains, eq(domains.workspaceId, WS_B))).toBe(2);
  });

  test("domains: parallel requests never go over", async () => {
    await limit({ limitDomains: 3 });
    const calls = Array.from({ length: 6 }, (_, i) => domain(`d${i}.example.net`));
    expect(await admitted(calls)).toBe(2);
    expect(await db.$count(domains, eq(domains.workspaceId, WS_B))).toBe(3);
  });

  test("API keys: revoked ones do not count", async () => {
    await limit({ limitApiKeys: 2 });
    const { apiKey } = await key("two");
    expect(await refusal(key("three"))).toBe("API_KEY_LIMIT_REACHED");
    /** The dashboard's way in, with a creator, is limited alike. */
    const byOwner = { id: ownerB.id, role: "owner" as const, workspaceId: WS_B };
    expect(await refusal(createApiKey({ name: "mine" }, byOwner))).toBe(
      "API_KEY_LIMIT_REACHED",
    );
    await key("other", WS_A);
    await revokeApiKey(apiKey.id, { workspaceId: WS_B });
    await createApiKey({ name: "mine" }, byOwner);
  });

  test("API keys: parallel requests never go over", async () => {
    await limit({ limitApiKeys: 3 });
    const calls = Array.from({ length: 8 }, (_, i) => key(`k${i}`));
    expect(await admitted(calls)).toBe(2);
    expect(await db.$count(apiKeys, eq(apiKeys.workspaceId, WS_B))).toBe(3);
  });

  test("a limit below what it has removes nothing", async () => {
    await key("two");
    await limit({ limitApiKeys: 1, limitDomains: 1 });
    expect(await refusal(key("three"))).toBe("API_KEY_LIMIT_REACHED");
    expect(await db.$count(apiKeys, eq(apiKeys.workspaceId, WS_B))).toBe(2);
    expect((await send(people(1))).status).toBe(200);
  });

  test("the dashboard names the limit", async () => {
    await limit({ limitApiKeys: 1, limitDomains: 1 });
    const added = await page("/dashboard/domains", ownerB.token, { name: "x.example" });
    expect(flashOfResponse(added)?.message).toContain("at most 1 domain.");
    const created = await page("/dashboard/api-keys", ownerB.token, { name: "x" });
    expect(flashOfResponse(created)?.message).toContain("at most 1 active API key.");
  });
});

/* ─── Members ─── */

describe("members (#559)", () => {
  const PASSWORD = "correct horse battery staple";
  const inviter = (): InviteActor => ({
    id: ownerB.id,
    role: "owner",
    workspaceId: WS_B,
  });
  const invite = (email: string) => createInvitation(inviter(), email, "member");
  /** Invites `email`, which must work, and returns the invitation. */
  async function invited(email: string) {
    const result = await invite(email);
    if (!result.ok) throw new Error(result.reason);
    return result.invitation;
  }
  const accept = (token: string) =>
    acceptInvitation(token, { name: "New", password: PASSWORD });
  const members = () =>
    db.$count(workspaceMembers, eq(workspaceMembers.workspaceId, WS_B));

  test("a pending invitation holds a place, a revoked one gives it back", async () => {
    await limit({ limitMembers: 2 });
    const first = await invited("one@example.org");
    expect(await invite("two@example.org")).toEqual({
      ok: false,
      reason: "member_limit",
      limit: 2,
    });
    await revokeInvitation(inviter(), first.invitationId);
    await invited("two@example.org");
  });

  test("inviting an address again, or resending, takes no second place", async () => {
    await limit({ limitMembers: 2 });
    const first = await invited("one@example.org");
    const again = await invited("one@example.org");
    expect(again.replaced).toBe(1);
    expect(await findLiveInvitation(first.token)).toBeNull();
    expect((await resendInvitation(inviter(), again.invitationId)).ok).toBe(true);
  });

  test("a refusal leaves the pending invitation of that address as it was", async () => {
    const pending = await invited("one@example.org");
    await limit({ limitMembers: 1 });
    expect(await invite("one@example.org")).toMatchObject({ reason: "member_limit" });
    expect(await findLiveInvitation(pending.token)).not.toBeNull();
  });

  test("parallel invitations never go over", async () => {
    await limit({ limitMembers: 3 });
    const results = await Promise.all(people(6).map((email) => invite(email)));
    expect(results.filter((result) => result.ok)).toHaveLength(2);
  });

  test("the last place is taken by its invitation", async () => {
    await limit({ limitMembers: 2 });
    const { token } = await invited("one@example.org");
    expect((await accept(token)).ok).toBe(true);
    expect(await members()).toBe(2);
  });

  test("lowered meanwhile: a new account is not made, and the link works later", async () => {
    const { token } = await invited("one@example.org");
    await limit({ limitMembers: 1 });
    expect(await accept(token)).toEqual({ ok: false, reason: "workspace_full" });
    const form = { token, name: "New", password: PASSWORD, confirm: PASSWORD };
    const response = await page("/dashboard/invite", "", form);
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("has reached its member limit");
    expect(await members()).toBe(1);
    await limit({ limitMembers: 2 });
    expect((await accept(token)).ok).toBe(true);
  });

  test("lowered meanwhile: an existing account is refused alike", async () => {
    const { id } = await seed.user({ email: "one@example.org", role: "member" });
    const session = await seed.session({ userId: id });
    const { token } = await invited("one@example.org");
    await limit({ limitMembers: 1 });
    const response = await page("/dashboard/invite/accept", session.token, { token });
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("has reached its member limit");
    await limit({ limitMembers: 2 });
    const joined = await joinWorkspace(token, { userId: id, sessionId: session.id });
    expect(joined.ok).toBe(true);
  });

  test("an account that is a member already is told so, not that it is full", async () => {
    const { id } = await seed.user({ email: "one@example.org", role: "member" });
    const session = await seed.session({ userId: id });
    const { token } = await invited("one@example.org");
    await seed.role(id, "member", WS_B);
    await limit({ limitMembers: 1 });
    const account = { userId: id, sessionId: session.id };
    expect(await joinWorkspace(token, account)).toEqual({
      ok: false,
      reason: "already_member",
    });
  });

  test("invitations accepted at once never go over", async () => {
    const tokens: string[] = [];
    for (const email of people(4)) tokens.push((await invited(email)).token);
    await limit({ limitMembers: 3 });
    const results = await Promise.all(tokens.map((token) => accept(token)));
    expect(results.filter((result) => result.ok)).toHaveLength(2);
    expect(await members()).toBe(3);
  });

  test("the Invitations page names the limit", async () => {
    await limit({ limitMembers: 1 });
    const response = await page("/dashboard/invitations", ownerB.token, {
      email: "one@example.org",
      role: "member",
    });
    expect(flashOfResponse(response)?.message).toContain("at most 1 member, pending");
  });
});

/* ─── Setting them ─── */

describe("setting the limits (#559)", () => {
  const EMPTY: WorkspaceLimitsForm = {
    limitDailyRecipients: "",
    limitMonthlyRecipients: "",
    limitDomains: "",
    limitApiKeys: "",
    limitMembers: "",
    limitAttachmentMb: "",
  };
  const admin = (userId = ownerId) => ({
    userId,
    actor: { type: "user" as const, id: userId, label: "instance@example.com" },
    ip: null,
    userAgent: null,
  });
  const events = async () =>
    (
      await db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.action, "workspace.limits_changed"))
        .orderBy(auditEvents.occurredAt)
    ).map(({ workspaceId, actorId, metadata }) => ({ workspaceId, actorId, metadata }));
  const limitsOf = async (id: string) =>
    (await listWorkspaces(ownerId)).find((workspace) => workspace.id === id)?.limits;

  test("from the page, one's own workspace or not; only the changes are recorded", async () => {
    const path = `/dashboard/workspaces/${WS_B}/limits`;
    const saved = await page(path, owner, {
      ...EMPTY,
      limitDomains: "3",
      limitAttachmentMb: "2",
    });
    expect(flashOfResponse(saved)).toMatchObject({ type: "success" });
    expect(await limitsOf(WS_B)).toEqual({
      ...NONE,
      limitDomains: 3,
      limitAttachmentMb: 2,
    });
    expect(await limitsOf(WS_A)).toEqual(NONE);
    const html = await (await page("/dashboard/workspaces", owner)).text();
    expect(html).toContain("Limits (2)");

    await page(path, owner, { ...EMPTY, limitDomains: "3" });
    const by = { workspaceId: WS_B, actorId: ownerId };
    expect(await events()).toEqual([
      {
        ...by,
        metadata: {
          limitDomains: { from: null, to: 3 },
          limitAttachmentMb: { from: null, to: 2 },
        },
      },
      { ...by, metadata: { limitAttachmentMb: { from: 2, to: null } } },
    ]);
  });

  test("the default workspace can be limited too", async () => {
    const form = { ...EMPTY, limitApiKeys: "9" };
    expect(await setWorkspaceLimits(admin(), WS_A, form)).toMatchObject({ ok: true });
    expect(await limitsOf(WS_A)).toEqual({ ...NONE, limitApiKeys: 9 });
  });

  test("refused: a value out of range, no change, an unknown workspace, another account", async () => {
    const set = (id: string, over: Partial<WorkspaceLimitsForm>, userId = ownerId) =>
      setWorkspaceLimits(admin(userId), id, { ...EMPTY, ...over });
    const refused = (reason: WorkspaceRefusal) => ({ ok: false as const, reason });
    expect(await set(WS_B, { limitDomains: "0" })).toEqual(refused("invalid_limits"));
    expect(await set(WS_B, {})).toEqual(refused("limits_unchanged"));
    expect(await set("ws_nope", { limitDomains: "1" })).toEqual(refused("not_found"));
    expect(await set(WS_B, { limitDomains: "1" }, ownerB.id)).toEqual(
      refused("not_instance_owner"),
    );
    expect(await limitsOf(WS_B)).toEqual(NONE);
    expect(await events()).toEqual([]);
  });

  test("the database refuses a limit of 0 by itself", async () => {
    const error: unknown = await limit({ limitMembers: 0 }).then(
      () => null,
      (reason: unknown) => (reason instanceof Error ? reason.cause : reason),
    );
    expect(String(error)).toContain("workspaces_limits_check");
  });
});
