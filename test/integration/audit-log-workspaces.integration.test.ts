/**
 * The audit log by workspace (#528), through the real dashboard and REST
 * plugins against real Postgres.
 *
 * - An admin reads the events of its own workspace: not another
 *   workspace's, and not the instance's (sign-ins, account changes).
 * - The instance owner also reads the instance's events, still not another
 *   workspace's.
 * - The page, its actor filter and the CSV export agree.
 * - An action is stored with the workspace of the key or session that did
 *   it, whichever plane it came through.
 * - Migration `0052` files the past workspace events, changes nothing else
 *   and leaves the log append-only.
 */
import { describe, test, expect, beforeEach } from "bun:test";
import { join } from "path";
import { Elysia } from "elysia";
import { eq, sql } from "drizzle-orm";
import { pagesPlugin } from "../../src/pages/pages.plugin.tsx";
import { exportBudgetMap, resetExportSlots } from "../../src/pages/lib/export-limiter.ts";
import { apiPlugins } from "../../src/modules/api-plugins.ts";
import { auditEvents } from "../../src/modules/audit/models/audit-event.schema.ts";
import { recordAuditEvent } from "../../src/modules/audit/services/audit.service.ts";
import { AUDIT_ACTIONS } from "../../src/modules/audit/types/audit.types.ts";
import { truncateAll, seed, db } from "./_helpers.ts";

const dashboard = new Elysia().use(pagesPlugin);
const api = new Elysia().use(apiPlugins);

const WS_A = "ws_default";
const WS_B = "ws_test_b";

/** One address per seeded event: unique text to look for in a page or a CSV. */
const IPS = { a: "192.0.2.1", b: "192.0.2.2", instance: "192.0.2.3" };

const tokens = { owner: "", adminA: "", adminB: "" };
type Caller = keyof typeof tokens;
const keys = { a: { id: "", rawKey: "" }, b: { id: "", rawKey: "" } };
let memberId = "";

beforeEach(async () => {
  exportBudgetMap.clear();
  resetExportSlots();
  await truncateAll();
  await seed.workspace({ id: WS_B, slug: "test-b" });
  const owner = await seed.owner({ email: "owner@example.com" });
  const adminA = await seed.user({ email: "admin-a@example.com", role: "admin" });
  const adminB = await seed.user({
    email: "admin-b@example.com",
    role: "admin",
    workspaceId: WS_B,
  });
  memberId = (await seed.user({ email: "member@example.com", role: "member" })).id;
  tokens.owner = (await seed.session({ userId: owner.id })).token;
  tokens.adminA = (await seed.session({ userId: adminA.id })).token;
  tokens.adminB = (await seed.session({ userId: adminB.id })).token;
  keys.a = await seed.apiKey({ name: "key-a", isAdmin: true });
  keys.b = await seed.apiKey({ name: "key-b", isAdmin: true, workspaceId: WS_B });
  await db.delete(auditEvents);
});

/** One event of each workspace and one of the instance. */
async function seedEvents(): Promise<void> {
  for (const [workspaceId, key, ip] of [
    [WS_A, keys.a, IPS.a],
    [WS_B, keys.b, IPS.b],
  ] as const) {
    await recordAuditEvent({
      workspaceId,
      action: "domain.created",
      actor: { type: "api_key", id: key.id },
      ip,
    });
  }
  await recordAuditEvent({
    action: "auth.logout",
    actor: { type: "user", id: memberId },
    ip: IPS.instance,
  });
}

/** Reads a dashboard path as `caller`; fails unless it answers 200. */
async function read(caller: Caller, path: string): Promise<string> {
  const response = await dashboard.handle(
    new Request(`http://localhost${path}`, {
      headers: { cookie: `bm_session=${tokens[caller]}` },
    }),
  );
  expect(response.status).toBe(200);
  return await response.text();
}

/** Which seeded events a text shows. */
function shown(text: string): string[] {
  return Object.entries(IPS)
    .filter(([, ip]) => text.includes(ip))
    .map(([name]) => name);
}

/** The events of one action as stored, workspace and actor only. */
function stored(action: string) {
  return db
    .select({ workspaceId: auditEvents.workspaceId, actorId: auditEvents.actorId })
    .from(auditEvents)
    .where(eq(auditEvents.action, action));
}

/** Who sees which events. */
const VISIBLE: ReadonlyArray<[Caller, string[]]> = [
  ["owner", ["a", "instance"]],
  ["adminA", ["a"]],
  ["adminB", ["b"]],
];

