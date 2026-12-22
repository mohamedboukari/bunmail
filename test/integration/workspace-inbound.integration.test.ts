/**
 * Received mail, admin-only events and derived rows by workspace (#521),
 * on the real SMTP receiver and a real Postgres with two workspaces: a
 * message is stored once per workspace it was received for, with only that
 * workspace's recipients; its event reaches only that workspace's admin
 * webhooks; DMARC reports follow the reported domain; every row a key
 * causes carries the key's workspace.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { createTransport } from "nodemailer";
import * as smtpReceiver from "../../src/modules/inbound/services/smtp-receiver.service.ts";
import { inboundEmails } from "../../src/modules/inbound/models/inbound-email.schema.ts";
import { dmarcReports } from "../../src/modules/dmarc-reports/models/dmarc-report.schema.ts";
import { InboundCursorNotFoundError } from "../../src/modules/inbound/errors.ts";
import { listInboundAfter } from "../../src/modules/inbound/services/inbound.service.ts";
import { persistDmarcReportFromInbound } from "../../src/modules/dmarc-reports/services/dmarc-handler.service.ts";
import { webhookDeliveries } from "../../src/modules/webhooks/models/webhook-delivery.schema.ts";
import { createWebhook } from "../../src/modules/webhooks/services/webhook.service.ts";
import { createTemplate } from "../../src/modules/templates/services/template.service.ts";
import {
  addFromBounce,
  addFromComplaint,
  addFromUnsubscribe,
  createSuppression,
} from "../../src/modules/suppressions/services/suppression.service.ts";
import { createEmail } from "../../src/modules/emails/services/email-create.service.ts";
import { deleteEmailsWithTombstones } from "../../src/modules/emails/services/tombstone.service.ts";
import { emailTombstones } from "../../src/modules/emails/models/email-tombstone.schema.ts";
import { applyDomainCheck } from "../../src/modules/domains/services/domain-check.service.ts";
import { config } from "../../src/config.ts";
import {
  truncateAll,
  seed,
  db,
  domains,
  emails,
  suppressions,
  templates,
  webhooks,
} from "./_helpers.ts";
import { boundTestPort } from "../listen-port.ts";

const WS_A = "ws_default";
const WS_B = "ws_test_b";
const DOMAIN_A = "a.example.com";
const DOMAIN_B = "b.example.net";

/** The inbound receiver's port: it binds 0 and the OS picks a free one (#443). */
let inboundPort = 0;

const savedSmtp = { ...config.smtp, spamProtection: { ...config.smtp.spamProtection } };
const savedNotify = { ...config.inboundNotify };

beforeAll(async () => {
  Object.assign(config.smtp, { port: 0 });
  Object.assign(config.smtp.spamProtection, {
    dnsblEnabled: false,
    rateLimitEnabled: false,
    recipientValidationEnabled: false,
  });
  Object.assign(config.inboundNotify, { enabled: false });
  smtpReceiver.start();
  inboundPort = await boundTestPort(smtpReceiver.listeningPort(), "Inbound SMTP");
});

afterAll(() => {
  smtpReceiver.stop();
  Object.assign(config.smtp, { port: savedSmtp.port, enabled: savedSmtp.enabled });
  Object.assign(config.smtp.spamProtection, savedSmtp.spamProtection);
  Object.assign(config.inboundNotify, savedNotify);
});

let keyA = "";
let keyB = "";

beforeEach(async () => {
  await truncateAll();
  await seed.workspace({ id: WS_B, slug: "test-b" });
  await seed.domain({ name: DOMAIN_A });
  await seed.domain({ name: DOMAIN_B, workspaceId: WS_B });
  keyA = (await seed.apiKey({ isAdmin: true })).id;
  keyB = (await seed.apiKey({ isAdmin: true, workspaceId: WS_B })).id;
});

/** Sends one message over SMTP to `to` (the envelope recipients). */
async function deliver(to: string[], extraHeaders: string[] = []): Promise<void> {
  const transport = createTransport({
    host: "127.0.0.1",
    port: inboundPort,
    secure: false,
    ignoreTLS: true,
  });
  try {
    await transport.sendMail({
      envelope: { from: "alice@sender.example.org", to },
      raw: [
        "From: alice@sender.example.org",
        `To: ${to[0]}`,
        "Subject: hello",
        ...extraHeaders,
        "",
        "hi",
        "",
      ].join("\r\n"),
    });
  } finally {
    transport.close();
  }
}

