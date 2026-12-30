/**
 * The raw message of an inbound email is read as bytes (#493): exact for
 * rows that stored them, a UTF-8 re-encoding of the old text column
 * otherwise.
 */
import { describe, expect, test } from "bun:test";
import { rawMessageBytesOf } from "../../src/modules/inbound/services/raw-message.ts";
import { getInboundAttachment } from "../../src/modules/inbound/services/inbound-attachments.service.ts";
import type { InboundEmail } from "../../src/modules/inbound/types/inbound.types.ts";

/** `Grüße` in Windows-1252: `FC` and `DF` are not valid UTF-8 on their own. */
const CP1252_BODY = Buffer.from([0x47, 0x72, 0xfc, 0xdf, 0x65]);

/** A message with a Windows-1252 attachment sent as 8bit, CRLF line ends. */
const RAW = Buffer.concat([
  Buffer.from(
    [
      "From: alice@example.org",
      "To: inbox@sandbox.test",
      "Subject: bytes",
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

/** An inbound row around the two raw-message columns. */
function inbound(
  columns: Pick<InboundEmail, "rawMessage" | "rawMessageBytes">,
): InboundEmail {
  return {
    id: "inb_test",
    workspaceId: "ws_default",
    fromAddress: "alice@example.org",
    toAddress: "inbox@sandbox.test",
    subject: "bytes",
    html: null,
    textContent: null,
    ...columns,
    messageId: null,
    inReplyTo: null,
    references: null,
    inReplyToEmailId: null,
    envelopeRecipients: [],
    envelopeFrom: null,
    remoteIp: null,
    helo: null,
    receivedAt: new Date("2026-12-03"),
    deletedAt: null,
  };
}

describe("rawMessageBytesOf", () => {
  test("the stored bytes come back as they are", () => {
    const bytes = rawMessageBytesOf({ rawMessage: null, rawMessageBytes: RAW });
    expect(bytes?.equals(RAW)).toBe(true);
    expect(bytes?.length).toBe(RAW.length);
  });

  test("the bytes win over the text column", () => {
    const bytes = rawMessageBytesOf({ rawMessage: "old text", rawMessageBytes: RAW });
    expect(bytes?.equals(RAW)).toBe(true);
  });

  test("a plain Uint8Array (not a Buffer) is read without a copy", () => {
    const plain = new Uint8Array(RAW);
    const bytes = rawMessageBytesOf({ rawMessage: null, rawMessageBytes: plain });
    expect(bytes?.equals(RAW)).toBe(true);
    expect(bytes?.buffer).toBe(plain.buffer);
  });

  test("a row from before #493 falls back to its text, re-encoded as UTF-8", () => {
    const bytes = rawMessageBytesOf({
      rawMessage: "Subject: hé\r\n\r\nbody",
      rawMessageBytes: null,
    });
    expect(bytes?.toString("utf-8")).toBe("Subject: hé\r\n\r\nbody");
  });

  test("no raw message at all: null", () => {
    expect(rawMessageBytesOf({ rawMessage: null, rawMessageBytes: null })).toBeNull();
    expect(rawMessageBytesOf({ rawMessage: "", rawMessageBytes: null })).toBeNull();
    expect(
      rawMessageBytesOf({ rawMessage: null, rawMessageBytes: new Uint8Array(0) }),
    ).toBeNull();
  });
});

describe("an 8bit attachment in another charset (#493)", () => {
  test("downloads with its original bytes from a row that stored bytes", async () => {
    const attachment = await getInboundAttachment(
      inbound({ rawMessage: null, rawMessageBytes: RAW }),
      0,
    );
    expect(attachment?.filename).toBe("notes.txt");
    expect(attachment?.content.equals(CP1252_BODY)).toBe(true);
    expect(attachment?.sizeBytes).toBe(CP1252_BODY.length);
  });

  test("is already damaged in a row from before #493 (no backfill possible)", async () => {
    const attachment = await getInboundAttachment(
      inbound({ rawMessage: RAW.toString("utf-8"), rawMessageBytes: null }),
      0,
    );
    /** Still listed and downloadable, with U+FFFD where the bytes were. */
    expect(attachment?.filename).toBe("notes.txt");
    expect(attachment?.content.equals(CP1252_BODY)).toBe(false);
    expect(attachment?.content.includes(Buffer.from("�", "utf-8"))).toBe(true);
  });
});
