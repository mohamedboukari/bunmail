import { describe, expect, test } from "bun:test";
import type {
  MailAppSettings,
  MailboxFailure,
  SetupLinkInfo,
} from "../../src/modules/mailboxes/types/mailbox.types.ts";
import {
  MailboxSetupDonePage,
  MailboxSetupInvalidPage,
  MailboxSetupPage,
  MailboxSetupTooManyPage,
} from "../../src/pages/routes/mailbox-setup.tsx";
import { MailboxDetailPage, MailboxesPage } from "../../src/pages/routes/mailboxes.tsx";

/** What the mailbox pages (#574) show in each state, and that nothing breaks out of them. */

const EVIL = `"><script>alert(1)</script>`;
/** As text `<` is escaped, in a quoted attribute `"`: either way this never appears. */
const BROKEN_OUT = EVIL;
const AT = new Date("2026-12-28T12:00:00Z");
const MAILBOX = { id: 7, address: "alice@example.com", active: true, createdAt: AT };

describe("the public setup pages", () => {
  test("the form keeps what was typed and escapes every value", async () => {
    const page = await MailboxSetupPage({
      token: EVIL,
      address: EVIL,
      device: EVIL,
      error: EVIL,
    });
    expect(page).toContain('role="alert"');
    /** The error and the address, as text. */
    expect(page.split("&quot;&gt;&lt;script&gt;").length - 1).toBe(2);
    expect(page).not.toContain(BROKEN_OUT);
  });

  test("the form without an error has no alert", async () => {
    const page = await MailboxSetupPage({ token: "t", address: "alice@example.com" });
    expect(page).not.toContain('role="alert"');
    expect(page).toContain('name="token" value="t"');
  });

  const settings = (security: "TLS" | "STARTTLS", password: string): MailAppSettings => ({
    address: "alice@example.com",
    device: {
      id: 1,
      name: "phone",
      incomingPassword: password,
      outgoingUserName: "apikey",
      outgoingPassword: password,
    },
    servers: {
      imap: { host: "imap.example.com", port: 993 },
      smtp: { host: "mail.example.com", port: 587, security },
    },
  });

  test("the result names both servers and how to connect", async () => {
    const page = await MailboxSetupDonePage({
      token: "t",
      settings: settings("STARTTLS", "p1"),
    });
    for (const text of [
      "imap.example.com",
      "993, SSL/TLS",
      "mail.example.com",
      "587, STARTTLS",
      'name="incoming" value="p1"',
      "Not Signed",
    ]) {
      expect(page).toContain(text);
    }
    const tls = await MailboxSetupDonePage({
      token: "t",
      settings: settings("TLS", EVIL),
    });
    expect(tls).toContain("587, SSL/TLS");
    expect(tls).not.toContain(BROKEN_OUT);
  });

  test("each password is named after its server, with a warning where apps fill in the wrong one", async () => {
    const both = settings("TLS", "receive-1");
    both.device.outgoingPassword = "send-2";
    const page = await MailboxSetupDonePage({ token: "t", settings: both });
    const inOrder = [
      "On Android or Windows",
      "1. Receiving mail",
      "Receiving password",
      ">receive-1<",
      "2. Sending mail",
      "Your app may fill in your email address and the receiving password here",
      ">apikey<",
      "Sending password",
      ">send-2<",
      "each password is in its own place",
    ];
    const text = page.replaceAll(/\s+/g, " ");
    const places = inOrder.map((words) => text.indexOf(words));
    expect(places).not.toContain(-1);
    expect(places).toEqual(places.toSorted((a, b) => a - b));
  });

  test("a link that does not work, and too many requests, say what to do", async () => {
    expect(await MailboxSetupInvalidPage()).toContain("for a new one");
    expect(await MailboxSetupTooManyPage()).toContain("Wait a minute");
  });
});