/** Stored inbound rows, by workspace. */
async function stored(): Promise<Map<string, string[]>> {
  const rows = await db.select().from(inboundEmails);
  expect(new Set(rows.map((r) => r.workspaceId)).size).toBe(rows.length);
  return new Map(rows.map((r) => [r.workspaceId, r.envelopeRecipients]));
}

describe("received mail by workspace (#521)", () => {
  test("mail for one workspace's domain is stored in that workspace only", async () => {
    await deliver([`hr@${DOMAIN_B}`]);
    expect(await stored()).toEqual(new Map([[WS_B, [`hr@${DOMAIN_B}`]]]));
  });

  test("mail for both is one row each, with only its own recipients", async () => {
    await deliver([`x@${DOMAIN_A}`, `hr@${DOMAIN_B}`, `y@${DOMAIN_A}`]);
    expect(await stored()).toEqual(
      new Map([
        [WS_A, [`x@${DOMAIN_A}`, `y@${DOMAIN_A}`]],
        [WS_B, [`hr@${DOMAIN_B}`]],
      ]),
    );
  });

  test("a domain registered nowhere falls back to the default workspace", async () => {
    await deliver(["x@unregistered.example.org"]);
    expect([...(await stored()).keys()]).toEqual([WS_A]);
  });

  test("email.received reaches only the receiving workspace's admin webhooks", async () => {
    for (const apiKeyId of [keyA, keyB]) {
      await seed.webhook({
        apiKeyId,
        url: `https://hooks.example.net/${apiKeyId}`,
        events: ["email.received"],
      });
    }

    await deliver([`x@${DOMAIN_A}`, `hr@${DOMAIN_B}`]);

    const deliveries = await db
      .select({
        payload: webhookDeliveries.payload,
        apiKeyId: webhooks.apiKeyId,
      })
      .from(webhookDeliveries)
      .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId));
    expect(deliveries).toHaveLength(2);
    const forA = deliveries.find((d) => d.apiKeyId === keyA)?.payload ?? "";
    const forB = deliveries.find((d) => d.apiKeyId === keyB)?.payload ?? "";
    expect(JSON.parse(forA)).toMatchObject({
      data: { envelopeRecipients: [`x@${DOMAIN_A}`] },
    });
    expect(JSON.parse(forB)).toMatchObject({
      data: { envelopeRecipients: [`hr@${DOMAIN_B}`] },
    });
    expect(forA).not.toContain(`hr@${DOMAIN_B}`);
  });

  test("a reply links only to an email of its own workspace", async () => {
    const { id } = await seed.email({ apiKeyId: keyA, status: "sent" });
    await db
      .update(emails)
      .set({ messageId: "<sent-1@example.com>", fromAddress: `me@${DOMAIN_B}` })
      .where(eq(emails.id, id));

    await deliver([`hr@${DOMAIN_B}`], ["In-Reply-To: <sent-1@example.com>"]);

    const [row] = await db.select().from(inboundEmails);
    expect(row?.workspaceId).toBe(WS_B);
    expect(row?.inReplyToEmailId).toBeNull();
  });
});

