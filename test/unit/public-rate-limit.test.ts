import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { publicRateLimiter } from "../../src/pages/lib/public-rate-limit.ts";

/** The request limit of a public page (#574): per client, per window, per limiter. */

const REQUEST = new Request("https://bunmail.example.com/mailbox-setup");
const START = new Date("2026-12-28T12:00:00Z");

beforeEach(() => {
  setSystemTime(START);
});
afterEach(() => {
  setSystemTime();
});

const later = (seconds: number) =>
  setSystemTime(new Date(START.getTime() + seconds * 1_000));

describe("publicRateLimiter", () => {
  test("lets `max` requests through, then says how long to wait", () => {
    const overLimit = publicRateLimiter("test", { max: 2, windowMs: 60_000 });
    expect(overLimit(REQUEST, "192.0.2.1")).toBeNull();
    later(20);
    expect(overLimit(REQUEST, "192.0.2.1")).toBeNull();
    const wait = overLimit(REQUEST, "192.0.2.1") ?? 0;
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(60);
  });

  test("another client has its own count, an IPv6 network shares one", () => {
    const overLimit = publicRateLimiter("test", { max: 1, windowMs: 60_000 });
    expect(overLimit(REQUEST, "192.0.2.1")).toBeNull();
    expect(overLimit(REQUEST, "192.0.2.2")).toBeNull();
    expect(overLimit(REQUEST, "2001:db8:0:1::1")).toBeNull();
    expect(overLimit(REQUEST, "2001:db8:0:1::2")).not.toBeNull();
    expect(overLimit(REQUEST, "2001:db8:0:2::1")).toBeNull();
  });

  test("the client may come back once the window is over", () => {
    const overLimit = publicRateLimiter("test", { max: 1, windowMs: 60_000 });
    overLimit(REQUEST, "192.0.2.1");
    expect(overLimit(REQUEST, "192.0.2.1")).not.toBeNull();
    later(121);
    expect(overLimit(REQUEST, "192.0.2.1")).toBeNull();
  });

  test("two limiters do not share counts", () => {
    const limit = { max: 1, windowMs: 60_000 };
    const [one, two] = [publicRateLimiter("a", limit), publicRateLimiter("b", limit)];
    expect(one(REQUEST, "192.0.2.1")).toBeNull();
    expect(two(REQUEST, "192.0.2.1")).toBeNull();
  });
});
