/**
 * How much of the process the SMTP listeners may use at once (#587): open
 * sessions, bytes of messages being received, the length of a session, and
 * HTML that is too long to convert to text. Real listeners with small
 * limits, and a plain socket as the client.
 */
import { connect, type Socket } from "node:net";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import { createTransport } from "nodemailer";
import * as smtpReceiver from "../../src/modules/inbound/services/smtp-receiver.service.ts";
import * as smtpSubmission from "../../src/modules/smtp-submission/services/smtp-submission.service.ts";
import {
  INBOUND_LIMITS,
  type ReceiverLimits,
} from "../../src/modules/inbound/services/smtp-limits.ts";
import { MAX_CONVERTED_LENGTH } from "../../src/modules/inbound/services/parse-message.ts";
import { inboundEmails } from "../../src/modules/inbound/models/inbound-email.schema.ts";
import { config } from "../../src/config.ts";
import { logger } from "../../src/utils/logger.ts";
import { db, emails, seed, truncateAll } from "./_helpers.ts";
import { boundTestPort } from "../listen-port.ts";

const KB = 1024;

let port = 0;
const savedPort = config.smtp.port;
const savedSpam = { ...config.smtp.spamProtection };
const clients: SmtpClient[] = [];

/** A plain SMTP client that can stop at any point of the conversation. */
class SmtpClient {
  private received = "";
  private closed = false;
  private constructor(private readonly socket: Socket) {
    socket.setEncoding("utf8");
    socket.on("data", (data) => (this.received += String(data)));
    socket.on("close", () => (this.closed = true));
    socket.on("error", () => (this.closed = true));
  }

  static open(): SmtpClient {
    const client = new SmtpClient(connect(port, "127.0.0.1"));
    clients.push(client);
    return client;
  }

  /** Waits for a reply with this code, and forgets everything up to it. */
  async reply(code: number): Promise<string> {
    const line = new RegExp(`^${code} .*\r\n`, "m");
    await until(() => line.test(this.received) || this.closed, `a ${code} reply`);
    const found = line.exec(this.received);
    if (found === null)
      throw new Error(`expected ${code}, got: ${this.received || "a closed connection"}`);
    this.received = this.received.slice(found.index + found[0].length);
    return found[0];
  }

  write(text: string): void {
    this.socket.write(text);
  }

  /** Up to the point where the message itself is expected. */
  async startMessage(): Promise<void> {
    await this.reply(220);
    this.write("EHLO client.example.com\r\n");
    await this.reply(250);
    this.write("MAIL FROM:<sender@example.com>\r\n");
    await this.reply(250);
    this.write("RCPT TO:<inbox@example.org>\r\n");
    await this.reply(250);
    this.write("DATA\r\n");
    await this.reply(354);
  }

  async waitClosed(): Promise<void> {
    await until(() => this.closed, "the connection to close");
  }

  leave(): void {
    this.socket.destroy();
  }
}

async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

/** A plain text message of about `bytes`, without the final dot. */
function message(subject: string, bytes = 0): string {
  const line = `${"text ".repeat(14)}\r\n`;
  return (
    `From: sender@example.com\r\nTo: inbox@example.org\r\nSubject: ${subject}\r\n\r\n` +
    line.repeat(Math.ceil(bytes / line.length) + 1)
  );
}

/** Starts the receiver with some limits of its own; the rest are the real ones. */
async function startReceiver(
  limits: Partial<ReceiverLimits>,
  limitClient = false,
): Promise<void> {
  Object.assign(config.smtp, { port: 0 });
  Object.assign(config.smtp.spamProtection, {
    dnsblEnabled: false,
    rateLimitEnabled: limitClient,
    rateLimitMax: 1000,
    recipientValidationEnabled: false,
  });
  smtpReceiver.start(undefined, { ...INBOUND_LIMITS, ...limits });
  port = await boundTestPort(smtpReceiver.listeningPort(), "Inbound SMTP (limits)");
}

async function storedSubjects(): Promise<(string | null)[]> {
  const rows = await db
    .select({ subject: inboundEmails.subject })
    .from(inboundEmails)
    .orderBy(inboundEmails.subject);
  return rows.map((row) => row.subject);
}

const warnSpy = spyOn(logger, "warn");
/** The warnings with this message so far. */
const warnings = (text: string): unknown[] =>
  warnSpy.mock.calls.filter((call) => call[0] === text).map((call) => call[1]);

beforeEach(async () => {
  await truncateAll();
  warnSpy.mockClear();
});

afterEach(() => {
  for (const client of clients.splice(0)) client.leave();
  smtpReceiver.stop();
});

afterAll(() => {
  Object.assign(config.smtp, { port: savedPort });
  Object.assign(config.smtp.spamProtection, savedSpam);
  warnSpy.mockRestore();
});

