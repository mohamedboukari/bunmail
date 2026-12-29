import { afterEach, describe, expect, test } from "bun:test";
import { config } from "../../src/config.ts";
import {
  mailAppServers,
  setupFile,
  type SetupFileInput,
} from "../../src/modules/mailboxes/services/mail-app-servers.service.ts";

/** The setup file for Apple devices (#574): complete, valid, and nothing breaks out of it. */

const INPUT: SetupFileInput = {
  linkId: "msl_1",
  address: "alice@example.com",
  personName: "",
  incomingPassword: "one",
  outgoingUserName: "apikey",
  outgoingPassword: "two",
  servers: {
    imap: { host: "imap.example.com", port: 993 },
    smtp: { host: "mail.example.com", port: 465, security: "TLS" },
  },
};

/** The keys and values of the file, in order. */
const entries = (file: string): [string, string][] =>
  [...file.matchAll(/<key>(.*?)<\/key><(?:string|integer)>(.*?)<\//g)].map((m) => [
    m[1] ?? "",
    m[2] ?? "",
  ]);

describe("setupFile", () => {
  test("holds the account, TLS on both sides and both passwords", () => {
    const file = setupFile(INPUT);
    const values = Object.fromEntries(entries(file));
    expect(values).toMatchObject({
      EmailAccountType: "EmailTypeIMAP",
      EmailAddress: "alice@example.com",
      IncomingMailServerHostName: "imap.example.com",
      IncomingMailServerPortNumber: "993",
      IncomingMailServerUsername: "alice@example.com",
      IncomingPassword: "one",
      OutgoingMailServerHostName: "mail.example.com",
      OutgoingMailServerPortNumber: "465",
      OutgoingMailServerUsername: "apikey",
      OutgoingPassword: "two",
    });
    expect(file).toContain("<key>IncomingMailServerUseSSL</key><true/>");
    expect(file).toContain("<key>OutgoingMailServerUseSSL</key><true/>");
    expect(file).toContain("<key>OutgoingPasswordSameAsIncomingPassword</key><false/>");
    expect(file).not.toContain("EmailAccountName");
  });

  test("the same link names the same account, so a second file replaces the first", () => {
    const names = (file: string) =>
      entries(file).filter(([key]) => key === "PayloadIdentifier");
    expect(names(setupFile(INPUT))).toEqual(names(setupFile(INPUT)));
    expect(names(setupFile(INPUT))).not.toEqual(
      names(setupFile({ ...INPUT, linkId: "msl_2" })),
    );
  });

  const evil = "</string><key>X</key>&amp;\u0000\u0008\uFFFE]]>'\"é😀";
  test("text cannot break out, and characters XML forbids are dropped", () => {
    const file = setupFile({ ...INPUT, personName: evil, incomingPassword: evil });
    expect(file).not.toContain("<key>X</key>");
    expect(file).toContain(
      "<string>&lt;/string&gt;&lt;key&gt;X&lt;/key&gt;&amp;amp;]]&gt;'\"é😀</string>",
    );
  });

  /** Apple's own checker, where there is one. */
  test.skipIf(process.platform !== "darwin")("Apple's plutil accepts it", async () => {
    for (const input of [INPUT, { ...INPUT, personName: evil }]) {
      const lint = Bun.spawn(["/usr/bin/plutil", "-lint", "-"], {
        stdin: new Blob([setupFile(input)]),
        stdout: "pipe",
      });
      expect(await lint.exited).toBe(0);
    }
  });
});

describe("mailAppServers", () => {
  const { mailbox, smtpSubmission, mail } = config;
  const use = (
    mode: "none" | "implicit" | "starttls",
    {
      enabled = true,
      imapHost = null,
    }: { enabled?: boolean; imapHost?: string | null } = {},
  ) => {
    Reflect.set(config, "mailbox", { imapHost });
    Reflect.set(config, "smtpSubmission", { enabled, port: 2525, tls: { mode } });
    Reflect.set(config, "mail", { hostname: "mail.example.com" });
  };
  afterEach(() => {
    Reflect.set(config, "mailbox", mailbox);
    Reflect.set(config, "smtpSubmission", smtpSubmission);
    Reflect.set(config, "mail", mail);
  });

  test("the hosts, the ports and how to connect", () => {
    use("starttls");
    expect(mailAppServers()).toEqual({
      imap: { host: "mail.example.com", port: 993 },
      smtp: { host: "mail.example.com", port: 2525, security: "STARTTLS" },
    });
    use("implicit", { imapHost: "imap.example.com" });
    expect(mailAppServers()).toMatchObject({
      imap: { host: "imap.example.com" },
      smtp: { host: "mail.example.com", security: "TLS" },
    });
  });

  test("none while a mail app could not send safely", () => {
    use("none");
    expect(mailAppServers()).toBeNull();
    use("implicit", { enabled: false });
    expect(mailAppServers()).toBeNull();
    use("implicit");
    Reflect.set(config, "mailbox", null);
    expect(mailAppServers()).toBeNull();
  });
});