describe("the catch-up cursor by workspace (#521)", () => {
  test("walks only its own mail, and another workspace's cursor does not exist", async () => {
    await deliver([`one@${DOMAIN_A}`, `one@${DOMAIN_B}`]);
    await deliver([`two@${DOMAIN_A}`, `two@${DOMAIN_B}`]);

    const all = await listInboundAfter({
      limit: 10,
      since: new Date(0),
      workspaceId: WS_B,
    });
    expect(all.data.map((r) => r.envelopeRecipients)).toEqual([
      [`one@${DOMAIN_B}`],
      [`two@${DOMAIN_B}`],
    ]);

    const cursor = { limit: 10, after: all.data[0]!.id };
    const next = await listInboundAfter({ ...cursor, workspaceId: WS_B });
    expect(next.data.map((r) => r.id)).toEqual([all.data[1]!.id]);

    const error: unknown = await listInboundAfter({ ...cursor, workspaceId: WS_A }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(InboundCursorNotFoundError);
  });
});

describe("domain events by workspace (#521)", () => {
  test("domain.verified reaches only the domain's workspace", async () => {
    for (const apiKeyId of [keyA, keyB]) {
      await seed.webhook({
        apiKeyId,
        url: `https://hooks.example.net/${apiKeyId}`,
        events: ["domain.verified"],
      });
    }
    const [domainB] = await db.select().from(domains).where(eq(domains.name, DOMAIN_B));
    const pass = { status: "pass" as const, ok: true, reason: "ok" };

    await applyDomainCheck(domainB!.id, {
      checkedAt: new Date().toISOString(),
      spf: pass,
      dkim: pass,
      dmarc: pass,
    });

    const owners = await db
      .select({ apiKeyId: webhooks.apiKeyId })
      .from(webhookDeliveries)
      .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId));
    expect(owners).toEqual([{ apiKeyId: keyB }]);
  });
});

describe("DMARC reports by workspace (#521)", () => {
  /** Stores a minimal aggregate report on `domain`, delivered to `recipients`. */
  async function report(domain: string, recipients: string[]): Promise<string> {
    const xml = `<?xml version="1.0"?><feedback><report_metadata><org_name>r</org_name><email>r@example.org</email><report_id>${domain}</report_id><date_range><begin>1700000000</begin><end>1700086400</end></date_range></report_metadata><policy_published><domain>${domain}</domain><p>none</p></policy_published></feedback>`;
    const result = await persistDmarcReportFromInbound(
      "Subject: Report Domain: x Submitter: r Report-ID: 1\r\n\r\n",
      [{ filename: "r.xml", contentType: "text/xml", content: Buffer.from(xml) }],
      null,
      recipients,
    );
    expect(result.outcome).toBe("stored");
    const [row] = await db
      .select({ workspaceId: dmarcReports.workspaceId })
      .from(dmarcReports)
      .where(eq(dmarcReports.domain, domain));
    return row?.workspaceId ?? "none";
  }

  test("filed under the reported domain's workspace, wherever it was delivered", async () => {
    expect(await report(DOMAIN_B, [`dmarc@${DOMAIN_A}`])).toBe(WS_B);
  });

  test("an unregistered reported domain goes to the workspace that received it", async () => {
    expect(await report("example.net", [`dmarc@${DOMAIN_B}`])).toBe(WS_B);
  });

  test("the default workspace is the last resort", async () => {
    expect(await report("nowhere.example.org", [])).toBe(WS_A);
  });
});

describe("rows a key causes carry its workspace (#521)", () => {
  test("emails, tombstones, templates, webhooks and suppressions", async () => {
    const { email } = await createEmail(
      { from: `me@${DOMAIN_B}`, to: "u@example.org", subject: "s", text: "t" },
      keyB,
    );
    expect(email.workspaceId).toBe(WS_B);

    await createTemplate({ name: "t", subject: "s" }, keyB);
    await createWebhook({ url: "https://93.184.216.34/x", events: ["email.sent"] }, keyB);
    await createSuppression(keyB, { email: "manual@example.org", reason: "manual" });
    await addFromBounce(keyB, { email: "bounce@example.org", bounceType: "hard" });
    await addFromUnsubscribe({
      apiKeyId: keyB,
      email: "unsub@example.org",
      emailId: email.id,
      source: "one_click",
    });
    await addFromComplaint({
      apiKeyId: keyB,
      email: "complaint@example.org",
      emailId: email.id,
      verified: false,
    });
    await deleteEmailsWithTombstones(eq(emails.id, email.id));

    const workspacesOf = async (rows: Promise<{ workspaceId: string }[]>) =>
      (await rows).map((r) => r.workspaceId);
    expect(await workspacesOf(db.select().from(templates))).toEqual([WS_B]);
    expect(await workspacesOf(db.select().from(webhooks))).toEqual([WS_B]);
    expect(await workspacesOf(db.select().from(suppressions))).toEqual([
      WS_B,
      WS_B,
      WS_B,
      WS_B,
    ]);
    expect(await workspacesOf(db.select().from(emailTombstones))).toEqual([WS_B]);
  });
});
