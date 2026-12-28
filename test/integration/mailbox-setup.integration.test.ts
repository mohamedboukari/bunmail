/**
 * Mailbox setup links (#574) over HTTP, with a real database and a stand-in
 * mailbox server: the admin makes a link, the person opens it, names a
 * device and gets its passwords once. Also what happens when an answer is
 * lost, the visitor leaves, or the link ends meanwhile: never a second
 * device, never one that nobody knows about.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { Elysia } from "elysia";
import { db, seed, truncateAll } from "./_helpers.ts";
import { FakeMailboxServer, MAILBOX_SECRET } from "../fixtures/mailbox-server.ts";
import { config } from "../../src/config.ts";
import { withRequestContext } from "../../src/middleware/request-context.ts";
import {
  PAGE_CSP,
  securityHeadersPlugin,
} from "../../src/middleware/security-headers.ts";
import { auditEvents } from "../../src/modules/audit/models/audit-event.schema.ts";
import { mailboxSetupLinks as links } from "../../src/modules/mailboxes/models/mailbox-setup-link.schema.ts";
import { purgeOldSetupLinks } from "../../src/modules/mailboxes/services/mailbox-setup-link.service.ts";
import { users } from "../../src/modules/users/models/user.schema.ts";
import { workspaceMembers } from "../../src/modules/workspaces/models/workspace.schema.ts";
import { mailboxSetupPlugin } from "../../src/pages/mailbox-setup.plugin.tsx";
import { pagesPlugin } from "../../src/pages/pages.plugin.tsx";
import { logger } from "../../src/utils/logger.ts";

const ORIGIN = "https://bunmail.example.com";
const PAGE = "/dashboard/mailboxes";
const SETUP = "/mailbox-setup";
const app = new Elysia()
  .wrap(withRequestContext)
  .use(securityHeadersPlugin({ httpsBaseUrl: true }))
  .use(pagesPlugin)
  .use(mailboxSetupPlugin({ max: 10_000, windowMs: 60_000 }));
const fake = new FakeMailboxServer();
const original = {
  mailbox: config.mailbox,
  smtpSubmission: config.smtpSubmission,
  appBaseUrl: config.appBaseUrl,
  mail: config.mail,
};

let session = "";
let adminId = "";

function set(key: keyof typeof original, value: unknown): void {
  expect(Reflect.set(config, key, value)).toBe(true);
}

const submission = (mode: "none" | "implicit" | "starttls", enabled = true) => ({
  ...original.smtpSubmission,
  enabled,
  port: mode === "implicit" ? 465 : 587,
  tls: { ...original.smtpSubmission.tls, mode },
});

beforeAll(truncateAll);

beforeEach(async () => {
  await db.delete(links);
  await db.delete(auditEvents);
  await db.delete(users);
  adminId = (await seed.user({ email: "admin@example.com", role: "admin" })).id;
  session = (await seed.session({ userId: adminId })).token;
  fake.reset();
  set("mailbox", {
    url: fake.url,
    secret: MAILBOX_SECRET,
    workspaceId: "ws_default",
    imapHost: "imap.example.com",
  });
  set("smtpSubmission", submission("starttls"));
  set("appBaseUrl", ORIGIN);
  set("mail", { ...original.mail, hostname: "mail.example.com" });
});

afterAll(async () => {
  for (const key of ["mailbox", "smtpSubmission", "appBaseUrl", "mail"] as const) {
    set(key, original[key]);
  }
  await fake.stop();
  await truncateAll();
});

interface Sent {
  form?: Record<string, string>;
  origin?: string | null;
  cookie?: boolean;
  signal?: AbortSignal;
}

function send(path: string, { form, origin = ORIGIN, cookie, signal }: Sent = {}) {
  return app.handle(
    new Request(`${ORIGIN}${path}`, {
      method: form ? "POST" : "GET",
      headers: {
        ...(origin !== null && { origin }),
        ...(cookie && { cookie: `bm_session=${session}` }),
        ...(form && { "content-type": "application/x-www-form-urlencoded" }),
      },
      ...(form && { body: new URLSearchParams(form).toString() }),
      ...(signal && { signal }),
    }),
  );
}

/** An admin's change; returns the banner and where it leads. */
async function admin(path: string, form: Record<string, string> = {}) {
  const response = await send(`${PAGE}${path}`, { form, cookie: true });
  const location = response.headers.get("location") ?? "";
  return { location, flash: new URL(location, ORIGIN).searchParams.get("flash") };
}

