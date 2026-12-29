/**
 * The Mailboxes page (#574) over HTTP, with a real database and a stand-in
 * mailbox server on a real port: who can open it, what each action sends
 * and records, and what the admin is told when the server refuses, is down
 * or does not answer.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { Elysia } from "elysia";
import { db, seed, truncateAll } from "./_helpers.ts";
import { FakeMailboxServer, MAILBOX_SECRET } from "../fixtures/mailbox-server.ts";
import { config } from "../../src/config.ts";
import { withRequestContext } from "../../src/middleware/request-context.ts";
import { auditEvents } from "../../src/modules/audit/models/audit-event.schema.ts";
import { missingMailboxWorkspace } from "../../src/modules/mailboxes/services/mailbox-access.service.ts";
import { workspaces } from "../../src/modules/workspaces/models/workspace.schema.ts";
import { FLASH_MESSAGES, type FlashCode } from "../../src/pages/lib/flash-codes.ts";
import { pagesPlugin } from "../../src/pages/pages.plugin.tsx";
import { logger } from "../../src/utils/logger.ts";

const PAGE = "/dashboard/mailboxes";
const OTHER = "ws_test_mbx";
/** With the request context, as in the app: the menu depends on it. */
const app = new Elysia().wrap(withRequestContext).use(pagesPlugin);
const fake = new FakeMailboxServer();
const originalSettings = config.mailbox;

/** Sessions: the workspace each works in is in the name. */
const tokens = { owner: "", admin: "", member: "", otherOwner: "", ownerElsewhere: "" };
let adminId = "";

function useServer(settings: object | null): void {
  expect(Reflect.set(config, "mailbox", settings)).toBe(true);
}

const configured = (workspaceId = "ws_default") => ({
  url: fake.url,
  secret: MAILBOX_SECRET,
  workspaceId,
  imapHost: null,
});

beforeAll(async () => {
  await truncateAll();
  await seed.workspace({ id: OTHER, slug: "test-mbx" });
  await seed.domain({ name: "example.com" });
  await seed.domain({ name: "other.example", workspaceId: OTHER });
  const session = async (userId: string, workspaceId: string): Promise<string> =>
    (await seed.session({ userId, workspaceId })).token;
  const owner = await seed.user({ email: "owner@example.com", role: "owner" });
  await seed.role(owner.id, "owner", OTHER);
  const admin = await seed.user({ email: "admin@example.com", role: "admin" });
  adminId = admin.id;
  const member = await seed.user({ email: "member@example.com", role: "member" });
  const other = await seed.user({ email: "other@example.com", role: "member" });
  await seed.role(other.id, "owner", OTHER);
  tokens.owner = await session(owner.id, "ws_default");
  tokens.ownerElsewhere = await session(owner.id, OTHER);
  tokens.admin = await session(admin.id, "ws_default");
  tokens.member = await session(member.id, "ws_default");
  tokens.otherOwner = await session(other.id, OTHER);
});

beforeEach(() => {
  fake.reset();
  useServer(configured());
});

afterAll(async () => {
  useServer(originalSettings);
  await fake.stop();
  /** `truncateAll` keeps workspaces, and later files count them. */
  await truncateAll();
  await db.delete(workspaces).where(eq(workspaces.id, OTHER));
});

function call(
  who: keyof typeof tokens,
  path: string,
  form?: Record<string, string>,
): Promise<Response> {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method: form ? "POST" : "GET",
      headers: {
        cookie: `bm_session=${tokens[who]}`,
        origin: "http://localhost",
        ...(form && { "content-type": "application/x-www-form-urlencoded" }),
      },
      ...(form && { body: new URLSearchParams(form).toString() }),
    }),
  );
}

/** The path and the banner a change redirects to. */
async function change(
  path: string,
  form: Record<string, string> = {},
): Promise<{ to: string; flash: string | null }> {
  const response = await call("admin", path, form);
  expect(response.status).toBe(302);
  const url = new URL(response.headers.get("location") ?? "", "http://localhost");
  return { to: url.pathname, flash: url.searchParams.get("flash") };
}

