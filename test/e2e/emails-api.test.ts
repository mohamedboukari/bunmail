import { describe, test, expect, mock } from "bun:test";
import { Elysia } from "elysia";
import { readJson } from "../read-json.ts";

/**
 * E2E tests for the Emails API (/api/v1/emails).
 *
 * Tests the full HTTP request/response cycle for email endpoints.
 * Mocks the DB, auth middleware, and services to avoid requiring
 * a running database or valid API key.
 */

/** Serialized email shape returned by the API */
interface SerializedEmail {
  id: string;
  from: string;
  to: string;
  cc: string | null;
  bcc: string | null;
  subject: string;
  html: string | null;
  text: string | null;
  status: string;
  source: string;
  attempts: number;
  lastError: string | null;
  messageId: string | null;
  sentAt: string | null;
  createdAt: string;
}

interface EmailResponse {
  success: boolean;
  error?: string;
  data: SerializedEmail;
  /** Sender-domain warnings, only on the send response (#245). */
  warnings?: string[];
}

interface EmailListResponse {
  success: boolean;
  data: SerializedEmail[];
  pagination: { page: number; limit: number; total: number };
}

interface ErrorResponse {
  success: false;
  error: string;
}

/* ─── Mock config ─── */
/** The real module, spread under the stub so every export exists (#293). */
const realConfig = await import("../../src/config.ts");

void mock.module("../../src/config.ts", () => ({
  ...realConfig,
  config: {
    ...realConfig.config,
    database: {
      ...realConfig.config.database,
      url: "postgres://test:test@localhost/test",
    },
    server: { ...realConfig.config.server, port: 3000, host: "0.0.0.0" },
    mail: { ...realConfig.config.mail, hostname: "localhost" },
    dashboard: { ...realConfig.config.dashboard, ownerEmail: null },
    logLevel: "error",
  },
}));

/* ─── Mock logger ─── */
/** The real module, spread under the stub so every export exists (#293). */
const realLogger = await import("../../src/utils/logger.ts");

void mock.module("../../src/utils/logger.ts", () => ({
  ...realLogger,
  logger: {
    debug: mock(() => {}),
    info: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
  },
}));

/* ─── Mock DB ─── */
void mock.module("../../src/db/index.ts", () => ({
  db: {},
}));

/* ─── Test data ─── */
const mockEmail = {
  id: "msg_test123",
  apiKeyId: "key_test",
  domainId: "dom_test",
  fromAddress: "hello@example.com",
  toAddress: "user@test.com",
  cc: null,
  bcc: null,
  replyTo: null,
  subject: "Test",
  html: "<p>Test</p>",
  textContent: "Test",
  status: "queued",
  source: "api",
  attempts: 0,
  lastError: null,
  messageId: null,
  sentAt: null,
  createdAt: new Date("2024-01-01"),
  updatedAt: new Date("2024-01-01"),
  deletedAt: null as Date | null,
};

const mockTrashedEmail = {
  ...mockEmail,
  id: "msg_trashed",
  deletedAt: new Date("2024-02-01"),
};

/* ─── Mock email service ─── */
/** Held so tests can assert what the route passed to the service. */
const createEmailMock = mock((_input: unknown, _apiKeyId: string) =>
  Promise.resolve({ email: mockEmail, warnings: ["spf_unverified"], attachments: [] }),
);
/**
 * The idempotent send (#188): replays when the key is "replay-me", so
 * the route's handling of both outcomes can be checked.
 */