describe("who sees which audit events (#528)", () => {
  test.each(VISIBLE)("%s: the page and the CSV export show %p", async (caller, seen) => {
    await seedEvents();
    expect(shown(await read(caller, "/dashboard/audit-log"))).toEqual(seen);
    expect(shown(await read(caller, "/dashboard/audit-log/export.csv"))).toEqual(seen);
  });

  test("the actor filter offers only actors of visible events", async () => {
    await seedEvents();
    const options = {
      a: `value="api_key:${keys.a.id}"`,
      b: `value="api_key:${keys.b.id}"`,
      instance: `value="user:${memberId}"`,
    };
    for (const [caller, seen] of VISIBLE) {
      const page = await read(caller, "/dashboard/audit-log");
      const offered = Object.entries(options)
        .filter(([, option]) => page.includes(option))
        .map(([name]) => name);
      expect({ caller, offered }).toEqual({ caller, offered: seen });
    }
  });

  test("a filter naming another workspace's or the instance's actor finds nothing", async () => {
    await seedEvents();
    for (const query of [
      `actor=api_key:${keys.b.id}`,
      `actor=user:${memberId}`,
      "action=auth.logout",
    ]) {
      expect(shown(await read("adminA", `/dashboard/audit-log?${query}`))).toEqual([]);
      expect(
        shown(await read("adminA", `/dashboard/audit-log/export.csv?${query}`)),
      ).toEqual([]);
    }
  });

  test("the page says which events it covers", async () => {
    expect(await read("owner", "/dashboard/audit-log")).toContain("Every sign-in");
    expect(await read("adminA", "/dashboard/audit-log")).not.toContain("Every sign-in");
  });
});

describe("the workspace stored with an event (#528)", () => {
  test("a REST action carries the calling key's workspace", async () => {
    for (const [name, key] of Object.entries(keys)) {
      const response = await api.handle(
        new Request("http://localhost/api/v1/domains", {
          method: "POST",
          headers: {
            authorization: `Bearer ${key.rawKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: `${name}.example.com` }),
        }),
      );
      expect(response.status).toBeLessThan(300);
    }
    const rows = await stored("domain.created");
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual({ workspaceId: WS_A, actorId: keys.a.id });
    expect(rows).toContainEqual({ workspaceId: WS_B, actorId: keys.b.id });
  });

  test("a dashboard action carries the session's workspace", async () => {
    await read("adminB", "/dashboard/domains/export.csv");
    expect(await stored("export.downloaded")).toMatchObject([{ workspaceId: WS_B }]);
  });

  test("an instance action carries none, even when one is passed", async () => {
    await recordAuditEvent({
      workspaceId: WS_B,
      action: "auth.logout",
      actor: { type: "user", id: memberId },
    });
    expect(await stored("auth.logout")).toEqual([
      { workspaceId: null, actorId: memberId },
    ]);
  });
});

describe("migration 0052: past events (#528)", () => {
  /** Runs the migration file the way the runner does: one transaction, split at breakpoints. */
  async function runMigration(): Promise<void> {
    const file = join(import.meta.dir, "../../drizzle/0052_audit_workspace_backfill.sql");
    const statements = (await Bun.file(file).text()).split("--> statement-breakpoint");
    await db.transaction(async (tx) => {
      for (const statement of statements) await tx.execute(sql.raw(statement));
    });
  }

  /** Every event, whole, by id. */
  function allRows() {
    return db.select().from(auditEvents).orderBy(auditEvents.id);
  }

  test("files workspace events, by the acting key or the default; twice is once", async () => {
    const past = (id: string, action: string, actorType: string, actorId: string) => ({
      id,
      action,
      actorType,
      actorId,
      outcome: "success",
    });
    await db
      .insert(auditEvents)
      .values([
        ...AUDIT_ACTIONS.map((action, i) => past(`aud_${i}`, action, "user", memberId)),
        past("aud_key_a", "domain.created", "api_key", keys.a.id),
        past("aud_key_b", "domain.created", "api_key", keys.b.id),
        past("aud_key_gone", "domain.created", "api_key", "key_deleted"),
      ]);
    /** Already filed: never moved. */
    await db
      .insert(auditEvents)
      .values({ ...past("aud_filed", "domain.created", "user", "u"), workspaceId: WS_B });
    const before = await allRows();

    await runMigration();
    await runMigration();

    const expected: Record<string, string> = { aud_key_b: WS_B, aud_filed: WS_B };
    /** The areas of its day: membership events came later, with `0054` (#533). */
    const area = /^(api_key|domain|webhook|suppression|export)\./;
    for (const row of before) {
      row.workspaceId = area.test(row.action) ? (expected[row.id] ?? WS_A) : null;
    }
    /** Everything but the workspace is exactly as recorded. */
    expect(await allRows()).toEqual(before);
  });

  test("the log is append-only again afterwards", async () => {
    await seedEvents();
    await runMigration();
    const rewrite = db.update(auditEvents).set({ outcome: "failure" });
    const error: unknown = await rewrite.then(
      () => undefined,
      (e: unknown) => (e instanceof Error ? (e.cause ?? e) : e),
    );
    expect(error).toMatchObject({ errno: "42501" });
  });
});
