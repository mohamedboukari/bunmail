import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as client from "../../src/modules/mailboxes/services/mailbox-client.service.ts";
import type { MailboxRefusal } from "../../src/modules/mailboxes/types/mailbox.types.ts";
import { logger } from "../../src/utils/logger.ts";
import { FakeMailboxServer, MAILBOX_SECRET } from "../fixtures/mailbox-server.ts";

/**
 * The client of the mailbox server's management API (#574), over real HTTP:
 * what it sends, how it reads answers, and what it makes of a server that
 * is down, hangs up, redirects or answers something else.
 */

const fake = new FakeMailboxServer();
const server = {
  url: fake.url,
  secret: MAILBOX_SECRET,
  workspaceId: "ws_default",
  imapHost: null,
};
const warn = spyOn(logger, "warn");

beforeEach(() => {
  fake.reset();
  warn.mockClear();
});
afterAll(async () => {
  warn.mockRestore();
  await fake.stop();
});

/** The next requests get this answer. */
function answerWith(answer: () => Response | Promise<Response>): void {
  fake.failure = { answer };
}

const list = () => client.listMailboxes(server);

describe("requests", () => {
  test("each one goes to its path with the secret and only the body it needs", async () => {
    const user = fake.addUser("alice@example.com", [{}]);
    const deviceId = user.devices[0]?.id ?? 0;
    await client.listMailboxes(server);
    await client.listDevices(server, user.id);
    await client.createMailbox(server, "bob@example.com");
    await client.setMailboxActive(server, user.id, false);
    await client.setMailboxActive(server, user.id, true);
    await client.createDevice(server, user.id, "iPad");
    await client.revokeDevice(server, user.id, deviceId);
    await client.deleteMailbox(server, user.id, "alice@example.com");
    const base = `/api/v1/users/${user.id}`;
    expect(fake.seen.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["GET", "/api/v1/users", ""],
      ["GET", `${base}/devices`, ""],
      ["POST", "/api/v1/users", '{"address":"bob@example.com"}'],
      ["POST", `${base}/disable`, ""],
      ["POST", `${base}/enable`, ""],
      ["POST", `${base}/devices`, '{"name":"iPad"}'],
      ["DELETE", `${base}/devices/${deviceId}`, ""],
      ["DELETE", base, '{"address":"alice@example.com"}'],
    ]);
    expect(new Set(fake.seen.map(({ authorization }) => authorization))).toEqual(
      new Set([`Bearer ${MAILBOX_SECRET}`]),
    );
  });
});