const createEmailIdempotentMock = mock(
  (
    _input: unknown,
    _apiKeyId: string,
    idempotencyKey: string,
    buildResponse: (created: {
      email: typeof mockEmail;
      warnings: string[];
      attachments: never[];
    }) => {
      status: number;
      body: object;
    },
  ) => {
    const response = buildResponse({ email: mockEmail, warnings: [], attachments: [] });
    return Promise.resolve({
      status: response.status,
      body: response.body,
      replayed: idempotencyKey === "replay-me",
    });
  },
);
void mock.module("../../src/modules/emails/services/email.service.ts", () => ({
  createEmail: createEmailMock,
  createEmailIdempotent: createEmailIdempotentMock,
  listEmails: mock(() => Promise.resolve({ data: [mockEmail], total: 1 })),
  /** No `tag` filter in these requests (#189): the real parsing is unit-tested. */
  checkTagFilters: mock(() => []),
  listWorkspaceEmails: mock(() => Promise.resolve({ data: [mockEmail], total: 1 })),
  getEmailById: mock((id: string) =>
    Promise.resolve(id === "msg_test123" ? mockEmail : undefined),
  ),
  getWorkspaceEmail: mock((id: string) =>
    Promise.resolve(id === "msg_test123" ? mockEmail : undefined),
  ),
  getWorkspaceTrashedEmail: mock((id: string) =>
    Promise.resolve(id === "msg_trashed" ? mockTrashedEmail : undefined),
  ),
  trashEmail: mock((id: string) =>
    Promise.resolve(id === "msg_test123" ? mockTrashedEmail : undefined),
  ),
  trashEmails: mock((ids: string[]) => Promise.resolve(ids.length)),
  /** Scheduled emails (#539): tested against the database. */
  rescheduleEmail: mock(() => Promise.resolve({ ok: false, reason: "not_found" })),
  sendScheduledNow: mock(() => Promise.resolve({ ok: false, reason: "not_found" })),
  cancelScheduledEmail: mock(() => Promise.resolve({ ok: false, reason: "not_found" })),
  listTrashedEmails: mock(() => Promise.resolve({ data: [mockTrashedEmail], total: 1 })),
  listWorkspaceTrashedEmails: mock(() =>
    Promise.resolve({ data: [mockTrashedEmail], total: 1 }),
  ),
  restoreEmail: mock((id: string) =>
    Promise.resolve(id === "msg_trashed" ? mockEmail : undefined),
  ),
  restoreWorkspaceEmail: mock((id: string) =>
    Promise.resolve(id === "msg_trashed" ? mockEmail : undefined),
  ),
  permanentDeleteEmail: mock((id: string) =>
    Promise.resolve(id === "msg_trashed" ? mockTrashedEmail : undefined),
  ),
  permanentDeleteWorkspaceEmail: mock((id: string) =>
    Promise.resolve(id === "msg_trashed" ? mockTrashedEmail : undefined),
  ),
  emptyEmailsTrash: mock(() => Promise.resolve(3)),
  emptyWorkspaceEmailsTrash: mock(() => Promise.resolve(3)),
  trashWorkspaceEmail: mock((id: string) =>
    Promise.resolve(id === "msg_test123" ? mockTrashedEmail : undefined),
  ),
  trashWorkspaceEmails: mock((ids: string[]) => Promise.resolve(ids.length)),
  /** Attachment metadata (#181): none in these fixtures. */
  attachmentsFor: mock(() => Promise.resolve(new Map())),
  findAttachmentForDownload: mock(() => Promise.resolve(undefined)),
}));

/* ─── Mock auth + rate limit middleware ─── */
void mock.module("../../src/middleware/auth.ts", () => ({
  authMiddleware: new Elysia({ name: "auth-middleware" }).derive(() => ({
    apiKeyId: "key_test",
    apiKeyName: "Test Key",
  })),
  adminMiddleware: new Elysia({ name: "admin-middleware" }),
}));

void mock.module("../../src/middleware/rate-limit.ts", () => ({
  rateLimitMiddleware: new Elysia({ name: "rate-limit-middleware" }),
  startRateLimitCleanup: () => {},
  stopRateLimitCleanup: () => {},
}));

/* ─── Import plugin after mocking ─── */
const { emailsPlugin } = await import("../../src/modules/emails/emails.plugin.ts");

const app = new Elysia().use(emailsPlugin);

/* ─── Tests ─── */

