/**
 * Scheduled emails in the dashboard (#539), through the real `pagesPlugin`
 * against real Postgres: the Send form's time, the Scheduled tab and its
 * actions, and who may change which email.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { Elysia } from "elysia";
import { withRequestContext } from "../../src/middleware/request-context.ts";
import { getDashboardStats } from "../../src/modules/emails/services/stats.service.ts";
import * as emailService from "../../src/modules/emails/services/email.service.ts";
import { pagesPlugin } from "../../src/pages/pages.plugin.tsx";
import { flashOfResponse } from "../flash-of.ts";
import { db, emails, seed, truncateAll } from "./_helpers.ts";

const dashboard = new Elysia().wrap(withRequestContext).use(pagesPlugin);

let admin = "";
let member = "";
let adminKey = "";
let memberKey = "";

const inHours = (hours: number): string =>
  new Date(Date.now() + hours * 3_600_000).toISOString();

beforeEach(async () => {
  await truncateAll();
  const { id: adminId } = await seed.user({ email: "admin@acme.test", role: "admin" });
  const { id: memberId } = await seed.user({ email: "member@acme.test", role: "member" });
  admin = (await seed.session({ userId: adminId })).token;
  member = (await seed.session({ userId: memberId })).token;
  adminKey = (await seed.apiKey({ name: "admin-key", createdByUserId: adminId })).id;
  memberKey = (await seed.apiKey({ name: "member-key", createdByUserId: memberId })).id;
  await seed.domain({ name: "acme.test" });
});

function post(
  path: string,
  token: string,
  fields: Record<string, string> = {},
): Promise<Response> {
  return dashboard.handle(
    new Request(`http://localhost/dashboard${path}`, {
      method: "POST",
      headers: {
        cookie: `bm_session=${token}`,
        origin: "http://localhost",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
    }),
  );
}

async function page(path: string, token = admin): Promise<string> {
  const response = await dashboard.handle(
    new Request(`http://localhost/dashboard${path}`, {
      headers: { cookie: `bm_session=${token}` },
    }),
  );
  expect(response.status).toBe(200);
  return response.text();
}

const send = (fields: Record<string, string> = {}): Promise<Response> =>
  post("/send", member, {
    apiKeyId: memberKey,
    from: "support@acme.test",
    to: "customer@example.org",
    subject: "Later",
    text: "hello",
    ...fields,
  });

/** One email of `apiKeyId`, scheduled `hours` ahead unless null. */
async function seedEmail(
  apiKeyId: string,
  subject: string,
  hours: number | null = 2,
): Promise<string> {
  const { email } = await emailService.createEmail(
    {
      from: "support@acme.test",
      to: "customer@example.org",
      subject,
      text: "hello",
      ...(hours === null ? {} : { scheduledAt: inHours(hours) }),
    },
    apiKeyId,
  );
  return email.id;
}

async function row(id: string) {
  const [found] = await db.select().from(emails).where(eq(emails.id, id));
  if (!found) throw new Error(`no email ${id}`);
  return found;
}

describe("the Send form", () => {
  test("a picked time schedules the email", async () => {
    const at = inHours(5);
    const response = await send({ scheduledAt: at, scheduledLocal: "2027-01-31T08:00" });
    expect(flashOfResponse(response)?.message).toStartWith("Email scheduled.");
    const [email] = await db.select().from(emails);
    expect(email?.scheduledAt?.toISOString()).toBe(at);
    expect(email?.nextAttemptAt.toISOString()).toBe(at);
  });

  test("no time sends now, as a browser posts the empty fields", async () => {
    const response = await send({ scheduledAt: "", scheduledLocal: "" });
    expect(flashOfResponse(response)?.message).toStartWith("Email queued for delivery.");
    const [email] = await db.select().from(emails);
    expect(email?.scheduledAt).toBeNull();
  });

  test("a time without its instant (no script) is refused, not sent at once", async () => {
    const response = await send({ scheduledAt: "", scheduledLocal: "2027-01-31T08:00" });
    expect(flashOfResponse(response)).toMatchObject({
      type: "error",
      message: expect.stringContaining("Allow JavaScript"),
    });
    expect(await db.select().from(emails)).toEqual([]);
  });

  test.each([
    ["past", inHours(-1), "in the future"],
    ["too far", inHours(24 * 31), "at most 30 days ahead"],
    ["without a zone", "2027-01-31T08:00", "valid date and time"],
  ])("a time %s is refused with its reason", async (_name, scheduledAt, text) => {
    const response = await send({ scheduledAt, scheduledLocal: "x" });
    expect(flashOfResponse(response)?.message).toContain(text);
    expect(await db.select().from(emails)).toEqual([]);
  });
});

