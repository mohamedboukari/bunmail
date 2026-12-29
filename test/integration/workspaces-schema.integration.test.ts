/**
 * Workspaces part 1 (#514) on a real Postgres after migration `0049`: the
 * default workspace exists; every table that owns data has a NOT NULL
 * `workspace_id` pointing at `workspaces` with `RESTRICT`; audit events and
 * one-time tokens have a nullable one; the TLS report tables
 * (instance-level) have none. Since `0051` (#528) no column has a default,
 * so a row that names no workspace is refused.
 */
import { describe, test, expect, beforeEach } from "bun:test";
import { sql } from "drizzle-orm";
import { workspaces } from "../../src/modules/workspaces/models/workspace.schema.ts";
import { DEFAULT_WORKSPACE_ID } from "../../src/modules/workspaces/types/workspace.types.ts";
import { domains } from "../../src/modules/domains/models/domain.schema.ts";
import { truncateAll, db } from "./_helpers.ts";

/** Tables whose every row belongs to exactly one workspace. */
const OWNING_TABLES = [
  "api_keys",
  "domains",
  "emails",
  "templates",
  "suppressions",
  "webhooks",
  "inbound_emails",
  "dmarc_reports",
  "email_tombstones",
  "workspace_usage",
  "mailbox_setup_links",
];

/** Tables holding both workspace and instance rows. */
const MIXED_TABLES = ["audit_events", "user_tokens"];

/** A `workspace_id` column as information_schema describes it. */
interface WorkspaceColumn {
  isNullable: string;
  columnDefault: string | null;
}

/** `workspace_id` as information_schema describes it, per table. */
async function workspaceColumns(): Promise<Map<string, WorkspaceColumn>> {
  const rows = await db.execute(sql`
    select table_name, is_nullable, column_default
    from information_schema.columns
    where table_schema = 'public' and column_name = 'workspace_id'
      and table_name <> 'workspace_members'`);
  return new Map(
    rows.map((r) => [
      String(r["table_name"]),
      {
        isNullable: String(r["is_nullable"]),
        columnDefault: r["column_default"] === null ? null : String(r["column_default"]),
      },
    ]),
  );
}

/** The delete rule of each `workspace_id` foreign key to `workspaces`, per table. */
async function workspaceForeignKeys(): Promise<Map<string, string>> {
  const rows = await db.execute(sql`
    select tc.table_name, rc.delete_rule
    from information_schema.table_constraints tc
    join information_schema.key_column_usage kcu
      on kcu.constraint_name = tc.constraint_name and kcu.column_name = 'workspace_id'
    join information_schema.referential_constraints rc
      on rc.constraint_name = tc.constraint_name
    join information_schema.constraint_column_usage ccu
      on ccu.constraint_name = tc.constraint_name and ccu.table_name = 'workspaces'
    where tc.constraint_type = 'FOREIGN KEY'`);
  return new Map(rows.map((r) => [String(r["table_name"]), String(r["delete_rule"])]));
}

beforeEach(async () => {
  await truncateAll();
});

describe("workspaces schema (#514)", () => {
  test("the default workspace exists and survives the test wipe", async () => {
    const rows = await db.select().from(workspaces);
    expect(rows.find((w) => w.id === DEFAULT_WORKSPACE_ID)).toMatchObject({
      slug: "default",
      status: "active",
    });
  });

  test("every owning table has a NOT NULL workspace_id without a default, RESTRICT", async () => {
    const columns = await workspaceColumns();
    const keys = await workspaceForeignKeys();
    for (const table of OWNING_TABLES) {
      expect({ table, ...columns.get(table) }).toEqual({
        table,
        isNullable: "NO",
        columnDefault: null,
      });
      expect({ table, rule: keys.get(table) }).toEqual({
        table,
        rule: "RESTRICT",
      });
    }
  });

  test("audit events and tokens have a nullable workspace_id, the TLS tables none", async () => {
    const columns = await workspaceColumns();
    for (const table of MIXED_TABLES) {
      expect(columns.get(table)).toEqual({ isNullable: "YES", columnDefault: null });
    }
    expect([...columns.keys()].filter((t) => t.startsWith("tlsrpt"))).toEqual([]);
    expect([...columns.keys()].toSorted()).toEqual(
      /** A session's is the workspace it works in, not one that owns it (#532). */
      [...OWNING_TABLES, ...MIXED_TABLES, "sessions"].toSorted(),
    );
  });

  test("a row that names no workspace is refused (#528)", async () => {
    /** Raw SQL: the typed insert does not compile without a workspace. */
    const insert = db.execute(
      sql`insert into domains (id, name) values ('dom_nows', 'nows.example.com')`,
    );
    /** 23502: not_null_violation. */
    const error: unknown = await insert.then(
      () => undefined,
      (e: unknown) => (e instanceof Error ? (e.cause ?? e) : e),
    );
    expect(error).toMatchObject({ errno: "23502" });
    expect(await db.select().from(domains)).toEqual([]);
  });
});