const adminPage = async (path: string): Promise<string> =>
  (await send(path, { cookie: true })).text();

/** Makes a link as the admin does and returns its token. */
async function makeLink(mailboxId: number): Promise<string> {
  const { location } = await admin(`/${mailboxId}/setup-link`);
  const shown = /https:\/\/bunmail\.example\.com\/mailbox-setup\?token=([\w-]+)/.exec(
    await adminPage(location),
  );
  if (!shown?.[1]) throw new Error(`no link on the page: ${location}`);
  return shown[1];
}

const open = (token: string) => send(`${SETUP}?token=${token}`);
const confirm = (token: string, device = "My iPhone", more: Sent = {}) =>
  send(SETUP, { form: { token, device }, ...more });

/** The live devices of the only mailbox, by name. */
const devices = () =>
  (fake.users[0]?.devices ?? []).filter((d) => d.revokedAt === null).map((d) => d.name);

const audited = async () =>
  (await db.select().from(auditEvents).orderBy(auditEvents.occurredAt)).map((e) => ({
    action: e.action,
    outcome: e.outcome,
    actor: [e.actorType, e.actorId, e.actorLabel],
    label: e.targetLabel,
    metadata: e.metadata,
  }));

const onlyLink = async () => {
  const [link] = await db.select().from(links);
  if (!link) throw new Error("no link");
  return link;
};

describe("making a link", () => {
  test("shown once to its maker, stored as a hash, on record", async () => {
    const { id } = fake.addUser("alice@example.com");
    const { location, flash } = await admin(`/${id}/setup-link`);
    expect(flash).toBe("mailbox_setup_link_created");
    expect(location).not.toContain("token");
    const page = await adminPage(location);
    const token = /mailbox-setup\?token=([\w-]+)/.exec(page)?.[1] ?? "";
    expect(token.length).toBeGreaterThan(30);
    expect(page).toContain("A link is waiting to be used");
    expect(await adminPage(location)).not.toContain("mailbox-setup?token=");

    const link = await onlyLink();
    expect(JSON.stringify(link)).not.toContain(token);
    expect(link).toMatchObject({ mailboxId: id, createdBy: adminId, usedAt: null });
    const hours = (link.expiresAt.getTime() - link.createdAt.getTime()) / 3_600_000;
    expect(hours).toBeCloseTo(48, 2);
    expect(await audited()).toEqual([
      {
        action: "mailbox.setup_link_created",
        outcome: "success",
        actor: ["user", adminId, "admin@example.com"],
        label: "alice@example.com",
        metadata: { expiresAt: link.expiresAt.toISOString(), replaced: false },
      },
    ]);
    /** Nothing was made on the mailbox server. */
    expect(fake.changes).toEqual([]);
  });

  test("a new link ends the one still waiting", async () => {
    const { id } = fake.addUser("alice@example.com");
    const first = await makeLink(id);
    const second = await makeLink(id);
    expect((await open(first)).status).toBe(404);
    expect((await open(second)).status).toBe(200);
    expect((await audited()).map(({ metadata }) => metadata)).toMatchObject([
      { replaced: false },
      { replaced: true },
    ]);
  });

  test("two admins at the same moment: one link works", async () => {
    const { id } = fake.addUser("alice@example.com");
    const tokens = await Promise.all([1, 2, 3, 4, 5].map(() => makeLink(id)));
    const statuses = await Promise.all(tokens.map(async (t) => (await open(t)).status));
    expect(statuses.toSorted((a, b) => a - b)).toEqual([200, 404, 404, 404, 404]);
  });

  test("not made when it could not work", async () => {
    const alice = fake.addUser("alice@example.com");
    const flash = async (id: number) => (await admin(`/${id}/setup-link`)).flash;
    set("smtpSubmission", submission("starttls", false));
    expect(await flash(alice.id)).toBe("mailbox_setup_link_no_sending");
    set("smtpSubmission", submission("none"));
    expect(await flash(alice.id)).toBe("mailbox_setup_link_no_sending");
    set("smtpSubmission", submission("implicit"));
    set("appBaseUrl", "");
    const local = await app.handle(
      new Request(`http://localhost${PAGE}/${alice.id}/setup-link`, {
        method: "POST",
        headers: { cookie: `bm_session=${session}`, origin: "http://localhost" },
      }),
    );
    expect(local.headers.get("location")).toContain("mailbox_setup_link_no_base_url");
    set("appBaseUrl", ORIGIN);
    expect(await flash(99_999)).toBe("mailbox_not_found");
    alice.status = "disabled";
    expect(await flash(alice.id)).toBe("mailbox_setup_link_disabled");
    fake.failure = { answer: () => Response.json({ code: "X" }, { status: 500 }) };
    expect(await flash(alice.id)).toBe("mailbox_server_unexpected");
    expect(await db.select().from(links)).toEqual([]);
    expect(await audited()).toEqual([]);
  });
});

