/**
 * Catch-up listing of inbound mail (#507) on a real Postgres:
 * `GET /api/v1/inbound?after=<id>` and `?since=<timestamp>` return mail
 * oldest first with a `nextAfter` cursor; mail received in the same instant
 * (down to the microsecond) is returned once each, a trashed cursor still
 * works, a purged one is refused, and the parameters cannot be mixed.
 */
import { describe, test, expect, beforeEach } from "bun:test";
import { Elysia, ValidationError } from "elysia";
import { eq, sql } from "drizzle-orm";
import { inboundPlugin } from "../../src/modules/inbound/inbound.plugin.ts";
import { inboundEmails } from "../../src/modules/inbound/models/inbound-email.schema.ts";
import {
  InboundCursorNotFoundError,
  InboundListQueryError,
} from "../../src/modules/inbound/errors.ts";
import { truncateAll, seed, db } from "./_helpers.ts";
import { readJson } from "../read-json.ts";

/** Mirrors the global onError mapping in src/app.ts for these errors. */
const app = new Elysia()
  .onError(({ code, error, set }) => {
    if (code === "VALIDATION" && error instanceof ValidationError) {
      set.status = 422;
      return { success: false, code: "VALIDATION_ERROR" };
    }
    if (
      error instanceof InboundCursorNotFoundError ||
      error instanceof InboundListQueryError
    ) {
      set.status = error.status;
      return { success: false, error: error.message, code: error.code };
    }
    return undefined;
  })
  .use(inboundPlugin);

let adminKey = "";

interface ListBody {
  success: boolean;
  code?: string;
  data: { id: string }[];
  pagination: { page?: number; total?: number; limit: number; nextAfter?: string | null };
}

/** GETs the inbound list with the admin key. */
async function list(query: string): Promise<{ status: number; body: ListBody }> {
  const res = await app.handle(
    new Request(`http://localhost/api/v1/inbound?${query}`, {
      headers: { authorization: `Bearer ${adminKey}` },
    }),
  );
  return { status: res.status, body: await readJson<ListBody>(res) };
}

/** Inserts an inbound row received at `at` (a SQL timestamp literal). */
async function insertAt(id: string, at: string): Promise<void> {
  await db.insert(inboundEmails).values({
    workspaceId: "ws_default",
    id,
    fromAddress: "alice@example.org",
    toAddress: "inbox@example.com",
    subject: id,
    receivedAt: sql`${at}::timestamp`,
  });
}

/** Follows `nextAfter` from `start` with `limit`, returning every id seen. */
async function walk(start: string, limit: number): Promise<string[]> {
  const seen: string[] = [];
  let query = `${start}&limit=${limit}`;
  for (let page = 0; page < 20; page++) {
    const { status, body } = await list(query);
    expect(status).toBe(200);
    seen.push(...body.data.map((r) => r.id));
    const next = body.pagination.nextAfter;
    if (next === null || next === undefined) return seen;
    query = `after=${next}&limit=${limit}`;
  }
  throw new Error("cursor walk did not end");
}

beforeEach(async () => {
  await truncateAll();
  adminKey = (await seed.apiKey({ name: "admin", isAdmin: true })).rawKey;
  /**
   * Ids sort differently from the times, so the order really comes from
   * (received_at, id); b, c and d arrive in the same microsecond.
   */
  await insertAt("inb_e", "2026-12-01 10:00:00.000001");
  await insertAt("inb_d", "2026-12-01 10:00:01.500000");
  await insertAt("inb_b", "2026-12-01 10:00:01.500000");
  await insertAt("inb_c", "2026-12-01 10:00:01.500000");
  await insertAt("inb_a", "2026-12-01 10:00:02.000000");
});

describe("GET /api/v1/inbound catch-up cursor (#507)", () => {
  test("after: pages oldest first through equal timestamps, each row once", async () => {
    const ids = await walk("after=inb_e", 2);
    expect(ids).toEqual(["inb_b", "inb_c", "inb_d", "inb_a"]);
  });

  test("since: everything after the instant, oldest first, then the cursor", async () => {
    const first = await list("since=2026-12-01T10:00:00.500Z&limit=2");
    expect(first.status).toBe(200);
    expect(first.body.data.map((r) => r.id)).toEqual(["inb_b", "inb_c"]);
    expect(first.body.pagination).toEqual({ limit: 2, nextAfter: "inb_c" });

    expect(await walk("since=2026-12-01T10:00:00.500Z", 2)).toEqual([
      "inb_b",
      "inb_c",
      "inb_d",
      "inb_a",
    ]);
  });

  test("a cursor in the same millisecond as the next row: compared to the microsecond", async () => {
    await insertAt("inb_f", "2026-12-01 10:00:03.123456");
    await insertAt("inb_g", "2026-12-01 10:00:03.123789");

    const { status, body } = await list("after=inb_f");
    expect(status).toBe(200);
    expect(body.data.map((r) => r.id)).toEqual(["inb_g"]);
    expect(body.pagination.nextAfter).toBeNull();
  });

  test("the last page has nextAfter null", async () => {
    const { body } = await list("after=inb_d&limit=5");
    expect(body.data.map((r) => r.id)).toEqual(["inb_a"]);
    expect(body.pagination.nextAfter).toBeNull();
  });

  test("trashed mail is skipped, and a trashed cursor still works", async () => {
    await db
      .update(inboundEmails)
      .set({ deletedAt: new Date() })
      .where(eq(inboundEmails.id, "inb_c"));

    expect(await walk("after=inb_e", 10)).toEqual(["inb_b", "inb_d", "inb_a"]);
    expect(await walk("after=inb_c", 10)).toEqual(["inb_d", "inb_a"]);
  });

  test("a cursor that no longer exists: 422 CURSOR_NOT_FOUND", async () => {
    await db.delete(inboundEmails).where(eq(inboundEmails.id, "inb_b"));

    const { status, body } = await list("after=inb_b");
    expect(status).toBe(422);
    expect(body.code).toBe("CURSOR_NOT_FOUND");
  });

  test("after and since together, or with page: 422 INVALID_LIST_QUERY", async () => {
    for (const query of [
      "after=inb_e&since=2026-12-01T10:00:00Z",
      "after=inb_e&page=2",
      "since=2026-12-01T10:00:00Z&page=1",
    ]) {
      const { status, body } = await list(query);
      expect(status).toBe(422);
      expect(body.code).toBe("INVALID_LIST_QUERY");
    }
  });

  test("a malformed since or after: 422 VALIDATION_ERROR", async () => {
    for (const query of [
      "since=yesterday",
      "since=2026-13-45",
      "after=not-an-id",
      "after=inb_",
    ]) {
      const { status, body } = await list(query);
      expect(status).toBe(422);
      expect(body.code).toBe("VALIDATION_ERROR");
    }
  });

  test("without after or since the list is unchanged: newest first, page and total", async () => {
    const { status, body } = await list("limit=2");
    expect(status).toBe(200);
    expect(body.data.map((r) => r.id)[0]).toBe("inb_a");
    expect(body.pagination).toEqual({ page: 1, limit: 2, total: 5 });
  });
});
