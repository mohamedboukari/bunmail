import {
  describe,
  test,
  expect,
  mock,
  beforeEach,
  beforeAll,
  afterAll,
  afterEach,
  spyOn,
} from "bun:test";
import { generateKeyPairSync } from "crypto";
import MailComposer from "nodemailer/lib/mail-composer";
import type { DeliveryGroup } from "../../src/modules/emails/models/email.schema.ts";
import type { Domain } from "../../src/modules/domains/types/domain.types.ts";
import { parseServer, type DnsServer } from "../../src/utils/dns-transport.ts";
import {
  aRecord,
  mxRecord,
  secureZoneHandler,
  tlsaRecord,
  useFakeDns,
} from "../fake-dns.ts";
import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";

/** Narrow a captured nodemailer option (typed `unknown`) to a plain record for assertions. */
function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null) throw new Error("expected an object");
  return Object.fromEntries(Object.entries(value));
}

/**
 * Unit tests for the mailer service. Network is fully mocked:
 * `dns/promises.resolveMx` and `nodemailer.createTransport` are
 * intercepted at the module boundary.
 *
 * Coverage at this layer:
 *   - Direct-MX delivery configuration (port 25, opportunisticTLS,
 *     rejectUnauthorized: false)
 *   - List-Unsubscribe header construction (mailto, URL form, One-Click)
 *   - DKIM signing (#345): the signed message handed to nodemailer as `raw`
 *   - Multi-MX envelope splitting + BCC isolation (#87)
 *   - Stateful retry: existingState honoured, sent groups skipped (#97)
 *   - Group status semantics: sent / retry / failed (#97)
 *   - DNS resolution failure → terminal failed group, not a thrown error (#97)
 *
 * What they don't catch: actual SMTP wire behaviour. Real send is
 * exercised in production; integration tests use the same mock pattern.
 */

/** The real module, spread under the stub so every export exists (#293). */
const realConfig = await import("../../src/config.ts");

/** DANE (#345): off unless a test turns it on, pointed at the fake resolver. */
const daneConfig: { enabled: boolean; resolver: DnsServer | null } = {
  enabled: false,
  resolver: null,
};

void mock.module("../../src/config.ts", () => ({
  ...realConfig,
  config: {
    ...realConfig.config,
    mail: {
      ...realConfig.config.mail,
      hostname: "test.localhost",
      mxConcurrency: 1,
      mxRatePerMin: null,
      ipFamily: 4,
      publicIps: [],
    },
    env: "test" as const,
    dane: daneConfig,
    /** `src/db/index.ts` reads it at import; keep it set in case this stub leaks. */
    database: {
      ...realConfig.config.database,
      url: "postgres://test:test@localhost:5432/test",
    },
    server: { ...realConfig.config.server, port: 3000, host: "0.0.0.0" },
    dashboard: { ...realConfig.config.dashboard, ownerEmail: null },
    logLevel: "error" as const,
    /** Master for the return-path key (#236). */
    dkimEncryptionKey: Buffer.alloc(32, 7),
    /** Read by `applyDomainCheck` when a leaked stub reaches a verification (#250). */
    domainReverify: {
      ...realConfig.config.domainReverify,
      enabled: true,
      intervalHours: 24,
    },
  },
}));

interface CapturedSend {
  transportConfig: Record<string, unknown>;
  mailOptions: Record<string, unknown>;
}

const captured: CapturedSend[] = [];
let mxResult: Array<{ exchange: string; priority: number }> | Error = [];
let mxResolver:
  ((domain: string) => Promise<Array<{ exchange: string; priority: number }>>) | null =
  null;
let sendBehaviour:
  ((mxHost: string, opts: Record<string, unknown>) => Error | void | undefined) | null =
  null;
/** What an accepted send resolves with, e.g. refused recipients (#250); default a bare id. */
let sendInfo: ((opts: Record<string, unknown>) => Record<string, unknown>) | null = null;

/** Public test address (TEST-NET-3) every MX host resolves to by default. */
const MX_IP = "203.0.113.10";
let lookupResult: Array<{ address: string; family: number }> = [];

/** The MX name a transport was built for: the host is now the pinned IP,
 *  and the name travels as the TLS servername (SNI). */
function mxOf(cfg: Record<string, unknown>): string {
  const name = asRecord(cfg.tls).servername;
  return typeof name === "string" ? name : "";
}

/** The real module, spread under the stubs so every export exists (#293). */
const realDns = await import("dns/promises");

void mock.module("dns/promises", () => ({
  ...realDns,
  resolveMx: mock(async (domain: string) => {
    if (mxResolver) return mxResolver(domain);
    if (mxResult instanceof Error) throw mxResult;
    return mxResult;
  }),
  resolveTxt: mock(async () => []),
  resolve4: mock(async () => []),
  resolve6: mock(async () => []),
  reverse: mock(async () => []),
  lookup: mock(async () => lookupResult),
}));

/** How many transports were closed (pooled ones are closed by the mailer, #236). */
let closedTransports = 0;

/**
 * What the fake session reports through the transport's `logger` (#250):
 * the nodemailer events the TLS recorder reads. `none`: no session got
 * ready (nothing logged).
 */
let sessionTls: "starttls" | "plaintext" | "none" = "none";

/** Calls `cfg.logger.info(...)` like nodemailer does, when there is one. */
function logToTransport(cfg: Record<string, unknown>, ...args: unknown[]): void {
  const transportLogger = cfg.logger;
  if (typeof transportLogger !== "object" || transportLogger === null) return;
  const info: unknown = Reflect.get(transportLogger, "info");
  if (typeof info === "function") Reflect.apply(info, transportLogger, args);
}

const createTransportMock = mock((cfg: Record<string, unknown>) => ({
  sendMail: mock(async (opts: Record<string, unknown>) => {
    captured.push({ transportConfig: cfg, mailOptions: opts });
    if (sessionTls !== "none") {
      logToTransport(cfg, { tnx: "network", sid: "s1" }, "%s established to %s:%s");
      if (sessionTls === "starttls") {
        logToTransport(
          cfg,
          { tnx: "smtp", sid: "s1" },
          "Connection upgraded with STARTTLS",
        );
      }
      logToTransport(cfg, { tnx: "send" }, "Sending message %s", "<id>");
    }
    if (sendBehaviour) {
      const result = sendBehaviour(mxOf(cfg), opts);
      if (result instanceof Error) throw result;
    }
    if (sendInfo) return sendInfo(opts);
    return { messageId: "<test-msg@mx.test>" };
  }),
  close: mock(() => {
    closedTransports += 1;
  }),
}));

/** nodemailer 10 ships `createTransport` as both a named export and a
 *  member of the default export; mirror both so either import style in
 *  the code under test resolves to the mock. The Ethereal helpers are
 *  stubbed so a leak of this mock has no holes (#293). */
void mock.module("nodemailer", () => ({
  createTransport: createTransportMock,
  createTestAccount: mock(() =>
    Promise.reject(new Error("no Ethereal account in tests")),
  ),
  getTestMessageUrl: mock(() => false),
  default: { createTransport: createTransportMock },
}));

const { sendMail, DkimSigningFailedError } =
  await import("../../src/modules/emails/services/mailer.service.ts");
const { startTracing, stopTracing, withSpan } =
  await import("../../src/utils/tracing.ts");
const { logger } = await import("../../src/utils/logger.ts");
const { parseReturnPath, recipientOrder, returnPathMacMatches } =
  await import("../../src/modules/bounces/services/return-path.ts");
const { setMtaStsDeps } = await import("../../src/modules/emails/services/mta-sts.ts");
const domainService =
  await import("../../src/modules/domains/services/domain.service.ts");
const { notifyInboundReceived } =
  await import("../../src/modules/inbound/services/inbound-notify.service.ts");
const { NotifyThrottle } =
  await import("../../src/modules/inbound/services/notify-throttle.ts");
const { verifyDkimSignatures } =
  await import("../../src/modules/inbound/services/dkim-verifier.service.ts");

/**
 * No MTA-STS policy anywhere: the TXT lookup goes through
 * `utils/dns-txt.ts`, not `dns/promises`, so the mock above does not
 * reach it; the MTA-STS seam does.
 */
beforeAll(() => {
  setMtaStsDeps({ resolveTxt: async () => [] });
});

