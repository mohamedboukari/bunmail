import { describe, expect, test } from "bun:test";
import { readMailboxSettings } from "../../src/config.ts";

/**
 * The mailbox server's settings (#574): off without them, strict with
 * them, and an error never repeats the secret or the URL.
 */

const SECRET = "0123456789abcdef0123456789abcdef";
const read = (url?: string, secret?: string, workspaceId?: string, imapHost?: string) =>
  readMailboxSettings({ url, secret, workspaceId, imapHost });

describe("readMailboxSettings", () => {
  test("neither the URL nor the secret: no mailbox server", () => {
    expect(read()).toBeNull();
    expect(read("", "")).toBeNull();
    expect(read("  ", " ", "ws_default")).toBeNull();
  });

  test("the origin, the secret and the first workspace by default", () => {
    expect(read(" http://mailbox:8080/ ", ` ${SECRET} `)).toEqual({
      url: "http://mailbox:8080",
      secret: SECRET,
      workspaceId: "ws_default",
      imapHost: null,
    });
    expect(read("https://mailbox.example.com", SECRET, " ws_0a1b2c ")).toEqual({
      url: "https://mailbox.example.com",
      secret: SECRET,
      workspaceId: "ws_0a1b2c",
      imapHost: null,
    });
  });

  test.each([
    ["http://mailbox:8080", undefined],
    [undefined, SECRET],
    ["http://mailbox:8080", " "],
  ])("one without the other refuses to boot (%p, %p)", (url, secret) => {
    expect(() => read(url, secret)).toThrow(/must be set together/);
  });

  test.each([
    "mailbox:8080",
    "mailbox",
    "ftp://mailbox:8080",
    "http://user:pw@mailbox:8080",
    "http://mailbox:8080/api/v1",
    "http://mailbox:8080/?a=1",
    "http://mailbox:8080/#x",
  ])("refuses the URL %p", (url) => {
    expect(() => read(url, SECRET)).toThrow(/MAILBOX_API_URL/);
  });

  test("plain http only to a name or a private address", () => {
    for (const host of ["10.0.0.5", "127.0.0.1", "192.168.1.2", "[fd00::5]", "mailbox"]) {
      expect(read(`http://${host}:8080`, SECRET)?.url).toBe(`http://${host}:8080`);
    }
    for (const host of ["93.184.216.34", "169.254.169.254", "[2606:4700::1111]"]) {
      expect(() => read(`http://${host}:8080`, SECRET)).toThrow(/must use https/);
    }
    expect(read("https://93.184.216.34", SECRET)?.url).toBe("https://93.184.216.34");
  });

  test.each(["short", "a".repeat(31), `${SECRET} x`, `${SECRET}é`, "a".repeat(513)])(
    "refuses the secret %p",
    (secret) => {
      expect(() => read("http://mailbox:8080", secret)).toThrow(/MAILBOX_API_SECRET/);
    },
  );

  test.each(["default", "ws_", "ws_A", "ws_a b", `ws_${"a".repeat(34)}`])(
    "refuses the workspace %p",
    (workspaceId) => {
      expect(() => read("http://mailbox:8080", SECRET, workspaceId)).toThrow(
        /MAILBOX_WORKSPACE_ID/,
      );
    },
  );

  test("the host name mail apps read from", () => {
    const host = (raw: string) =>
      read("http://mailbox:8080", SECRET, undefined, raw)?.imapHost;
    expect(host(" IMAP.Example.com ")).toBe("imap.example.com");
    expect(host("a.co")).toBe("a.co");
    expect(host("mail.xn--p1ai")).toBe("mail.xn--p1ai");
    expect(host("  ")).toBeNull();
    for (const bad of [
      "mail.example.com:993",
      "imaps://mail.example.com",
      "localhost",
      "10.0.0.5",
      "-a.example.com",
      "a..example.com",
      "mail.example.com.",
      `${"a".repeat(64)}.example.com`,
      "mail.example.com</string>",
    ]) {
      expect(() => host(bad)).toThrow(/MAILBOX_IMAP_HOST/);
    }
  });

  test("an error never repeats the secret or the URL", () => {
    const messages: string[] = [];
    for (const [url, secret] of [
      ["http://admin:hunter2-pass@mailbox:8080", SECRET],
      ["http://mailbox:8080", "hunter2-pass"],
      ["hunter2-pass", SECRET],
    ]) {
      try {
        read(url, secret);
      } catch (error: unknown) {
        messages.push(error instanceof Error ? error.message : "");
      }
    }
    expect(messages).toHaveLength(3);
    expect(messages.join()).not.toContain("hunter2");
    expect(messages.join()).not.toContain(SECRET);
  });
});