describe("a link that ends", () => {
  const cases: [string, (id: number) => Promise<unknown>, string | null][] = [
    ["revoked", (id) => admin(`/${id}/setup-link/revoke`), "by_admin"],
    ["mailbox disabled", (id) => admin(`/${id}/disable`), "mailbox_disabled"],
    [
      "mailbox deleted",
      (id) => admin(`/${id}/delete`, { confirm: "alice@example.com" }),
      "mailbox_deleted",
    ],
    [
      "expired",
      () => db.update(links).set({ expiresAt: sql`now() - interval '1 second'` }),
      null,
    ],
    [
      "its maker is no longer an admin",
      () =>
        db
          .update(workspaceMembers)
          .set({ role: "member" })
          .where(eq(workspaceMembers.userId, adminId)),
      null,
    ],
    [
      "its maker's account is disabled",
      () => db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, adminId)),
      null,
    ],
    [
      "its maker's account is deleted",
      () => db.delete(users).where(eq(users.id, adminId)),
      null,
    ],
  ];
  test.each(cases)("%s: it no longer opens or confirms", async (_name, end, reason) => {
    const { id } = fake.addUser("alice@example.com");
    const token = await makeLink(id);
    await end(id);
    fake.seen = [];
    for (const response of [await open(token), await confirm(token)]) {
      expect(response.status).toBe(404);
      const page = await response.text();
      expect(page).toContain("This link does not work");
      expect(page).not.toContain("alice@example.com");
    }
    expect(fake.seen).toEqual([]);
    const revoked = (await audited()).filter(
      ({ action }) => action === "mailbox.setup_link_revoked",
    );
    expect(revoked.map(({ metadata }) => metadata)).toEqual(reason ? [{ reason }] : []);
  });

  test("disabling with an unclear answer ends it too", async () => {
    const { id } = fake.addUser("alice@example.com");
    const token = await makeLink(id);
    fake.failure = { method: "POST", answer: () => new Response("x", { status: 500 }) };
    expect((await admin(`/${id}/disable`)).flash).toBe("mailbox_server_unexpected");
    expect((await open(token)).status).toBe(404);
  });

  test("a refused deletion leaves it", async () => {
    const { id } = fake.addUser("alice@example.com");
    const token = await makeLink(id);
    await admin(`/${id}/delete`, { confirm: "wrong@example.com" });
    expect((await open(token)).status).toBe(200);
  });

  test("it can be revoked while the mailbox server is down, and only once", async () => {
    const { id } = fake.addUser("alice@example.com");
    const token = await makeLink(id);
    fake.failure = { answer: () => new Response("x", { status: 500 }) };
    expect(await adminPage(`${PAGE}/${id}`)).toContain("Revoke setup link");
    expect((await admin(`/${id}/setup-link/revoke`)).flash).toBe(
      "mailbox_setup_link_revoked",
    );
    expect((await open(token)).status).toBe(404);
    expect((await admin(`/${id}/setup-link/revoke`)).flash).toBe(
      "mailbox_setup_link_gone",
    );
    expect(await adminPage(`${PAGE}/${id}`)).not.toContain("Revoke setup link");
  });

  test("the mailbox's page says what became of it", async () => {
    const { id } = fake.addUser("alice@example.com");
    const page = () => adminPage(`${PAGE}/${id}`);
    expect(await page()).toContain("Make setup link");
    await confirm(await makeLink(id), "Kitchen <iPad>");
    expect(await page()).toContain("Kitchen &lt;iPad&gt;");
    expect(await page()).toContain("The last link was used");
    expect(await page()).not.toContain("<iPad>");
    await makeLink(id);
    expect(await page()).toContain("Replace setup link");
    await db
      .update(links)
      .set({ expiresAt: sql`now()` })
      .where(sql`used_at IS NULL`);
    expect(await page()).toContain("without being used");
    await makeLink(id);
    await admin(`/${id}/disable`);
    const disabled = await page();
    expect(disabled).toContain("The last link no longer works");
    expect(disabled).not.toContain("Make setup link");
  });

  test("old links are deleted 30 days after their time", async () => {
    const { id } = fake.addUser("alice@example.com");
    await makeLink(id);
    await db.update(links).set({ expiresAt: sql`now() - interval '29 days'` });
    expect(await purgeOldSetupLinks()).toBe(0);
    await db.update(links).set({ expiresAt: sql`now() - interval '31 days'` });
    expect(await purgeOldSetupLinks()).toBe(1);
  });
});