afterAll(() => {
  setMtaStsDeps(null);
});

/** Canonical Message-ID used across tests. Mirrors the queue's
 *  responsibility of generating + passing it on every call (#97). */
const MID = "<test-mid@local>";

/** A real RSA key, so the DKIM signer (#345) signs and the verifier can check. */
const dkimKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const DKIM = {
  domainName: "example.com",
  keySelector: "bunmail",
  privateKey: dkimKeys.privateKey.export({ type: "pkcs8", format: "pem" }),
};
const DKIM_TXT = `v=DKIM1; k=rsa; p=${dkimKeys.publicKey
  .export({ type: "spki", format: "der" })
  .toString("base64")}`;

/** The signed message a captured transaction hands nodemailer as `raw`. */
function rawOf(send: CapturedSend): Buffer {
  const raw = send.mailOptions.raw;
  if (!Buffer.isBuffer(raw)) throw new Error("expected a raw signed message");
  return raw;
}

/** The DKIM results of a signed message, over a TXT lookup that knows only the test key. */
async function verifyRaw(raw: Buffer): Promise<string[]> {
  const results = await verifyDkimSignatures(raw, {
    resolveTxt: async (name) =>
      name === "bunmail._domainkey.example.com" ? [[DKIM_TXT]] : [],
  });
  return results.map((r) => r.result);
}

/** The `h=` names of a signed message's DKIM-Signature. */
function signedNames(raw: Buffer): string[] {
  const field = /^DKIM-Signature:[\s\S]*?\r\n(?![ \t])/.exec(raw.toString("latin1"))?.[0];
  const h = /;\s*h=([^;]+);/.exec(field ?? "")?.[1] ?? "";
  return h.replace(/\s+/g, "").split(":");
}

beforeEach(() => {
  captured.length = 0;
  mxResult = [{ exchange: "mx.example.org", priority: 10 }];
  mxResolver = null;
  sendBehaviour = null;
  sendInfo = null;
  lookupResult = [{ address: MX_IP, family: 4 }];
  createTransportMock.mockClear();
  closedTransports = 0;
  sessionTls = "none";
});

describe("sendMail: transport configuration", () => {
  test("connects to the lowest-priority MX on port 25 with opportunistic TLS + relaxed cert validation", async () => {
    mxResult = [
      { exchange: "mx2.example.org", priority: 20 },
      { exchange: "mx1.example.org", priority: 10 },
      { exchange: "mx3.example.org", priority: 30 },
    ];
    await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      html: "<p>hi</p>",
      messageId: MID,
    });
    const cfg = captured[0]!.transportConfig;
    /** Pinned to the checked address; the MX name is the TLS servername. */
    expect(cfg.host).toBe(MX_IP);
    expect(mxOf(cfg)).toBe("mx1.example.org");
    expect(cfg.port).toBe(25);
    expect(cfg.secure).toBe(false);
    expect(cfg.opportunisticTLS).toBe(true);
    expect(asRecord(cfg.tls).rejectUnauthorized).toBe(false);
    /** TLS 1.2 at least, never required (#250); the logger feeds the TLS record. */
    expect(asRecord(cfg.tls).minVersion).toBe("TLSv1.2");
    expect(cfg.requireTLS).toBeUndefined();
    expect(typeof asRecord(cfg.logger).info).toBe("function");
    /** One pooled connection per session, BunMail's own socket, closed after (#250). */
    expect(cfg.pool).toBe(true);
    expect(cfg.maxConnections).toBe(1);
    expect(cfg.maxRequeues).toBe(0);
    expect(typeof cfg.getSocket).toBe("function");
    expect(closedTransports).toBe(1);
  });
});

describe("sendMail: DANE (#345)", () => {
  const fakeDns = useFakeDns();

  /** DANE on, against the fake resolver serving `zone`. */
  function daneOn(zone: Parameters<typeof secureZoneHandler>[0]): void {
    fakeDns.serve(secureZoneHandler(zone));
    daneConfig.enabled = true;
    daneConfig.resolver = parseServer(fakeDns.dns.server);
  }

  afterAll(() => {
    daneConfig.enabled = false;
    daneConfig.resolver = null;
  });

  beforeEach(() => {
    daneConfig.enabled = false;
    daneConfig.resolver = null;
  });

  test("a secure MX with TLSA records: TLS required, SNI the base domain, the DANE check set", async () => {
    daneOn({
      "example.org MX": { answers: [mxRecord(10, "mx.example.org")] },
      "mx.example.org A": { answers: [aRecord(MX_IP)] },
      "mx.example.org AAAA": { answers: [] },
      "_25._tcp.mx.example.org TLSA": {
        answers: [tlsaRecord(3, 1, 1, new Uint8Array(32).fill(1))],
      },
    });
    const result = await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "dane",
      messageId: MID,
    });
    const cfg = captured[0]!.transportConfig;
    expect(cfg.host).toBe(MX_IP);
    expect(cfg.requireTLS).toBe(true);
    expect(cfg.opportunisticTLS).toBe(false);
    expect(asRecord(cfg.tls).servername).toBe("mx.example.org");
    expect(asRecord(cfg.tls).rejectUnauthorized).toBe(false);
    expect(typeof cfg.verifyTlsSocket).toBe("function");
    expect(result.deliveryState["example.org"]?.status).toBe("sent");
  });

  test("an insecure MX: delivery as without DANE (opportunistic, no DANE check)", async () => {
    daneOn({
      "example.org MX": { answers: [mxRecord(10, "mx.example.org")], ad: false },
    });
    await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "dane",
      messageId: MID,
    });
    const cfg = captured[0]!.transportConfig;
    expect(cfg.opportunisticTLS).toBe(true);
    expect(cfg.requireTLS).toBeUndefined();
    expect(cfg.verifyTlsSocket).toBeUndefined();
  });

  test("a failed MX lookup leaves the group in retry, nothing connected to", async () => {
    daneOn({ "example.org MX": { rcode: 2, ad: false } });
    const result = await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "dane",
      messageId: MID,
    });
    expect(captured).toHaveLength(0);
    expect(result.deliveryState["example.org"]?.status).toBe("retry");
    expect(result.deliveryState["example.org"]?.lastError).toContain(
      "DANE: MX lookup failed",
    );
  });

  test("a report goes out without DANE (RFC 8460 section 3)", async () => {
    daneOn({ "example.org MX": { rcode: 2, ad: false } });
    await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "report",
      text: "report",
      messageId: MID,
      dkim: DKIM,
      attachments: [
        {
          filename: "r.json.gz",
          content: Buffer.from("x"),
          contentType: "application/tlsrpt+gzip",
          contentId: null,
        },
      ],
      report: {
        reportType: "tlsrpt",
        headers: {
          "TLS-Report-Domain": "example.org",
          "TLS-Report-Submitter": "example.com",
        },
      },
    });
    /** The plain MX route (the dns/promises stub), opportunistic TLS. */
    expect(captured).toHaveLength(1);
    expect(captured[0]!.transportConfig.opportunisticTLS).toBe(true);
  });
});

describe("sendMail: TLS record (#250)", () => {
  test("a STARTTLS session is recorded on the group with the outcome time", async () => {
    sessionTls = "starttls";
    const before = Date.now();
    const result = await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      messageId: MID,
    });
    const group = result.deliveryState["example.org"];
    expect(group?.status).toBe("sent");
    expect(group?.tls).toBe("starttls");
    expect(Date.parse(group?.updatedAt ?? "")).toBeGreaterThanOrEqual(before);
  });

  test("a plaintext session is recorded as plaintext", async () => {
    sessionTls = "plaintext";
    const result = await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      messageId: MID,
    });
    expect(result.deliveryState["example.org"]?.tls).toBe("plaintext");
  });

  test("a session that never got ready records no TLS, and the failure is retried", async () => {
    sendBehaviour = () => new Error("connect ETIMEDOUT 203.0.113.10:25");
    const result = await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      messageId: MID,
    });
    const group = result.deliveryState["example.org"];
    expect(group?.status).toBe("retry");
    expect(group?.tls).toBeNull();
    expect(group?.updatedAt).toBeString();
  });

  test("an SMTP rejection after a STARTTLS session keeps the session's TLS", async () => {
    sessionTls = "starttls";
    sendBehaviour = () => new Error("550 5.1.1 user unknown");
    const result = await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      messageId: MID,
    });
    const group = result.deliveryState["example.org"];
    expect(group?.status).toBe("failed");
    expect(group?.tls).toBe("starttls");
  });

  test("per-recipient entries (#236) each carry their session's TLS", async () => {
    sessionTls = "plaintext";
    const result = await sendMail({
      from: "hello@example.com",
      to: "alice@example.org, bob@example.org",
      subject: "test",
      messageId: MID,
      returnPath: { emailId: "msg_0123456789abcdef01234567" },
    });
    const entries = Object.values(result.deliveryState);
    expect(entries).toHaveLength(2);
    for (const entry of entries) expect(entry.tls).toBe("plaintext");
  });
});

