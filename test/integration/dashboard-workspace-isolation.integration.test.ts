/**
 * The dashboard shows and changes one workspace only (#527), through the
 * real `pagesPlugin` over HTTP against real Postgres.
 *
 * Workspace B holds one of everything, each carrying `MARKER`. The caller
 * is the DEFAULT workspace's owner, the highest role there is:
 *
 * - every route with an id answers for B's resource exactly as for an id
 *   that does not exist (status, redirect and page), so it cannot even be
 *   told that the resource is there. The routes are read from the plugin:
 *   a new one that is neither covered nor listed as instance-wide fails;
 * - no list, page or CSV export shows anything of B's;
 * - bulk actions and an emptied trash leave B alone;
 * - B's own admin sees all of it, so the ids and pages above are right.
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Elysia } from "elysia";
import { eq } from "drizzle-orm";
import { mailboxSetupLinks } from "../../src/modules/mailboxes/models/mailbox-setup-link.schema.ts";
import { insertSetupLink } from "../../src/modules/mailboxes/services/mailbox-setup-link.service.ts";
import { FakeMailboxServer, MAILBOX_SECRET } from "../fixtures/mailbox-server.ts";
import { config } from "../../src/config.ts";
import { pagesPlugin } from "../../src/pages/pages.plugin.tsx";
import { exportBudgetMap, resetExportSlots } from "../../src/pages/lib/export-limiter.ts";
import { readSessionCookie } from "../../src/pages/session.ts";
import { inboundEmails } from "../../src/modules/inbound/models/inbound-email.schema.ts";
import { dmarcReports } from "../../src/modules/dmarc-reports/models/dmarc-report.schema.ts";
import { emailTombstones } from "../../src/modules/emails/models/email-tombstone.schema.ts";
import { webhookDeliveries } from "../../src/modules/webhooks/models/webhook-delivery.schema.ts";
import { userTokens } from "../../src/modules/users/models/user-token.schema.ts";
import { mintToken } from "../../src/modules/users/services/token.service.ts";
import { workspaceMembers } from "../../src/modules/workspaces/models/workspace.schema.ts";
import { recordAuditEvent } from "../../src/modules/audit/services/audit.service.ts";
import { getDashboardStats } from "../../src/modules/emails/services/stats.service.ts";
import { replyHeadersForInbound } from "../../src/modules/inbound/services/reply-threading.service.ts";
import {
  truncateAll,
  seed,
  db,
  apiKeys,
  domains,
  emails,
  templates,
  suppressions,
  webhooks,
  enqueueDelivery,
} from "./_helpers.ts";

const app = new Elysia().use(pagesPlugin);
const WS_B = "ws_test_b";
/** The mailbox server belongs to workspace B (#574). */
const mailboxServer = new FakeMailboxServer();
const originalMailbox = config.mailbox;

/** In a visible field of every row of workspace B. */
const MARKER = "victim-b";

/** A message with one attachment, so `attachments/0` exists for its owner. */
const RAW = [
  "From: alice@example.org",
  `Subject: ${MARKER}`,
  "Message-ID: <victim-b@example.org>",
  'Content-Type: multipart/mixed; boundary="b"',
  "",
  "--b",
  "Content-Type: text/plain",
  "",
  "hello",
  "--b",
  'Content-Type: text/plain; name="a.txt"',
  'Content-Disposition: attachment; filename="a.txt"',
  "",
  "attached",
  "--b--",
  "",
].join("\r\n");

type Kind =
  | "emails"
  | "inbound"
  | "templates"
  | "domains"
  | "api-keys"
  | "webhooks"
  | "deliveries"
  | "dmarc-reports"
  | "suppressions"
  | "members"
  | "invitations"
  | "mailboxes";

/** Workspace B's rows, by the path segment that names them. */
const live: Record<Kind, string> = {
  emails: "",
  inbound: "inb_victim_live",
  templates: "",
  domains: "",
  "api-keys": "",
  webhooks: "",
  deliveries: "",
  "dmarc-reports": "dmr_victim",
  suppressions: "",
  members: "",
  invitations: "utk_victim",
  mailboxes: "",
};
/** The trashed copies: restore, permanent delete and the detail pages reach them. */
const trashed: Partial<Record<Kind, string>> = { inbound: "inb_victim_trash" };

/** An id of the right shape that matches no row. */
const MISSING = "x_does_not_exist";

/**
 * Accounts, sessions and a workspace left without an owner: the instance
 * owner's (#533), or the caller's own.
 */