describe("the public page", () => {
  test("opening it, even often, uses and sends nothing", async () => {
    const { id } = fake.addUser("alice@example.com");
    const token = await makeLink(id);
    fake.seen = [];
    for (let i = 0; i < 3; i++) {
      const page = await (await open(token)).text();
      expect(page).toContain("alice@example.com");
      expect(page).toContain("Set up this device");
    }
    expect(fake.seen).toEqual([]);
    expect((await onlyLink()).usedAt).toBeNull();
  });

  test("every bad link gets the same answer", async () => {
    const { id } = fake.addUser("alice@example.com");
    const used = await makeLink(id);
    await confirm(used);
    const answers = await Promise.all(
      [used, "x".repeat(43), "short", "", "%00", "x".repeat(128)].map(async (token) => {
        const response = await open(token);
        return [response.status, await response.text()];
      }),
    );
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(answers[0]?.[0]).toBe(404);
    expect((await send(SETUP)).status).toBe(404);
  });

  test("without a mailbox server, or for another workspace, no link works", async () => {
    const { id } = fake.addUser("alice@example.com");
    const token = await makeLink(id);
    const settings = config.mailbox;
    for (const other of [null, { ...settings, workspaceId: "ws_other" }]) {
      set("mailbox", other);
      expect((await open(token)).status).toBe(404);
      expect((await confirm(token)).status).toBe(404);
    }
    set("mailbox", settings);
    expect((await open(token)).status).toBe(200);
  });

  test("never cached, no referrer beyond the origin, not indexed, not framed", async () => {
    const { id } = fake.addUser("alice@example.com");
    const token = await makeLink(id);
    for (const response of [
      await open("bad"),
      await open(token),
      await confirm(token, ""),
      await confirm(token, "a", { origin: "https://evil.example" }),
      await confirm(token),
    ]) {
      const headers = Object.fromEntries(response.headers);
      expect(headers).toMatchObject({
        "cache-control": "no-store",
        "referrer-policy": "strict-origin",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "x-robots-tag": "noindex, nofollow",
        "content-security-policy": PAGE_CSP,
      });
    }
  });

  test("a form from another site does nothing", async () => {
    const { id } = fake.addUser("alice@example.com");
    const token = await makeLink(id);
    fake.seen = [];
    for (const origin of ["https://evil.example", "null", null]) {
      expect((await confirm(token, "a", { origin })).status).toBe(403);
      const file = await send(`${SETUP}/file`, {
        form: { token, name: "", incoming: "a", outgoingUser: "b", outgoing: "c" },
        origin,
      });
      expect(file.status).toBe(403);
    }
    expect(fake.seen).toEqual([]);
  });

  test("limited per client, all routes together", async () => {
    const limited = new Elysia().use(mailboxSetupPlugin({ max: 2, windowMs: 60_000 }));
    const get = () => limited.handle(new Request(`${ORIGIN}${SETUP}?token=x`));
    const post = () =>
      limited.handle(
        new Request(`${ORIGIN}${SETUP}`, {
          method: "POST",
          headers: { origin: ORIGIN },
          body: new URLSearchParams({ token: "x", device: "a" }),
        }),
      );
    expect((await get()).status).toBe(404);
    expect((await post()).status).toBe(404);
    for (const response of [await get(), await post()]) {
      expect(response.status).toBe(429);
      expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(await response.text()).toContain("Too many requests");
    }
  });
});

