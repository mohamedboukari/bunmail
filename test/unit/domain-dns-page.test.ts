import { describe, test, expect } from "bun:test";
import { DomainDetailPage } from "../../src/pages/routes/domain-detail.tsx";
import { checkDmarc } from "../../src/modules/domains/services/dmarc-check.service.ts";
import { getRequiredDnsRecords } from "../../src/modules/domains/services/required-dns-records.ts";

/**
 * The domain page's DMARC panel, DNS record table and MX panel (#250).
 * Values that come from DNS are attacker-controlled (anyone can publish a
 * TXT or MX record for a domain someone registers here) and must render
 * escaped.
 */

const now = new Date("2026-10-19T00:00:00Z");

const domain = {
  id: "dom_x",
  workspaceId: "ws_default",
  name: "acme.io",
  dkimPrivateKey: null,
  dkimPublicKey: "-----BEGIN PUBLIC KEY-----\nMIIBIj\n-----END PUBLIC KEY-----",
  dkimSelector: "bunmail",
  dkimPendingSelector: null,
  dkimPendingPrivateKey: null,
  dkimPendingPublicKey: null,
  dkimPendingCreatedAt: null,
  dkimPreviousSelector: null,
  dkimPreviousPublicKey: null,
  dkimRotatedAt: null,
  spfVerified: false,
  dkimVerified: false,
  dmarcVerified: false,
  verifiedAt: null,
  lastCheckedAt: null,
  nextCheckAt: null,
  consecutiveFailures: 0,
  lastCheckResult: null,
  unsubscribeEmail: null,
  unsubscribeUrl: null,
  notifyEmail: null,
  trackOpens: false,
  trackClicks: false,
  trackingEpoch: 0,
  mtaStsMode: "none" as const,
  createdAt: now,
  updatedAt: now,
  createdByUserId: null,
};

const settings = { mailHostname: "mail.bunmail.test", publicIps: ["203.0.113.10"] };

const XSS = "<img src=x onerror=alert(1)>";
/** No whitespace, so it survives as a valid-looking rua address. */
const XSS_RUA = "<svg/onload=alert(1)>";

/** A DMARC check of one hostile TXT record. */
async function hostileDmarc(): Promise<Awaited<ReturnType<typeof checkDmarc>>> {
  return checkDmarc("acme.io", {
    resolveTxt: () =>
      Promise.resolve([
        [
          `v=DMARC1; p=none; sp=${XSS}; rua=mailto:${XSS}@acme.io,mailto:${XSS_RUA}@acme.io; ${XSS}`,
        ],
      ]),
  });
}

describe("DomainDetailPage: DNS panels (#250)", () => {
  test("hostile TXT and MX content renders escaped", async () => {
    const dmarc = await hostileDmarc();
    expect(dmarc.problems.length).toBeGreaterThan(0);
    expect(dmarc.rua).toEqual([`mailto:${XSS_RUA}@acme.io`]);
    const html = await DomainDetailPage({
      domain,
      dnsRecords: getRequiredDnsRecords(domain, settings),
      dns: { dmarc, mx: { status: "elsewhere", hosts: [`${XSS}.example`] } },
      smtpEnabled: true,
      trackingEnabled: false,
      inboundStarttls: false,
    });
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<svg/onload");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("mailto:&lt;svg/onload=alert(1)&gt;@acme.io");
  });

  test("shows the DMARC policy, the records table and the mail flows", async () => {
    const dmarc = await checkDmarc("mail.acme.io", {
      resolveTxt: (name) =>
        name === "_dmarc.acme.io"
          ? Promise.resolve([["v=DMARC1; p=reject; sp=quarantine; rua=mailto:d@acme.io"]])
          : Promise.reject(Object.assign(new Error("x"), { code: "ENOTFOUND" })),
    });
    const html = await DomainDetailPage({
      domain,
      dnsRecords: getRequiredDnsRecords(domain, settings),
      dns: { dmarc, mx: { status: "here", hosts: ["mail.bunmail.test"] } },
      smtpEnabled: true,
      trackingEnabled: false,
      inboundStarttls: false,
    });
    expect(html).toContain("_dmarc.acme.io (inherited)");
    expect(html).toContain("quarantine");
    expect(html).toContain("v=DMARC1; p=none; rua=mailto:dmarc@acme.io");
    expect(html).toContain("10 mail.bunmail.test");
    expect(html).toContain("optional");
    expect(html).toContain("select-all");
    expect(html).toContain("Signed return paths");
    expect(html).toContain("The MX points at this server.");
    expect(html).not.toContain(">Off<");
  });

  test("with SMTP off every flow is off and says why", async () => {
    const dmarc = await checkDmarc("acme.io", {
      resolveTxt: () =>
        Promise.reject(Object.assign(new Error("x"), { code: "ENOTFOUND" })),
    });
    const html = await DomainDetailPage({
      domain,
      dnsRecords: getRequiredDnsRecords(domain, settings),
      dns: { dmarc, mx: { status: "here", hosts: ["mail.bunmail.test"] } },
      smtpEnabled: false,
      trackingEnabled: false,
      inboundStarttls: false,
    });
    expect(html).toContain("No DMARC record at _dmarc.acme.io");
    expect(html).toContain("SMTP_ENABLED=false");
    expect(html).not.toContain(">Active<");
  });
});

describe("DomainDetailPage: re-verification (#250)", () => {
  const noDmarc = (): ReturnType<typeof checkDmarc> =>
    checkDmarc("acme.io", {
      resolveTxt: () =>
        Promise.reject(Object.assign(new Error("x"), { code: "ENOTFOUND" })),
    });

  test("a failing domain shows when it was checked, each result and the banner", async () => {
    const failing = {
      ...domain,
      spfVerified: true,
      dmarcVerified: true,
      consecutiveFailures: 2,
      lastCheckedAt: now,
      lastCheckResult: {
        spf: { status: "pass" as const, reason: "SPF passes for 203.0.113.10" },
        dkim: { status: "fail" as const, reason: `No TXT record at ${XSS}` },
        dmarc: { status: "unknown" as const, reason: "DNS lookup failed" },
        checkedAt: now.toISOString(),
      },
    };
    const html = await DomainDetailPage({
      domain: failing,
      dnsRecords: getRequiredDnsRecords(failing, settings),
      dns: { dmarc: await noDmarc(), mx: { status: "none", hosts: [] } },
      smtpEnabled: false,
      trackingEnabled: false,
      inboundStarttls: false,
    });
    expect(html).toContain("Last checked");
    expect(html).toContain("DNS verification is failing");
    expect(html).toContain("REQUIRE_VERIFIED_DOMAIN");
    expect(html).toContain("Last check: passed");
    expect(html).toContain("Last check: failed");
    expect(html).toContain("Last check: DNS lookup failed (nothing changed)");
    expect(html).not.toContain("<img");
    expect(html).toContain("No TXT record at &lt;img src=x onerror=alert(1)&gt;");
  });

  test("a domain failing once, or never checked, shows no banner", async () => {
    const once = { ...domain, verifiedAt: now, consecutiveFailures: 1 };
    const html = await DomainDetailPage({
      domain: once,
      dnsRecords: getRequiredDnsRecords(once, settings),
      dns: { dmarc: await noDmarc(), mx: { status: "none", hosts: [] } },
      smtpEnabled: false,
      trackingEnabled: false,
      inboundStarttls: false,
    });
    expect(html).not.toContain("DNS verification is failing");
    expect(html).toContain("Not checked yet.");
  });
});
