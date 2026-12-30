import { describe, test, expect } from "bun:test";

/**
 * JSX render-smoke tests for every dashboard page + presentational
 * component. Each test imports the component and renders it with
 * minimal fixture props, asserting that the output is a non-empty
 * string and contains some expected marker text.
 *
 * What these catch:
 *   - JSX syntax errors / missing imports / type errors at render time
 *   - Crashes on common shapes of data (empty lists, present flash, etc.)
 *
 * What they don't catch:
 *   - Real markup correctness (we'd need DOM-level snapshots)
 *   - Browser interactivity / form submissions (no JS in our pages)
 *
 * The plugin-level `dashboard-*.test.ts` e2e files cover routing + auth: these
 * tests cover the rendering layer beneath. Together they exercise the
 * full HTML response path.
 */

import { ApiKeysPage, apiKeysTabOf } from "../../src/pages/routes/api-keys.tsx";
import { DomainDetailPage } from "../../src/pages/routes/domain-detail.tsx";
import { DomainsPage } from "../../src/pages/routes/domains.tsx";
import { EmailDetailPage } from "../../src/pages/routes/email-detail.tsx";
import { EmailsTrashPage } from "../../src/pages/routes/emails-trash.tsx";
import { EmailsPage } from "../../src/pages/routes/emails.tsx";
import { InboundDetailPage } from "../../src/pages/routes/inbound-detail.tsx";
import { InboundTrashPage } from "../../src/pages/routes/inbound-trash.tsx";
import { InboundPage } from "../../src/pages/routes/inbound.tsx";
import { SendEmailPage } from "../../src/pages/routes/send-email.tsx";
import { SuppressionsPage } from "../../src/pages/routes/suppressions.tsx";
import { TemplatesPage } from "../../src/pages/routes/templates.tsx";
import { TemplateDetailPage } from "../../src/pages/routes/template-detail.tsx";
import { WebhooksPage } from "../../src/pages/routes/webhooks.tsx";
import { LoginPage } from "../../src/pages/routes/login.tsx";
import { LandingPage } from "../../src/pages/routes/landing.tsx";
import { OwnerSetupPage, OwnerSetupInvalidPage } from "../../src/pages/routes/setup.tsx";
import {
  InviteAcceptPage,
  InviteAccountExistsPage,
  InviteConfirmPage,
  InviteWrongAccountPage,
  InviteInvalidPage,
} from "../../src/pages/routes/invite.tsx";
import { InvitationsPage } from "../../src/pages/routes/invitations.tsx";
import {
  PasswordResetInvalidPage,
  PasswordResetPage,
} from "../../src/pages/routes/reset.tsx";
import { UsersPage } from "../../src/pages/routes/users.tsx";
import { AccountProfilePage } from "../../src/pages/routes/account-profile.tsx";
import { AccountName } from "../../src/pages/components/account-name.tsx";
import { AccountPasswordPage } from "../../src/pages/routes/account-password.tsx";
import { AccountSessionsPage } from "../../src/pages/routes/account-sessions.tsx";
import { AccountTwoFactorPage } from "../../src/pages/routes/account-two-factor.tsx";
import { LoginTwoFactorPage } from "../../src/pages/routes/login-two-factor.tsx";
import { AccountPasskeysPage } from "../../src/pages/routes/account-passkeys.tsx";
import { QrCode } from "../../src/pages/components/qr-code.tsx";
import { FlashMessage } from "../../src/pages/components/flash-message.tsx";
import {
  HtmlPreview,
  LiveHtmlPreview,
} from "../../src/pages/components/html-preview.tsx";
import { Pagination } from "../../src/pages/components/pagination.tsx";
import { StatusBadge } from "../../src/pages/components/status-badge.tsx";

const now = new Date("2026-05-08T00:00:00Z");

const apiKey = {
  id: "key_x",
  workspaceId: "ws_default",
  name: "Test",
  keyHash: "hash",
  keyPrefix: "bm_live_test",
  isActive: true,
  isAdmin: false,
  allowedSenders: [] as string[],
  lastUsedAt: null,
  createdByUserId: null,
  disabledReason: null,
  createdAt: now,
};

/** No accounts: every record reads as the owner's (#219). */
const creators: ReadonlyMap<string, string> = new Map();
/** An admin viewer: sees every edit and delete control (#219). */
const viewer = { id: "usr_admin", canManageAll: true };

