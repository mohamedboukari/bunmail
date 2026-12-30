/** Parsing a received message with a bounded cost (#587). */
import { describe, test, expect } from "bun:test";
import { simpleParser } from "mailparser";
import {
  MAX_CONVERTED_LENGTH,
  parseMessage,
} from "../../src/modules/inbound/services/parse-message.ts";

const HEADERS =
  "From: a@example.com\r\nTo: b@example.org\r\nSubject: hello\r\nMIME-Version: 1.0\r\n";

/** One part of a multipart message. */
function part(type: string, body: string): string {
  return `--x\r\nContent-Type: ${type}; charset=utf-8\r\n\r\n${body}\r\n`;
}

function multipart(parts: string[]): Buffer {
  return Buffer.from(
    `${HEADERS}Content-Type: multipart/mixed; boundary=x\r\n\r\n${parts.join("")}--x--\r\n`,
  );
}

function single(type: string, body: string): Buffer {
  return Buffer.from(`${HEADERS}Content-Type: ${type}; charset=utf-8\r\n\r\n${body}\r\n`);
}

/** Lines of `<p>` with at least `length` characters. */
function html(length: number): string {
  const line = `<p>${"word ".repeat(12)}</p>\r\n`;
  return line.repeat(Math.ceil(length / line.length));
}

describe("parseMessage", () => {
  test("a normal message comes out as the library parses it", async () => {
    const raw = multipart([
      part("text/plain", "before"),
      part("text/html", "<p>middle</p>"),
      part("text/plain", "after"),
    ]);
    const [ours, theirs] = [await parseMessage(raw), await simpleParser(raw)];
    expect(ours.text).toBe(theirs.text);
    expect(ours.html).toBe(theirs.html);
    expect(ours.text).toContain("middle");
    expect(String(ours.html)).toContain("after");
  });

  test("a large attachment changes nothing for the text and the HTML", async () => {
    const raw = multipart([
      part("text/plain", "before"),
      part("text/html", "<p>middle</p>"),
      `--x\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=a.pdf\r\n\r\n${"a line of data\r\n".repeat(100_000)}\r\n`,
    ]);
    expect(raw.length).toBeGreaterThan(MAX_CONVERTED_LENGTH);
    const [ours, theirs] = [await parseMessage(raw), await simpleParser(raw)];
    expect(ours.text).toBe(theirs.text);
    expect(ours.html).toBe(theirs.html);
    expect(ours.attachments).toHaveLength(1);
  });

  test("HTML over the limit is kept whole and not converted", async () => {
    const body = html(MAX_CONVERTED_LENGTH * 1.1);
    const parsed = await parseMessage(single("text/html", body));
    expect(String(parsed.html).length).toBeGreaterThan(MAX_CONVERTED_LENGTH);
    expect(parsed.text ?? "").toBe("");
    expect(parsed.subject).toBe("hello");
  });

  test("the limit counts all HTML parts together", async () => {
    const parsed = await parseMessage(
      multipart([
        part("text/plain", "the text part"),
        ...Array.from({ length: 5 }, () => part("text/html", html(250_000))),
      ]),
    );
    expect(String(parsed.html).length).toBeGreaterThan(MAX_CONVERTED_LENGTH);
    expect(parsed.text).toContain("the text part");
    expect(parsed.text).not.toContain("word");
  });

  test("a long text part keeps its text, and is not turned into HTML", async () => {
    const line = `${"word ".repeat(12)}\r\n`;
    const text = line.repeat(Math.ceil((MAX_CONVERTED_LENGTH * 1.1) / line.length));
    const alone = await parseMessage(single("text/plain", text));
    expect(alone.text?.length ?? 0).toBeGreaterThan(MAX_CONVERTED_LENGTH);
    expect(alone.html).toBe(false);

    const mixed = await parseMessage(
      multipart([part("text/html", "<p>short</p>"), part("text/plain", text)]),
    );
    expect(mixed.text).toContain("short");
    expect(mixed.text).toContain("word");
    expect(String(mixed.html)).toContain("short");
    expect(String(mixed.html)).not.toContain("word");
  });

  test("the caller's options stay in force", async () => {
    const raw = Buffer.from(
      `${HEADERS}Content-Type: multipart/related; boundary=x\r\n\r\n` +
        part("text/html", '<img src="cid:logo">') +
        `--x\r\nContent-Type: image/png\r\nContent-ID: <logo>\r\nContent-Transfer-Encoding: base64\r\n\r\n${`${"A".repeat(76)}\r\n`.repeat(15_000)}\r\n--x--\r\n`,
    );
    expect(raw.length).toBeGreaterThan(MAX_CONVERTED_LENGTH);
    expect((await parseMessage(raw, { keepCidLinks: true })).html).toContain("cid:logo");
    expect((await parseMessage(raw)).html).toContain("data:image/png");
  });
});