/** The audit rows written while `action` ran, oldest first. */
async function auditedDuring<T>(action: () => Promise<T>) {
  const read = () => db.select().from(auditEvents).orderBy(asc(auditEvents.occurredAt));
  const before = new Set((await read()).map(({ id }) => id));
  const result = await action();
  const events = (await read())
    .filter(({ id }) => !before.has(id))
    .map((e) => ({
      action: e.action,
      outcome: e.outcome,
      actorId: e.actorId,
      workspaceId: e.workspaceId,
      target: [e.targetType, e.targetId, e.targetLabel],
      metadata: e.metadata,
    }));
  return { result, events };
}

const EVERY_ROUTE: [string, Record<string, string>?][] = [
  [PAGE],
  [`${PAGE}/1`],
  [PAGE, { address: "eve@example.com" }],
  [`${PAGE}/1/disable`, {}],
  [`${PAGE}/1/enable`, {}],
  [`${PAGE}/1/delete`, { confirm: "eve@example.com" }],
  [`${PAGE}/1/devices/2/revoke`, {}],
  [`${PAGE}/1/setup-link`, {}],
  [`${PAGE}/1/setup-link/revoke`, {}],
];

describe("who can open it", () => {
  test("without a mailbox server every route is a 404 and the menu has no entry", async () => {
    useServer(null);
    for (const [path, form] of EVERY_ROUTE) {
      expect((await call("owner", path, form)).status).toBe(404);
    }
    expect(await (await call("owner", "/dashboard")).text()).not.toContain(PAGE);
    expect(fake.seen).toEqual([]);
  });

  test("another workspace gets a 404 on every route, its owner and the instance owner too", async () => {
    for (const who of ["otherOwner", "ownerElsewhere"] as const) {
      for (const [path, form] of EVERY_ROUTE) {
        const response = await call(who, path, form);
        expect(`${who} ${path} ${response.status}`).toBe(`${who} ${path} 404`);
      }
      expect(await (await call(who, "/dashboard")).text()).not.toContain(PAGE);
    }
    expect(fake.seen).toEqual([]);
  });

  test("the setting moves it to that workspace", async () => {
    useServer(configured(OTHER));
    expect((await call("otherOwner", PAGE)).status).toBe(200);
    expect((await call("owner", PAGE)).status).toBe(404);
  });

  test("a member gets a 403 on every route and no menu entry", async () => {
    for (const [path, form] of EVERY_ROUTE) {
      expect((await call("member", path, form)).status).toBe(403);
    }
    expect(await (await call("member", "/dashboard")).text()).not.toContain(PAGE);
    expect(fake.seen).toEqual([]);
  });

  test("an admin and the owner see the page and its menu entry", async () => {
    for (const who of ["admin", "owner"] as const) {
      expect((await call(who, PAGE)).status).toBe(200);
      expect(await (await call(who, "/dashboard")).text()).toContain(`href="${PAGE}"`);
    }
  });

  test("the boot check names a workspace that does not exist", async () => {
    expect(await missingMailboxWorkspace()).toBeNull();
    useServer(configured("ws_gone"));
    expect(await missingMailboxWorkspace()).toBe("ws_gone");
    useServer(null);
    expect(await missingMailboxWorkspace()).toBeNull();
  });
});

