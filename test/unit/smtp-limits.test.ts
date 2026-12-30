/** Open sessions and buffered bytes of the SMTP listeners (#587). */
import { describe, test, expect } from "bun:test";
import {
  INBOUND_LIMITS,
  libraryMaxClients,
  OpenSessions,
  ReceiveBuffer,
  SUBMISSION_SESSION_LIMITS,
} from "../../src/modules/inbound/services/smtp-limits.ts";

describe("OpenSessions", () => {
  test("refuses one client at its own limit, and lets others in", () => {
    const sessions = new OpenSessions({ total: 10, perClient: 2 });
    expect(sessions.open("a", "192.0.2.1")).toBeNull();
    expect(sessions.open("b", "192.0.2.1")).toBeNull();
    expect(sessions.open("c", "192.0.2.1")).toBe("client");
    expect(sessions.open("d", "192.0.2.2")).toBeNull();
    expect(sessions.size).toBe(3);
  });

  test("a closed session makes room again", () => {
    const sessions = new OpenSessions({ total: 1, perClient: 1 });
    sessions.open("a", "192.0.2.1");
    expect(sessions.open("b", "192.0.2.2")).toBe("total");
    sessions.close("a");
    expect(sessions.open("c", "192.0.2.1")).toBeNull();
  });

  test("closing a refused, unknown or already closed session changes nothing", () => {
    const sessions = new OpenSessions({ total: 5, perClient: 1 });
    sessions.open("a", "192.0.2.1");
    sessions.open("b", "192.0.2.1");
    sessions.close("b");
    sessions.close("never opened");
    expect(sessions.open("c", "192.0.2.1")).toBe("client");
    sessions.close("a");
    sessions.close("a");
    expect(sessions.size).toBe(0);
    expect(sessions.open("d", "192.0.2.1")).toBeNull();
    expect(sessions.open("e", "192.0.2.1")).toBe("client");
  });

  test("an IPv6 client is its /64, an IPv4-mapped address is its IPv4", () => {
    const sessions = new OpenSessions({ total: 10, perClient: 1 });
    expect(sessions.open("a", "2001:db8:1:2::1")).toBeNull();
    expect(sessions.open("b", "2001:db8:1:2:ffff::9")).toBe("client");
    expect(sessions.open("c", "2001:db8:1:3::1")).toBeNull();
    expect(sessions.open("d", "192.0.2.1")).toBeNull();
    expect(sessions.open("e", "::ffff:192.0.2.1")).toBe("client");
  });

  test("without a limit per client only the total counts", () => {
    const sessions = new OpenSessions({ total: 2, perClient: 1 });
    expect(sessions.open("a", "192.0.2.1", false)).toBeNull();
    expect(sessions.open("b", "192.0.2.1", false)).toBeNull();
    expect(sessions.open("c", "192.0.2.1", false)).toBe("total");
  });
});

describe("ReceiveBuffer", () => {
  const limits = { total: 100, perClient: 60, alwaysAccepted: 10 };

  test("refuses the message that goes over the total", () => {
    const buffer = new ReceiveBuffer(limits);
    expect(buffer.message("192.0.2.1").add(55)).toBe(true);
    const second = buffer.message("192.0.2.2");
    expect(second.add(45)).toBe(true);
    expect(second.add(1)).toBe(false);
  });

  test("refuses the message that goes over the limit of its client", () => {
    const buffer = new ReceiveBuffer(limits);
    buffer.message("192.0.2.1").add(40);
    expect(buffer.message("192.0.2.1").add(21)).toBe(false);
    expect(buffer.message("192.0.2.2").add(21)).toBe(true);
  });

  test("without a limit per client only the total counts", () => {
    const buffer = new ReceiveBuffer(limits);
    const message = buffer.message("192.0.2.1", false);
    expect(message.add(100)).toBe(true);
    expect(message.add(1)).toBe(false);
  });

  test("a small message is accepted while everything is used up", () => {
    const buffer = new ReceiveBuffer(limits);
    buffer.message("192.0.2.1").add(200);
    const small = buffer.message("192.0.2.1");
    expect(small.add(10)).toBe(true);
    expect(small.add(1)).toBe(false);
  });

  test("release gives the bytes back once, and ends the message", () => {
    const buffer = new ReceiveBuffer(limits);
    const kept = buffer.message("192.0.2.1");
    kept.add(20);
    const done = buffer.message("192.0.2.1");
    done.add(30);
    expect(buffer.bytes).toBe(50);
    done.release();
    done.release();
    expect(buffer.bytes).toBe(20);
    expect(done.add(5)).toBe(false);
    expect(buffer.bytes).toBe(20);
    kept.release();
    expect(buffer.bytes).toBe(0);
  });
});

test("the limits leave room for a message of the largest size, and for ours to answer first", () => {
  const largest = 10 * 1024 * 1024;
  expect(INBOUND_LIMITS.buffer.perClient).toBeGreaterThanOrEqual(largest);
  expect(INBOUND_LIMITS.buffer.total).toBeGreaterThan(INBOUND_LIMITS.buffer.perClient);
  for (const limits of [INBOUND_LIMITS.sessions, SUBMISSION_SESSION_LIMITS]) {
    expect(limits.total).toBeGreaterThan(limits.perClient);
    expect(libraryMaxClients(limits)).toBeGreaterThan(limits.total);
  }
});
