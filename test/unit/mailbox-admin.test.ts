import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
  type Mock,
} from "bun:test";
import { config } from "../../src/config.ts";
import type { WorkspaceAuditContext } from "../../src/modules/audit/types/audit.types.ts";
import * as admin from "../../src/modules/mailboxes/services/mailbox-admin.service.ts";
import { logger } from "../../src/utils/logger.ts";
import { FakeMailboxServer, MAILBOX_SECRET } from "../fixtures/mailbox-server.ts";

/**
 * What the Mailboxes page (#574) reads, and changes that stop before they
 * are sent. None of it may touch the database: a change that was never made
 * is logged, not recorded.
 */

const fake = new FakeMailboxServer();
const original = config.mailbox;
const AUDIT: WorkspaceAuditContext = {
  workspaceId: "ws_default",
  ip: null,
  userAgent: null,
  actor: { type: "user", id: "usr_1", label: "admin@example.com" },
};
let warn: Mock<typeof logger.warn>;

beforeEach(() => {
  fake.reset();
  warn = spyOn(logger, "warn").mockImplementation(() => {});
  Reflect.set(config, "mailbox", {
    url: fake.url,
    secret: MAILBOX_SECRET,
    workspaceId: "ws_default",
    imapHost: null,
  });
});
afterEach(() => {
  warn.mockRestore();
  Reflect.set(config, "mailbox", original);
});
afterAll(() => fake.stop());

describe("reading", () => {
  test("a mailbox comes with its devices", async () => {
    const alice = fake.addUser("alice@example.com", [{ name: "iPhone" }]);
    fake.addUser("bob@example.com");
    expect(await admin.listMailboxes("ws_default")).toMatchObject({
      ok: true,
      data: [{ address: "alice@example.com" }, { address: "bob@example.com" }],
    });
    expect(await admin.getMailbox("ws_default", alice.id)).toMatchObject({
      ok: true,
      data: { mailbox: { id: alice.id, active: true }, devices: [{ name: "iPhone" }] },
    });
  });

  test("an unknown id is not found", async () => {
    expect(await admin.getMailbox("ws_default", 5)).toEqual({
      ok: false,
      reason: "mailbox_not_found",
    });
  });

  test("another workspace, or no server, throws and asks nothing", () => {
    expect(() => admin.listMailboxes("ws_other")).toThrow();
    Reflect.set(config, "mailbox", null);
    expect(() => admin.listMailboxes("ws_default")).toThrow();
    expect(fake.seen).toEqual([]);
  });
});

describe("changes that are never sent", () => {
  test("a mailbox that does not exist", async () => {
    const reason = { ok: false, reason: "mailbox_not_found" };
    expect(await admin.disableMailbox(AUDIT, 5)).toMatchObject(reason);
    expect(await admin.enableMailbox(AUDIT, 5)).toMatchObject(reason);
    expect(await admin.deleteMailbox(AUDIT, 5, "a@example.com")).toMatchObject(reason);
    expect(await admin.revokeDevice(AUDIT, 5, 6)).toMatchObject(reason);
    expect(fake.changes).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(4);
  });

  test("an unclear answer to the read before it means nothing was changed", async () => {
    const { id } = fake.addUser("alice@example.com");
    fake.failure = { answer: () => new Response("x", { status: 500 }) };
    expect(await admin.disableMailbox(AUDIT, id)).toEqual({
      ok: false,
      reason: "unreachable",
    });
    expect(fake.changes).toEqual([]);
  });

  test("a setup link while mail apps could not send", async () => {
    const { id } = fake.addUser("alice@example.com");
    const submission = config.smtpSubmission;
    Reflect.set(config, "smtpSubmission", { ...submission, enabled: false });
    const result = await admin.createSetupLink(AUDIT, id);
    Reflect.set(config, "smtpSubmission", submission);
    expect(result).toEqual({ ok: false, reason: "sending_not_ready" });
    expect(fake.seen).toEqual([]);
  });
});
