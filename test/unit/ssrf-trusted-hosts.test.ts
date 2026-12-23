import { describe, test, expect } from "bun:test";
import { readWebhookTrustedInternalHosts } from "../../src/config.ts";
import {
  assertPublicWebhookUrl,
  BlockedUrlError,
  buildPinnedRequest,
  isTrustableInternalIp,
  isTrustedWebhookUrl,
  resolvePublicWebhookTarget,
  webhookHostKey,
  type PublicWebhookTarget,
  type ResolveAll,
} from "../../src/utils/ssrf-guard.ts";

/**
 * Trusted internal webhook hosts (#538): what the operator may list
 * (`WEBHOOK_TRUSTED_INTERNAL_HOSTS`) and what a listed host may and may not
 * do. Pure: DNS goes through an injected resolver.
 */

/** Addresses of cloud metadata services, never reachable. */
const METADATA = [
  "169.254.169.254",
  "169.254.170.2",
  "100.100.100.200",
  "fd00:ec2::254",
  "fd00:ec2::23",
  "fd20:ce::254",
  "fd00:c1::a9fe:a9fe",
];

/** Other addresses a trusted host may not resolve to. */
const NEVER_INTERNAL = [
  "0.0.0.0",
  "224.0.0.1",
  "240.0.0.1",
  "192.0.0.1",
  "198.18.0.1",
  "::",
  "fe80::1",
  "fec0::1",
  "ff02::1",
  "::ffff:10.0.0.5",
  "::ffff:169.254.169.254",
  "64:ff9b::a00:5",
  "64:ff9b:1::1",
  "2002:a00:5::1",
  "fd12::1%eth0",
  "not-an-ip",
];

