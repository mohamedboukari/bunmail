import { describe, expect, mock, test } from "bun:test";
import { getTableName, is, Table } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pg-proxy";
import * as schema from "../../src/db/schema.ts";
import {
  EXPORT_TABLES,
  type CsvCell,
  type ExportSource,
} from "../../src/modules/exports/types/export.types.ts";

/**
 * Every column of every CSV export (#430) holds the value of the database
 * column its header names. The sources build their real queries; instead of
 * Postgres, a Drizzle proxy driver answers each with one row in which every
 * value says which column it was read from, so a swapped or misread column
 * shows. What the rows look like in the file, and that no secret is in it,
 * is covered by `csv-export-tables.integration.test.ts`.
 */

const WORKSPACE = "ws_export";

/** The SQL type of every column, by table and column name. */
const sqlTypes = new Map(
  Object.values(schema).flatMap((table) =>
    is(table, Table) && is(table, PgTable)
      ? getTableConfig(table).columns.map((column): [string, string] => [
          `${getTableName(table)}.${column.name}`,
          column.getSQLType(),
        ])
      : [],
  ),
);

/** The last query built: its text and parameters. */
let query = { text: "", params: [] as unknown[] };
/** Answers for single columns (`table.column`) instead of the made-up one. */
let given: Record<string, unknown> = {};

/** The parts of a list, split at commas outside parentheses. */
function splitList(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of list) {
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (char === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else current += char;
  }
  return [...parts, current.trim()];
}

/** The columns a `SELECT` reads, as `table.column`; an expression as it is. */
function selected(text: string): string[] {
  const [, list = "", main = ""] =
    /^select (.*) from "(\w+)"(?: inner join| left join| where| order)/s.exec(text) ?? [];
  return splitList(list).map((part) => {
    const column = /^(?:"(\w+)"\.)?"(\w+)"$/.exec(part);
    return column ? `${column[1] ?? main}.${column[2]}` : part;
  });
}

/** A date no other column of the same query has. */
const dateOf = (index: number): string =>
  `2026-01-01 00:00:${String(index).padStart(2, "0")}`;

/** What the made-up row holds in the column at `index`, as Postgres sends it. */
function answer(column: string, index: number): unknown {
  if (column in given) return given[column];
  const type = sqlTypes.get(column) ?? "expression";
  if (type.startsWith("timestamp")) return dateOf(index);
  if (type === "boolean") return false;
  if (type === "integer") return 1000 + index;
  if (type === "jsonb") return [`${column} 1`, `${column} 2`];
  return column;
}

/** The cell the made-up value becomes when its column is written unchanged. */
function cellOf(column: string, index: number): CsvCell {
  const value = answer(column, index);
  if (sqlTypes.get(column)?.startsWith("timestamp")) {
    return value === null ? null : new Date(`${dateOf(index)}Z`);
  }
  if (Array.isArray(value)) return value.join("; ");
  if (typeof value === "string" || typeof value === "number") return value;
  return typeof value === "boolean" ? value : null;
}

const db = drizzle((text, params) => {
  query = { text, params };
  return Promise.resolve({ rows: [selected(text).map(answer)] });
});

/** Every query goes to the proxy above. */
void mock.module("../../src/db/index.ts", () => ({ db }));

const mail = await import("../../src/modules/exports/services/mail-exports.service.ts");
const records =
  await import("../../src/modules/exports/services/record-exports.service.ts");
const settings =
  await import("../../src/modules/exports/services/setting-exports.service.ts");

/** The one row of an export, by header. */
async function rowOf(source: ExportSource): Promise<Record<string, CsvCell>> {
  const { rows } = await source.fetchBatch(null, 10);
  expect(rows).toHaveLength(1);
  const cells = rows[0] ?? [];
  expect(cells).toHaveLength(source.headers.length);
  return Object.fromEntries(
    source.headers.map((header, index) => [header, cells[index] ?? null]),
  );
}

/** Each source, its table, and the headers that do not carry their column's name. */
const SOURCES: [ExportSource, table: string, renamed?: Record<string, string>][] = [
  [mail.emailsExport(WORKSPACE, {}), "emails"],
  [mail.emailsTrashExport(WORKSPACE), "emails"],
  [mail.tombstonesExport(WORKSPACE, undefined), "email_tombstones"],
  [mail.inboundExport(WORKSPACE), "inbound_emails"],
  [mail.inboundTrashExport(WORKSPACE), "inbound_emails"],
  [records.suppressionsExport({ workspaceId: WORKSPACE }), "suppressions"],
  [
    records.auditLogExport({ workspaceId: WORKSPACE, includeInstance: false }, {}),
    "audit_events",
  ],
  [records.dmarcReportsExport(WORKSPACE, undefined), "dmarc_reports"],
  [records.webhookDeliveriesExport(WORKSPACE, undefined), "webhook_deliveries"],
  [settings.apiKeysExport(WORKSPACE, "active"), "api_keys"],
  [settings.domainsExport(WORKSPACE), "domains"],
  [settings.templatesExport(WORKSPACE), "templates"],
  [settings.webhooksExport(WORKSPACE), "webhooks"],
  [settings.usersExport(), "users", { instance_owner: "users.is_instance_owner" }],
  [
    settings.membersExport(WORKSPACE),
    "users",
    { role: "workspace_members.role", joined_at: "workspace_members.created_at" },
  ],
  [
    settings.invitationsExport(WORKSPACE),
    "user_tokens",
    {
      invited_by_user_id: "user_tokens.invited_by",
      invited_by_email: "users.email",
    },
  ],
];