describe("sendMail: List-Unsubscribe header", () => {
  test("emits default mailto form when no override is configured", async () => {
    await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      messageId: MID,
    });
    const headers = asRecord(captured[0]!.mailOptions.headers);
    expect(headers["List-Unsubscribe"]).toBe("<mailto:unsubscribe@example.com>");
    expect(headers["List-Unsubscribe-Post"]).toBeUndefined();
  });

  test("uses the override mailto when provided", async () => {
    await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      messageId: MID,
      unsubscribe: { mailto: "no-reply@example.com" },
    });
    const headers = asRecord(captured[0]!.mailOptions.headers);
    expect(headers["List-Unsubscribe"]).toBe("<mailto:no-reply@example.com>");
  });

  test("includes URL form + One-Click POST when a URL is configured", async () => {
    await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      messageId: MID,
      unsubscribe: { url: "https://example.com/unsub?u=abc" },
    });
    const headers = asRecord(captured[0]!.mailOptions.headers);
    expect(headers["List-Unsubscribe"]).toBe(
      "<mailto:unsubscribe@example.com>, <https://example.com/unsub?u=abc>",
    );
    expect(headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
  });

  test("respects both mailto and URL overrides together", async () => {
    await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      messageId: MID,
      unsubscribe: { mailto: "no-reply@example.com", url: "https://example.com/unsub" },
    });
    const headers = asRecord(captured[0]!.mailOptions.headers);
    expect(headers["List-Unsubscribe"]).toBe(
      "<mailto:no-reply@example.com>, <https://example.com/unsub>",
    );
    expect(headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
  });
});

describe("sendMail: From display name, body and category (#250)", () => {
  test("a display name goes in From; the envelope sender stays the bare address", async () => {
    await sendMail({
      from: "hello@example.com",
      fromName: "Acme Support",
      to: "user@example.org",
      subject: "test",
      text: "x",
      messageId: MID,
    });
    const options = captured[0]!.mailOptions;
    expect(asRecord(options.from)).toEqual({
      name: "Acme Support",
      address: "hello@example.com",
    });
    expect(asRecord(options.envelope).from).toBe("hello@example.com");
  });

  test("no display name: From is the bare address", async () => {
    await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      text: "x",
      messageId: MID,
    });
    expect(captured[0]!.mailOptions.from).toBe("hello@example.com");
  });

  test("HTML only: every transaction gets the wrapped HTML and a derived text part", async () => {
    mxResolver = async (domain) => [{ exchange: `mx.${domain}`, priority: 10 }];
    await sendMail({
      from: "hello@example.com",
      to: "a@one.example, b@two.example",
      subject: "test",
      html: '<p>Hello <a href="https://example.com/x">there</a></p>',
      messageId: MID,
    });
    expect(captured).toHaveLength(2);
    for (const { mailOptions } of captured) {
      expect(mailOptions.text).toBe("Hello there (https://example.com/x)");
      expect(String(mailOptions.html)).toStartWith("<!DOCTYPE html><html><head>");
      expect(String(mailOptions.html)).toContain(
        '<p>Hello <a href="https://example.com/x">',
      );
    }
  });

  test("the caller's text and a full document are sent as given", async () => {
    await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      html: "<html><body><p>Hi</p></body></html>",
      text: "My text",
      messageId: MID,
    });
    expect(captured[0]!.mailOptions.text).toBe("My text");
    expect(captured[0]!.mailOptions.html).toBe("<html><body><p>Hi</p></body></html>");
  });

  test("transactional: no List-Unsubscribe, even with one-click options", async () => {
    await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      text: "x",
      messageId: MID,
      category: "transactional",
      unsubscribe: { url: "https://example.com/u/t", mailto: null },
    });
    const headers = captured[0]!.mailOptions.headers;
    const record = headers === undefined ? {} : asRecord(headers);
    expect(record["List-Unsubscribe"]).toBeUndefined();
    expect(record["List-Unsubscribe-Post"]).toBeUndefined();
  });

  test("BunMail's own automatic mail carries no List-Unsubscribe", async () => {
    await sendMail({
      from: "system@example.com",
      to: "user@example.org",
      subject: "Invitation",
      text: "x",
      messageId: MID,
      autoSubmitted: true,
    });
    const record = asRecord(captured[0]!.mailOptions.headers);
    expect(record["List-Unsubscribe"]).toBeUndefined();
    expect(record["Auto-Submitted"]).toBe("auto-generated");
  });
});

describe("sendMail: custom headers (#177)", () => {
  test("passes stored custom headers to nodemailer next to List-Unsubscribe", async () => {
    await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      messageId: MID,
      headers: { "X-Correlation-Id": "abc", "In-Reply-To": "<p@example.com>" },
    });
    expect(asRecord(captured[0]!.mailOptions.headers)).toEqual({
      "X-Correlation-Id": "abc",
      "In-Reply-To": "<p@example.com>",
      "List-Unsubscribe": "<mailto:unsubscribe@example.com>",
    });
  });

  test("drops stored headers that break the rules, so they never override BunMail's", async () => {
    /** A row written without createEmail (manual insert, future bug). */
    await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      messageId: MID,
      headers: {
        "X-Ok": "1",
        "X-Inj": "v\r\nBcc: victim@example.com",
        "list-unsubscribe": "<mailto:evil@example.com>",
        "message-id": "<evil@example.com>",
        "X-BunMail-Internal": "x",
      },
    });
    expect(asRecord(captured[0]!.mailOptions.headers)).toEqual({
      "X-Ok": "1",
      "List-Unsubscribe": "<mailto:unsubscribe@example.com>",
    });
    expect(captured[0]!.mailOptions.messageId).toBe(MID);
  });

  test("every MX group gets the same custom headers", async () => {
    mxResolver = async (domain) => [{ exchange: `mx.${domain}`, priority: 10 }];
    await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      cc: "other@example.net",
      subject: "test",
      messageId: MID,
      headers: { "X-Correlation-Id": "abc" },
    });
    expect(captured).toHaveLength(2);
    for (const send of captured) {
      expect(asRecord(send.mailOptions.headers)["X-Correlation-Id"]).toBe("abc");
    }
  });
});