describe("confirming", () => {
  test("makes one device, shows its passwords once, and is on record", async () => {
    const alice = fake.addUser("alice@example.com");
    const token = await makeLink(alice.id);
    const response = await confirm(token, "  My iPhone ");
    expect(response.status).toBe(200);
    const page = await response.text();
    const made = alice.devices[0];
    expect(devices()).toEqual(["My iPhone"]);
    const passwords = FakeMailboxServer.passwords(made?.id ?? 0);
    for (const shown of [
      passwords.imap,
      passwords.smtp,
      "apikey",
      "alice@example.com",
      "imap.example.com",
      "993, SSL/TLS",
      "mail.example.com",
      "587, STARTTLS",
      "Not Signed",
    ]) {
      expect(page).toContain(shown);
    }
    /** Again: nothing. */
    const again = await confirm(token, "Second");
    expect(again.status).toBe(404);
    expect(await again.text()).not.toContain(passwords.imap);
    expect(devices()).toEqual(["My iPhone"]);

    const link = await onlyLink();
    expect(link).toMatchObject({ deviceName: "My iPhone", claimId: null });
    expect(JSON.stringify(link)).not.toContain(passwords.imap);
    expect((await audited()).at(-1)).toEqual({
      action: "mailbox.device_added",
      outcome: "success",
      actor: ["system", null, "setup link"],
      label: "alice@example.com (My iPhone)",
      metadata: null,
    });
  });

  test("ten confirmations at once make one device", async () => {
    const { id } = fake.addUser("alice@example.com");
    const token = await makeLink(id);
    fake.afterwards = async (_request, answer) => {
      await Bun.sleep(20);
      return answer;
    };
    const statuses = await Promise.all(
      Array.from({ length: 10 }, async (_, i) => (await confirm(token, `d${i}`)).status),
    );
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect(statuses.every((status) => [200, 404, 409].includes(status))).toBe(true);
    expect(fake.users[0]?.devices).toHaveLength(1);
  });

  test("a name that does not work leaves the link and keeps what was typed", async () => {
    const alice = fake.addUser("alice@example.com", [{ name: "phone" }]);
    const token = await makeLink(alice.id);
    const cases: [string, number, string][] = [
      ["", 422, "Use a name of 1 to 64"],
      ["   ", 422, "Use a name of 1 to 64"],
      ["a\u0000b", 422, "Use a name of 1 to 64"],
      ["a\u202Eb", 422, "Use a name of 1 to 64"],
      ["x".repeat(65), 422, "Use a name of 1 to 64"],
      ["phone", 409, "already has a device with that name"],
    ];
    for (const [name, status, words] of cases) {
      const response = await confirm(token, name);
      expect(response.status).toBe(status);
      expect(await response.text()).toContain(words);
    }
    const escaped = await (await confirm(token, '"><script>x</script>\u0007')).text();
    expect(escaped).toContain("&#34;>");
    expect(escaped).not.toContain('"><script>x');
    expect(devices()).toEqual(["phone"]);
    expect((await confirm(token, "phone 2")).status).toBe(200);
    expect(devices()).toEqual(["phone", "phone 2"]);
  });

  test("a disabled mailbox, or sending that is off, makes nothing", async () => {
    const alice = fake.addUser("alice@example.com");
    const token = await makeLink(alice.id);
    /** Disabled on the mailbox server itself, so BunMail did not end the link. */
    alice.status = "disabled";
    expect((await confirm(token)).status).toBe(409);
    alice.status = "active";
    set("smtpSubmission", submission("none"));
    expect((await confirm(token)).status).toBe(503);
    expect(fake.changes).toEqual([]);
    set("smtpSubmission", submission("implicit"));
    expect(await (await confirm(token)).text()).toContain("465, SSL/TLS");
  });

  test("a mailbox that is gone, or now has another address, is not opened", async () => {
    const alice = fake.addUser("alice@example.com");
    const token = await makeLink(alice.id);
    alice.address = "bob@example.com";
    expect((await confirm(token)).status).toBe(404);
    fake.users = [];
    expect((await confirm(token)).status).toBe(404);
    expect(fake.changes).toEqual([]);
  });
});