describe("the pages", () => {
  test("the list shows each mailbox, its state and the domains to use", async () => {
    const alice = fake.addUser("alice@example.com");
    fake.addUser("bob@example.com").status = "disabled";
    const page = await (await call("admin", PAGE)).text();
    expect(page).toContain(`href="${PAGE}/${alice.id}"`);
    expect(page).toContain("alice@example.com");
    expect(page).toContain("Active");
    expect(page).toContain("bob@example.com");
    expect(page).toContain("Disabled");
    expect(page).toContain("Domains of this workspace: example.com.");
    expect(page).not.toContain("other.example");
  });

  test("one mailbox shows its devices, and only live ones can be revoked", async () => {
    const alice = fake.addUser("alice@example.com", [
      { name: "old phone", revokedAt: "2026-12-01T00:00:00Z", canSend: false },
      { name: "iPhone", lastUsedAt: "2026-12-28T10:00:00Z" },
      { name: "laptop", canSend: false },
    ]);
    const page = await (await call("admin", `${PAGE}/${alice.id}`)).text();
    const [old, iphone, laptop] = alice.devices.map(({ id }) => id);
    expect(page).toContain("Receives and sends");
    expect(page).toContain("Receives only");
    expect(page).toContain("2026-12-28T10:00:00.000Z");
    expect(page).toContain(`/devices/${iphone}/revoke`);
    expect(page).toContain(`/devices/${laptop}/revoke`);
    expect(page).not.toContain(`/devices/${old}/revoke`);
    /** Live devices first. */
    expect(page.indexOf("iPhone")).toBeLessThan(page.indexOf("old phone"));
    expect(page).toContain(`${alice.id}/disable`);
    expect(page).not.toContain(`${alice.id}/enable`);
  });

  test("a disabled mailbox offers enable, and its devices are not shown as working", async () => {
    const alice = fake.addUser("alice@example.com", [{}]);
    alice.status = "disabled";
    const page = await (await call("admin", `${PAGE}/${alice.id}`)).text();
    expect(page).toContain(`${alice.id}/enable`);
    expect(page).not.toContain(`${alice.id}/disable`);
    expect(page).not.toContain("Receives and sends");
  });

  test("what the server sends is escaped", async () => {
    const evil = fake.addUser('"><script>alert(1)</script>@example.com', [
      { name: "<img src=x>" },
    ]);
    for (const path of [PAGE, `${PAGE}/${evil.id}`]) {
      const page = await (await call("admin", path)).text();
      expect(page.includes("&lt;script&gt;alert")).toBe(true);
      expect(page.includes("<script>alert")).toBe(false);
      expect(page.includes("<img src=x>")).toBe(false);
    }
  });

  test("an unknown mailbox goes back to the list", async () => {
    const { id: real } = fake.addUser("alice@example.com");
    const spellings = [`${real}.0`, `0${real}`, `+${real}`, `0x${real.toString(16)}`];
    for (const id of ["999999", "0", "-1", "abc", "99999999999999999", ...spellings]) {
      const response = await call("admin", `${PAGE}/${id}`);
      expect(response.headers.get("location")).toBe(`${PAGE}?flash=mailbox_not_found`);
    }
  });

  const problems: [string, () => Response, string][] = [
    [
      "a wrong secret",
      () => Response.json({ code: "UNAUTHORIZED" }),
      "MAILBOX_API_SECRET",
    ],
    ["the API off", () => new Response("404", { status: 404 }), "MANAGEMENT_API_SECRET"],
  ];
  test.each(problems)(
    "%s is a 503 that says what to check",
    async (_name, answer, hint) => {
      const { id } = fake.addUser("alice@example.com");
      fake.failure = { answer };
      for (const path of [PAGE, `${PAGE}/${id}`]) {
        const response = await call("admin", path);
        expect(response.status).toBe(503);
        const page = await response.text();
        expect(page).toContain("Mailboxes cannot be shown right now");
        expect(page).toContain(hint);
        expect(page).not.toContain(MAILBOX_SECRET);
      }
    },
  );
});