const PUBLIC = ["93.184.216.34", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111"];

const INTERNAL = [
  "10.0.0.5",
  "127.0.0.1",
  "172.16.0.1",
  "172.31.255.255",
  "192.168.1.1",
  "100.64.0.1",
  "100.127.255.254",
  "::1",
  "fc00::1",
  "fd12:3456::1",
  "fd20:ce::255",
];

describe("isTrustableInternalIp", () => {
  test.each(INTERNAL)("%p may be trusted", (ip) => {
    expect(isTrustableInternalIp(ip)).toBe(true);
  });
  test.each([...METADATA, ...NEVER_INTERNAL, ...PUBLIC])("%p may not", (ip) => {
    expect(isTrustableInternalIp(ip)).toBe(false);
  });
});

describe("webhookHostKey", () => {
  test.each([
    ["http://mailbox:8080/path?q=1", "mailbox:8080"],
    ["http://MailBox.:8080/", "mailbox:8080"],
    ["http://mailbox/", "mailbox:80"],
    ["https://mailbox/", "mailbox:443"],
    ["http://mailbox:443/", "mailbox:443"],
    ["http://[FD12:0:0::1]:8080/", "[fd12::1]:8080"],
    ["http://user:pass@mailbox:8080/", "mailbox:8080"],
  ])("%p is %p", (url, key) => {
    expect(webhookHostKey(new URL(url))).toBe(key);
  });
});

describe("readWebhookTrustedInternalHosts", () => {
  test("unset or blank: nothing is trusted", () => {
    for (const raw of [undefined, "", "   "]) {
      expect([...readWebhookTrustedInternalHosts(raw)]).toEqual([]);
    }
  });

  test("a list, normalised like a webhook URL", () => {
    const raw = " Mailbox:8080, my_app.internal:80,[FD12:0::1]:443 , 10.0.0.5:9000 ";
    expect([...readWebhookTrustedInternalHosts(raw)]).toEqual([
      "mailbox:8080",
      "my_app.internal:80",
      "[fd12::1]:443",
      "10.0.0.5:9000",
    ]);
  });

  test.each([
    "mailbox",
    "mailbox:",
    "mailbox:0",
    "mailbox:65536",
    "mailbox:80a",
    ":8080",
    "http://mailbox:8080",
    "mailbox:8080/hook",
    "user@mailbox:8080",
    "*.internal:8080",
    "*:8080",
    "10.0.0.0/8:80",
    "fd12::1:8080",
    "[fd12::1]",
    "mailbox:8080,",
    "mailbox:8080,,other:80",
    "mailbox:8080;other:80",
    "mail box:8080",
  ])("refuses %p, naming the variable", (raw) => {
    expect(() => readWebhookTrustedInternalHosts(raw)).toThrow(
      /WEBHOOK_TRUSTED_INTERNAL_HOSTS/,
    );
  });

  test.each([
    "169.254.169.254:80",
    "100.100.100.200:80",
    "[fd00:ec2::254]:80",
    "[fe80::1]:80",
    "0.0.0.0:80",
    "8.8.8.8:80",
    // A bare number is an IPv4 address to the URL parser.
    "2852039166:80",
  ])("refuses the address %p, which can never be trusted", (raw) => {
    expect(() => readWebhookTrustedInternalHosts(raw)).toThrow(/cannot|can be trusted/);
  });
});

describe("the guard with a trusted host", () => {
  const trusted = readWebhookTrustedInternalHosts(
    "mailbox:8080,secure:443,10.0.0.5:9000",
  );
  const resolvesTo =
    (...addresses: string[]): ResolveAll =>
    () =>
      Promise.resolve(addresses.map((address) => ({ address })));

  /** The target, or the guard's refusal. */
  async function check(
    url: string,
    addresses: string[],
    allowHttp = false,
    hosts: ReadonlySet<string> = trusted,
  ): Promise<PublicWebhookTarget | BlockedUrlError> {
    try {
      return await resolvePublicWebhookTarget(
        url,
        allowHttp,
        resolvesTo(...addresses),
        hosts,
      );
    } catch (error) {
      if (error instanceof BlockedUrlError) return error;
      throw error;
    }
  }

  test.each(INTERNAL)("may resolve to %p, over http, pinned to it", async (ip) => {
    const target = await check("http://mailbox:8080/hook", [ip]);
    if (target instanceof BlockedUrlError) throw target;
    expect(target.address).toBe(ip);
    const pinned = buildPinnedRequest(target);
    expect(pinned.host).toBe("mailbox:8080");
    expect(new URL(pinned.url).pathname).toBe("/hook");
    expect(new URL(pinned.url).hostname).not.toBe("mailbox");
  });

  test("https keeps the certificate bound to the host name", async () => {
    const target = await check("https://secure/hook", ["10.0.0.7"]);
    if (target instanceof BlockedUrlError) throw target;
    expect(buildPinnedRequest(target).tls).toEqual({ serverName: "secure" });
  });

  test("an IP address on the list is reachable, its neighbours are not", async () => {
    expect(await check("http://10.0.0.5:9000/", [])).toMatchObject({
      address: "10.0.0.5",
    });
    expect(await check("http://10.0.0.6:9000/", [])).toBeInstanceOf(BlockedUrlError);
    expect(await check("http://10.0.0.5:9001/", [])).toBeInstanceOf(BlockedUrlError);
  });

  test.each([
    ["another port", "https://mailbox:8081/"],
    ["the default port", "https://mailbox/"],
    ["another host", "https://postgres:8080/"],
    ["a subdomain", "https://a.mailbox:8080/"],
    ["the name as user info", "https://mailbox:8080@postgres:5432/"],
  ])("%s stays refused", async (_label, url) => {
    expect(await check(url, ["10.0.0.5"], true)).toBeInstanceOf(BlockedUrlError);
  });

  test.each([...METADATA, ...NEVER_INTERNAL])(
    "resolving to %p stays refused, alone or next to an internal address",
    async (ip) => {
      /** Over https and with http allowed too: there the scheme rule does not help. */
      for (const [url, allowHttp] of [
        ["http://mailbox:8080/", false],
        ["http://mailbox:8080/", true],
        ["https://mailbox:8080/", false],
      ] as const) {
        for (const addresses of [[ip], ["10.0.0.5", ip]]) {
          expect(await check(url, addresses, allowHttp)).toMatchObject({
            message: expect.stringMatching(/private\/reserved/),
          });
        }
      }
    },
  );

  test("http is only for internal addresses: a public one still needs https", async () => {
    for (const addresses of [["93.184.216.34"], ["10.0.0.5", "93.184.216.34"]]) {
      expect(await check("http://mailbox:8080/", addresses)).toMatchObject({
        message: expect.stringMatching(/https/),
      });
    }
    expect(await check("https://mailbox:8080/", ["93.184.216.34"])).toMatchObject({
      address: "93.184.216.34",
    });
    expect(await check("http://mailbox:8080/", ["93.184.216.34"], true)).toMatchObject({
      address: "93.184.216.34",
    });
  });

  test("other schemes stay refused", async () => {
    expect(await check("ftp://mailbox:8080/", ["10.0.0.5"])).toBeInstanceOf(
      BlockedUrlError,
    );
  });

  test("without the list nothing changes, also through assertPublicWebhookUrl", async () => {
    expect(await check("https://mailbox:8080/", ["10.0.0.5"], true, new Set())).toEqual(
      expect.objectContaining({ message: expect.stringMatching(/private/) }),
    );
    const outcome = await assertPublicWebhookUrl("http://10.0.0.5:9000/", true).catch(
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(BlockedUrlError);
    await assertPublicWebhookUrl("http://10.0.0.5:9000/", false, trusted);
  });
});

describe("what a refusal says (#543)", () => {
  const listed = new Set(["mailbox:8080"]);

  const toPrivate: ResolveAll = () => Promise.resolve([{ address: "10.0.0.5" }]);

  /** The refusal's text for a host that resolves to a private address. */
  async function refusal(
    url: string,
    allowHttp: boolean,
    hosts?: ReadonlySet<string>,
  ): Promise<string> {
    const outcome = await resolvePublicWebhookTarget(
      url,
      allowHttp,
      toPrivate,
      hosts,
    ).catch((error: unknown) => error);
    if (!(outcome instanceof BlockedUrlError)) throw new Error("not refused");
    return outcome.message;
  }

  test.each([
    ["http, not allowed", "http://mailbox:8081/", false],
    ["http, allowed for public hosts", "http://mailbox:8081/", true],
    ["https", "https://mailbox:8081/", false],
    ["a private IP address", "https://10.0.0.6:8081/", false],
  ])("%s: names the setting for internal receivers", async (_label, url, allowHttp) => {
    const message = await refusal(url, allowHttp, listed);
    expect(message).toContain("WEBHOOK_TRUSTED_INTERNAL_HOSTS");
    /** Never the resolved address or an entry of the list. */
    expect(message).not.toContain("10.0.0.5");
    expect(message).not.toContain("8080");
    /** The same words when nothing is listed. */
    expect(await refusal(url, allowHttp)).toBe(message);
  });

  test("http refused: says that the other setting covers public hosts only", async () => {
    expect(await refusal("http://mailbox:8081/", false)).toMatch(
      /WEBHOOK_ALLOW_INSECURE_HTTP=true allows http to public hosts/,
    );
  });
});

describe("isTrustedWebhookUrl", () => {
  test("exact host and port only, and never throws", () => {
    const trusted = new Set(["mailbox:8080"]);
    expect(isTrustedWebhookUrl("http://mailbox:8080/x", trusted)).toBe(true);
    expect(isTrustedWebhookUrl("http://mailbox:8081/x", trusted)).toBe(false);
    expect(isTrustedWebhookUrl("not a url", trusted)).toBe(false);
    expect(isTrustedWebhookUrl("http://mailbox:8080/x", new Set())).toBe(false);
  });
});