/** Headers whose cell is worked out from its column; tested one by one below. */
const DERIVED = new Set([
  "tags",
  "envelope_recipients",
  "metadata",
  "url_origin",
  "disabled",
]);

describe("each column holds the value its header names", () => {
  test.each(SOURCES.map((entry) => [entry[0].table, entry] as const))(
    "%s",
    async (_, [source, table, renamed = {}]) => {
      given = { "webhooks.url": "https://hooks.example.com/secret" };
      const row = await rowOf(source);
      const columns = selected(query.text);
      const flags: string[] = [];
      for (const header of source.headers) {
        if (DERIVED.has(header)) continue;
        const column = renamed[header] ?? `${table}.${header}`;
        const index = columns.indexOf(column);
        /** The one computed column: the highest role of a user. */
        if (index === -1 && source.table === "users" && header === "role") continue;
        expect([header, index]).not.toEqual([header, -1]);
        expect([header, row[header]]).toEqual([header, cellOf(column, index)]);
        if (sqlTypes.get(column) === "boolean") flags.push(header);
      }
      /** Booleans look alike, so each is the only `true` one once. */
      for (const flag of flags) {
        const only = renamed[flag] ?? `${table}.${flag}`;
        given = { "webhooks.url": "https://hooks.example.com/secret", [only]: true };
        const flagged = await rowOf(source);
        expect(flags.filter((header) => flagged[header] === true)).toEqual([flag]);
      }
    },
  );

  test("covers every export", () => {
    expect(SOURCES.map(([source]) => source.table)).toEqual([...EXPORT_TABLES]);
  });
});

describe("the columns that are worked out", () => {
  test("tags: `key=value` pairs in key order, empty without tags", async () => {
    given = { "emails.tags": { plan: "pro", campaign: "spring" } };
    const source = mail.emailsExport(WORKSPACE, {});
    expect((await rowOf(source)).tags).toBe("campaign=spring; plan=pro");
    given = { "emails.tags": null };
    expect((await rowOf(source)).tags).toBe("");
  });

  test("envelope recipients: joined with a comma", async () => {
    given = { "inbound_emails.envelope_recipients": ["a@example.com", "b@example.com"] };
    expect((await rowOf(mail.inboundExport(WORKSPACE))).envelope_recipients).toBe(
      "a@example.com, b@example.com",
    );
  });

  test("audit metadata: compact JSON, empty without any", async () => {
    const source = records.auditLogExport(
      { workspaceId: WORKSPACE, includeInstance: false },
      {},
    );
    given = { "audit_events.metadata": { role: "admin", count: 2 } };
    expect((await rowOf(source)).metadata).toBe('{"role":"admin","count":2}');
    given = { "audit_events.metadata": null };
    expect((await rowOf(source)).metadata).toBeNull();
  });

  test("a webhook's URL: the origin only, never the path or the login in it", async () => {
    given = { "webhooks.url": "https://user:pass@hooks.example.com/T0/secret?token=x" };
    expect((await rowOf(settings.webhooksExport(WORKSPACE))).url_origin).toBe(
      "https://hooks.example.com",
    );
  });

  test("disabled: whether the account has a disabled date", async () => {
    for (const source of [settings.usersExport(), settings.membersExport(WORKSPACE)]) {
      given = {};
      expect((await rowOf(source)).disabled).toBe(true);
      given = { "users.disabled_at": null };
      expect((await rowOf(source)).disabled).toBe(false);
    }
  });

  test("lists without values are empty", async () => {
    given = { "templates.variables": null };
    expect((await rowOf(settings.templatesExport(WORKSPACE))).variables).toBe("");
  });
});

describe("which rows an export reads", () => {
  /** Accounts belong to no workspace, and deliveries are read by their webhook's id. */
  test.each(
    SOURCES.filter(([source]) => source.table !== "users").map(
      ([source]) => [source.table, source] as const,
    ),
  )("%s: only those of the workspace or webhook it was made for", async (_, source) => {
    given = {};
    await source.fetchBatch(null, 10);
    expect(query.params).toContain(WORKSPACE);
  });

  test("a full batch says where the next one starts, and that one starts after it", async () => {
    given = {};
    const source = settings.domainsExport(WORKSPACE);
    const { next } = await source.fetchBatch(null, 1);
    if (next === null) throw new Error("a full batch has a next one");
    expect(next.id).toBe("domains.id");
    await source.fetchBatch(next, 1);
    expect(query.text).toContain(`("domains"."created_at", "domains"."id") < (`);
    expect(query.params).toContain(next.at);
    /** Fewer rows than asked for: nothing follows. */
    expect((await source.fetchBatch(null, 2)).next).toBeNull();
  });
});
