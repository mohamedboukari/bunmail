/**
 * A received message is stored with every envelope recipient it was
 * accepted for (#506), on the real SMTP receiver and a real Postgres:
 * a BCC recipient missing from the headers is kept, a forged `To:` header
 * changes nothing, the `email.received` payload carries the list, and a
 * dashboard reply comes from the address that received the mail.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { Elysia } from "elysia";
import { createTransport } from "nodemailer";
import * as smtpReceiver from "../../src/modules/inbound/services/smtp-receiver.service.ts";
import { inboundEmails } from "../../src/modules/inbound/models/inbound-email.schema.ts";
import { webhookDeliveries } from "../../src/modules/webhooks/models/webhook-delivery.schema.ts";
import { inboundPlugin } from "../../src/modules/inbound/inbound.plugin.ts";
import { pagesPlugin } from "../../src/pages/pages.plugin.tsx";
import { securityHeadersPlugin } from "../../src/middleware/security-headers.ts";
import { config } from "../../src/config.ts";
import { truncateAll, seed, db } from "./_helpers.ts";
import { boundTestPort } from "../listen-port.ts";

/** The inbound receiver's port: it binds 0 and the OS picks a free one (#443). */
let inboundPort = 0;

const DOMAIN = "inbox.example.com";

/** The dashboard as `src/index.ts` mounts it: security headers first. */
const app = new Elysia()
  .use(securityHeadersPlugin({ httpsBaseUrl: false }))
  .use(pagesPlugin);

/**
 * Sent to hr@, contact@ and (BCC) audit@; the `To:` header names someone
 * who is not a recipient at all.
 */
const RAW = Buffer.from(
  [
    "From: Alice <alice@sender.example.net>",
    `To: forged@${DOMAIN}`,
    `Cc: hr@${DOMAIN}`,
    "Subject: envelope",
    "Message-ID: <envelope-1@sender.example.net>",
    "",
    "hello",
    "",
  ].join("\r\n"),
);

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

beforeEach(async () => {
  await truncateAll();
  await seed.domain({ name: DOMAIN });
});

/** Hands `raw` to the receiver over SMTP with the given envelope recipients. */
async function deliver(
  raw: Buffer,
  to: string[],
  from = "alice@sender.example.net",
): Promise<void> {
  const transport = createTransport({
    host: "127.0.0.1",
    name: "MX.sender.example.net",
    port: inboundPort,
    secure: false,
    ignoreTLS: true,
  });
  try {
    await transport.sendMail({ envelope: { from, to }, raw });
  } finally {
    transport.close();
  }
}

