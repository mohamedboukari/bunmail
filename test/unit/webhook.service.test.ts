import { describe, test, expect, mock, beforeEach } from "bun:test";

/**
 * Unit tests for webhook.service.ts CRUD methods + the
 * `findWebhooksForEvent` filter (event membership over the JSON
 * array column).
 */

let selectResult: unknown[] = [];
let insertResult: unknown[] = [];
let deleteResult: unknown[] = [];

function chainable<T>(result: T): T {
  const handler: ProxyHandler<object> = {
    get(_, prop) {
      if (prop === "then") {
        return (resolve: (v: unknown) => void) => resolve(result);
      }
      return () => proxy;
    },
  };
  const proxy = new Proxy({}, handler);
  /** The Proxy answers any property chain the service builds, so it stands in for T by design. */
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return proxy as T;
}

/** The real module, spread under the stub so every export exists (#293). */
const realConfig = await import("../../src/config.ts");

/**
 * Own the config mock (complete enough) so a leaked partial stub from an
 * earlier unit file can't shadow `config.webhookDelivery`: `createWebhook`
 * reads `config.webhookDelivery.allowInsecureHttp` for the SSRF guard (#128).
 * Bun's `mock.module` leaks across files; registering ours here (before the
 * import below) makes it the active one for this file. See the #121 fix.
 */
void mock.module("../../src/config.ts", () => ({
  ...realConfig,
  config: {
    ...realConfig.config,
    env: "test",
    database: {
      ...realConfig.config.database,
      url: "postgres://test:test@localhost:5432/test",
    },
    server: { ...realConfig.config.server, port: 3000, host: "0.0.0.0" },
    mail: { ...realConfig.config.mail, hostname: "localhost", publicIps: [] },
    dashboard: { ...realConfig.config.dashboard, ownerEmail: null },
    webhookDelivery: {
      ...realConfig.config.webhookDelivery,
      retentionDays: 30,
      allowInsecureHttp: false,
      maxPerApiKey: 10,
    },
    /** `createWebhook` encrypts the signing secret at rest (#259). */
    dkimEncryptionKey: Buffer.alloc(32, 7),
    logLevel: "error",
    logRedactPii: false,
    /** Read by `applyDomainCheck` when a leaked stub reaches a verification (#250). */
    domainReverify: {
      ...realConfig.config.domainReverify,
      enabled: true,
      intervalHours: 24,
    },
  },
}));

/** The fake db; `transaction` hands it to the callback as the transaction. */
const fakeDb = {
  select: mock(() => chainable(selectResult)),
  insert: mock(() => chainable(insertResult)),
  delete: mock(() => chainable(deleteResult)),
  transaction: <T>(run: (tx: unknown) => Promise<T>): Promise<T> => run(fakeDb),
};

void mock.module("../../src/db/index.ts", () => ({ db: fakeDb }));

const { createWebhook, listWebhooks, listWorkspaceWebhooks, deleteWebhook } =
  await import("../../src/modules/webhooks/services/webhook.service.ts");

const baseHook = {
  id: "whk_x",
  apiKeyId: "key_owner",
  url: "https://93.184.216.34/hook",
  events: ["email.sent"],
  secret: "test-secret-32-bytes-padding-padding",
  isActive: true,
  createdAt: new Date(),
  updatedAt: new Date(),
};

beforeEach(() => {
  selectResult = [];
  insertResult = [];
  deleteResult = [];
});

describe("createWebhook", () => {
  test("returns the inserted row + a 64-char hex secret", async () => {
    insertResult = [baseHook];
    const result = await createWebhook(
      { url: "https://93.184.216.34/hook", events: ["email.sent"] },
      "key_owner",
    );
    expect(result.webhook.id).toBe("whk_x");
    expect(result.secret).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("listWebhooks / listWorkspaceWebhooks", () => {
  test("listWebhooks returns the rows the chain resolves to", async () => {
    selectResult = [baseHook, { ...baseHook, id: "whk_2" }];
    const list = await listWebhooks("key_owner", { page: 1, limit: 100 });
    expect(list.data).toHaveLength(2);
  });

  test("listWorkspaceWebhooks returns rows unscoped", async () => {
    selectResult = [baseHook];
    const list = await listWorkspaceWebhooks("ws_default");
    expect(list).toHaveLength(1);
  });
});

describe("deleteWebhook", () => {
  test("returns the deleted row when present", async () => {
    deleteResult = [baseHook];
    const result = await deleteWebhook("whk_x", "key_owner");
    expect(result?.id).toBe("whk_x");
  });

  test("returns undefined when the scoped delete matched nothing", async () => {
    deleteResult = [];
    expect(await deleteWebhook("whk_missing", "key_owner")).toBeUndefined();
  });
});