const INSTANCE_WIDE = /^\/dashboard\/(account|users|workspaces|login)\//;

/** A valid form body for the write routes that need one. */
const BODIES: Record<string, Record<string, string>> = {
  "/dashboard/api-keys/:id/admin": { isAdmin: "false" },
  "/dashboard/api-keys/:id/senders": { allowedSenders: "" },
  "/dashboard/domains/:id/notify-email": { notifyEmail: "" },
  "/dashboard/domains/:id/unsubscribe": { unsubscribeEmail: "" },
  "/dashboard/domains/:id/tracking": { trackOpens: "true" },
  "/dashboard/domains/:id/mta-sts": { mode: "none" },
  "/dashboard/templates/:id/edit": { name: "taken over" },
  "/dashboard/members/:id/role": { role: "admin" },
  "/dashboard/members/:id/owner": { password: "not checked for an unknown id" },
  "/dashboard/mailboxes/:id/delete": { confirm: `${MARKER}@example.net` },
};

/** A device of workspace B's mailbox. */
let deviceId = "";

const tokens = { ownerA: "", adminB: "" };
type Caller = keyof typeof tokens;

function isKind(name: string): name is Kind {
  return name in live;
}

/** The resource kind a path names, from the segment before its id. */
function kindOf(path: string): Kind | undefined {
  const kind = /^\/dashboard\/(?:webhooks\/(deliveries)|([a-z-]+))\/:/.exec(path);
  const name = kind?.[1] ?? kind?.[2];
  return name !== undefined && isKind(name) ? name : undefined;
}

/** Exports are capped per user; that limit is tested elsewhere. */
function clearExportLimits(): void {
  exportBudgetMap.clear();
  resetExportSlots();
}

async function call(
  caller: Caller,
  method: string,
  path: string,
  body: Record<string, string> = {},
): Promise<Response> {
  const headers: Record<string, string> = { cookie: `bm_session=${tokens[caller]}` };
  if (method === "POST") {
    headers["origin"] = "http://localhost";
    headers["content-type"] = "application/x-www-form-urlencoded";
  }
  const response = await app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers,
      body: method === "POST" ? new URLSearchParams(body).toString() : undefined,
    }),
  );
  const rotated = readSessionCookie(response.headers.get("set-cookie"));
  if (rotated) tokens[caller] = rotated;
  return response;
}

/** A route with its ids filled in. */
function concretePath(path: string, id: string): string {
  return path
    .replace(":position", "0")
    .replace(":deviceId", deviceId)
    .replace(/:[A-Za-z]+/, id);
}

/** What a caller can observe, with the id it asked for blanked out. */
async function observed(path: string, method: string, id: string) {
  const concrete = concretePath(path, id);
  const response = await call("ownerA", method, concrete, BODIES[path]);
  const blank = (text: string): string => text.replaceAll(id, "<id>");
  return {
    status: response.status,
    location: blank(response.headers.get("location") ?? ""),
    body: blank(await response.text()),
  };
}

/** Every row workspace B owns, to compare before and after. */
async function snapshot(): Promise<unknown> {
  const owned = [
    apiKeys,
    domains,
    emails,
    templates,
    suppressions,
    webhooks,
    inboundEmails,
    dmarcReports,
    emailTombstones,
  ];
  const rows = await Promise.all(
    owned.map((table) =>
      db.select().from(table).where(eq(table.workspaceId, WS_B)).orderBy(table.id),
    ),
  );
  const members = await db
    .select()
    .from(workspaceMembers)
    .where(eq(workspaceMembers.workspaceId, WS_B))
    .orderBy(workspaceMembers.userId);
  const invitations = await db.select().from(userTokens);
  return {
    rows,
    members,
    invitations,
    deliveries: await db.select().from(webhookDeliveries),
    mailboxes: structuredClone(mailboxServer.users),
    setupLinks: await db.select().from(mailboxSetupLinks),
  };
}