describe("when something goes wrong", () => {
  const isCreate = ({ method, path }: { method: string; path: string }) =>
    method === "POST" && path.endsWith("/devices");

  test("a lost answer: the link still works, and the unseen device goes", async () => {
    const alice = fake.addUser("alice@example.com", [{ name: "phone" }]);
    const token = await makeLink(alice.id);
    fake.afterwards = (request, answer) =>
      isCreate(request) ? new Response("proxy error", { status: 502 }) : answer;
    const lost = await confirm(token);
    expect(lost.status).toBe(503);
    expect(await lost.text()).toContain("try again with the same link");
    expect(devices()).toEqual(["phone", "My iPhone"]);
    expect((await audited()).at(-1)).toMatchObject({
      action: "mailbox.device_added",
      outcome: "failure",
      metadata: { reason: "unexpected_answer" },
    });

    /** The same name again works, because the first one is removed before. */
    fake.afterwards = null;
    expect((await confirm(token)).status).toBe(200);
    expect(devices()).toEqual(["phone", "My iPhone"]);
    expect(alice.devices).toHaveLength(3);
    expect(alice.devices[1]?.revokedAt).not.toBeNull();
  });

  test("the retry waits until the unseen device is really gone", async () => {
    const alice = fake.addUser("alice@example.com");
    const token = await makeLink(alice.id);
    fake.afterwards = (request, answer) =>
      isCreate(request) ? new Response("x", { status: 502 }) : answer;
    await confirm(token, "one");
    fake.afterwards = null;
    fake.failure = { method: "DELETE", answer: () => new Response("x", { status: 500 }) };
    expect((await confirm(token, "two")).status).toBe(503);
    expect(devices()).toEqual(["one"]);
    fake.failure = null;
    expect((await confirm(token, "two")).status).toBe(200);
    expect(devices()).toEqual(["two"]);
  });

  test("a device that is not the unseen one is never removed", async () => {
    const alice = fake.addUser("alice@example.com", [{ name: "My iPhone" }]);
    const token = await makeLink(alice.id);
    const phone = alice.devices[0];
    /** The create never reached the server, so the note names a device that is older. */
    fake.failure = { method: "POST", answer: () => new Response("x", { status: 500 }) };
    if (phone) phone.name = "other";
    expect((await confirm(token)).status).toBe(503);
    if (phone) phone.name = "My iPhone";
    fake.failure = null;
    expect((await confirm(token, "second")).status).toBe(200);
    expect(devices()).toEqual(["My iPhone", "second"]);
  });

  test("nor one with another name, or one that was used", async () => {
    const alice = fake.addUser("alice@example.com");
    const token = await makeLink(alice.id);
    fake.afterwards = (request, answer) =>
      isCreate(request) ? new Response("x", { status: 502 }) : answer;
    await confirm(token, "one");
    const [one] = alice.devices;
    if (!one) throw new Error("no device");
    /** Added on the mailbox server itself in the meantime. */
    alice.devices.push({ ...one, id: one.id + 1_000, name: "by hand" });
    one.lastUsedAt = "2026-12-28T10:00:00Z";
    fake.afterwards = null;
    expect((await confirm(token, "two")).status).toBe(200);
    expect(devices()).toEqual(["one", "by hand", "two"]);
  });

  test("the visitor leaves: the device goes, the link stays", async () => {
    const alice = fake.addUser("alice@example.com");
    const token = await makeLink(alice.id);
    const leaving = new AbortController();
    fake.afterwards = (request, answer) => {
      if (isCreate(request)) leaving.abort();
      return answer;
    };
    await confirm(token, "gone", { signal: leaving.signal }).catch(() => null);
    expect(alice.devices).toHaveLength(1);
    expect(devices()).toEqual([]);
    expect((await open(token)).status).toBe(200);
    expect((await confirm(token, "here")).status).toBe(200);
    expect(devices()).toEqual(["here"]);
  });

  test("the link is revoked meanwhile: the device goes and nothing is shown", async () => {
    const alice = fake.addUser("alice@example.com");
    const token = await makeLink(alice.id);
    fake.afterwards = async (request, answer) => {
      if (isCreate(request)) await admin(`/${alice.id}/setup-link/revoke`);
      return answer;
    };
    const response = await confirm(token);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("imap-pass");
    expect(alice.devices).toHaveLength(1);
    expect(devices()).toEqual([]);
  });

  test("a server that is down makes nothing and keeps the link", async () => {
    const { id } = fake.addUser("alice@example.com");
    const token = await makeLink(id);
    fake.failure = { answer: () => new Response("x", { status: 500 }) };
    expect((await confirm(token)).status).toBe(503);
    fake.failure = null;
    expect((await onlyLink()).attemptName).toBeNull();
    expect((await confirm(token)).status).toBe(200);
  });

  test("a confirmation that died holds the link for three minutes", async () => {
    const { id } = fake.addUser("alice@example.com");
    const token = await makeLink(id);
    const held = (ago: string) =>
      db.update(links).set({ claimId: "dead", claimedAt: sql`now() - ${ago}::interval` });
    await held("170 seconds");
    expect((await confirm(token)).status).toBe(409);
    await held("190 seconds");
    expect((await confirm(token)).status).toBe(200);
  });
});

