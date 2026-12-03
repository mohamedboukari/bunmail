/**
 * The inbound receiver stores a message as the bytes it received (#493),
 * on the real SMTP receiver and a real Postgres: a part sent as 8bit in a
 * charset other than UTF-8 keeps its bytes through the `bytea` column and
 * downloads unchanged; a row from before the column still reads from its
 * text.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { createTransport } from "nodemailer";
import * as smtpReceiver from "../../src/modules/inbound/services/smtp-receiver.service.ts";
import { inboundEmails } from "../../src/modules/inbound/models/inbound-email.schema.ts";
import {
  getInboundAttachment,
  listInboundAttachments,
} from "../../src/modules/inbound/services/inbound-attachments.service.ts";
import { rawMessageBytesOf } from "../../src/modules/inbound/services/raw-message.ts";
import { config } from "../../src/config.ts";
import { truncateAll, seed, db } from "./_helpers.ts";
import { boundTestPort } from "../listen-port.ts";

/** The inbound receiver's port: it binds 0 and the OS picks a free one (#443). */
let inboundPort = 0;

const DOMAIN = "inbox.example.com";

/** `Grüße` in Windows-1252: `FC` and `DF` are not valid UTF-8 on their own. */
const CP1252_BODY = Buffer.from([0x47, 0x72, 0xfc, 0xdf, 0x65]);

/** A message with a Windows-1252 attachment sent as 8bit, CRLF line ends. */
const RAW = Buffer.concat([
  Buffer.from(
    [
      "From: Alice <alice@sender.example.net>",
      `To: inbox@${DOMAIN}`,
      "Subject: bytes",
      "Message-ID: <raw-bytes-1@sender.example.net>",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="b"',
      "",
      "--b",
      "Content-Type: text/plain; charset=us-ascii",
      "",
      "see attached",
      "--b",
      'Content-Type: text/plain; charset=windows-1252; name="notes.txt"',
      'Content-Disposition: attachment; filename="notes.txt"',
      "Content-Transfer-Encoding: 8bit",
      "",
      "",
    ].join("\r\n"),
    "latin1",
  ),
  CP1252_BODY,
  Buffer.from("\r\n--b--\r\n", "latin1"),
]);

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

/** Hands `raw` to the receiver over SMTP, unchanged. */
async function deliver(raw: Buffer): Promise<void> {
  const transport = createTransport({
    host: "127.0.0.1",
    port: inboundPort,
    secure: false,
    ignoreTLS: true,
  });
  try {
    await transport.sendMail({
      envelope: { from: "alice@sender.example.net", to: `inbox@${DOMAIN}` },
      raw,
    });
  } finally {
    transport.close();
  }
}

describe("raw message storage (#493)", () => {
  test("a received message is stored byte for byte, and only as bytes", async () => {
    await deliver(RAW);

    const [row] = await db.select().from(inboundEmails);
    expect(row).toBeDefined();
    if (!row) return;
    expect(row.rawMessage).toBeNull();
    const stored = rawMessageBytesOf(row);
    expect(stored?.length).toBe(RAW.length);
    expect(stored?.equals(RAW)).toBe(true);
  });

  test("an 8bit Windows-1252 attachment downloads with its original bytes", async () => {
    await deliver(RAW);

    const [row] = await db.select().from(inboundEmails);
    expect(row).toBeDefined();
    if (!row) return;
    const list = await listInboundAttachments(row);
    expect(list.map((a) => a.filename)).toEqual(["notes.txt"]);
    expect(list[0]?.sizeBytes).toBe(CP1252_BODY.length);
    const attachment = await getInboundAttachment(row, 0);
    expect(attachment?.content.equals(CP1252_BODY)).toBe(true);
  });

  test("a row from before the column still reads from its text", async () => {
    await db.insert(inboundEmails).values({
      id: "inb_legacy",
      fromAddress: "alice@sender.example.net",
      toAddress: `inbox@${DOMAIN}`,
      subject: "legacy",
      rawMessage: RAW.toString("utf-8"),
    });

    const [row] = await db
      .select()
      .from(inboundEmails)
      .where(eq(inboundEmails.id, "inb_legacy"));
    expect(row).toBeDefined();
    if (!row) return;
    expect(row.rawMessageBytes).toBeNull();
    const list = await listInboundAttachments(row);
    expect(list.map((a) => a.filename)).toEqual(["notes.txt"]);
  });
});