describe("changes", () => {
  test("each one is sent, recorded with its address, and confirmed", async () => {
    const added = await auditedDuring(() =>
      change(PAGE, { address: " new@Example.com " }),
    );
    const user = fake.users[0];
    expect(user?.address).toBe("new@Example.com");
    const id = user?.id ?? 0;
    expect(added.result).toEqual({ to: `${PAGE}/${id}`, flash: "mailbox_created" });
    const recorded = (action: string, target: string[]) => [
      {
        action,
        outcome: "success",
        actorId: adminId,
        workspaceId: "ws_default",
        target,
        metadata: null,
      },
    ];
    const mailbox = ["mailbox", String(id), "new@Example.com"];
    expect(added.events).toEqual(recorded("mailbox.created", mailbox));

    const own = `${PAGE}/${id}`;
    const disabled = await auditedDuring(() => change(`${own}/disable`));
    expect(disabled.result).toEqual({ to: own, flash: "mailbox_disabled" });
    expect(user?.status).toBe("disabled");
    expect(disabled.events).toEqual(recorded("mailbox.disabled", mailbox));

    const enabled = await auditedDuring(() => change(`${own}/enable`));
    expect(enabled.result).toEqual({ to: own, flash: "mailbox_enabled" });
    expect(user?.status).toBe("active");
    expect(enabled.events).toEqual(recorded("mailbox.enabled", mailbox));

    const deleted = await auditedDuring(() =>
      change(`${own}/delete`, { confirm: " new@Example.com " }),
    );
    expect(deleted.result).toEqual({ to: PAGE, flash: "mailbox_deleted" });
    expect(fake.users).toEqual([]);
    expect(deleted.events).toEqual(recorded("mailbox.deleted", mailbox));
  });

  test("revoking a device touches only that one", async () => {
    const alice = fake.addUser("alice@example.com", [
      { name: "iPhone" },
      { name: "Mac" },
    ]);
    const [iphone, mac] = alice.devices;
    const { result, events } = await auditedDuring(() =>
      change(`${PAGE}/${alice.id}/devices/${iphone?.id}/revoke`),
    );
    expect(result).toEqual({
      to: `${PAGE}/${alice.id}`,
      flash: "mailbox_device_revoked",
    });
    expect(iphone?.revokedAt).not.toBeNull();
    expect(mac?.revokedAt).toBeNull();
    expect(events).toMatchObject([
      {
        action: "mailbox.device_revoked",
        target: ["mailbox_device", String(iphone?.id), "alice@example.com (iPhone)"],
      },
    ]);
  });

  test("a sending key that still works is said in the banner", async () => {
    const { id } = fake.addUser("alice@example.com");
    fake.pending = true;
    expect((await change(`${PAGE}/${id}/disable`)).flash).toBe(
      "mailbox_sending_key_pending",
    );
  });

  test("an address must be on a domain of this workspace", async () => {
    for (const address of ["a@exampel.com", "a@other.example", "a@sub.example.com"]) {
      const { result, events } = await auditedDuring(() => change(PAGE, { address }));
      expect(result).toEqual({ to: PAGE, flash: "mailbox_domain_not_in_workspace" });
      expect(events).toEqual([]);
    }
    for (const address of ["", "example.com", "@example.com", "a@"]) {
      expect((await change(PAGE, { address })).flash).toBe("mailbox_invalid_address");
    }
    expect(fake.seen).toEqual([]);
  });

  test("the server's refusals change and record nothing", async () => {
    const alice = fake.addUser("alice@example.com", [
      { revokedAt: "2026-12-01T00:00:00Z" },
    ]);
    const own = `${PAGE}/${alice.id}`;
    const cases: [string, Record<string, string>, string, FlashCode][] = [
      [PAGE, { address: "alice@example.com" }, PAGE, "mailbox_address_taken"],
      [PAGE, { address: "a b@example.com" }, PAGE, "mailbox_invalid_address"],
      [`${own}/delete`, { confirm: "bob@example.com" }, own, "mailbox_not_confirmed"],
      [`${PAGE}/99999/disable`, {}, PAGE, "mailbox_not_found"],
      [`${PAGE}/x/delete`, { confirm: "x" }, PAGE, "mailbox_not_found"],
      [`${own}/devices/99999/revoke`, {}, own, "mailbox_device_not_found"],
      [`${own}/devices/x/revoke`, {}, own, "mailbox_device_not_found"],
      [
        `${own}/devices/${alice.devices[0]?.id}/revoke`,
        {},
        own,
        "mailbox_device_not_found",
      ],
    ];
    const { events } = await auditedDuring(async () => {
      for (const [path, form, to, flash] of cases) {
        expect(await change(path, form)).toEqual({ to, flash });
      }
    });
    expect(events).toEqual([]);
    expect(fake.users).toHaveLength(1);
  });
});