beforeAll(async () => {
  await truncateAll();
  await seed.workspace({ id: WS_B, slug: "test-b" });
  const owner = await seed.owner({ email: "owner@example.com" });
  const admin = await seed.user({
    email: "admin-b@example.com",
    role: "admin",
    workspaceId: WS_B,
  });
  tokens.ownerA = (await seed.session({ userId: owner.id })).token;
  tokens.adminB = (await seed.session({ userId: admin.id })).token;

  live.members = (
    await seed.user({ email: `${MARKER}@example.com`, workspaceId: WS_B })
  ).id;

  await db.insert(userTokens).values({
    id: live.invitations,
    email: `${MARKER}@example.org`,
    purpose: "invite",
    role: "member",
    invitedBy: admin.id,
    workspaceId: WS_B,
    tokenHash: mintToken().hash,
    expiresAt: new Date(Date.now() + 86_400_000),
  });

  const key = await seed.apiKey({ name: MARKER, isAdmin: true, workspaceId: WS_B });
  live["api-keys"] = key.id;
  live.domains = (
    await seed.domain({ name: `${MARKER}.example.net`, workspaceId: WS_B })
  ).id;
  live.emails = (await seed.email({ apiKeyId: key.id, status: "sent" })).id;
  trashed.emails = (await seed.email({ apiKeyId: key.id, status: "sent" })).id;
  live.templates = (await seed.template({ apiKeyId: key.id })).id;
  live.webhooks = (
    await seed.webhook({
      apiKeyId: key.id,
      /** In the host: the export cuts a URL down to its origin. */
      url: `https://${MARKER}.example.net/hook`,
      events: ["email.sent"],
    })
  ).id;
  live.suppressions = (
    await seed.suppression({ apiKeyId: key.id, email: `${MARKER}@example.org` })
  ).id;
  live.deliveries = (
    await enqueueDelivery({
      webhookId: live.webhooks,
      envelope: { event: "email.sent", timestamp: "2026-01-01T00:00:00.000Z", data: {} },
    })
  ).id;

  /** The seeders already file these under the key's workspace; mark them. */
  await db.update(emails).set({ subject: MARKER });
  await db
    .update(emails)
    .set({ deletedAt: new Date() })
    .where(eq(emails.id, trashed.emails));
  await db.update(templates).set({ name: MARKER });

  await recordAuditEvent({
    workspaceId: WS_B,
    action: "api_key.revoked",
    actor: { type: "api_key", id: key.id },
  });

  const received = {
    workspaceId: WS_B,
    fromAddress: "alice@example.org",
    toAddress: `${MARKER}@example.net`,
    subject: MARKER,
    messageId: "<victim-b@example.org>",
    rawMessageBytes: Buffer.from(RAW),
  };
  await db.insert(inboundEmails).values([
    { ...received, id: live.inbound },
    { ...received, id: trashed.inbound!, deletedAt: new Date() },
  ]);
  await db.insert(dmarcReports).values({
    id: live["dmarc-reports"],
    workspaceId: WS_B,
    orgName: MARKER,
    orgEmail: "dmarc@example.org",
    reportId: "victim-1",
    domain: `${MARKER}.example.net`,
    dateBegin: new Date("2026-01-01T00:00:00Z"),
    dateEnd: new Date("2026-01-02T00:00:00Z"),
    policyP: "none",
    rawXml: "<feedback/>",
  });
  Reflect.set(config, "mailbox", {
    url: mailboxServer.url,
    secret: MAILBOX_SECRET,
    workspaceId: WS_B,
    imapHost: null,
  });
  const mailbox = mailboxServer.addUser(`${MARKER}@example.net`, [{ name: MARKER }]);
  live.mailboxes = String(mailbox.id);
  deviceId = String(mailbox.devices[0]?.id);
  await insertSetupLink({
    workspaceId: WS_B,
    mailboxId: mailbox.id,
    address: mailbox.address,
    createdBy: admin.id,
  });
  await db.insert(emailTombstones).values({
    id: "msg_victim_tombstone",
    workspaceId: WS_B,
    apiKeyId: key.id,
    fromAddress: "hello@example.net",
    toAddress: "user@example.org",
    subject: MARKER,
    status: "sent",
  });
});

afterAll(async () => {
  Reflect.set(config, "mailbox", originalMailbox);
  await mailboxServer.stop();
});

const routes = pagesPlugin.routes
  .map((r) => ({ method: r.method, path: r.path }))
  .filter((r) => r.path.startsWith("/dashboard"));
const withId = routes.filter((r) => r.path.includes("/:") && !INSTANCE_WIDE.test(r.path));
/** Pages and exports that take no id: lists, forms, stats. */
const lists = routes.filter(
  (r) =>
    r.method === "GET" &&
    !r.path.includes("/:") &&
    !/^\/dashboard\/(login|setup|invite|reset|account|assets|users|workspaces)/.test(
      r.path,
    ),
);