describe("sendMail: DKIM signing (#345)", () => {
  test("signs with BunMail's signer and hands nodemailer the signed bytes as `raw`", async () => {
    await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      text: "hi",
      messageId: MID,
      dkim: DKIM,
    });
    const options = captured[0]!.mailOptions;
    /** Nodemailer neither composes nor signs: no `dkim`, no header fields, only `raw`. */
    expect(options.dkim).toBeUndefined();
    expect(options.from).toBeUndefined();
    expect(asRecord(options.envelope)).toEqual({
      from: "hello@example.com",
      to: ["user@example.org"],
    });
    expect(options.disableFileAccess).toBe(true);
    expect(options.disableUrlAccess).toBe(true);
    const raw = rawOf(captured[0]!);
    expect(raw.toString("latin1")).toStartWith("DKIM-Signature: v=1; a=rsa-sha256;");
    expect(await verifyRaw(raw)).toEqual(["pass"]);
    /** One-click unsubscribe (RFC 8058) needs the Post header signed, over-signed here. */
    expect(signedNames(raw)).toContain("list-unsubscribe-post");
  });

  test("omits DKIM when not provided", async () => {
    await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      messageId: MID,
    });
    expect(captured[0]!.mailOptions.dkim).toBeUndefined();
    expect(captured[0]!.mailOptions.raw).toBeUndefined();
    expect(captured[0]!.mailOptions.from).toBe("hello@example.com");
  });

  test("a key that cannot sign: throws DkimSigningFailedError before any DNS lookup or transport, never unsigned", async () => {
    const errorSpy = spyOn(logger, "error");
    const resolved: string[] = [];
    mxResolver = async (domain) => {
      resolved.push(domain);
      return [{ exchange: "mx.example.org", priority: 10 }];
    };
    try {
      let thrown: unknown;
      try {
        await sendMail({
          from: "hello@example.com",
          to: "user@example.org",
          subject: "test",
          messageId: MID,
          dkim: {
            domainName: "example.com",
            keySelector: "bunmail",
            privateKey: "-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----",
          },
        });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(DkimSigningFailedError);
      /** Nothing reached the transport, signed or not, and no MX was even looked up. */
      expect(captured).toHaveLength(0);
      expect(createTransportMock).not.toHaveBeenCalled();
      expect(resolved).toEqual([]);
      const call = errorSpy.mock.calls.find(([message]) =>
        message.startsWith("DKIM signing failed"),
      );
      expect(call).toBeDefined();
      expect(JSON.stringify(call)).not.toContain("FAKE");
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("a message that cannot be composed, with a key, ends as it does without one: retry, no hold, no DKIM error", async () => {
    /** Without a key: nodemailer composes and fails inside the transport. */
    sendBehaviour = () => new Error("compose boom");
    const withoutKey = await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      messageId: MID,
    });
    sendBehaviour = null;
    captured.length = 0;
    createTransportMock.mockClear();

    /** With a key: BunMail composes first and the same error fails the transaction. */
    const compile = spyOn(MailComposer.prototype, "compile").mockImplementation(() => {
      throw new Error("compose boom");
    });
    const errorSpy = spyOn(logger, "error");
    errorSpy.mockClear();
    try {
      const withKey = await sendMail({
        from: "hello@example.com",
        to: "user@example.org",
        subject: "test",
        messageId: MID,
        dkim: DKIM,
      });
      const pick = (group: DeliveryGroup | undefined) => ({
        status: group?.status,
        attempts: group?.attempts,
        lastError: group?.lastError,
      });
      expect(pick(withKey.deliveryState["example.org"])).toEqual(
        pick(withoutKey.deliveryState["example.org"]),
      );
      expect(withKey.deliveryState["example.org"]?.status).toBe("retry");
      expect(withKey.deliveryState["example.org"]?.lastError).toContain("compose boom");
      /** Nothing reached a transport, and it was not reported as a DKIM failure. */
      expect(createTransportMock).not.toHaveBeenCalled();
      const messages = errorSpy.mock.calls.map(([message]) => message);
      expect(messages).toContain("Message could not be composed");
      expect(messages.some((m) => m.startsWith("DKIM signing failed"))).toBe(false);
    } finally {
      compile.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

describe("sendMail: fundamental error paths", () => {
  test("throws when no recipient parses as a valid email", async () => {
    let thrown: unknown;
    try {
      await sendMail({
        from: "hello@example.com",
        to: "not-an-email",
        subject: "test",
        messageId: MID,
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).toHaveProperty(
      "message",
      expect.stringMatching(/No valid recipients/),
    );
  });

  test("a domain with no MX and no address records is a terminal `failed` group (#250)", async () => {
    /** No MX records and no A/AAAA either (the mock answers none): no
     *  implicit MX, nothing to retry against. Not a throw: the entry is
     *  in the state for the operator, keyed by its domain. */
    mxResult = [];
    const result = await sendMail({
      from: "hello@example.com",
      to: "user@nomx.test",
      subject: "test",
      messageId: MID,
    });
    expect(createTransportMock).not.toHaveBeenCalled();
    const entry = result.deliveryState["nomx.test"];
    expect(entry).toBeDefined();
    expect(entry!.status).toBe("failed");
    expect(entry!.recipients).toEqual(["user@nomx.test"]);
    expect(entry!.lastError).toBe("nomx.test: domain has no MX or address records");
    expect(entry!.failureKind).toBeUndefined();
  });

  test("a temporary DNS failure leaves the group in `retry`, resolved again next time (#250)", async () => {
    mxResult = Object.assign(new Error("queryMx ESERVFAIL flaky.test"), {
      code: "ESERVFAIL",
    });
    const first = await sendMail({
      from: "hello@example.com",
      to: "user@flaky.test",
      subject: "test",
      messageId: MID,
    });
    expect(createTransportMock).not.toHaveBeenCalled();
    expect(first.deliveryState["flaky.test"]).toMatchObject({
      status: "retry",
      attempts: 1,
      lastError: "flaky.test: MX lookup failed temporarily (ESERVFAIL); will retry",
    });

    mxResult = [{ exchange: "mx.flaky.test", priority: 10 }];
    const second = await sendMail({
      from: "hello@example.com",
      to: "user@flaky.test",
      subject: "test",
      messageId: MID,
      existingState: first.deliveryState,
    });
    expect(mxOf(captured[0]!.transportConfig)).toBe("mx.flaky.test");
    expect(second.deliveryState["flaky.test"]).toMatchObject({
      status: "sent",
      attempts: 2,
      mxHost: "mx.flaky.test",
    });
  });
});

describe("sendMail: return value", () => {
  test("messageId in the result matches the canonical id the caller passed", async () => {
    const result = await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      messageId: MID,
    });
    expect(result.messageId).toBe(MID);
    expect(captured[0]!.mailOptions.messageId).toBe(MID);
  });

  test("first-send state for a single group reaches `sent`", async () => {
    const result = await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      messageId: MID,
    });
    const groups = Object.values(result.deliveryState);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.status).toBe("sent");
    expect(groups[0]!.recipients).toEqual(["user@example.org"]);
    expect(groups[0]!.attempts).toBe(1);
    expect(typeof groups[0]!.deliveredAt).toBe("string");
  });
});

describe("sendMail: multi-MX (#87)", () => {
  test("groups recipients by destination MX and submits once per group", async () => {
    mxResolver = (domain) =>
      Promise.resolve([{ exchange: `smtp.${domain}`, priority: 10 }]);

    await sendMail({
      from: "hello@example.com",
      to: "alice@gmail.com",
      cc: "bob@outlook.com",
      subject: "test",
      messageId: MID,
    });

    expect(captured).toHaveLength(2);
    const hosts = captured
      .map((c) => mxOf(c.transportConfig))
      .toSorted((a, b) => a.localeCompare(b));
    expect(hosts).toEqual(["smtp.gmail.com", "smtp.outlook.com"]);
  });

  test("each group's envelope.to contains only its own recipients", async () => {
    mxResolver = (domain) =>
      Promise.resolve([{ exchange: `smtp.${domain}`, priority: 10 }]);

    await sendMail({
      from: "hello@example.com",
      to: "alice@gmail.com",
      cc: "bob@outlook.com",
      subject: "test",
      messageId: MID,
    });

    const gmailSend = captured.find((c) => mxOf(c.transportConfig) === "smtp.gmail.com")!;
    const outlookSend = captured.find(
      (c) => mxOf(c.transportConfig) === "smtp.outlook.com",
    )!;
    expect(asRecord(gmailSend.mailOptions.envelope).to).toEqual(["alice@gmail.com"]);
    expect(asRecord(outlookSend.mailOptions.envelope).to).toEqual(["bob@outlook.com"]);
  });

  test("every group's message headers carry the original full recipient list", async () => {
    mxResolver = (domain) =>
      Promise.resolve([{ exchange: `smtp.${domain}`, priority: 10 }]);

    await sendMail({
      from: "hello@example.com",
      to: "alice@gmail.com",
      cc: "bob@outlook.com",
      subject: "test",
      messageId: MID,
    });

    for (const c of captured) {
      expect(c.mailOptions.to).toBe("alice@gmail.com");
      expect(c.mailOptions.cc).toBe("bob@outlook.com");
    }
  });

  test("BCC recipients appear in envelope but never in headers", async () => {
    mxResolver = (domain) =>
      Promise.resolve([{ exchange: `smtp.${domain}`, priority: 10 }]);

    await sendMail({
      from: "hello@example.com",
      to: "alice@gmail.com",
      bcc: "hidden@outlook.com",
      subject: "test",
      messageId: MID,
    });

    const outlookSend = captured.find(
      (c) => mxOf(c.transportConfig) === "smtp.outlook.com",
    )!;
    expect(asRecord(outlookSend.mailOptions.envelope).to).toEqual(["hidden@outlook.com"]);
    for (const c of captured) {
      expect(c.mailOptions.bcc).toBeUndefined();
      expect(c.mailOptions.cc).toBeUndefined();
      expect(c.mailOptions.to).toBe("alice@gmail.com");
    }
  });

  test("all groups carry the same canonical Message-ID", async () => {
    mxResolver = (domain) =>
      Promise.resolve([{ exchange: `smtp.${domain}`, priority: 10 }]);

    const result = await sendMail({
      from: "hello@example.com",
      to: "alice@gmail.com, bob@outlook.com",
      subject: "test",
      messageId: MID,
    });

    for (const c of captured) {
      expect(c.mailOptions.messageId).toBe(MID);
    }
    expect(result.messageId).toBe(MID);
  });
});

describe("sendMail: Reply-To (#169)", () => {
  test("sets the Reply-To header on every MX group's message", async () => {
    mxResolver = (domain) =>
      Promise.resolve([{ exchange: `smtp.${domain}`, priority: 10 }]);

    await sendMail({
      from: "no-reply@example.com",
      to: "alice@gmail.com, bob@outlook.com",
      replyTo: "support@example.com, sales@example.com",
      subject: "test",
      messageId: MID,
    });

    expect(captured).toHaveLength(2);
    for (const c of captured) {
      expect(c.mailOptions.replyTo).toBe("support@example.com, sales@example.com");
    }
  });

  test("is a header only: the envelope sender and recipients are unchanged", async () => {
    await sendMail({
      from: "no-reply@example.com",
      to: "alice@gmail.com",
      replyTo: "support@example.com",
      subject: "test",
      messageId: MID,
    });

    const envelope = asRecord(captured[0]!.mailOptions.envelope);
    expect(envelope.from).toBe("no-reply@example.com");
    expect(envelope.to).toEqual(["alice@gmail.com"]);
    expect(captured[0]!.mailOptions.from).toBe("no-reply@example.com");
  });

  test("omits Reply-To when not provided", async () => {
    await sendMail({
      from: "hello@example.com",
      to: "alice@gmail.com",
      subject: "test",
      messageId: MID,
    });

    expect(captured[0]!.mailOptions.replyTo).toBeUndefined();
  });
});

describe("sendMail: per-group outcomes (#97)", () => {
  test("a sender block (5.7.1 blocklist) fails the group and flags it blocked (#246)", async () => {
    mxResolver = (domain) =>
      Promise.resolve([{ exchange: `smtp.${domain}`, priority: 10 }]);
    sendBehaviour = () =>
      new Error("550 5.7.1 Service unavailable; Client host blocked using Spamhaus");

    const result = await sendMail({
      from: "hello@example.com",
      to: "alice@outlook.com",
      subject: "test",
      messageId: MID,
    });

    const group = result.deliveryState["outlook.com"];
    expect(group?.status).toBe("failed");
    expect(group?.blocked).toBe(true);
  });

  test("a network error to an MX on a 5.x.x.x address is retried, not a bounce", async () => {
    mxResolver = (domain) =>
      Promise.resolve([{ exchange: `smtp.${domain}`, priority: 10 }]);
    sendBehaviour = () => new Error("connect ECONNREFUSED 5.6.7.8:25");

    const result = await sendMail({
      from: "hello@example.com",
      to: "alice@outlook.com",
      subject: "test",
      messageId: MID,
    });

    expect(result.deliveryState["outlook.com"]?.status).toBe("retry");
  });

  test("hard 5xx marks the group `failed` (terminal), not `retry`", async () => {
    mxResolver = (domain) =>
      Promise.resolve([{ exchange: `smtp.${domain}`, priority: 10 }]);
    sendBehaviour = () => new Error("550 5.1.1 user unknown");

    const result = await sendMail({
      from: "hello@example.com",
      to: "alice@gmail.com",
      subject: "test",
      messageId: MID,
    });

    const group = result.deliveryState["gmail.com"];
    expect(group).toBeDefined();
    expect(group!.status).toBe("failed");
    expect(group!.attempts).toBe(1);
    expect(group!.lastError).toMatch(/550 5\.1\.1/);
  });

  test("soft 4xx leaves the group in `retry` for the queue to schedule", async () => {
    mxResolver = (domain) =>
      Promise.resolve([{ exchange: `smtp.${domain}`, priority: 10 }]);
    sendBehaviour = () => new Error("421 4.4.5 too many connections");

    const result = await sendMail({
      from: "hello@example.com",
      to: "alice@gmail.com",
      subject: "test",
      messageId: MID,
    });

    const group = result.deliveryState["gmail.com"];
    expect(group!.status).toBe("retry");
    expect(group!.attempts).toBe(1);
    expect(group!.lastError).toMatch(/421/);
  });

  test("mixed outcome: one group sent, the other retry, surfaces both", async () => {
    mxResolver = (domain) =>
      Promise.resolve([{ exchange: `smtp.${domain}`, priority: 10 }]);
    sendBehaviour = (host) =>
      host === "smtp.outlook.com" ? new Error("421 too many") : undefined;

    const result = await sendMail({
      from: "hello@example.com",
      to: "alice@gmail.com",
      cc: "bob@outlook.com",
      subject: "test",
      messageId: MID,
    });

    expect(result.deliveryState["gmail.com"]!.status).toBe("sent");
    expect(result.deliveryState["outlook.com"]!.status).toBe("retry");
  });
});

describe("sendMail: MX failover (#250)", () => {
  beforeEach(() => {
    mxResult = [
      { exchange: "mx2.example.org", priority: 20 },
      { exchange: "mx1.example.org", priority: 10 },
    ];
  });

  test("a connection error on the preferred MX: the next one delivers", async () => {
    sendBehaviour = (host) =>
      host === "mx1.example.org"
        ? new Error("connect ECONNREFUSED 203.0.113.10:25")
        : undefined;
    const result = await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      messageId: MID,
    });
    expect(captured.map((c) => mxOf(c.transportConfig))).toEqual([
      "mx1.example.org",
      "mx2.example.org",
    ]);
    expect(result.deliveryState["example.org"]).toMatchObject({
      status: "sent",
      attempts: 1,
      mxHost: "mx2.example.org",
    });
  });

  test("a 550 from the preferred MX is final: no failover", async () => {
    sendBehaviour = () =>
      Object.assign(new Error("Recipient command failed: 550 5.1.1 user unknown"), {
        responseCode: 550,
        response: "550 5.1.1 user unknown",
      });
    const result = await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      messageId: MID,
    });
    expect(captured.map((c) => mxOf(c.transportConfig))).toEqual(["mx1.example.org"]);
    expect(result.deliveryState["example.org"]).toMatchObject({
      status: "failed",
      failureKind: "hard",
      failureCode: "5.1.1",
      mxHost: "mx1.example.org",
    });
  });
});