describe("envelope recipients (#506)", () => {
  test("every RCPT TO is stored, BCC included, whatever the headers say", async () => {
    await deliver(RAW, [`hr@${DOMAIN}`, `Contact@${DOMAIN}`, `audit@${DOMAIN}`]);

    const rows = await db.select().from(inboundEmails);
    expect(rows).toHaveLength(1);
    const [row] = rows;
    if (!row) return;
    expect(row.envelopeRecipients).toEqual([
      `hr@${DOMAIN}`,
      `contact@${DOMAIN}`,
      `audit@${DOMAIN}`,
    ]);
    /** The header address is still stored, for display only. */
    expect(row.toAddress).toBe(`forged@${DOMAIN}`);
  });

  test("the email.received payload carries the envelope recipients", async () => {
    const key = await seed.apiKey({ isAdmin: true });
    await seed.webhook({
      apiKeyId: key.id,
      url: "https://hooks.example.net/in",
      events: ["email.received"],
    });

    await deliver(RAW, [`hr@${DOMAIN}`, `audit@${DOMAIN}`]);

    const deliveries = await db.select().from(webhookDeliveries);
    expect(deliveries).toHaveLength(1);
    const [delivery] = deliveries;
    if (!delivery) return;
    expect(delivery.event).toBe("email.received");
    const payload: unknown = JSON.parse(delivery.payload);
    expect(payload).toMatchObject({
      data: {
        to: `forged@${DOMAIN}`,
        envelopeRecipients: [`hr@${DOMAIN}`, `audit@${DOMAIN}`],
      },
    });
  });

  test("a dashboard reply comes from the address that received the mail", async () => {
    await deliver(RAW, [`audit@${DOMAIN}`]);
    const [row] = await db.select({ id: inboundEmails.id }).from(inboundEmails);
    if (!row) throw new Error("not stored");
    await seed.apiKey();
    const { id: userId } = await seed.user({
      email: "member@example.com",
      role: "member",
    });
    const { token } = await seed.session({ userId });

    const res = await app.handle(
      new Request(`http://localhost/dashboard/inbound/${row.id}/reply`, {
        headers: { cookie: `bm_session=${token}` },
      }),
    );

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`value="audit@${DOMAIN}"`);
    expect(html).not.toContain(`value="forged@${DOMAIN}"`);
  });

  test("an older row without envelope recipients replies from the header address", async () => {
    await db.insert(inboundEmails).values({
      workspaceId: "ws_default",
      id: "inb_legacy_envelope",
      fromAddress: "alice@sender.example.net",
      toAddress: `inbox@${DOMAIN}`,
      subject: "legacy",
      html: "<table><tr><td>quoted</td></tr></table>",
    });
    const [row] = await db
      .select({ envelopeRecipients: inboundEmails.envelopeRecipients })
      .from(inboundEmails);
    expect(row?.envelopeRecipients).toEqual([]);

    await seed.apiKey();
    const { id: userId } = await seed.user({
      email: "member@example.com",
      role: "member",
    });
    const { token } = await seed.session({ userId });
    const res = await app.handle(
      new Request("http://localhost/dashboard/inbound/inb_legacy_envelope/reply", {
        headers: { cookie: `bm_session=${token}` },
      }),
    );

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`value="inbox@${DOMAIN}"`);
    /** The visual editor is told where the quoted email starts (#540). */
    expect(html).toContain('data-quote-from="7"');
    const field = /<textarea id="html"[\s\S]*?font-mono">([^<]*)/.exec(html)?.[1] ?? "";
    const value = field.replaceAll("&lt;", "<").replaceAll("&gt;", ">");
    expect(value.slice(0, 7)).toBe("<p></p>");
    expect(value.slice(7)).toMatch(/^<p>On .* wrote:<\/p><blockquote /);
  });
});

describe("the sending server (#585)", () => {
  /** Headers that claim another server and another sender than the session has. */
  const FORGED = Buffer.concat([
    Buffer.from(
      "Return-Path: <forged@example.org>\r\n" +
        "Received: from forged.example.org ([198.51.100.7]) by mx.example.org\r\n",
    ),
    RAW,
  ]);

  test("the API returns what the session saw, whatever the headers say", async () => {
    await deliver(FORGED, [`hr@${DOMAIN}`], "bounces@sender.example.net");
    const { rawKey } = await seed.apiKey({ isAdmin: true });
    const api = new Elysia().use(inboundPlugin);
    const headers = { authorization: `Bearer ${rawKey}` };

    const list = await api.handle(
      new Request("http://localhost/api/v1/inbound", { headers }),
    );
    const expected = {
      from: "alice@sender.example.net",
      envelopeFrom: "bounces@sender.example.net",
      remoteIp: "127.0.0.1",
      helo: "mx.sender.example.net",
    };
    expect(await list.json()).toMatchObject({ data: [expected] });

    const [row] = await db.select().from(inboundEmails);
    if (!row) throw new Error("not stored");
    const one = await api.handle(
      new Request(`http://localhost/api/v1/inbound/${row.id}`, { headers }),
    );
    expect(await one.json()).toMatchObject({ data: expected });
    /** The message itself is not touched. */
    expect(row.rawMessageBytes && Buffer.from(row.rawMessageBytes)).toEqual(FORGED);
  });

  test("the null sender is stored as an empty string", async () => {
    await deliver(RAW, [`hr@${DOMAIN}`], "");
    const [row] = await db.select().from(inboundEmails);
    expect(row?.envelopeFrom).toBe("");
  });
});