test("over real HTTP: a closed browser is noticed, and the request may take long", async () => {
  const listening = new Elysia()
    .use(mailboxSetupPlugin())
    .listen({ port: 0, hostname: "127.0.0.1" });
  const { server } = listening;
  if (!server) throw new Error("not listening");
  const timeout = spyOn(server, "timeout");
  try {
    const alice = fake.addUser("alice@example.com");
    const token = await makeLink(alice.id);
    const url = `http://127.0.0.1:${server.port}${SETUP}`;
    const leaving = new AbortController();
    const answered = Promise.withResolvers<void>();
    fake.afterwards = async (request, answer) => {
      if (request.method === "POST") {
        leaving.abort();
        await Bun.sleep(200);
      }
      if (request.method === "DELETE") answered.resolve();
      return answer;
    };
    const post = (device: string, signal?: AbortSignal) =>
      fetch(url, {
        method: "POST",
        headers: { origin: ORIGIN },
        body: new URLSearchParams({ token, device }),
        ...(signal && { signal }),
      });
    const left = await post("gone", leaving.signal).then(
      () => false,
      () => true,
    );
    expect(left).toBe(true);
    await answered.promise;
    expect(devices()).toEqual([]);
    expect(timeout.mock.calls.map(([, seconds]) => seconds)).toEqual([180]);

    /** The link is free again as soon as the device is gone. */
    fake.afterwards = null;
    let status = 409;
    for (let i = 0; i < 50 && status === 409; i++) {
      ({ status } = await post("here"));
      if (status === 409) await Bun.sleep(20);
    }
    expect(status).toBe(200);
    expect(devices()).toEqual(["here"]);
  } finally {
    timeout.mockRestore();
    await listening.stop(true);
  }
});