describe("sendMail: per-recipient RCPT outcomes (#250)", () => {
  /** Nodemailer's error for one refused recipient. */
  function refusal(recipient: string, reply: string): Error {
    return Object.assign(new Error(`Recipient command failed: ${reply}`), {
      recipient,
      responseCode: Number(reply.slice(0, 3)),
      response: reply,
    });
  }

  test("accepted recipients are sent; each refused one gets its own entry and code", async () => {
    sendInfo = () => ({
      accepted: ["alice@example.org"],
      rejected: ["Bob@example.org", "carol@example.org"],
      rejectedErrors: [
        refusal("Bob@example.org", "450 4.2.1 mailbox busy"),
        refusal("carol@example.org", "550 5.1.1 user unknown"),
      ],
    });
    const first = await sendMail({
      from: "hello@example.com",
      to: "alice@example.org, bob@example.org",
      cc: "carol@example.org",
      subject: "test",
      messageId: MID,
    });
    expect(captured).toHaveLength(1);
    expect(first.deliveryState["example.org"]).toMatchObject({
      status: "sent",
      recipients: ["alice@example.org"],
      attempts: 1,
    });
    expect(first.deliveryState["example.org#1"]).toMatchObject({
      status: "retry",
      recipients: ["bob@example.org"],
      failureKind: "soft",
      failureCode: "4.2.1",
      attempts: 1,
      domain: "example.org",
    });
    expect(first.deliveryState["example.org#2"]).toMatchObject({
      status: "failed",
      recipients: ["carol@example.org"],
      failureKind: "hard",
      failureCode: "5.1.1",
    });

    /** Next attempt: only the 4xx recipient goes out, alone. */
    captured.length = 0;
    sendInfo = null;
    const second = await sendMail({
      from: "hello@example.com",
      to: "alice@example.org, bob@example.org",
      cc: "carol@example.org",
      subject: "test",
      messageId: MID,
      existingState: first.deliveryState,
    });
    expect(captured).toHaveLength(1);
    expect(asRecord(captured[0]!.mailOptions.envelope).to).toEqual(["bob@example.org"]);
    expect(second.deliveryState["example.org#1"]).toMatchObject({
      status: "sent",
      attempts: 2,
    });
    expect(second.deliveryState["example.org"]?.attempts).toBe(1);
  });

  test("a send whose info lists no refusals marks every recipient sent", async () => {
    sendInfo = () => ({
      accepted: ["alice@example.org", "bob@example.org"],
      rejected: [],
    });
    const result = await sendMail({
      from: "hello@example.com",
      to: "alice@example.org, bob@example.org",
      subject: "test",
      messageId: MID,
    });
    expect(Object.keys(result.deliveryState)).toEqual(["example.org"]);
    expect(result.deliveryState["example.org"]?.recipients).toHaveLength(2);
  });
});