describe("the admin's pages", () => {
  const link = (state: SetupLinkInfo["state"]): SetupLinkInfo => ({
    state,
    address: MAILBOX.address,
    createdAt: AT,
    expiresAt: AT,
    usedAt: state === "used" ? AT : null,
    deviceName: state === "used" ? EVIL : null,
  });
  const detail = (
    setupLink: SetupLinkInfo | null,
    active = true,
    revealedLink?: string,
  ) =>
    MailboxDetailPage({
      mailboxId: MAILBOX.id,
      details: { ok: true, data: { mailbox: { ...MAILBOX, active }, devices: [] } },
      setupLink,
      ...(revealedLink !== undefined && { revealedLink }),
    });

  const states: [SetupLinkInfo["state"], string, string][] = [
    ["waiting", "A link is waiting to be used", "Replace setup link"],
    ["used", "The last link was used", "Make setup link"],
    ["expired", "without being used", "Make setup link"],
    ["ended", "The last link no longer works", "Make setup link"],
  ];
  test.each(states)("a link that is %s", async (state, words, button) => {
    const page = await detail(link(state));
    expect(page).toContain(words);
    expect(page).toContain(button);
    expect(page.includes("Revoke setup link")).toBe(state === "waiting");
    expect(page).not.toContain(BROKEN_OUT);
  });

  test("each device says what it can do, and only a live one can be revoked", async () => {
    const device = { createdAt: AT, lastUsedAt: null, revokedAt: null, canSend: true };
    const page = await MailboxDetailPage({
      mailboxId: MAILBOX.id,
      details: {
        ok: true,
        data: {
          mailbox: MAILBOX,
          devices: [
            { ...device, id: 1, name: "gone", revokedAt: AT, canSend: false },
            { ...device, id: 2, name: EVIL, lastUsedAt: AT },
            { ...device, id: 3, name: "laptop", canSend: false },
          ],
        },
      },
      setupLink: null,
    });
    expect(page).toContain("Receives and sends");
    expect(page).toContain("Receives only");
    expect(page).toContain("Revoked");
    expect(page).toContain("/devices/2/revoke");
    expect(page).toContain("/devices/3/revoke");
    expect(page).not.toContain("/devices/1/revoke");
    expect(page).not.toContain(BROKEN_OUT);
  });

  test("a disabled mailbox offers no new link", async () => {
    const page = await detail(null, false);
    expect(page).not.toContain("Make setup link");
    expect(page).toContain("cannot send");
  });

  test("a link just made is shown in full, escaped", async () => {
    expect(await detail(link("waiting"), true, "https://x.example/?token=abc")).toContain(
      "https://x.example/?token=abc",
    );
    expect(await detail(link("waiting"), true, EVIL)).not.toContain(BROKEN_OUT);
  });

  const failures: MailboxFailure[] = [
    "unreachable",
    "secret_refused",
    "no_answer",
    "unexpected_answer",
  ];
  test.each(failures)(
    "mailbox server %s: only revoking a waiting link is left",
    async (reason) => {
      const page = await MailboxDetailPage({
        mailboxId: MAILBOX.id,
        details: { ok: false, reason },
        setupLink: link("waiting"),
      });
      expect(page).toContain("Mailboxes cannot be shown right now");
      expect(page).toContain(`/dashboard/mailboxes/${MAILBOX.id}/setup-link/revoke`);
      expect(page).not.toContain("Replace setup link");
    },
  );
});

test("the list shows every mailbox with its state, or why it cannot", async () => {
  const page = await MailboxesPage({
    mailboxes: {
      ok: true,
      data: [MAILBOX, { ...MAILBOX, id: 8, address: EVIL, active: false }],
    },
    domains: ["example.com"],
  });
  expect(page).toContain("/dashboard/mailboxes/7");
  expect(page).toContain("Disabled");
  expect(page).not.toContain(BROKEN_OUT);
  const down = await MailboxesPage({
    mailboxes: { ok: false, reason: "secret_refused" },
    domains: [],
  });
  expect(down).toContain("MAILBOX_API_SECRET");
});