describe("another workspace's resources (#527)", () => {
  let before: unknown;
  beforeAll(async () => {
    before = await snapshot();
  });

  test("every route with an id is covered, or listed as instance-wide", () => {
    expect(withId.filter((r) => kindOf(r.path) === undefined)).toEqual([]);
    expect(withId.length).toBeGreaterThan(35);
  });

  for (const { method, path } of withId) {
    test(`${method} ${path}: same answer as for an id that does not exist`, async () => {
      const kind = kindOf(path)!;
      const missing = await observed(path, method, MISSING);
      /** A 422 or a login redirect would make the comparison say nothing. */
      expect(missing.status).not.toBe(422);
      expect(missing.location).not.toContain("/login");

      for (const id of [live[kind], trashed[kind]]) {
        if (id === undefined) continue;
        expect(await observed(path, method, id)).toEqual(missing);
      }
    });
  }

  test("no list, page or export shows any of them", async () => {
    for (const { path } of lists) {
      clearExportLimits();
      const response = await call("ownerA", "GET", path);
      const body = await response.text();
      /** The one page a workspace without the mailbox server does not have (#574). */
      const status = path === "/dashboard/mailboxes" ? 404 : 200;
      expect({ path, status: response.status }).toEqual({ path, status });
      expect({ path, shown: body.includes(MARKER) }).toEqual({ path, shown: false });
      for (const id of Object.values(live)) expect(body).not.toContain(id);
    }
  });

  test("the home page counts only its own workspace", async () => {
    const own = await getDashboardStats("ws_default");
    expect(Object.values(own).filter((n) => typeof n === "number" && n > 0)).toEqual([]);
    expect(await getDashboardStats(WS_B)).toMatchObject({
      totalEmails: 1,
      emailsInTrash: 1,
      inboundTotal: 1,
      inboundInTrash: 1,
      totalApiKeys: 1,
      totalDomains: 1,
      totalTemplates: 1,
      totalWebhooks: 1,
    });
  });

  test("bulk actions and an emptied trash leave them alone", async () => {
    for (const area of ["emails", "inbound"] as const) {
      const ids = `${live[area]},${trashed[area]}`;
      for (const action of [
        "bulk-trash",
        "trash/bulk-restore",
        "trash/bulk-permanent",
        "trash/empty",
      ]) {
        const response = await call("ownerA", "POST", `/dashboard/${area}/${action}`, {
          ids,
        });
        expect(response.status).toBe(302);
      }
    }
  });

  test("the Send form refuses its key and does not thread onto its mail", async () => {
    const response = await call("ownerA", "POST", "/dashboard/send", {
      apiKeyId: live["api-keys"],
      inboundId: live.inbound,
      from: "me@example.com",
      to: "you@example.org",
      subject: "s",
      text: "t",
    });
    expect(response.headers.get("location")).toContain("send_key_unavailable");
    expect(await replyHeadersForInbound(live.inbound, "ws_default")).toBeUndefined();
    expect(await replyHeadersForInbound(live.inbound, WS_B)).toMatchObject({
      "In-Reply-To": "<victim-b@example.org>",
    });
  });

  test("the mailbox server was never asked", () => {
    expect(mailboxServer.seen).toEqual([]);
  });

  test("every row of workspace B is unchanged", async () => {
    expect(await snapshot()).toEqual(before);
  });
});

describe("workspace B's own admin (#527)", () => {
  test("opens every one of them (the ids are right)", async () => {
    for (const { method, path } of withId.filter((r) => r.method === "GET")) {
      /** The seeded email has no attachment. */
      if (path === "/dashboard/emails/:id/attachments/:position") continue;
      const id = live[kindOf(path)!];
      const response = await call("adminB", method, concretePath(path, id));
      expect({ path, status: response.status }).toEqual({ path, status: 200 });
    }
  });

  test("finds them in every list and export (the pages are right)", async () => {
    const silent = new Set(["/dashboard", "/dashboard/", "/dashboard/send"]);
    for (const { path } of lists.filter((r) => !silent.has(r.path))) {
      clearExportLimits();
      const body = await (await call("adminB", "GET", path)).text();
      expect({ path, shown: body.includes(MARKER) }).toEqual({ path, shown: true });
    }
  });

  test("creates keys and domains in its own workspace", async () => {
    await call("adminB", "POST", "/dashboard/api-keys", { name: "new-b" });
    await call("adminB", "POST", "/dashboard/domains", { name: "new-b.example.net" });
    const [key] = await db.select().from(apiKeys).where(eq(apiKeys.name, "new-b"));
    const [domain] = await db
      .select()
      .from(domains)
      .where(eq(domains.name, "new-b.example.net"));
    expect([key?.workspaceId, domain?.workspaceId]).toEqual([WS_B, WS_B]);
  });
});