describe("the setup file", () => {
  const FORM = {
    name: " Alice & <Bob> ",
    incoming: "imap<&>pass",
    outgoingUser: "apikey",
    outgoing: "bm_live_x",
  };

  test("for a link just used: BunMail's address and servers, the page's passwords", async () => {
    const { id } = fake.addUser("alice@example.com");
    const token = await makeLink(id);
    const get = () => send(`${SETUP}/file`, { form: { token, ...FORM } });
    /** Not before the link was used. */
    expect((await get()).status).toBe(404);
    await confirm(token);
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-apple-aspen-config");
    expect(response.headers.get("content-disposition")).toContain(".mobileconfig");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const file = await response.text();
    for (const part of [
      "<key>EmailAddress</key><string>alice@example.com</string>",
      "<key>EmailAccountName</key><string>Alice &amp; &lt;Bob&gt;</string>",
      "<key>IncomingPassword</key><string>imap&lt;&amp;&gt;pass</string>",
      "<key>IncomingMailServerHostName</key><string>imap.example.com</string>",
      "<key>OutgoingMailServerPortNumber</key><integer>587</integer>",
    ]) {
      expect(file).toContain(part);
    }
    /** Only while the server belongs to that workspace. */
    const settings = config.mailbox;
    set("mailbox", { ...settings, workspaceId: "ws_other" });
    expect((await get()).status).toBe(404);
    set("mailbox", settings);
    /** Not kept anywhere, and gone after an hour. */
    expect(JSON.stringify(await onlyLink())).not.toContain("bm_live_x");
    await db.update(links).set({ usedAt: sql`now() - interval '61 minutes'` });
    expect((await get()).status).toBe(404);
  });
});

test("no log line and no audit row holds the link, a password or a full address", async () => {
  const wasRedacting = config.logRedactPii;
  Reflect.set(config, "logRedactPii", true);
  const spies = (["debug", "info", "warn", "error"] as const).map((level) =>
    spyOn(logger, level),
  );
  try {
    const { id } = fake.addUser("alice@example.com");
    const token = await makeLink(id);
    await open(token);
    fake.failure = { method: "POST", answer: () => new Response("x", { status: 500 }) };
    await confirm(token, "secret-gadget");
    fake.failure = null;
    const page = await (await confirm(token, "secret-gadget")).text();
    const deviceId = fake.users[0]?.devices[0]?.id ?? 0;
    const { imap, smtp } = FakeMailboxServer.passwords(deviceId);
    expect(page).toContain(imap);
    const form = {
      token,
      name: "Alice",
      incoming: imap,
      outgoingUser: "u",
      outgoing: smtp,
    };
    await send(`${SETUP}/file`, { form });
    await open(token);
    const lines = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
    for (const line of [
      "Mailbox setup link created",
      "Mailbox setup not finished",
      "Mailbox setup file made",
      "Mailbox setup link not valid",
    ]) {
      expect(lines).toContain(line);
    }
    const audit = JSON.stringify(await audited());
    for (const hidden of [token, imap, smtp]) {
      expect(lines).not.toContain(hidden);
      expect(audit).not.toContain(hidden);
    }
    expect(lines).not.toContain("alice@");
    expect(lines).not.toContain("secret-gadget");
  } finally {
    for (const spy of spies) spy.mockRestore();
    Reflect.set(config, "logRedactPii", wasRedacting);
  }
});