describe("open sessions", () => {
  test("one more than the total gets a 421, and there is room again after a close", async () => {
    await startReceiver({ sessions: { total: 2, perClient: 1 } });
    const first = SmtpClient.open();
    await first.reply(220);
    await SmtpClient.open().reply(220);

    const refused = SmtpClient.open();
    expect(await refused.reply(421)).toContain("Too many open connections");
    await refused.waitClosed();
    expect(warnings("SMTP connection rejected: too many open sessions")).toEqual([
      expect.objectContaining({ limit: "total", open: 2 }),
    ]);

    first.write("QUIT\r\n");
    await first.waitClosed();
    await SmtpClient.open().reply(220);
  });

  test("one client has a limit of its own", async () => {
    await startReceiver({ sessions: { total: 50, perClient: 1 } }, true);
    await SmtpClient.open().reply(220);
    await SmtpClient.open().reply(421);
    expect(warnings("SMTP connection rejected: too many open sessions")).toEqual([
      expect.objectContaining({ limit: "client" }),
    ]);
  });

  test("a session that lasts too long is ended with a 421", async () => {
    await startReceiver({ sessionMaxMs: 150 });
    const client = SmtpClient.open();
    await client.reply(220);
    expect(await client.reply(421)).toContain("too long");
    await client.waitClosed();
    expect(warnings("SMTP session ended: it lasted too long")).toHaveLength(1);
  });
});

describe("messages being received", () => {
  const buffer = { total: 300 * KB, perClient: 300 * KB, alwaysAccepted: 20 * KB };

  test("a large one over the budget gets a 452, a small one is stored, and room comes back", async () => {
    await startReceiver({ buffer });
    const holder = SmtpClient.open();
    await holder.startMessage();
    holder.write(message("held", 250 * KB));

    const large = SmtpClient.open();
    await large.startMessage();
    large.write(`${message("large", 100 * KB)}.\r\n`);
    expect(await large.reply(452)).toContain("try again later");

    const small = SmtpClient.open();
    await small.startMessage();
    small.write(`${message("small")}.\r\n`);
    await small.reply(250);
    expect(await storedSubjects()).toEqual(["small"]);

    /** The held message ends normally, and then the large one fits. */
    holder.write(".\r\n");
    await holder.reply(250);
    const again = SmtpClient.open();
    await again.startMessage();
    again.write(`${message("large again", 100 * KB)}.\r\n`);
    await again.reply(250);
    expect(await storedSubjects()).toEqual(["held", "large again", "small"]);
  });

  test("a client that leaves in the middle gives its bytes back", async () => {
    await startReceiver({ buffer });
    for (let round = 0; round < 3; round++) {
      const client = SmtpClient.open();
      await client.startMessage();
      client.write(message("never finished", 250 * KB));
      await Bun.sleep(100);
      client.leave();
      await Bun.sleep(50);
    }
    const client = SmtpClient.open();
    await client.startMessage();
    client.write(`${message("complete", 250 * KB)}.\r\n`);
    await client.reply(250);
    expect(await storedSubjects()).toEqual(["complete"]);
  });
});

/** One HTML body over the conversion limit. */
const longHtml = `<p>first words</p>\r\n${`<p>${"word ".repeat(12)}</p>\r\n`.repeat(
  Math.ceil((MAX_CONVERTED_LENGTH * 1.2) / 69),
)}`;

test("HTML too long to convert is stored whole, without a text", async () => {
  await startReceiver({});
  const client = SmtpClient.open();
  await client.startMessage();
  client.write(
    `From: sender@example.com\r\nTo: inbox@example.org\r\nSubject: long\r\n` +
      `MIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${longHtml}\r\n.\r\n`,
  );
  await client.reply(250);
  const [row] = await db.select().from(inboundEmails);
  expect(row?.subject).toBe("long");
  expect(row?.html?.length ?? 0).toBeGreaterThan(MAX_CONVERTED_LENGTH);
  expect(row?.textContent ?? "").toBe("");
});

describe("submission", () => {
  let submissionPort = 0;
  beforeAll(async () => {
    smtpSubmission.start(0);
    submissionPort = await boundTestPort(
      smtpSubmission.listeningPort(),
      "SMTP submission (limits)",
    );
  });
  afterAll(() => smtpSubmission.stop());

  test("HTML too long to convert is queued whole", async () => {
    const { id, rawKey } = await seed.apiKey();
    await createTransport({
      host: "127.0.0.1",
      port: submissionPort,
      secure: false,
      ignoreTLS: true,
      auth: { user: "apikey", pass: rawKey },
    }).sendMail({
      from: "sender@example.com",
      to: "someone@example.org",
      subject: "long",
      html: longHtml,
    });
    const [row] = await db.select().from(emails).where(eq(emails.apiKeyId, id));
    expect(row?.html?.length ?? 0).toBeGreaterThan(MAX_CONVERTED_LENGTH);
  });
});