describe("the lists", () => {
  test("Scheduled has the waiting ones, the next first; Queued the others", async () => {
    await seedEmail(adminKey, "subject-late", 9);
    await seedEmail(memberKey, "subject-soon", 1);
    await seedEmail(adminKey, "subject-now", null);

    const scheduled = await page("/emails?status=scheduled");
    expect(scheduled.indexOf("subject-soon")).toBeGreaterThan(0);
    expect(scheduled.indexOf("subject-late")).toBeGreaterThan(
      scheduled.indexOf("subject-soon"),
    );
    expect(scheduled).not.toContain("subject-now");
    expect(scheduled).toContain("Goes out");
    expect(scheduled).toContain('data-bm-time="zone"');

    const queued = await page("/emails?status=queued");
    expect(queued).toContain("subject-now");
    expect(queued).not.toContain("subject-soon");
    expect(await page("/emails")).toContain("subject-soon");
  });

  test("a member gets the actions of its own keys' emails only", async () => {
    const other = await seedEmail(adminKey, "admins");
    const own = await seedEmail(memberKey, "members");
    const list = await page("/emails?status=scheduled", member);
    expect(list).toContain(`/dashboard/emails/${own}/cancel`);
    expect(list).toContain(`/dashboard/emails/${own}/send-now`);
    expect(list).not.toContain(`/dashboard/emails/${other}/cancel`);
    expect(await page("/emails?status=scheduled")).toContain(
      `/dashboard/emails/${own}/cancel`,
    );

    expect(await page(`/emails/${own}`, member)).toContain("Scheduled sending");
    expect(await page(`/emails/${other}`, member)).not.toContain("Scheduled sending");
  });

  test("the CSV export follows the tab and has the time", async () => {
    const id = await seedEmail(adminKey, "waits");
    await seedEmail(adminKey, "goes", null);
    const csv = await page("/emails/export.csv?status=scheduled");
    expect(csv).toContain(id);
    expect(csv).toContain((await row(id)).scheduledAt?.toISOString() ?? "none");
    expect(csv).not.toContain("goes");
    expect(await page("/emails/export.csv?status=queued")).not.toContain(id);
  });

  test("the home page counts them apart from the queue", async () => {
    await seedEmail(adminKey, "waits");
    await seedEmail(adminKey, "goes", null);
    expect(await getDashboardStats("ws_default")).toMatchObject({
      totalEmails: 2,
      queuedCount: 1,
      scheduledCount: 1,
    });
  });
});

describe("the actions", () => {
  test("change time saves it and returns to the email", async () => {
    const id = await seedEmail(memberKey, "moves");
    const at = inHours(48);
    const response = await post(`/emails/${id}/schedule`, member, { scheduledAt: at });
    expect(response.headers.get("location")).toStartWith(`/dashboard/emails/${id}?`);
    expect(flashOfResponse(response)?.type).toBe("success");
    expect((await row(id)).scheduledAt?.toISOString()).toBe(at);
    expect(await page(`/emails/${id}?flash=scheduled_moved`, member)).toContain(
      "The new time is saved.",
    );
  });

  test("a refused time changes nothing and says why", async () => {
    const id = await seedEmail(memberKey, "stays");
    const before = (await row(id)).scheduledAt;
    const refused: [string, string][] = [
      [inHours(-1), "in the future"],
      ["", "Allow JavaScript"],
      ["soon", "valid date and time"],
    ];
    for (const [scheduledAt, text] of refused) {
      const response = await post(`/emails/${id}/schedule`, member, { scheduledAt });
      expect(flashOfResponse(response)?.message).toContain(text);
    }
    expect((await row(id)).scheduledAt).toEqual(before);
  });

  test("send now makes it due; cancel ends it", async () => {
    const now = await seedEmail(memberKey, "now");
    const never = await seedEmail(memberKey, "never");
    const sent = await post(`/emails/${now}/send-now`, member);
    expect(sent.headers.get("location")).toStartWith(
      "/dashboard/emails?status=scheduled&flash=",
    );
    expect((await row(now)).nextAttemptAt.getTime()).toBeLessThanOrEqual(
      Date.now() + 1_000,
    );
    await post(`/emails/${never}/cancel`, member);
    expect((await row(never)).status).toBe("cancelled");
    expect(await page(`/emails/${never}`, member)).not.toContain("Scheduled sending");
  });

  test("a member cannot change an email of another account's key; an admin can", async () => {
    const id = await seedEmail(adminKey, "admins");
    const other = await seedEmail(memberKey, "members");
    for (const action of ["schedule", "send-now", "cancel"]) {
      const response = await post(`/emails/${id}/${action}`, member, {
        scheduledAt: inHours(9),
      });
      expect(flashOfResponse(response)?.message).toContain("your own API keys");
    }
    expect(await row(id)).toMatchObject({ status: "queued", attempts: 0 });
    expect((await row(id)).nextAttemptAt.getTime()).toBeLessThan(
      Date.now() + 3 * 3_600_000,
    );
    await post(`/emails/${other}/cancel`, admin);
    expect((await row(other)).status).toBe("cancelled");
  });

  test("an email of another workspace, or none, is not found", async () => {
    /** The id every test shares: `truncateAll` keeps workspaces. */
    const workspaceId = "ws_test_b";
    await seed.workspace({ id: workspaceId, slug: "test-b" });
    const id = await seedEmail(adminKey, "elsewhere");
    await db.update(emails).set({ workspaceId }).where(eq(emails.id, id));
    for (const target of [id, "msg_missing"]) {
      for (const action of ["schedule", "send-now", "cancel"]) {
        const response = await post(`/emails/${target}/${action}`, admin, {
          scheduledAt: inHours(9),
        });
        expect(flashOfResponse(response)?.message).toBe("Email not found");
      }
    }
    expect((await row(id)).status).toBe("queued");
  });

  test("one the queue has taken is not waiting any more", async () => {
    const id = await seedEmail(memberKey, "taken");
    await db
      .update(emails)
      .set({ status: "sending", attempts: sql`1` })
      .where(eq(emails.id, id));
    for (const action of ["schedule", "send-now", "cancel"]) {
      const response = await post(`/emails/${id}/${action}`, member, {
        scheduledAt: inHours(9),
      });
      expect(flashOfResponse(response)?.message).toContain("not waiting any more");
    }
  });
});
