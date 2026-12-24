import { describe, test, expect, mock, beforeEach } from "bun:test";

let selectResult: unknown[] = [];
let insertResult: unknown[] = [];
let updateResult: unknown[] = [];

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

const fakeDb = {
  select: mock(() => chainable(selectResult)),
  insert: mock(() => chainable(insertResult)),
  update: mock(() => chainable(updateResult)),
};
void mock.module("../../src/db/index.ts", () => ({
  db: {
    ...fakeDb,
    transaction: (run: (tx: typeof fakeDb) => Promise<unknown>) => run(fakeDb),
  },
}));

const { createApiKey, listApiKeys, revokeApiKey, findByHash } =
  await import("../../src/modules/api-keys/services/api-key.service.ts");

const baseKey = {
  id: "key_x",
  name: "test",
  keyHash: "abc123",
  keyPrefix: "bm_live_xxxx",
  isActive: true,
  isAdmin: false,
  allowedSenders: [] as string[],
  lastUsedAt: null,
  createdAt: new Date(),
};

beforeEach(() => {
  selectResult = [];
  insertResult = [];
  updateResult = [];
});

describe("createApiKey", () => {
  test("returns the inserted row + a raw key with bm_live_ prefix", async () => {
    insertResult = [baseKey];
    const result = await createApiKey({ name: "test" }, { workspaceId: "ws_default" });
    expect(result.apiKey.id).toBe("key_x");
    expect(result.rawKey.startsWith("bm_live_")).toBe(true);
  });
});

describe("listApiKeys", () => {
  test("returns the rows the chain resolves to", async () => {
    selectResult = [baseKey, { ...baseKey, id: "key_2" }];
    const list = await listApiKeys({ workspaceId: "ws_default" });
    expect(list).toHaveLength(2);
  });
});

describe("revokeApiKey", () => {
  test("returns the row with isActive=false on success", async () => {
    updateResult = [{ ...baseKey, isActive: false }];
    const result = await revokeApiKey("key_x", { workspaceId: "ws_default" });
    expect(result?.isActive).toBe(false);
  });

  test("returns undefined when the key doesn't exist", async () => {
    updateResult = [];
    expect(
      await revokeApiKey("key_missing", { workspaceId: "ws_default" }),
    ).toBeUndefined();
  });
});

describe("findByHash", () => {
  test("returns the row when the hash matches", async () => {
    selectResult = [{ apiKey: baseKey, creatorDisabledAt: null }];
    const result = await findByHash("abc123");
    expect(result?.id).toBe("key_x");
  });

  test("treats a key whose creator is deactivated as unknown (#219)", async () => {
    selectResult = [{ apiKey: baseKey, creatorDisabledAt: new Date() }];
    expect(await findByHash("abc123")).toBeUndefined();
  });

  test("returns undefined when no row matches", async () => {
    selectResult = [];
    expect(await findByHash("nope")).toBeUndefined();
  });
});