describe("sendMail: stateful retry (#97)", () => {
  test("when existingState contains a `sent` group, the mailer skips it", async () => {
    mxResolver = (domain) =>
      Promise.resolve([{ exchange: `smtp.${domain}`, priority: 10 }]);
    /** First attempt: gmail succeeds, outlook 4xx. */
    sendBehaviour = (host) =>
      host === "smtp.outlook.com" ? new Error("421 too many") : undefined;

    const first = await sendMail({
      from: "hello@example.com",
      to: "alice@gmail.com",
      cc: "bob@outlook.com",
      subject: "test",
      messageId: MID,
    });
    expect(captured).toHaveLength(2);
    captured.length = 0;

    /** Retry pass: outlook now accepts. We pass the prior state so
     *  the mailer should skip gmail entirely (no duplicate). */
    sendBehaviour = null;
    const second = await sendMail({
      from: "hello@example.com",
      to: "alice@gmail.com",
      cc: "bob@outlook.com",
      subject: "test",
      messageId: MID,
      existingState: first.deliveryState,
    });

    /** Only ONE captured send this attempt: the outlook one. */
    expect(captured).toHaveLength(1);
    expect(mxOf(captured[0]!.transportConfig)).toBe("smtp.outlook.com");

    /** Final state: both groups sent, gmail's attempt count unchanged
     *  from attempt 1 because we never re-tried it. */
    expect(second.deliveryState["gmail.com"]!.status).toBe("sent");
    expect(second.deliveryState["gmail.com"]!.attempts).toBe(1);
    expect(second.deliveryState["outlook.com"]!.status).toBe("sent");
    expect(second.deliveryState["outlook.com"]!.attempts).toBe(2);
  });

  test("a retry pass with all groups already sent is a no-op", async () => {
    mxResolver = (domain) =>
      Promise.resolve([{ exchange: `smtp.${domain}`, priority: 10 }]);
    const first = await sendMail({
      from: "hello@example.com",
      to: "alice@gmail.com",
      subject: "test",
      messageId: MID,
    });
    captured.length = 0;

    /** Pass back the all-sent state; mailer should send nothing. */
    const second = await sendMail({
      from: "hello@example.com",
      to: "alice@gmail.com",
      subject: "test",
      messageId: MID,
      existingState: first.deliveryState,
    });

    expect(captured).toHaveLength(0);
    expect(second.deliveryState).toEqual(first.deliveryState);
  });

  test("synthetic `<dns:...>` entries from rows before #250 are not retried", async () => {
    mxResult = [{ exchange: "now-resolves.test", priority: 10 }];
    const second = await sendMail({
      from: "hello@example.com",
      to: "user@nomx.test",
      subject: "test",
      messageId: MID,
      existingState: {
        "<dns:nomx.test>": {
          status: "failed",
          recipients: ["user@nomx.test"],
          attempts: 0,
          lastError: "No MX records found for domain: nomx.test",
        },
      },
    });
    expect(captured).toHaveLength(0);
    expect(second.deliveryState["<dns:nomx.test>"]!.status).toBe("failed");
  });

  test("a pending entry from before #250, keyed by its MX, is routed by its domain", async () => {
    mxResolver = (domain) =>
      Promise.resolve([{ exchange: `new-mx.${domain}`, priority: 10 }]);
    const result = await sendMail({
      from: "hello@example.com",
      to: "a@one.test, b@two.test",
      subject: "test",
      messageId: MID,
      existingState: {
        "shared-mx.test": {
          status: "retry",
          recipients: ["a@one.test", "b@two.test"],
          attempts: 1,
        },
      },
    });
    expect(captured.map((c) => mxOf(c.transportConfig))).toEqual([
      "new-mx.one.test",
      "new-mx.two.test",
    ]);
    expect(result.deliveryState["shared-mx.test|one.test"]).toMatchObject({
      status: "sent",
      recipients: ["a@one.test"],
      domain: "one.test",
      mxHost: "new-mx.one.test",
      attempts: 2,
    });
    expect(result.deliveryState["shared-mx.test|two.test"]?.status).toBe("sent");
  });
});

describe("sendMail: outbound SSRF guard on MX hosts", () => {
  test("never connects to an MX host that resolves to a private address", async () => {
    lookupResult = [{ address: "10.0.0.5", family: 4 }];

    const result = await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      messageId: MID,
    });

    expect(createTransportMock).not.toHaveBeenCalled();
    const group = result.deliveryState["example.org"]!;
    expect(group.status).toBe("retry");
    expect(group.lastError).toContain("non-public address");
    /** The internal address is not echoed back to the API caller. */
    expect(group.lastError).not.toContain("10.0.0.5");
  });

  test("refuses when any of several addresses is private", async () => {
    lookupResult = [
      { address: "198.51.100.7", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ];

    await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      messageId: MID,
    });

    expect(createTransportMock).not.toHaveBeenCalled();
  });

  test("prefers an IPv4 address when the host has both families", async () => {
    lookupResult = [
      { address: "2001:db8::25", family: 6 },
      { address: MX_IP, family: 4 },
    ];

    await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject: "test",
      messageId: MID,
    });

    expect(captured[0]!.transportConfig.host).toBe(MX_IP);
  });
});