const domain = {
  id: "dom_x",
  workspaceId: "ws_default",
  name: "example.com",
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
  spfVerified: true,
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

const email = {
  id: "msg_x",
  workspaceId: "ws_default",
  apiKeyId: "key_x",
  domainId: null,
  fromAddress: "hello@example.com",
  toAddress: "user@example.org",
  cc: null,
  bcc: null,
  replyTo: null,
  headers: null,
  subject: "test",
  html: "<p>hello</p>",
  textContent: null,
  status: "sent" as const,
  source: "api",
  fromName: null,
  category: null,
  tags: null,
  trackOpens: false,
  trackClicks: false,
  firstOpenedAt: null,
  firstClickedAt: null,
  attempts: 1,
  nextAttemptAt: now,
  scheduledAt: null,
  lockedBy: null,
  leaseUntil: null,
  lastError: null,
  messageId: "<x@y>",
  sentAt: now,
  createdAt: now,
  updatedAt: now,
  createdByUserId: null,
  deletedAt: null,
  deliveryState: null,
};

const inboundEmail = {
  id: "inb_x",
  workspaceId: "ws_default",
  fromAddress: "user@example.org",
  toAddress: "hello@example.com",
  subject: "reply",
  html: "<p>x</p>",
  textContent: null,
  rawMessageBytes: null,
  rawMessage: null,
  receivedAt: now,
  deletedAt: null,
  deliveryState: null,
  messageId: null,
  inReplyTo: null,
  references: null,
  inReplyToEmailId: null,
  envelopeRecipients: [],
  envelopeFrom: null,
  remoteIp: null,
  helo: null,
};

const template = {
  id: "tpl_x",
  workspaceId: "ws_default",
  apiKeyId: "key_x",
  name: "welcome",
  subject: "Hi {{name}}",
  html: "<p>Hi {{name}}</p>",
  textContent: "Hi {{name}}",
  variables: ["name"],
  createdAt: now,
  updatedAt: now,
  createdByUserId: null,
};

const webhook = {
  id: "whk_x",
  workspaceId: "ws_default",
  apiKeyId: "key_x",
  url: "https://hook.example.com",
  events: ["email.sent"],
  secret: "secret",
  isActive: true,
  createdAt: now,
  updatedAt: now,
  createdByUserId: null,
};

describe("Dashboard page render smoke tests", () => {
  test("ApiKeysPage with empty list renders", async () => {
    const html = await ApiKeysPage({
      keys: [],
      creators,
      adminCreatorIds: new Set(),
      canManageAll: true,
      tab: "active",
    });
    expect(typeof html).toBe("string");
    expect(html.length).toBeGreaterThan(100);
  });

  test("ApiKeysPage with keys + flash + rawKey", async () => {
    const html = await ApiKeysPage({
      keys: [apiKey],
      creators,
      adminCreatorIds: new Set(),
      canManageAll: true,
      flash: { message: "ok", type: "success" },
      rawKey: "bm_live_xxx",
      tab: "active",
    });
    expect(html).toContain("Test");
  });

  test("DomainsPage", () => {
    expect(typeof DomainsPage({ domains: [domain], creators })).toBe("string");
    expect(
      typeof DomainsPage({
        domains: [],
        flash: { message: "x", type: "error" },
        creators,
      }),
    ).toBe("string");
  });

  test("DomainDetailPage", async () => {
    /** DNS status and records (#250): their rendering is covered in domain-dns-page.test.tsx. */
    const dnsProps = {
      dnsRecords: [],
      dns: {
        dmarc: {
          status: "missing" as const,
          ok: false,
          reason: "No DMARC record at _dmarc.example.com",
          warnings: [],
          problems: [],
          recordDomain: null,
          inherited: false,
          policy: null,
          subdomainPolicy: null,
          effectivePolicy: null,
          pct: null,
          adkim: null,
          aspf: null,
          rua: [],
        },
        mx: { status: "none" as const, hosts: [] },
      },
      smtpEnabled: false,
      trackingEnabled: false,
      inboundStarttls: false,
    };
    const html = await DomainDetailPage({ domain, ...dnsProps });
    expect(html).toContain("example.com");
    /** Inbound-notification edit form is present (#106). */
    expect(html).toContain(`/dashboard/domains/${domain.id}/notify-email`);
    expect(html).toContain('name="notifyEmail"');
    /** A configured address pre-fills the input. */
    const withNotify = await DomainDetailPage({
      domain: { ...domain, notifyEmail: "ops@external.com" },
      ...dnsProps,
    });
    expect(withNotify).toContain("ops@external.com");
  });

  test("EmailsPage with various states", () => {
    expect(typeof EmailsPage({ emails: [email], total: 1, page: 1, limit: 20 })).toBe(
      "string",
    );
    expect(typeof EmailsPage({ emails: [], total: 0, page: 1, limit: 20 })).toBe(
      "string",
    );
    expect(
      typeof EmailsPage({
        emails: [email],
        total: 1,
        page: 1,
        limit: 20,
        flash: { message: "ok", type: "success" },
      }),
    ).toBe("string");
  });

  test("EmailDetailPage", () => {
    expect(typeof EmailDetailPage({ email, isTrashed: false, attachments: [] })).toBe(
      "string",
    );
    expect(typeof EmailDetailPage({ email, isTrashed: true, attachments: [] })).toBe(
      "string",
    );
  });

  test("EmailDetailPage shows Reply-To only when set, escaped (#169)", async () => {
    const without = await EmailDetailPage({ email, isTrashed: false, attachments: [] });
    expect(without).not.toContain("Reply-To");
    const withReplyTo = await EmailDetailPage({
      email: { ...email, replyTo: "support@example.com, <b>x</b>" },
      isTrashed: false,
      attachments: [],
    });
    expect(withReplyTo).toContain("Reply-To");
    expect(withReplyTo).toContain("support@example.com");
    expect(withReplyTo).not.toContain("<b>x</b>");
  });

  test("EmailsTrashPage", () => {
    expect(
      typeof EmailsTrashPage({
        emails: [{ ...email, deletedAt: now }],
        total: 1,
        page: 1,
        limit: 20,
        retentionDays: 7,
      }),
    ).toBe("string");
    expect(
      typeof EmailsTrashPage({
        emails: [],
        total: 0,
        page: 1,
        limit: 20,
        retentionDays: 7,
      }),
    ).toBe("string");
  });

  test("InboundPage", () => {
    expect(
      typeof InboundPage({ emails: [inboundEmail], total: 1, page: 1, limit: 20 }),
    ).toBe("string");
    expect(typeof InboundPage({ emails: [], total: 0, page: 1, limit: 20 })).toBe(
      "string",
    );
  });

  test("InboundDetailPage", () => {
    expect(typeof InboundDetailPage({ email: inboundEmail, isTrashed: false })).toBe(
      "string",
    );
  });

  test("InboundTrashPage", () => {
    expect(
      typeof InboundTrashPage({
        emails: [{ ...inboundEmail, deletedAt: now }],
        total: 1,
        page: 1,
        limit: 20,
        retentionDays: 7,
      }),
    ).toBe("string");
    expect(
      typeof InboundTrashPage({
        emails: [],
        total: 0,
        page: 1,
        limit: 20,
        retentionDays: 7,
      }),
    ).toBe("string");
  });

  test("SendEmailPage has a multipart form with a file input and its limits (#488)", async () => {
    const html = await SendEmailPage({
      apiKeys: [apiKey],
      defaultApiKeyId: apiKey.id,
      attachmentLimits: { maxFiles: 10, maxTotalMb: 18 },
    });
    expect(html).toContain('enctype="multipart/form-data"');
    expect(html).toMatch(/<input[^>]*type="file"[^>]*name="attachments"[^>]*multiple/);
    expect(html).toContain("Up to 10 files, 18 MB in total.");
  });

  test("SendEmailPage has a live preview of the HTML body, without sample values", async () => {
    const html = await SendEmailPage({
      apiKeys: [apiKey],
      defaultApiKeyId: apiKey.id,
      attachmentLimits: { maxFiles: 10, maxTotalMb: 18 },
      prefill: { html: "<p>Hi {{name}}</p>" },
    });
    expect(html).toMatch(
      /<iframe[^>]*class="live-html-preview-frame[^>]*data-source="html"[^>]*data-samples="off"/,
    );
    expect(html).toContain('id="bm-live-preview-data"');
    /** Braces are shown as typed: a dashboard send has no variables. */
    expect(/srcdoc="([^"]*)"/.exec(html)?.[1]).toContain("Hi {{name}}");
    /** The operator's own HTML: no preview policy. */
    expect(html).not.toContain("data-csp");
  });

  test("SendEmailPage as a reply previews the quoted email with remote images blocked", async () => {
    const html = await SendEmailPage({
      apiKeys: [apiKey],
      defaultApiKeyId: apiKey.id,
      attachmentLimits: { maxFiles: 10, maxTotalMb: 18 },
      prefill: {
        inboundId: "inb_1",
        html: '<blockquote><link rel="prerender" href="https://t.example/x"><img src="https://t.example/p.gif"></blockquote>',
      },
    });
    expect(html).toContain(
      "data-csp=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:\"",
    );
    const srcdoc = /srcdoc="([^"]*)"/.exec(html)?.[1] ?? "";
    /** The first paint declares the policy and has lost the resource hint. */
    expect(srcdoc).toContain("Content-Security-Policy");
    expect(srcdoc).not.toContain("prerender");
    expect(html).toContain("Remote images are not loaded here");
  });

  test("SendEmailPage is an upload form with an error slot and a file summary", async () => {
    const html = await SendEmailPage({
      apiKeys: [apiKey],
      defaultApiKeyId: apiKey.id,
      attachmentLimits: { maxFiles: 10, maxTotalMb: 18 },
    });
    expect(html).toMatch(/<form[^>]*data-upload-form/);
    expect(html).toMatch(/<p[^>]*class="hidden[^>]*data-upload-error[^>]*role="alert"/);
    expect(html).toContain("data-attachment-summary");
    expect(html).toMatch(/<ul[^>]*class="hidden[^>]*data-attachment-list/);
  });

  test("SendEmailPage has a Reply-To input (#169)", async () => {
    const html = await SendEmailPage({
      apiKeys: [apiKey],
      defaultApiKeyId: apiKey.id,
      attachmentLimits: { maxFiles: 10, maxTotalMb: 18 },
    });
    expect(html).toContain('name="replyTo"');
  });

  test("SendEmailPage", () => {
    expect(
      typeof SendEmailPage({
        apiKeys: [apiKey],
        defaultApiKeyId: apiKey.id,
        attachmentLimits: { maxFiles: 10, maxTotalMb: 18 },
      }),
    ).toBe("string");
    expect(
      typeof SendEmailPage({
        apiKeys: [apiKey],
        defaultApiKeyId: apiKey.id,
        attachmentLimits: { maxFiles: 10, maxTotalMb: 18 },
        flash: { message: "queued", type: "success" },
      }),
    ).toBe("string");
    /** Empty-keys path renders the "create one first" notice (#89). */
    expect(
      typeof SendEmailPage({
        apiKeys: [],
        attachmentLimits: { maxFiles: 10, maxTotalMb: 18 },
      }),
    ).toBe("string");
    /** Pre-fill path used by the inbound-reply route (#86): every
     *  field populated, including HTML that needs escaping in the
     *  textarea. */
    expect(
      typeof SendEmailPage({
        apiKeys: [apiKey],
        defaultApiKeyId: apiKey.id,
        attachmentLimits: { maxFiles: 10, maxTotalMb: 18 },
        prefill: {
          from: "hello@example.com",
          to: "sender@other.com",
          subject: "Re: hi there",
          html: "<p>quoted</p>",
          text: "> quoted",
        },
      }),
    ).toBe("string");
  });

  test("SuppressionsPage", () => {
    const suppression = {
      id: "sup_1",
      workspaceId: "ws_default",
      apiKeyId: apiKey.id,
      email: "blocked@example.com",
      reason: "bounce" as const,
      bounceType: "hard" as const,
      diagnosticCode: "5.1.1",
      sourceEmailId: "msg_abc",
      expiresAt: null,
      complaintVerified: false,
      createdAt: now,
    };
    const apiKeyLabels = { [apiKey.id]: { name: apiKey.name } };
    /** Populated list with one row. */
    expect(
      typeof SuppressionsPage({
        suppressions: [suppression],
        total: 1,
        page: 1,
        limit: 25,
        filters: {},
        apiKeys: [apiKey],
        apiKeyLabels,
      }),
    ).toBe("string");
    /** Empty-state path. */
    expect(
      typeof SuppressionsPage({
        suppressions: [],
        total: 0,
        page: 1,
        limit: 25,
        filters: { email: "gmail" },
        apiKeys: [apiKey],
        apiKeyLabels,
      }),
    ).toBe("string");
  });

  test("TemplatesPage", async () => {
    expect(typeof TemplatesPage({ templates: [template], creators, viewer })).toBe(
      "string",
    );
    expect(typeof TemplatesPage({ templates: [], creators, viewer })).toBe("string");
    /** Create form ships the live HTML preview iframe + its data block (#255). */
    expect(await TemplatesPage({ templates: [], creators, viewer })).toContain(
      "live-html-preview-frame",
    );
  });

  test("TemplateDetailPage", async () => {
    expect(typeof TemplateDetailPage({ template, creators, canEdit: true })).toBe(
      "string",
    );
    /** Edit form seeds the preview from the saved HTML with sample-rendered
     *  variables ({{name}} -> Alex Doe), not the raw placeholder. */
    const html = await TemplateDetailPage({ template, creators, canEdit: true });
    expect(html).toContain("live-html-preview-frame");
    expect(html).toContain("Alex Doe");
  });

  test("WebhooksPage", () => {
    expect(typeof WebhooksPage({ webhooks: [webhook], creators })).toBe("string");
    expect(typeof WebhooksPage({ webhooks: [], secret: "shown-once", creators })).toBe(
      "string",
    );
  });

  test("LoginPage renders the email and password inputs (#216)", async () => {
    expect(typeof LoginPage({})).toBe("string");
    const html = await LoginPage({});
    expect(html).toContain('action="/dashboard/login"');
    /**
     * Plain text with an email keyboard, not type="email": browsers refuse
     * or rewrite addresses (accents, international domains) that
     * BUNMAIL_OWNER_EMAIL accepts, which would lock such an owner out.
     */
    expect(html).toContain('type="text"');
    expect(html).toContain('inputmode="email"');
    expect(html).not.toContain('type="email"');
    expect(html).toContain('name="email"');
    expect(html).toContain('autocomplete="username"');
    expect(html).toContain('maxlength="254"');
    expect(html).toContain('name="password"');
    expect(html).toContain('autocomplete="current-password"');
    expect(html).toContain('maxlength="256"');
    expect(html).toContain("owner setup link");
    expect(html).not.toContain("DASHBOARD_PASSWORD");
  });

  test("LoginPage escapes the error message", async () => {
    const html = await LoginPage({ error: "<img src=x onerror=alert(1)>" });
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  test("LoginPage disables the form only when rate-limited (#109)", async () => {
    /** Matches a standalone `disabled` attribute, not the `disabled:`
     *  Tailwind variant classes which also contain the substring. */
    const hasDisabledAttr = /disabled(?![:\w-])/;

    /** Normal error (wrong password) keeps the form editable for a retry. */
    const normal = await LoginPage({ error: "Invalid password" });
    expect(hasDisabledAttr.test(normal)).toBe(false);

    /** Rate-limited render disables both inputs + the button. */
    const locked = await LoginPage({
      error: "Too many failed attempts.",
      disabled: true,
    });
    expect(hasDisabledAttr.test(locked)).toBe(true);
    expect(locked.match(/<input[^>]*\sdisabled(?![:\w-])/g)).toHaveLength(2);
    expect(locked.match(/<button[^>]*\sdisabled(?![:\w-])/g)).toHaveLength(1);
  });

  test("LandingPage", () => {
    expect(typeof LandingPage()).toBe("string");
  });

  describe("Owner setup pages (#215)", () => {
    const token = "A".repeat(20) + "b-c_d".repeat(4) + "xyz";

    test("OwnerSetupPage renders the form with the token only in the hidden input", async () => {
      const html = await OwnerSetupPage({ token, email: "owner@example.com" });
      expect(html).toContain('action="/dashboard/setup"');
      expect(html).toContain('method="POST"');
      expect(html).toContain(`<input type="hidden" name="token" value="${token}"`);
      expect(html.split(token).length - 1).toBe(1);
      expect(html).toContain("owner@example.com");
      expect(html).toContain('autocomplete="new-password"');
      expect(html).toContain('name="confirm"');
      expect(html).toContain('<meta name="referrer" content="strict-origin"');
    });

    test("OwnerSetupPage escapes a hostile email and error", async () => {
      const html = await OwnerSetupPage({
        token,
        email: "<script>alert(1)</script>@example.com",
        error: "<img src=x onerror=alert(2)>",
      });
      expect(html).not.toContain("<script>alert(1)</script>");
      expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;@example.com");
      expect(html).not.toContain("<img src=x");
      expect(html).toContain("&lt;img src=x onerror=alert(2)&gt;");
    });

    test("OwnerSetupInvalidPage points at reset-owner and sends the origin-only referrer", async () => {
      const html = await OwnerSetupInvalidPage();
      expect(html).toContain("not valid");
      expect(html).toContain("src/db/reset-owner.ts");
      expect(html).toContain('<meta name="referrer" content="strict-origin"');
      expect(html).not.toContain("<form");
    });
  });

  describe("Invitation pages (#217)", () => {
    const token = "Q".repeat(20) + "b-c_d".repeat(4) + "xyz";

    test("InviteAcceptPage: token only in the hidden input, hostile values escaped", async () => {
      const html = await InviteAcceptPage({
        token,
        workspaceName: "<i>Acme</i>",
        email: "<script>alert(1)</script>@example.com",
        role: "member",
        name: '"><img src=x onerror=alert(3)>',
        error: "<img src=x onerror=alert(2)>",
      });
      expect(html).toContain('action="/dashboard/invite"');
      expect(html).toContain(`<input type="hidden" name="token" value="${token}"`);
      /** Once per form: create an account, or sign in (#533). */
      expect(html.split(token).length - 1).toBe(2);
      expect(html.split(`name="token" value="${token}"`).length - 1).toBe(2);
      expect(html).toContain("&lt;i&gt;Acme&lt;/i&gt;");
      expect(html).toContain('<meta name="referrer" content="strict-origin"');
      expect(html).not.toContain("<script>alert(1)</script>");
      expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;@example.com");
      expect(html).toContain("&lt;img src=x onerror=alert(2)&gt;");
      /** Attribute escaping encodes the quote, so the value cannot break out. */
      expect(html).toContain('value="&#34;><img src=x onerror=alert(3)>"');
      expect(html).not.toContain('value=""><img');
    });

    test("InviteInvalidPage carries no form; InviteAccountExistsPage only the way to sign in", async () => {
      const invalid = await InviteInvalidPage();
      expect(invalid).toContain("This invitation link is not valid");
      expect(invalid).not.toContain("<form");
      const exists = await InviteAccountExistsPage({ token });
      expect(exists.split("<form").length - 1).toBe(1);
      expect(exists).toContain('action="/dashboard/invite/sign-in"');
    });

    test("InviteConfirmPage and InviteWrongAccountPage escape stored values (#533)", async () => {
      const confirm = await InviteConfirmPage({
        token,
        workspaceName: "<i>Acme</i>",
        email: "<b>x</b>@example.com",
        role: "member",
      });
      expect(confirm).toContain('action="/dashboard/invite/accept"');
      expect(confirm.split(token).length - 1).toBe(1);
      expect(confirm).toContain("&lt;i&gt;Acme&lt;/i&gt;");
      expect(confirm).toContain("&lt;b&gt;x&lt;/b&gt;@example.com");
      const wrong = await InviteWrongAccountPage({
        invitedEmail: "<b>x</b>@example.com",
        email: "<b>y</b>@example.com",
      });
      expect(wrong).toContain("&lt;b&gt;x&lt;/b&gt;@example.com");
      expect(wrong).toContain("&lt;b&gt;y&lt;/b&gt;@example.com");
    });

    test("InvitationsPage escapes stored values and the revealed link", async () => {
      const html = await InvitationsPage({
        invitations: [
          {
            id: "utk_1",
            email: "<b>x</b>@example.com",
            role: "admin",
            invitedBy: "<i>Ann</i>",
            createdAt: new Date(),
            expiresAt: new Date(),
          },
        ],
        grantable: ["member"],
        revealedLink: "https://mail.example.com/dashboard/invite?token=<x>",
      });
      expect(html).not.toContain("<b>x</b>");
      expect(html).not.toContain("<i>Ann</i>");
      expect(html).toContain("token=&lt;x&gt;");
      /** An admin invitation shown to an admin: no Resend/Revoke for it. */
      expect(html).not.toContain("/dashboard/invitations/utk_1/revoke");
      expect(html).toContain("Owner only");
    });
  });

  describe("Password reset pages (#277)", () => {
    const token = "R".repeat(20) + "b-c_d".repeat(4) + "xyz";

    test("PasswordResetPage: token only in the hidden input, hostile values escaped", async () => {
      const html = await PasswordResetPage({
        token,
        email: "<script>alert(1)</script>@example.com",
        error: "<img src=x onerror=alert(2)>",
      });
      expect(html).toContain('action="/dashboard/reset"');
      expect(html).toContain(`<input type="hidden" name="token" value="${token}"`);
      expect(html.split(token).length - 1).toBe(1);
      expect(html).toContain('<meta name="referrer" content="strict-origin"');
      expect(html).not.toContain("<script>alert(1)</script>");
      expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;@example.com");
      expect(html).toContain("&lt;img src=x onerror=alert(2)&gt;");
    });

    test("PasswordResetInvalidPage carries no form", async () => {
      const html = await PasswordResetInvalidPage();
      expect(html).toContain("This password reset link is not valid");
      expect(html).not.toContain("<form");
    });

    test("UsersPage: the reset action only where allowed, the revealed link escaped", async () => {
      const html = await UsersPage({
        accounts: [
          {
            id: "usr_owner",
            email: "owner@example.com",
            name: null,
            isInstanceOwner: true,
            memberships: [
              { workspaceId: "ws_x", workspaceName: "<b>Ops</b>", role: "owner" },
            ],
            disabled: false,
            createdAt: new Date(),
          },
          {
            id: "usr_admin",
            email: "admin@example.com",
            name: "Ada",
            isInstanceOwner: false,
            memberships: [
              { workspaceId: "ws_x", workspaceName: "<b>Ops</b>", role: "admin" },
            ],
            disabled: false,
            createdAt: new Date(),
          },
          {
            id: "usr_member",
            email: "member@example.com",
            name: "Max",
            isInstanceOwner: false,
            memberships: [
              { workspaceId: "ws_x", workspaceName: "<b>Ops</b>", role: "member" },
            ],
            disabled: false,
            createdAt: new Date(),
          },
          {
            id: "usr_off",
            email: "off@example.com",
            name: "Off",
            isInstanceOwner: false,
            memberships: [
              { workspaceId: "ws_x", workspaceName: "<b>Ops</b>", role: "member" },
            ],
            disabled: true,
            createdAt: new Date(),
          },
        ],
        viewerId: "usr_owner",
        ownerless: [],
        revealedResetLink: "https://mail.example.com/dashboard/reset?token=<x>",
      });
      expect(html).toContain('action="/dashboard/users/usr_member/reset-password"');
      expect(html).toContain("/dashboard/users/usr_admin/reset-password");
      expect(html).not.toContain("/dashboard/users/usr_owner/reset-password");
      expect(html).not.toContain("/dashboard/users/usr_off/reset-password");
      expect(html).toContain("&lt;b&gt;Ops&lt;/b&gt;");
      expect(html).not.toContain("<b>Ops</b>");
      expect(html).toContain("token=&lt;x&gt;");
      expect(html).not.toContain("token=<x>");
    });
  });

  describe("Change password page (#279)", () => {
    test("AccountPasswordPage: the fixed action, three empty password fields, hostile values escaped", async () => {
      const html = await AccountPasswordPage({
        email: "<script>alert(1)</script>@example.com",
        flash: { message: "<img src=x onerror=alert(2)>", type: "error" },
      });
      expect(html).toContain('action="/dashboard/account/password"');
      for (const name of ["current", "password", "confirm"]) {
        expect(html).toMatch(new RegExp(`<input[^>]*type="password"[^>]*name="${name}"`));
      }
      expect(html).toContain('autocomplete="current-password"');
      /** No field is ever refilled: no password reaches a page. */
      expect(html).not.toMatch(/<input[^>]*type="password"[^>]*value=/);
      expect(html).not.toContain("<script>alert(1)</script>");
      expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;@example.com");
      expect(html).toContain("&lt;img src=x onerror=alert(2)&gt;");
    });

    test("the sidebar links every role to the page, highlighted on it", async () => {
      const html = await AccountPasswordPage({ email: "member@example.com" });
      expect(html).toContain('href="/dashboard/account/password"');
      expect(html).toContain("Change password");
      const other = await TemplatesPage({ templates: [], creators, viewer });
      expect(other).toContain('href="/dashboard/account/password"');
    });
  });

  describe("Profile page (#546)", () => {
    test("shows the stored name and the email, escaped; no name is an empty field", async () => {
      const html = await AccountProfilePage({
        email: "<b>@example.com",
        name: '"><script>alert(1)</script>',
      });
      expect(html).toContain('action="/dashboard/account/profile"');
      expect(html).toContain("&lt;b&gt;@example.com");
      expect(html).toMatch(/<input[^>]*name="name"[^>]*value="&#34;>/);
      expect(await AccountProfilePage({ email: "a@example.com", name: null })).toMatch(
        /<input[^>]*name="name"[^>]*value=""/,
      );
    });

    test("only the viewer's own row links to it", async () => {
      const link = 'href="/dashboard/account/profile"';
      const own = await AccountName({ name: "Ann <i>", isViewer: true });
      expect(own).toContain("Ann &lt;i&gt;");
      expect(own).toContain(link);
      const nameless = await AccountName({ name: null, isViewer: true });
      expect(nameless).toContain(link);
      expect(nameless).toContain("(no name)");
      const other = await AccountName({ name: null, isViewer: false });
      expect(other).toContain("(no name)");
      expect(other).not.toContain(link);
      expect(other).not.toContain("(you)");
    });
  });

  describe("Active sessions page (#281)", () => {
    const signedInAt = new Date();
    const base = {
      ip: "203.0.113.7",
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
      location: null,
      createdAt: signedInAt,
      lastSeenAt: signedInAt,
    };

    test("one revoke form per session, this device marked, hostile values escaped", async () => {
      const html = await AccountSessionsPage({
        sessions: [
          { ...base, id: "ses_here" },
          {
            ...base,
            id: "ses_other",
            ip: "<b>1</b>",
            userAgent: "<script>alert(1)</script>",
            location: "<img src=x onerror=alert(2)>",
          },
        ],
        currentSessionId: "ses_here",
        flash: { message: "<i>done</i>", type: "success" },
      });
      expect(html).toContain('action="/dashboard/account/sessions/ses_here/revoke"');
      expect(html).toContain('action="/dashboard/account/sessions/ses_other/revoke"');
      expect(html).toContain('action="/dashboard/account/sessions/revoke-others"');
      expect(html.match(/This device/g)?.length).toBe(1);
      expect(html).toContain("Chrome on macOS");
      expect(html).toContain("Approximate location");
      expect(html).not.toContain("<script>alert(1)</script>");
      expect(html).not.toContain("<img src=x");
      expect(html).not.toContain("<b>1</b>");
      expect(html).not.toContain("<i>done</i>");
      expect(html).toContain("&lt;img src=x onerror=alert(2)&gt;");
    });

    test("only this device: no sign out others button, no location column", async () => {
      const html = await AccountSessionsPage({
        sessions: [{ ...base, id: "ses_here" }],
        currentSessionId: "ses_here",
      });
      expect(html).not.toContain("revoke-others");
      expect(html).not.toContain("Approximate location");
    });

    test("the sidebar links every role to the page, highlighted on it", async () => {
      const html = await AccountSessionsPage({ sessions: [], currentSessionId: "ses_x" });
      expect(html).toContain('href="/dashboard/account/sessions"');
      expect(html).toContain("No active sessions.");
      const other = await TemplatesPage({ templates: [], creators, viewer });
      expect(other).toContain('href="/dashboard/account/sessions"');
      expect(other).toContain("Active sessions");
    });
  });
});

describe("Two-factor pages (#220)", () => {
  const off = { enabled: false, enabledAt: null, recoveryCodesLeft: 0 };
  const on = { enabled: true, enabledAt: new Date(), recoveryCodesLeft: 2 };
  const secret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  const uri = `otpauth://totp/BunMail:owner%40example.com?secret=${secret}&issuer=BunMail`;

  test("LoginTwoFactorPage: the code form, a cancel that signs out, the error escaped", async () => {
    const html = await LoginTwoFactorPage({
      error: "<img src=x onerror=alert(1)>",
      totp: true,
      passkey: false,
    });
    expect(html).toContain('action="/dashboard/login/two-factor"');
    expect(html).toContain('name="code"');
    expect(html).toContain('autocomplete="one-time-code"');
    expect(html).toContain('action="/dashboard/logout"');
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  test("off: one button to start, the policy notice only when required", async () => {
    const html = await AccountTwoFactorPage({
      status: off,
      pending: null,
      required: false,
    });
    expect(html).toContain('action="/dashboard/account/two-factor/start"');
    expect(html).not.toContain("Your role requires");
    const required = await AccountTwoFactorPage({
      status: off,
      pending: null,
      required: true,
    });
    expect(required).toContain("Your role requires two-factor authentication");
  });

  test("enrolment: a QR code, the key grouped, the confirm form, never the URI", async () => {
    const html = await AccountTwoFactorPage({
      status: off,
      pending: { secret, uri },
      required: false,
    });
    expect(html).toContain("<svg");
    expect(html).toContain("JBSW Y3DP EHPK 3PXP");
    expect(html).toContain('action="/dashboard/account/two-factor/confirm"');
    expect(html).not.toContain("otpauth");
    expect(html).not.toContain(secret);
  });

  test("on: codes left, regenerate and disable forms, recovery codes escaped when revealed", async () => {
    const html = await AccountTwoFactorPage({
      status: on,
      pending: null,
      required: false,
      recoveryCodes: ["abcd-efgh-ijkl-mnop", "<script>alert(1)</script>"],
      flash: { message: "<i>done</i>", type: "success" },
    });
    expect(html).toContain("Two-factor authentication is on.");
    expect(html).toContain("running out of recovery codes");
    expect(html).toContain('action="/dashboard/account/two-factor/recovery-codes"');
    expect(html).toContain('action="/dashboard/account/two-factor/disable"');
    expect(html).toContain("abcd-efgh-ijkl-mnop");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<i>done</i>");
    expect(html).not.toMatch(/<input[^>]*type="password"[^>]*value=/);
  });

  test("the sidebar links every role to the page", async () => {
    const other = await TemplatesPage({ templates: [], creators, viewer });
    expect(other).toContain('href="/dashboard/account/two-factor"');
    expect(other).toContain("Two-factor");
  });

  test("QrCode: integers and fixed strings only; the encoded value never appears", async () => {
    const svg = await QrCode({ value: uri, label: "QR code" });
    expect(svg).not.toContain("otpauth");
    expect(svg).not.toContain(secret);
    const path = svg.match(/<path d="([^"]*)"/)?.[1] ?? "";
    expect(path.length).toBeGreaterThan(0);
    expect(path).toMatch(/^(M\d+,\d+h1v1h-1z)+$/);
    expect(svg).toMatch(/viewBox="0 0 \d+ \d+"/);
    /** Deterministic: the same value gives the same code. */
    expect(await QrCode({ value: uri, label: "QR code" })).toBe(svg);
  });
});

describe("Component render smoke tests", () => {
  test("FlashMessage with various types", () => {
    expect(typeof FlashMessage({ message: "ok", type: "success" })).toBe("string");
    expect(typeof FlashMessage({ message: "bad", type: "error" })).toBe("string");
  });

  test("HtmlPreview with HTML body", () => {
    const pageHref = "/dashboard/emails/msg_x";
    expect(typeof HtmlPreview({ html: "<p>hi</p>", pageHref })).toBe("string");
    expect(typeof HtmlPreview({ html: "", pageHref })).toBe("string");
    expect(typeof HtmlPreview({ html: "<p>x</p>", pageHref, title: "Custom" })).toBe(
      "string",
    );
  });

  test("LiveHtmlPreview: sandboxed iframe seeded with sample-rendered HTML", async () => {
    const empty = await LiveHtmlPreview({ textareaId: "html" });
    expect(empty).toContain("live-html-preview-frame");
    expect(empty).toContain('sandbox="allow-same-origin"');
    expect(empty).toContain('data-source="html"');

    /** initialHtml is sample-rendered for the first (pre-JS) paint. */
    const seeded = await LiveHtmlPreview({
      textareaId: "html",
      initialHtml: "<p>Hi {{name}}</p>",
    });
    expect(seeded).toContain("Alex Doe");
    expect(seeded).not.toContain("{{name}}");

    /** `samples: false` (the Send form): placeholders stay as typed. */
    const plain = await LiveHtmlPreview({
      textareaId: "html",
      initialHtml: "<p>Hi {{name}}</p>",
      samples: false,
    });
    expect(plain).toContain("{{name}}");
    expect(plain).toContain('data-samples="off"');
    expect(seeded).not.toContain("data-samples");

    /** `untrusted` (a reply): the email preview's policy, images blocked. */
    const untrusted = await LiveHtmlPreview({
      textareaId: "html",
      initialHtml: '<meta http-equiv="refresh" content="0;url=https://t.example">hi',
      samples: false,
      untrusted: true,
    });
    expect(untrusted).toContain("img-src data:");
    expect(untrusted).not.toContain("refresh");
    expect(seeded).not.toContain("data-csp");
  });

  test("Pagination: first / middle / last page", () => {
    expect(
      typeof Pagination({ page: 1, limit: 20, total: 100, baseUrl: "/dashboard/emails" }),
    ).toBe("string");
    expect(
      typeof Pagination({ page: 3, limit: 20, total: 100, baseUrl: "/dashboard/emails" }),
    ).toBe("string");
    expect(
      typeof Pagination({ page: 5, limit: 20, total: 100, baseUrl: "/dashboard/emails" }),
    ).toBe("string");
    /** Single page, should render nothing meaningful but shouldn't throw. */
    expect(typeof Pagination({ page: 1, limit: 20, total: 5, baseUrl: "/x" })).toBe(
      "string",
    );
  });

  test("StatusBadge for each known status", () => {
    for (const status of ["queued", "sending", "sent", "failed", "bounced"]) {
      expect(typeof StatusBadge({ status })).toBe("string");
    }
    /** Unknown status, should still render. */
    expect(typeof StatusBadge({ status: "unknown" })).toBe("string");
  });
});

describe("Record ownership on the pages (#219)", () => {
  const names: ReadonlyMap<string, string> = new Map([["usr_ann", "Ann"]]);

  test("a member's API keys page has no admin checkbox, toggle or Created by column", async () => {
    const html = await ApiKeysPage({
      keys: [{ ...apiKey, createdByUserId: "usr_ann" }],
      creators: names,
      adminCreatorIds: new Set(),
      canManageAll: false,
      tab: "active",
    });
    expect(html).toContain("The keys you created");
    expect(html).not.toContain('name="isAdmin"');
    expect(html).not.toContain("/dashboard/api-keys/key_x/admin");
    expect(html).not.toContain("Created by");
    /** Revoke and senders stay: they act on the member's own key. */
    expect(html).toContain("/dashboard/api-keys/key_x/revoke");
  });

  test("an admin's API keys page names each key's creator and why it is disabled", async () => {
    const html = await ApiKeysPage({
      keys: [
        { ...apiKey, id: "key_a", createdByUserId: "usr_ann" },
        { ...apiKey, id: "key_b", createdByUserId: null },
        {
          ...apiKey,
          id: "key_c",
          isActive: false,
          disabledReason: "creator_deactivated",
          createdByUserId: "usr_ann",
        },
        { ...apiKey, id: "key_d", isActive: false, disabledReason: "creator_removed" },
        {
          ...apiKey,
          id: "key_f",
          isActive: false,
          disabledReason: "member_removed",
          createdByUserId: "usr_gone",
        },
        { ...apiKey, id: "key_e", isActive: false, disabledReason: null },
      ],
      creators: names,
      adminCreatorIds: new Set(),
      canManageAll: true,
      tab: "revoked",
    });
    expect(html).toContain("Created by");
    expect(html).toContain("Ann");
    expect(html).toContain("Disabled: creator deactivated");
    expect(html).toContain("Disabled: creator removed");
    expect(html).toContain("Disabled: creator left the workspace");
    expect(html).toContain("Former member");
    expect(html).toContain('name="isAdmin"');
  });

  test("a member sees the delete button on its own templates only", async () => {
    const html = await TemplatesPage({
      templates: [
        { ...template, id: "tpl_own", createdByUserId: "usr_ann" },
        { ...template, id: "tpl_other", createdByUserId: "usr_bob" },
      ],
      creators: names,
      viewer: { id: "usr_ann", canManageAll: false },
    });
    expect(html).toContain("/dashboard/templates/tpl_own/delete");
    expect(html).not.toContain("/dashboard/templates/tpl_other/delete");
    /** An id missing from the accounts reads as a former member. */
    expect(html).toContain("Former member");
  });

  test("a read-only template detail has no save or delete", async () => {
    const html = await TemplateDetailPage({ template, creators: names, canEdit: false });
    expect(html).toContain("Read-only");
    expect(html).not.toContain("Save Changes");
    expect(html).not.toContain("/dashboard/templates/tpl_x/delete");
  });

  test("domains and webhooks lists name the creator", async () => {
    const domainsHtml = await DomainsPage({
      domains: [{ ...domain, createdByUserId: "usr_ann" }],
      creators: names,
    });
    expect(domainsHtml).toContain("Created by");
    expect(domainsHtml).toContain("Ann");
    const hooksHtml = await WebhooksPage({ webhooks: [webhook], creators: names });
    expect(hooksHtml).toContain("Owner");
  });
});

describe("API keys page: the Make admin button (#219)", () => {
  test("only keys of an active admin or the owner (or with no creator) can be promoted", async () => {
    const html = await ApiKeysPage({
      keys: [
        { ...apiKey, id: "key_admins", createdByUserId: "usr_admin" },
        { ...apiKey, id: "key_members", createdByUserId: "usr_member" },
        { ...apiKey, id: "key_owners", createdByUserId: null },
        {
          ...apiKey,
          id: "key_member_admin",
          isAdmin: true,
          createdByUserId: "usr_member",
        },
      ],
      creators: new Map(),
      adminCreatorIds: new Set(["usr_admin"]),
      canManageAll: true,
      tab: "active",
    });
    expect(html).toContain("/dashboard/api-keys/key_admins/admin");
    expect(html).toContain("/dashboard/api-keys/key_owners/admin");
    expect(html).not.toContain("/dashboard/api-keys/key_members/admin");
    /** Making an admin key restricted always stays possible. */
    expect(html).toContain("/dashboard/api-keys/key_member_admin/admin");
  });
});

describe("Passkey pages (#223)", () => {
  test("LoginPage: the passkey button only when passkeys are on, bound by data attributes", async () => {
    const off = await LoginPage({});
    expect(off).not.toContain("Sign in with a passkey");
    const on = await LoginPage({ passkey: true });
    expect(on).toContain("Sign in with a passkey");
    expect(on).toContain('data-passkey="get"');
    expect(on).toContain('data-passkey-options="/dashboard/login/passkey/options"');
    expect(on).toContain('action="/dashboard/login/passkey"');
    expect(on).toContain('name="credential"');
    expect(on).not.toMatch(/\son[a-z]+=/i);
    /** Rate-limited: no passkey button either. */
    expect(await LoginPage({ passkey: true, disabled: true })).not.toContain(
      "Sign in with a passkey",
    );
  });

  test("LoginTwoFactorPage offers exactly the account's factors", async () => {
    const both = await LoginTwoFactorPage({ totp: true, passkey: true });
    expect(both).toContain("Use a passkey");
    expect(both).toContain('name="code"');
    const passkeyOnly = await LoginTwoFactorPage({ totp: false, passkey: true });
    expect(passkeyOnly).toContain("Use a passkey");
    expect(passkeyOnly).not.toContain('name="code"');
    expect(passkeyOnly).toContain('action="/dashboard/login/two-factor/passkey"');
    const totpOnly = await LoginTwoFactorPage({ totp: true, passkey: false });
    expect(totpOnly).not.toContain("Use a passkey");
    const neither = await LoginTwoFactorPage({ totp: false, passkey: false });
    expect(neither).toContain("passkeys are switched off on this");
    expect(neither).toContain('action="/dashboard/logout"');
  });

  test("AccountPasskeysPage: names escaped, dates, the add form, off and required notices", async () => {
    const passkeys = [
      {
        id: "crd_a",
        name: "<img src=x onerror=alert(1)>",
        createdAt: new Date(Date.UTC(2026, 9, 1)),
        lastUsedAt: null,
      },
      {
        id: "crd_b",
        name: "YubiKey",
        createdAt: new Date(Date.UTC(2026, 9, 2)),
        lastUsedAt: new Date(Date.UTC(2026, 9, 3)),
      },
    ];
    const html = await AccountPasskeysPage({ passkeys, enabled: true, required: false });
    expect(html).toContain(">&lt;img src=x onerror=alert(1)&gt;</p>");
    expect(html).not.toContain("<img src=x onerror=alert(1)></p>");
    /** In the rename field's value only `"` and `&` matter: the value is a quoted attribute. */
    expect(html).toContain('value="<img src=x onerror=alert(1)>"');
    expect(html).toContain("Last used never");
    expect(html).toContain('datetime="2026-10-03T00:00:00.000Z"');
    expect(html).toContain('action="/dashboard/account/passkeys/crd_a/rename"');
    expect(html).toContain('action="/dashboard/account/passkeys/crd_b/delete"');
    expect(html).toContain('data-passkey="create"');
    expect(html).toContain('data-passkey-options="/dashboard/account/passkeys/options"');
    expect(html).not.toContain("Your role requires");
    expect(html).not.toContain("switched off");

    const off = await AccountPasskeysPage({
      passkeys: [],
      enabled: false,
      required: true,
    });
    expect(off).toContain("Passkeys are switched off on this server");
    expect(off).toContain("Your role requires a second factor");
    expect(off).not.toContain('data-passkey="create"');
    expect(off).toContain("No passkeys yet.");
  });
});

describe("API keys page: Active and Revoked tabs", () => {
  const keys = [
    { ...apiKey, id: "key_live", name: "Live key" },
    {
      ...apiKey,
      id: "key_gone",
      name: "Gone key",
      isActive: false,
      disabledReason: null,
    },
    {
      ...apiKey,
      id: "key_off",
      name: "Off key",
      isActive: false,
      disabledReason: "creator_deactivated" as const,
    },
  ];
  const render = (tab: "active" | "revoked"): Promise<string> | string =>
    ApiKeysPage({
      keys,
      creators: new Map(),
      adminCreatorIds: new Set(),
      canManageAll: true,
      tab,
    });

  test("the default tab shows active keys only, with both counts", async () => {
    const html = await render("active");
    expect(html).toContain("Live key");
    expect(html).not.toContain("Gone key");
    expect(html).not.toContain("Off key");
    expect(html).toContain("Active (1)");
    expect(html).toContain("Revoked (2)");
    expect(html).toContain('href="/dashboard/api-keys?tab=revoked"');
    expect(html).toMatch(/aria-selected="true"[^>]*>Active \(1\)/);
  });

  test("the Revoked tab shows revoked and disabled keys only, without actions", async () => {
    const html = await render("revoked");
    expect(html).not.toContain("Live key");
    expect(html).toContain("Gone key");
    expect(html).toContain("Off key");
    expect(html).toContain("Disabled: creator deactivated");
    expect(html).not.toContain("/revoke");
    expect(html).toMatch(/aria-selected="true"[^>]*>Revoked \(2\)/);
  });

  test("an empty tab says so instead of an empty table", async () => {
    const html = await ApiKeysPage({
      keys: [keys[0]!],
      creators: new Map(),
      adminCreatorIds: new Set(),
      canManageAll: true,
      tab: "revoked",
    });
    expect(html).toContain("No revoked or disabled API keys.");
    expect(html).toContain("Revoked (0)");
    expect(html).not.toContain("<table");
  });

  test("the tab query value is narrowed: only `revoked` opens that tab", () => {
    expect(apiKeysTabOf("revoked")).toBe("revoked");
    expect(apiKeysTabOf(undefined)).toBe("active");
    expect(apiKeysTabOf("active")).toBe("active");
    expect(apiKeysTabOf("REVOKED")).toBe("active");
    expect(apiKeysTabOf("<script>")).toBe("active");
  });
});
