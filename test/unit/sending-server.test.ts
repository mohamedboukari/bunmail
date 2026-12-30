import { describe, test, expect } from "bun:test";
import { sendingServerOf } from "../../src/modules/inbound/services/sending-server.ts";

/** A session with the given address, and otherwise ordinary values. */
function session(
  over: Partial<Parameters<typeof sendingServerOf>[0]> = {},
): Parameters<typeof sendingServerOf>[0] {
  return {
    remoteAddress: "203.0.113.5",
    hostNameAppearsAs: "mx.example.net",
    envelope: { mailFrom: { address: "alice@example.net", args: false }, rcptTo: [] },
    ...over,
  };
}

describe("sendingServerOf (#585)", () => {
  test("takes the address, the HELO name and MAIL FROM from the session", () => {
    expect(sendingServerOf(session())).toEqual({
      remoteIp: "203.0.113.5",
      helo: "mx.example.net",
      envelopeFrom: "alice@example.net",
    });
  });

  test.each([
    ["2001:db8::25", "2001:db8::25"],
    ["::ffff:203.0.113.5", "203.0.113.5"],
    ["fe80::1%eth0", "fe80::1"],
    ["", null],
    ["not an address", null],
  ])("address %p is stored as %p", (remoteAddress, expected) => {
    expect(sendingServerOf(session({ remoteAddress })).remoteIp).toBe(expected);
  });

  test("the null sender is an empty string, no MAIL FROM is null", () => {
    const from = (mailFrom: { address: string; args: false } | false): string | null =>
      sendingServerOf(session({ envelope: { mailFrom, rcptTo: [] } })).envelopeFrom;
    expect(from({ address: "", args: false })).toBe("");
    expect(from(false)).toBeNull();
  });

  test("no HELO name is null", () => {
    expect(sendingServerOf(session({ hostNameAppearsAs: "" })).helo).toBeNull();
  });
});