describe("sendMail: signed per-recipient return paths (#236)", () => {
  const EMAIL_ID = "msg_0123456789abcdef01234567";
  const TO = "alice@example.org, bob@example.org";
  const CC = "carol@example.org";
  const BCC = "dave@example.org";

  /** The envelope of a captured send. */
  function envelopeOf(c: CapturedSend): { from: unknown; to: unknown } {
    const envelope = asRecord(c.mailOptions.envelope);
    return { from: envelope.from, to: envelope.to };
  }

  /** The recipient a return path verifies for against this email, or null. */
  function verifiedRecipient(address: unknown): string | null {
    if (typeof address !== "string") return null;
    const parsed = parseReturnPath(address);
    if (!parsed || parsed.emailId !== EMAIL_ID || parsed.domain !== "example.com")
      return null;
    const recipient = recipientOrder(TO, CC, BCC)[parsed.index];
    if (recipient === undefined) return null;
    return returnPathMacMatches(
      { emailId: EMAIL_ID, index: parsed.index, recipient },
      parsed.mac,
    )
      ? recipient
      : null;
  }

  test("each recipient is its own transaction with its own verified return path", async () => {
    const result = await sendMail({
      from: "hello@example.com",
      to: TO,
      cc: CC,
      bcc: BCC,
      subject: "test",
      messageId: MID,
      dkim: DKIM,
      returnPath: { emailId: EMAIL_ID },
    });

    expect(captured).toHaveLength(4);
    const froms = new Set<unknown>();
    const firstRaw = rawOf(captured[0]!);
    for (const c of captured) {
      const { from, to } = envelopeOf(c);
      /** Only its own recipient, and a return path naming exactly that recipient. */
      expect(Array.isArray(to) && to.length === 1).toBe(true);
      expect(verifiedRecipient(from)).toBe(Array.isArray(to) ? String(to[0]) : "");
      froms.add(from);
      /**
       * Every transaction carries the same DKIM-signed message (#345): From is
       * the sender, To/Cc are the full lists, no Bcc, List-Unsubscribe kept.
       */
      const raw = rawOf(c);
      expect(raw.equals(firstRaw)).toBe(true);
      const header = raw.toString("latin1").split("\r\n\r\n")[0] ?? "";
      expect(header).toContain("\r\nFrom: hello@example.com\r\n");
      expect(header).toContain(`\r\nTo: ${TO}\r\n`);
      expect(header).toContain(`\r\nCc: ${CC}\r\n`);
      expect(header).not.toMatch(/^Bcc:/im);
      expect(header).toContain(
        "\r\nList-Unsubscribe: <mailto:unsubscribe@example.com>\r\n",
      );
    }
    expect(await verifyRaw(firstRaw)).toEqual(["pass"]);
    expect(froms.size).toBe(4);

    /** One pooled single-connection transport for the MX, closed afterwards. */
    expect(createTransportMock).toHaveBeenCalledTimes(1);
    const cfg = captured[0]!.transportConfig;
    expect(cfg.pool).toBe(true);
    expect(cfg.maxConnections).toBe(1);
    expect(cfg.maxRequeues).toBe(0);
    expect(closedTransports).toBe(1);

    /** One state entry per recipient, keyed by domain and recipient index (#250). */
    expect(Object.keys(result.deliveryState)).toEqual([
      "example.org#0",
      "example.org#1",
      "example.org#2",
      "example.org#3",
    ]);
    for (const group of Object.values(result.deliveryState)) {
      expect(group.status).toBe("sent");
      expect(group.mxHost).toBe("mx.example.org");
      expect(group.recipients).toHaveLength(1);
    }
  });

  test("a single-recipient email is one transaction, keyed by its domain", async () => {
    const result = await sendMail({
      from: "hello@example.com",
      to: "alice@example.org",
      subject: "test",
      messageId: MID,
      returnPath: { emailId: EMAIL_ID },
    });

    expect(captured).toHaveLength(1);
    expect(verifiedRecipient(envelopeOf(captured[0]!).from)).toBe("alice@example.org");
    /** Every session is one pooled connection, closed afterwards (#250). */
    expect(captured[0]!.transportConfig.pool).toBe(true);
    expect(closedTransports).toBe(1);
    expect(Object.keys(result.deliveryState)).toEqual(["example.org"]);
  });

  test("without a return path: one transaction per MX, envelope sender is From", async () => {
    const result = await sendMail({
      from: "hello@example.com",
      to: TO,
      cc: CC,
      bcc: BCC,
      subject: "test",
      messageId: MID,
    });

    expect(captured).toHaveLength(1);
    expect(envelopeOf(captured[0]!)).toEqual({
      from: "hello@example.com",
      to: [
        "alice@example.org",
        "bob@example.org",
        "carol@example.org",
        "dave@example.org",
      ],
    });
    expect(captured[0]!.transportConfig.pool).toBe(true);
    expect(closedTransports).toBe(1);
    expect(Object.keys(result.deliveryState)).toEqual(["example.org"]);
  });

  test("failures are classified per recipient: hard, soft and sent side by side", async () => {
    sendBehaviour = (_host, opts) => {
      const to = asRecord(opts.envelope).to;
      const rcpt = Array.isArray(to) ? String(to[0]) : "";
      if (rcpt === "bob@example.org") return new Error("550 5.1.1 user unknown");
      if (rcpt === "carol@example.org") return new Error("451 4.7.1 try again later");
      return undefined;
    };

    const result = await sendMail({
      from: "hello@example.com",
      to: TO,
      cc: CC,
      subject: "test",
      messageId: MID,
      returnPath: { emailId: EMAIL_ID },
    });

    const state = result.deliveryState;
    expect(state["example.org#0"]).toMatchObject({
      status: "sent",
      recipients: ["alice@example.org"],
    });
    expect(state["example.org#1"]).toMatchObject({
      status: "failed",
      recipients: ["bob@example.org"],
      failureKind: "hard",
    });
    expect(state["example.org#2"]).toMatchObject({
      status: "retry",
      recipients: ["carol@example.org"],
    });
  });

  test("a retry pass resends only the pending recipient, with its own return path", async () => {
    sendBehaviour = (_host, opts) => {
      const to = asRecord(opts.envelope).to;
      return Array.isArray(to) && to[0] === "bob@example.org"
        ? new Error("421 4.4.5 too many connections")
        : undefined;
    };
    const first = await sendMail({
      from: "hello@example.com",
      to: TO,
      subject: "test",
      messageId: MID,
      returnPath: { emailId: EMAIL_ID },
    });
    expect(first.deliveryState["example.org#1"]!.status).toBe("retry");
    captured.length = 0;
    sendBehaviour = null;

    const second = await sendMail({
      from: "hello@example.com",
      to: TO,
      subject: "test",
      messageId: MID,
      existingState: first.deliveryState,
      returnPath: { emailId: EMAIL_ID },
    });

    expect(captured).toHaveLength(1);
    expect(envelopeOf(captured[0]!).to).toEqual(["bob@example.org"]);
    expect(verifiedRecipient(envelopeOf(captured[0]!).from)).toBe("bob@example.org");
    /** One code path: a lone transaction is a pooled session too (#250). */
    expect(captured[0]!.transportConfig.pool).toBe(true);
    expect(second.deliveryState["example.org#1"]).toMatchObject({
      status: "sent",
      attempts: 2,
    });
  });

  test("a pending group from before return paths were on is split per recipient", async () => {
    const result = await sendMail({
      from: "hello@example.com",
      to: TO,
      subject: "test",
      messageId: MID,
      existingState: {
        "mx.example.org": {
          status: "retry",
          recipients: ["alice@example.org", "bob@example.org"],
          attempts: 1,
        },
      },
      returnPath: { emailId: EMAIL_ID },
    });

    expect(captured).toHaveLength(2);
    expect(captured.map((c) => verifiedRecipient(envelopeOf(c).from))).toEqual([
      "alice@example.org",
      "bob@example.org",
    ]);
    expect(Object.keys(result.deliveryState)).toEqual([
      "mx.example.org#0",
      "mx.example.org#1",
    ]);
    expect(result.deliveryState["mx.example.org#1"]!.attempts).toBe(2);
  });

  test("per-recipient entries from an earlier pass still go to their MX without return paths", async () => {
    await sendMail({
      from: "hello@example.com",
      to: TO,
      subject: "test",
      messageId: MID,
      existingState: {
        "mx.example.org#1": {
          status: "retry",
          recipients: ["bob@example.org"],
          attempts: 1,
          mxHost: "mx.example.org",
        },
      },
    });

    expect(captured).toHaveLength(1);
    expect(mxOf(captured[0]!.transportConfig)).toBe("mx.example.org");
    expect(envelopeOf(captured[0]!)).toEqual({
      from: "hello@example.com",
      to: ["bob@example.org"],
    });
  });

  test("recipients on different MXs each get their own transport and return path", async () => {
    mxResolver = (domain) =>
      Promise.resolve([{ exchange: `smtp.${domain}`, priority: 10 }]);

    await sendMail({
      from: "hello@example.com",
      to: "alice@gmail.com",
      cc: "bob@outlook.com",
      subject: "test",
      messageId: MID,
      returnPath: { emailId: EMAIL_ID },
    });

    expect(captured).toHaveLength(2);
    const fromsByHost = new Map(
      captured.map((c) => [mxOf(c.transportConfig), envelopeOf(c).from]),
    );
    expect(parseReturnPath(String(fromsByHost.get("smtp.gmail.com")))?.index).toBe(0);
    expect(parseReturnPath(String(fromsByHost.get("smtp.outlook.com")))?.index).toBe(1);
  });
});

/**
 * Trace spans of a send (#363): under the queue's root span, one
 * `mx.deliver` per MX group and one `mx.session` per connection tried,
 * with host names, TLS and counts, never an address. Read back from an
 * in-memory exporter installed through the real setup.
 */