describe("answers", () => {
  test("mailboxes and devices, with dates", async () => {
    const lastUsedAt = "2026-12-28T10:00:00Z";
    const user = fake.addUser("alice@example.com", [{ name: "iPhone", lastUsedAt }]);
    user.status = "disabled";
    expect(await list()).toEqual({
      ok: true,
      data: [
        {
          id: user.id,
          address: "alice@example.com",
          active: false,
          createdAt: new Date("2026-12-27T14:04:05Z"),
        },
      ],
    });
    expect(await client.listDevices(server, user.id)).toEqual({
      ok: true,
      data: [
        {
          id: user.devices[0]?.id ?? 0,
          name: "iPhone",
          createdAt: new Date("2026-12-27T14:04:05Z"),
          lastUsedAt: new Date(lastUsedAt),
          revokedAt: null,
          canSend: true,
        },
      ],
    });
  });

  test("a new device comes with its two passwords", async () => {
    const { id } = fake.addUser("alice@example.com");
    const made = await client.createDevice(server, id, "iPhone");
    const deviceId = fake.users[0]?.devices[0]?.id ?? 0;
    expect(made).toEqual({
      ok: true,
      data: {
        id: deviceId,
        name: "iPhone",
        incomingPassword: `imap-pass-${deviceId}`,
        outgoingUserName: "apikey",
        outgoingPassword: `bm_live_smtp${deviceId}`,
      },
    });
  });

  test("a new device without a password is no usable answer", async () => {
    const { id } = fake.addUser("alice@example.com");
    const device = { id: 5, name: "a", createdAt: "2026-12-27T14:04:05Z", canSend: true };
    const full = {
      device,
      imap: { password: "x" },
      smtp: { userName: "u", password: "y" },
    };
    for (const data of [
      { ...full, imap: { password: "" } },
      { ...full, imap: {} },
      { ...full, smtp: { userName: "u" } },
      { ...full, smtp: undefined },
      { ...full, device: undefined },
    ]) {
      answerWith(() => Response.json({ success: true, data }, { status: 201 }));
      expect(await client.createDevice(server, id, "a")).toEqual({
        ok: false,
        reason: "unexpected_answer",
      });
    }
  });

  test("the mailbox server without BunMail made no device", async () => {
    answerWith(() =>
      Response.json({ success: false, code: "BUNMAIL_UNAVAILABLE" }, { status: 502 }),
    );
    expect(await client.createDevice(server, 1, "a")).toEqual({
      ok: false,
      reason: "unreachable",
    });
  });

  test("a change says whether a sending key is still to be stopped", async () => {
    const { id } = fake.addUser("alice@example.com");
    fake.pending = true;
    expect(await client.setMailboxActive(server, id, false)).toEqual({
      ok: true,
      data: { sendingKeyPending: true },
    });
  });

  const refusals: [number, string, MailboxRefusal][] = [
    [404, "USER_NOT_FOUND", "mailbox_not_found"],
    [404, "DEVICE_NOT_FOUND", "device_not_found"],
    [409, "USER_EXISTS", "address_taken"],
    [400, "INVALID_ADDRESS", "invalid_address"],
    [400, "NOT_CONFIRMED", "not_confirmed"],
    [409, "DEVICE_NAME_TAKEN", "device_name_taken"],
    [400, "INVALID_NAME", "invalid_device_name"],
    [409, "USER_DISABLED", "mailbox_disabled"],
  ];
  test.each(refusals)(
    "%p %p is the refusal %p, which is no failure",
    async (status, code, reason) => {
      answerWith(() => Response.json({ success: false, code }, { status }));
      expect(await client.createMailbox(server, "a@example.com")).toEqual({
        ok: false,
        reason,
      });
      expect(warn).not.toHaveBeenCalled();
    },
  );

  test.each([
    [401, "UNAUTHORIZED"],
    [429, "TOO_MANY_ATTEMPTS"],
  ])("%p %p: the secret is refused", async (status, code) => {
    answerWith(() => Response.json({ success: false, code }, { status }));
    expect(await list()).toEqual({ ok: false, reason: "secret_refused" });
  });

  const user = { id: 1, address: "a@example.com", status: "active" };
  const createdAt = "2026-12-27T14:04:05Z";
  const strange: [string, () => Response][] = [
    ["a plain 404, the API is off", () => new Response("404", { status: 404 })],
    [
      "an error with an unknown code",
      () => Response.json({ code: "X" }, { status: 500 }),
    ],
    ["an error named like a built-in", () => Response.json({ code: "constructor" })],
    ["a page with status 200", () => new Response("<html></html>")],
    ["an empty answer", () => new Response(null, { status: 204 })],
    ["success false with status 200", () => Response.json({ success: false, data: [] })],
    ["no data", () => Response.json({ success: true })],
    ["data that is no list", () => Response.json({ success: true, data: {} })],
    [
      "one entry without a date",
      () => Response.json({ success: true, data: [{ ...user, createdAt }, user] }),
    ],
    [
      "an unknown status",
      () =>
        Response.json({ success: true, data: [{ ...user, createdAt, status: "gone" }] }),
    ],
    [
      "an id that is no whole number",
      () => Response.json({ success: true, data: [{ ...user, createdAt, id: 1.5 }] }),
    ],
    [
      "more than 2 MiB, although valid",
      () => new Response(`{"success":true,"data":[]}${" ".repeat(2 * 1024 * 1024)}`),
    ],
    [
      "an error status with a success body",
      () => Response.json({ success: true, data: [] }, { status: 500 }),
    ],
  ];
  test.each(strange)("unexpected: %s", async (_name, answer) => {
    answerWith(answer);
    expect(await list()).toEqual({ ok: false, reason: "unexpected_answer" });
  });
});

describe("no answer", () => {
  test("a redirect is not followed, so the secret stays here", async () => {
    let followed = false;
    const other = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        followed = true;
        return Response.json({ success: true, data: [] });
      },
    });
    answerWith(() => Response.redirect(`http://127.0.0.1:${other.port}/`, 307));
    expect(await list()).toEqual({ ok: false, reason: "unexpected_answer" });
    expect(followed).toBe(false);
    await other.stop(true);
  });

  test("nothing listens: unreachable, so nothing was changed", async () => {
    const gone = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(),
    });
    const url = `http://127.0.0.1:${gone.port}`;
    await gone.stop(true);
    expect(await client.createMailbox({ ...server, url }, "a@example.com")).toEqual({
      ok: false,
      reason: "unreachable",
    });
  });

  test("it hangs up after the request: a change may have been made", async () => {
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data: (socket) => socket.terminate() },
    });
    const url = `http://127.0.0.1:${listener.port}`;
    expect(await client.setMailboxActive({ ...server, url }, 1, false)).toEqual({
      ok: false,
      reason: "no_answer",
    });
    listener.stop(true);
  });

  test("it never answers: the wait ends, and a change waits longer than a list", async () => {
    const waits: number[] = [];
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      waits.push(ms);
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("", "TimeoutError")), 20);
      return controller.signal;
    });
    try {
      answerWith(() => new Promise<Response>(() => undefined));
      expect(await list()).toEqual({ ok: false, reason: "no_answer" });
      expect(await client.revokeDevice(server, 1, 2)).toEqual({
        ok: false,
        reason: "no_answer",
      });
      expect(waits).toEqual([10_000, 40_000]);
    } finally {
      timeout.mockRestore();
    }
  });

  test("a failure is logged once, without the secret, the body or an address", async () => {
    answerWith(() => Response.json({ code: "INTERNAL_ERROR" }, { status: 500 }));
    await client.deleteMailbox(server, 7, "alice@example.com");
    expect(warn).toHaveBeenCalledTimes(1);
    const [message, fields] = warn.mock.calls[0] ?? [];
    expect(message).toBe("Mailbox server request failed");
    expect(fields).toMatchObject({
      method: "DELETE",
      path: "/users/7",
      reason: "unexpected_answer",
      status: 500,
    });
    const line = JSON.stringify(warn.mock.calls);
    expect(line).not.toContain(MAILBOX_SECRET);
    expect(line).not.toContain("alice");
  });
});