describe("Emails API E2E", () => {
  describe("POST /api/v1/emails/send", () => {
    test("creates an email and returns serialized response", async () => {
      const response = await app.handle(
        new Request("http://localhost/api/v1/emails/send", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer test_key",
          },
          body: JSON.stringify({
            from: "hello@example.com",
            to: "user@test.com",
            subject: "Test",
            html: "<p>Test</p>",
          }),
        }),
      );

      expect(response.status).toBe(200);
      const body = await readJson<EmailResponse>(response);
      expect(body.success).toBe(true);
      expect(body.data.id).toBe("msg_test123");
      expect(body.data.from).toBe("hello@example.com");
      expect(body.data.to).toBe("user@test.com");
      expect(body.data.subject).toBe("Test");
      expect(body.data.status).toBe("queued");
      /** The service's sender-domain warnings sit next to `data` (#245). */
      expect(body.warnings).toEqual(["spf_unverified"]);
    });

    test("returns 422 on missing required fields", async () => {
      const response = await app.handle(
        new Request("http://localhost/api/v1/emails/send", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer test_key",
          },
          body: JSON.stringify({}),
        }),
      );

      expect(response.status).toBe(422);
    });

    describe("with an Idempotency-Key (#188)", () => {
      /** POSTs a valid send with the given `Idempotency-Key`. */
      function sendWithKey(idempotencyKey: string): Promise<Response> {
        return app.handle(
          new Request("http://localhost/api/v1/emails/send", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: "Bearer test_key",
              "idempotency-key": idempotencyKey,
            },
            body: JSON.stringify({
              from: "hello@example.com",
              to: "user@test.com",
              subject: "Test",
              text: "hi",
            }),
          }),
        );
      }

      test("a first request answers without the replay header", async () => {
        createEmailMock.mockClear();
        createEmailIdempotentMock.mockClear();
        const response = await sendWithKey("first-time");
        expect(response.status).toBe(200);
        expect(response.headers.get("idempotent-replayed")).toBeNull();
        const body = await readJson<EmailResponse>(response);
        expect(body.data.id).toBe("msg_test123");
        expect(createEmailMock).not.toHaveBeenCalled();
        expect(createEmailIdempotentMock).toHaveBeenCalledTimes(1);
        expect(createEmailIdempotentMock.mock.calls[0]![2]).toBe("first-time");
      });

      test("a replay carries Idempotent-Replayed: true", async () => {
        const response = await sendWithKey("replay-me");
        expect(response.status).toBe(200);
        expect(response.headers.get("idempotent-replayed")).toBe("true");
        const body = await readJson<EmailResponse>(response);
        expect(body.data.id).toBe("msg_test123");
      });

      test("an invalid key is a 422 and reaches no service", async () => {
        createEmailIdempotentMock.mockClear();
        const response = await sendWithKey("has a space");
        expect(response.status).toBe(422);
        expect(createEmailIdempotentMock).not.toHaveBeenCalled();
      });
    });

    test("returns 422 when html body exceeds the 5MB cap", async () => {
      /** 6 MB of "a": comfortably over the 5 MB DTO limit */
      const oversizeHtml = "a".repeat(6 * 1024 * 1024);

      const response = await app.handle(
        new Request("http://localhost/api/v1/emails/send", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer test_key",
          },
          body: JSON.stringify({
            from: "hello@example.com",
            to: "user@test.com",
            subject: "Big",
            html: oversizeHtml,
          }),
        }),
      );

      expect(response.status).toBe(422);
    });
  });

  describe("GET /api/v1/emails", () => {
    test("returns paginated list of emails", async () => {
      const response = await app.handle(
        new Request("http://localhost/api/v1/emails", {
          headers: { authorization: "Bearer test_key" },
        }),
      );

      expect(response.status).toBe(200);
      const body = await readJson<EmailListResponse>(response);
      expect(body.success).toBe(true);
      expect(body.data).toHaveLength(1);
      expect(body.data[0]!.id).toBe("msg_test123");
      /** Serialized response exposes the ingress channel (#137). */
      expect(body.data[0]!.source).toBe("api");
      expect(body.pagination.total).toBe(1);
    });

    test("passes replyTo through to the service and returns it (#169)", async () => {
      createEmailMock.mockClear();
      const response = await app.handle(
        new Request("http://localhost/api/v1/emails/send", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer test_key",
          },
          body: JSON.stringify({
            from: "no-reply@example.com",
            to: "user@test.com",
            replyTo: "support@example.com",
            subject: "Test",
            text: "hi",
          }),
        }),
      );
      expect(response.status).toBe(200);
      expect(createEmailMock).toHaveBeenCalledTimes(1);
      expect(createEmailMock.mock.calls[0]![0]).toMatchObject({
        replyTo: "support@example.com",
      });
      const body = await readJson<{ data: Record<string, unknown> }>(response);
      expect(body.data).toHaveProperty("replyTo");
    });

    test("rejects a CR/LF in replyTo with 422 (#169)", async () => {
      const response = await app.handle(
        new Request("http://localhost/api/v1/emails/send", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer test_key",
          },
          body: JSON.stringify({
            from: "no-reply@example.com",
            to: "user@test.com",
            replyTo: "a@example.com\r\nBcc: victim@example.com",
            subject: "Test",
            text: "hi",
          }),
        }),
      );
      expect(response.status).toBe(422);
    });

    test("accepts ?source= filter (#137)", async () => {
      const response = await app.handle(
        new Request("http://localhost/api/v1/emails?source=smtp", {
          headers: { authorization: "Bearer test_key" },
        }),
      );
      /** DTO accepts the value; handler passes it to the service. */
      expect(response.status).toBe(200);
      const body = await readJson<EmailListResponse>(response);
      expect(body.success).toBe(true);
    });

    test("rejects an invalid ?source= value (#137)", async () => {
      const response = await app.handle(
        new Request("http://localhost/api/v1/emails?source=carrierpigeon", {
          headers: { authorization: "Bearer test_key" },
        }),
      );
      /** Union literal validation → 422. */
      expect(response.status).toBe(422);
    });
  });

  describe("GET /api/v1/emails/:id", () => {
    test("returns email when found", async () => {
      const response = await app.handle(
        new Request("http://localhost/api/v1/emails/msg_test123", {
          headers: { authorization: "Bearer test_key" },
        }),
      );

      expect(response.status).toBe(200);
      const body = await readJson<EmailResponse>(response);
      expect(body.success).toBe(true);
      expect(body.data.id).toBe("msg_test123");
    });

    test("returns 404 when email not found", async () => {
      const response = await app.handle(
        new Request("http://localhost/api/v1/emails/msg_nonexistent", {
          headers: { authorization: "Bearer test_key" },
        }),
      );

      expect(response.status).toBe(404);
      const body = await readJson<ErrorResponse>(response);
      expect(body.success).toBe(false);
      expect(body.error).toBe("Email not found");
    });
  });

  describe("Trash endpoints", () => {
    test("DELETE /:id moves email to trash and returns it", async () => {
      const response = await app.handle(
        new Request("http://localhost/api/v1/emails/msg_test123", {
          method: "DELETE",
          headers: { authorization: "Bearer test_key" },
        }),
      );

      expect(response.status).toBe(200);
      const body = await readJson<EmailResponse>(response);
      expect(body.success).toBe(true);
      expect(body.data.id).toBe("msg_trashed");
    });

    test("DELETE /:id returns 404 when email not found", async () => {
      const response = await app.handle(
        new Request("http://localhost/api/v1/emails/msg_nope", {
          method: "DELETE",
          headers: { authorization: "Bearer test_key" },
        }),
      );

      expect(response.status).toBe(404);
    });

    test("POST /bulk-delete returns the count trashed", async () => {
      const response = await app.handle(
        new Request("http://localhost/api/v1/emails/bulk-delete", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer test_key",
          },
          body: JSON.stringify({ ids: ["a", "b", "c"] }),
        }),
      );

      expect(response.status).toBe(200);
      const body = await readJson<{ success: boolean; deleted: number }>(response);
      expect(body.success).toBe(true);
      expect(body.deleted).toBe(3);
    });

    test("GET /trash returns trashed emails", async () => {
      const response = await app.handle(
        new Request("http://localhost/api/v1/emails/trash", {
          headers: { authorization: "Bearer test_key" },
        }),
      );

      expect(response.status).toBe(200);
      const body = await readJson<EmailListResponse>(response);
      expect(body.success).toBe(true);
      expect(body.data).toHaveLength(1);
      expect(body.data[0]!.id).toBe("msg_trashed");
    });

    test("POST /:id/restore restores a trashed email", async () => {
      const response = await app.handle(
        new Request("http://localhost/api/v1/emails/msg_trashed/restore", {
          method: "POST",
          headers: { authorization: "Bearer test_key" },
        }),
      );

      expect(response.status).toBe(200);
      const body = await readJson<EmailResponse>(response);
      expect(body.success).toBe(true);
      expect(body.data.id).toBe("msg_test123");
    });

    test("POST /:id/restore returns 404 when not in trash", async () => {
      const response = await app.handle(
        new Request("http://localhost/api/v1/emails/msg_test123/restore", {
          method: "POST",
          headers: { authorization: "Bearer test_key" },
        }),
      );

      expect(response.status).toBe(404);
    });

    test("DELETE /:id/permanent removes a trashed email", async () => {
      const response = await app.handle(
        new Request("http://localhost/api/v1/emails/msg_trashed/permanent", {
          method: "DELETE",
          headers: { authorization: "Bearer test_key" },
        }),
      );

      expect(response.status).toBe(200);
      const body = await readJson<EmailResponse>(response);
      expect(body.success).toBe(true);
    });

    test("POST /trash/empty returns total purged", async () => {
      const response = await app.handle(
        new Request("http://localhost/api/v1/emails/trash/empty", {
          method: "POST",
          headers: { authorization: "Bearer test_key" },
        }),
      );

      expect(response.status).toBe(200);
      const body = await readJson<{ success: boolean; deleted: number }>(response);
      expect(body.success).toBe(true);
      expect(body.deleted).toBe(3);
    });
  });
});