describe("sendMail: trace spans (#363)", () => {
  const exporter = new InMemorySpanExporter();

  beforeAll(async () => {
    const quiet = spyOn(logger, "info").mockImplementation(() => {});
    await startTracing(
      {
        enabled: true,
        endpoint: "http://collector.invalid:4318/v1/traces",
        serviceName: "bunmail-test",
        sampler: "parentbased_always_on",
        samplerRatio: 1,
      },
      "0.0.0",
      exporter,
    );
    quiet.mockRestore();
  });

  afterAll(async () => {
    await stopTracing();
  });

  beforeEach(() => {
    exporter.reset();
    mxResult = [
      { exchange: "mx2.example.org", priority: 20 },
      { exchange: "mx1.example.org", priority: 10 },
    ];
  });

  /** Sends one email inside a root span, as the queue does. */
  async function sendTraced(): Promise<void> {
    await withSpan("email.send_attempt", { root: true }, () =>
      sendMail({
        from: "hello@example.com",
        to: "alice@example.org, bob@example.org",
        subject: "traced subject",
        text: "traced body",
        messageId: MID,
      }),
    );
  }

  test("the group and each session tried nest under the attempt, with hosts, TLS and counts", async () => {
    sessionTls = "starttls";
    sendBehaviour = (host) =>
      host === "mx1.example.org"
        ? new Error("connect ECONNREFUSED 203.0.113.10:25")
        : undefined;
    await sendTraced();

    const spans = exporter.getFinishedSpans();
    const root = spans.find((s) => s.name === "email.send_attempt");
    const group = spans.find((s) => s.name === "mx.deliver");
    const sessions = spans.filter((s) => s.name === "mx.session");
    expect(group?.parentSpanContext?.spanId).toBe(root?.spanContext().spanId);
    expect(sessions).toHaveLength(2);
    for (const session of sessions) {
      expect(session.kind).toBe(SpanKind.CLIENT);
      expect(session.parentSpanContext?.spanId).toBe(group?.spanContext().spanId);
    }
    expect(sessions.map((s) => s.attributes["server.address"])).toEqual([
      "mx1.example.org",
      "mx2.example.org",
    ]);
    expect(sessions[0]?.status.code).toBe(SpanStatusCode.ERROR);
    expect(sessions[1]?.attributes["bunmail.mx.tls"]).toBe("starttls");
    expect(group?.attributes).toMatchObject({
      "bunmail.mx.recipient_count": 2,
      "bunmail.mx.transaction_count": 1,
      "server.address": "mx2.example.org",
      "bunmail.mx.tls": "starttls",
      "bunmail.mx.delivered": 1,
      "bunmail.mx.failed": 0,
    });
    expect(group?.status.code).toBe(SpanStatusCode.UNSET);
  });

  test("no address, subject or body in any span, a quoted recipient in a reply included", async () => {
    sendBehaviour = () =>
      Object.assign(new Error("550 5.1.1 <alice@example.org>: user unknown"), {
        responseCode: 550,
        response: "550 5.1.1 <alice@example.org>: user unknown",
      });
    await sendTraced();

    const spans = exporter.getFinishedSpans();
    const group = spans.find((s) => s.name === "mx.deliver");
    expect(group?.status.code).toBe(SpanStatusCode.ERROR);
    expect(group?.status.message).toContain("a***@example.org");
    const shipped = JSON.stringify(
      spans.map((s) => ({
        attributes: s.attributes,
        events: s.events,
        status: s.status,
      })),
    );
    for (const text of [
      "alice@example.org",
      "bob@example.org",
      "hello@example.com",
      "traced subject",
      "traced body",
    ]) {
      expect(shipped).not.toContain(text);
    }
  });
});

/**
 * No message content in the logs (#481): the send line carried the
 * subject, and the inbound notification's subject is `New email for
 * <address>`, so the recipient reached the logs even with
 * `LOG_REDACT_PII=true`. The logger is spied, not mocked: the assertions
 * read the raw arguments of every call, so they check the call sites,
 * not the logger's own redaction.
 */
describe("sendMail: no message content in the logs (#481)", () => {
  /** In the subject, body, attachment name and a header value of a send. */
  const TOKEN = "zq7-content-token";
  const SUBJECT_ADDRESS = "subject.only@example.net";

  let spies: ReturnType<typeof spyOn<typeof logger, "info">>[] = [];

  beforeEach(() => {
    spies = (["debug", "info", "warn", "error"] as const).map((level) =>
      spyOn(logger, level).mockImplementation(() => undefined),
    );
  });

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
    spies = [];
  });

  /** Every call the logger received, as one string. */
  function everythingLogged(): string {
    return JSON.stringify(spies.map((spy) => spy.mock.calls));
  }

  test("the send line logs the subject's length, never the subject, body, file name or header value", async () => {
    const subject = `New email for ${SUBJECT_ADDRESS} ${TOKEN}`;
    await sendMail({
      from: "hello@example.com",
      to: "user@example.org",
      subject,
      html: `<p>${TOKEN} html</p>`,
      text: `${TOKEN} text`,
      messageId: MID,
      dkim: DKIM,
      headers: { "X-Correlation-Id": TOKEN },
      attachments: [
        {
          filename: `${TOKEN}.pdf`,
          content: Buffer.from("x"),
          contentType: "application/pdf",
          contentId: null,
        },
      ],
    });

    expect(captured).toHaveLength(1);
    const sending = spies[1]!.mock.calls.find(
      ([message]) => message === "Sending email via SMTP",
    );
    expect(sending?.[1]).toMatchObject({
      subjectLength: subject.length,
      attachmentCount: 1,
      messageId: MID,
    });
    expect(sending?.[1]).not.toHaveProperty("subject");
    const logged = everythingLogged();
    expect(logged).not.toContain(SUBJECT_ADDRESS);
    expect(logged).not.toContain(TOKEN);
  });

  test("an inbound notification never logs the recipient address its subject names", async () => {
    const recipient = "zebra.inbox@example.com";
    const domain: Domain = {
      id: "dom_481",
      workspaceId: "ws_default",
      name: "example.com",
      dkimPrivateKey: null,
      dkimPublicKey: null,
      dkimSelector: "bunmail",
      dkimPendingSelector: null,
      dkimPendingPrivateKey: null,
      dkimPendingPublicKey: null,
      dkimPendingCreatedAt: null,
      dkimPreviousSelector: null,
      dkimPreviousPublicKey: null,
      dkimRotatedAt: null,
      spfVerified: true,
      dkimVerified: true,
      dmarcVerified: true,
      verifiedAt: new Date(),
      lastCheckedAt: null,
      nextCheckAt: null,
      consecutiveFailures: 0,
      lastCheckResult: null,
      unsubscribeEmail: null,
      unsubscribeUrl: null,
      notifyEmail: "owner@example.org",
      trackOpens: false,
      trackClicks: false,
      trackingEpoch: 0,
      mtaStsMode: "none",
      createdAt: new Date(),
      updatedAt: new Date(),
      createdByUserId: null,
    };
    const exists = spyOn(domainService, "domainExistsByName").mockResolvedValue(false);
    const byName = spyOn(domainService, "getDomainByName").mockResolvedValue(domain);
    try {
      await notifyInboundReceived(
        {
          inboundId: "inb_481",
          from: "sender@elsewhere.example.net",
          recipients: [recipient],
          subject: `Original ${TOKEN}`,
          text: `Body ${TOKEN}`,
          headerLines: [],
          returnPath: "sender@elsewhere.example.net",
          sizeBytes: 100,
        },
        { send: sendMail, now: () => Date.now(), throttle: new NotifyThrottle() },
      );
    } finally {
      exists.mockRestore();
      byName.mockRestore();
    }

    /** The notification went out, its subject naming the recipient. */
    expect(captured).toHaveLength(1);
    expect(captured[0]!.mailOptions.subject).toBe(`New email for ${recipient}`);
    expect(
      spies[1]!.mock.calls.some(([message]) => message === "Inbound notification sent"),
    ).toBe(true);
    const logged = everythingLogged();
    expect(logged).not.toContain(recipient);
    expect(logged).not.toContain("New email for");
    expect(logged).not.toContain(TOKEN);
  });
});
