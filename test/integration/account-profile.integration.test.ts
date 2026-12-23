/**
 * The Profile page (#546), through the real `pagesPlugin` against real
 * Postgres: every role changes its own name and only that, under the
 * invitation form's rules, and the audit log records it without the name.
 */
import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Elysia } from "elysia";
import { db, seed, truncateAll } from "./_helpers.ts";
import { auditEvents } from "../../src/modules/audit/models/audit-event.schema.ts";
import * as auditService from "../../src/modules/audit/services/audit.service.ts";
import { users } from "../../src/modules/users/models/user.schema.ts";
import { pagesPlugin } from "../../src/pages/pages.plugin.tsx";
import { flashOfResponse } from "../flash-of.ts";

const app = new Elysia().use(pagesPlugin);
const PAGE = "/dashboard/account/profile";

let memberId = "";
let member = "";
let ownerId = "";
let owner = "";

beforeEach(async () => {
  await truncateAll();
  memberId = (await seed.user({ email: "member@example.com", role: "member" })).id;
  ownerId = (await seed.user({ email: "owner@example.com", role: "owner" })).id;
  member = (await seed.session({ userId: memberId })).token;
  owner = (await seed.session({ userId: ownerId })).token;
  await db.update(users).set({ name: null });
});

const get = async (path: string, token: string): Promise<string> => {
  const response = await app.handle(
    new Request(`http://localhost${path}`, {
      headers: { cookie: `bm_session=${token}` },
    }),
  );
  expect(response.status).toBe(200);
  return response.text();
};

const save = (
  name: string,
  token: string,
  { origin = "http://localhost", extra = {} } = {},
): Promise<Response> =>
  app.handle(
    new Request(`http://localhost${PAGE}`, {
      method: "POST",
      headers: {
        cookie: `bm_session=${token}`,
        origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ name, ...extra }).toString(),
    }),
  );

const nameOf = async (id: string): Promise<string | null | undefined> =>
  (await db.select({ name: users.name }).from(users).where(eq(users.id, id)))[0]?.name;

const nameEvents = () =>
  db.select().from(auditEvents).where(eq(auditEvents.action, "user.name.changed"));

describe("Profile page (#546)", () => {
  test("the owner's (no name) becomes the saved name on Members", async () => {
    expect(await get("/dashboard/members", owner)).toContain("(no name)");
    const response = await save("  Ann Owner  ", owner);
    expect(flashOfResponse(response)).toMatchObject({ type: "success" });
    expect(await nameOf(ownerId)).toBe("Ann Owner");
    expect(await get("/dashboard/members", owner)).toContain("Ann Owner");
    expect(await get(PAGE, owner)).toMatch(/<input[^>]*value="Ann Owner"/);
  });

  test("a member changes its own name only, whatever id it posts", async () => {
    await save("Max", member, { extra: { id: ownerId, userId: ownerId } });
    expect(await nameOf(memberId)).toBe("Max");
    expect(await nameOf(ownerId)).toBeNull();
  });

  test("an empty or blank name removes it", async () => {
    for (const blank of ["", "   "]) {
      await save("Max", member);
      const response = await save(blank, member);
      expect(flashOfResponse(response)?.message).toStartWith("Name removed.");
      expect(await nameOf(memberId)).toBeNull();
    }
  });

  test.each([
    ["too long", "a".repeat(101)],
    ["a line break", "Max\nBcc: x"],
    ["an invisible character", "Max\u202e"],
  ])("%s is refused and keeps the old name", async (_case, bad) => {
    await save("Max", member);
    expect(flashOfResponse(await save(bad, member))).toMatchObject({ type: "error" });
    expect(await nameOf(memberId)).toBe("Max");
    expect(await nameEvents()).toHaveLength(1);
  });

  test("the audit log has each change once, without the name", async () => {
    await save("Max Secretname", member);
    await save("Max Secretname", member);
    await save("", member);
    const events = await nameEvents();
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event).toMatchObject({ actorId: memberId, targetId: memberId });
      expect(JSON.stringify(event)).not.toContain("Secretname");
    }
    expect(events.map((event) => event.metadata)).toEqual(
      expect.arrayContaining([{ removed: false }, { removed: true }]),
    );
  });

  test("a failure saves nothing and says so", async () => {
    const audit = spyOn(auditService, "recordAuditEvent").mockRejectedValue(
      new Error("no audit"),
    );
    try {
      const response = await save("Max", member);
      expect(flashOfResponse(response)?.message).toStartWith("Failed to save the name");
    } finally {
      audit.mockRestore();
    }
    expect(await nameOf(memberId)).toBeNull();
  });

  test("a cross-origin POST or no session changes nothing", async () => {
    expect((await save("Max", member, { origin: "https://evil.example" })).status).toBe(
      403,
    );
    await save("Max", "nope");
    expect(await nameOf(memberId)).toBeNull();
  });
});