test("a change gets more time than Elysia's 30 s for a silent request, a page does not", async () => {
  const listening = new Elysia()
    .use(pagesPlugin)
    .listen({ port: 0, hostname: "127.0.0.1" });
  const { server } = listening;
  if (!server) throw new Error("not listening");
  const timeout = spyOn(server, "timeout");
  try {
    const alice = fake.addUser("alice@example.com", [{}]);
    const own = `${PAGE}/${alice.id}`;
    const origin = `http://127.0.0.1:${server.port}`;
    const send = (path: string, form?: Record<string, string>) =>
      fetch(`${origin}${path}`, {
        method: form ? "POST" : "GET",
        headers: { cookie: `bm_session=${tokens.admin}`, origin },
        redirect: "manual",
        ...(form && { body: new URLSearchParams(form) }),
      });
    expect((await send(PAGE)).status).toBe(200);
    expect((await send(own)).status).toBe(200);
    expect(timeout).not.toHaveBeenCalled();
    const changes: [string, Record<string, string>][] = [
      [PAGE, { address: "new@example.com" }],
      [`${own}/disable`, {}],
      [`${own}/enable`, {}],
      [`${own}/devices/${alice.devices[0]?.id}/revoke`, {}],
      [`${own}/delete`, { confirm: "alice@example.com" }],
    ];
    for (const [path, form] of changes) {
      expect((await send(path, form)).status).toBe(302);
    }
    expect(timeout.mock.calls.map(([, seconds]) => seconds)).toEqual([
      70, 70, 70, 70, 70,
    ]);
    expect(fake.changes).toHaveLength(5);
  } finally {
    timeout.mockRestore();
    await listening.stop(true);
  }
});

describe("a server in trouble", () => {
  test("an unclear answer to a change is on record as a failure", async () => {
    const alice = fake.addUser("alice@example.com", [{ name: "iPhone" }]);
    const answer = () => Response.json({ code: "INTERNAL_ERROR" }, { status: 500 });
    fake.failure = { method: "DELETE", answer };
    const { result, events } = await auditedDuring(() =>
      change(`${PAGE}/${alice.id}/delete`, { confirm: "alice@example.com" }),
    );
    expect(result.flash).toBe("mailbox_server_unexpected");
    expect(events).toMatchObject([
      {
        action: "mailbox.deleted",
        outcome: "failure",
        target: ["mailbox", String(alice.id), "alice@example.com"],
        metadata: { reason: "unexpected_answer" },
      },
    ]);
  });

  test("a change that was never sent is not on record", async () => {
    const alice = fake.addUser("alice@example.com", [{}]);
    const answer = () => Response.json({ code: "INTERNAL_ERROR" }, { status: 500 });
    fake.failure = { method: "GET", answer };
    const { events } = await auditedDuring(async () => {
      for (const path of ["disable", `devices/${alice.devices[0]?.id}/revoke`]) {
        const { flash } = await change(`${PAGE}/${alice.id}/${path}`);
        expect(flash).toBe("mailbox_server_unreachable");
      }
    });
    expect(events).toEqual([]);
    expect(fake.changes).toEqual([]);
  });

  test("a wrong secret changes nothing and is not on record", async () => {
    useServer({ ...configured(), secret: "x".repeat(32) });
    const { result, events } = await auditedDuring(() =>
      change(PAGE, { address: "eve@example.com" }),
    );
    expect(result).toEqual({ to: PAGE, flash: "mailbox_server_secret_refused" });
    expect(events).toEqual([]);
    expect(fake.users).toEqual([]);
  });

  test("no log line holds the secret or a device's name, and addresses are masked", async () => {
    const wasRedacting = config.logRedactPii;
    Reflect.set(config, "logRedactPii", true);
    const spies = (["debug", "info", "warn", "error"] as const).map((level) =>
      spyOn(logger, level),
    );
    try {
      const alice = fake.addUser("alice@example.com", [{ name: "secret-gadget" }]);
      const own = `${PAGE}/${alice.id}`;
      await change(`${own}/devices/${alice.devices[0]?.id}/revoke`);
      await change(`${own}/delete`, { confirm: "wrong@example.com" });
      fake.failure = { answer: () => new Response("no", { status: 500 }) };
      await change(PAGE, { address: "eve@example.com" });
      const lines = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
      expect(lines).toContain("Mailbox changed");
      expect(lines).toContain("Mailbox change refused or failed");
      expect(lines).toContain("a***@example.com");
      for (const hidden of [
        MAILBOX_SECRET,
        "secret-gadget",
        "alice@",
        "eve@",
        "wrong@",
      ]) {
        expect(lines).not.toContain(hidden);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
      Reflect.set(config, "logRedactPii", wasRedacting);
    }
  });
});

test("every banner of the page has its text", () => {
  const codes = Object.keys(FLASH_MESSAGES).filter((code) => code.startsWith("mailbox_"));
  expect(codes).toHaveLength(22);
});
