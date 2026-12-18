import { sql } from "drizzle-orm";
import {
  check,
  index,
  pgTable,
  primaryKey,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import { users } from "../../users/models/user.schema.ts";
import { literals } from "../../users/types/user.types.ts";
import {
  DEFAULT_WORKSPACE_ID,
  WORKSPACE_ROLES,
  WORKSPACE_STATUSES,
} from "../types/workspace.types.ts";

/**
 * Workspaces (#508): one instance serves several isolated workspaces, each
 * owning its domains, API keys and the data they produce. Part 1 (#514)
 * only adds the tables and moves every existing row into the default
 * workspace (`DEFAULT_WORKSPACE_ID`); nothing reads them yet.
 */
export const workspaces = pgTable(
  "workspaces",
  {
    /** `ws_` prefixed; the default workspace is `ws_default`. */
    id: varchar("id", { length: 36 }).primaryKey(),

    /** Display name. */
    name: varchar("name", { length: 100 }).notNull(),

    /** URL-safe handle, unique across the instance. */
    slug: varchar("slug", { length: 63 }).notNull(),

    /** `active` | `suspended`; see `WORKSPACE_STATUSES`. */
    status: varchar("status", { length: 10 }).notNull().default("active"),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("workspaces_slug_unique").on(table.slug),
    check(
      "workspaces_status_check",
      sql`${table.status} IN (${literals(WORKSPACE_STATUSES)})`,
    ),
    check("workspaces_slug_format_check", sql`${table.slug} ~ '^[a-z0-9][a-z0-9-]*$'`),
  ],
);

/**
 * Who belongs to which workspace, with which role (#508). An account can
 * be in several workspaces with a different role in each. Removing a user
 * removes their memberships; a workspace with members cannot be deleted
 * (`RESTRICT`), it is suspended instead.
 */
export const workspaceMembers = pgTable(
  "workspace_members",
  {
    workspaceId: varchar("workspace_id", { length: 36 })
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),

    userId: varchar("user_id", { length: 36 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),

    /** `owner` | `admin` | `member`; see `WORKSPACE_ROLES`. */
    role: varchar("role", { length: 10 }).notNull().default("member"),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.userId] }),
    /** "Which workspaces is this user in": the switcher's query (#516). */
    index("workspace_members_user_idx").on(table.userId),
    check(
      "workspace_members_role_check",
      sql`${table.role} IN (${literals(WORKSPACE_ROLES)})`,
    ),
  ],
);

/**
 * The `workspace_id` column of a table that owns data (#514): NOT NULL,
 * pointing at `workspaces` with `RESTRICT` (a workspace that still owns
 * data is suspended, never deleted).
 *
 * It defaults to the default workspace for part 1 only, so the migration
 * fills existing rows without rewriting any table and no insert path has
 * to change yet. Part 2 (#515) removes the default, which makes the column
 * required on every insert, when each insert gets scoped.
 */
export function workspaceIdColumn() {
  return varchar("workspace_id", { length: 36 })
    .notNull()
    .default(DEFAULT_WORKSPACE_ID)
    .references(() => workspaces.id, { onDelete: "restrict" });
}

/**
 * The nullable `workspace_id` of a table that holds both workspace and
 * instance rows (#514): audit events (a sign-in belongs to no workspace)
 * and one-time tokens (only invitations belong to a workspace).
 */
export function optionalWorkspaceIdColumn() {
  return varchar("workspace_id", { length: 36 }).references(() => workspaces.id, {
    onDelete: "restrict",
  });
}
