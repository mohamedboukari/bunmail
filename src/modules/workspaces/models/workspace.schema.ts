import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import { users } from "../../users/models/user.schema.ts";
import { literals } from "../../users/types/user.types.ts";
import { WORKSPACE_ROLES, WORKSPACE_STATUSES } from "../types/workspace.types.ts";

/**
 * Workspaces (#508): one instance serves several isolated workspaces, each
 * owning its domains, API keys and the data they produce.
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

    /**
     * When it was last suspended or reactivated (#558), on the database
     * clock; null when it never was. After a reactivation it tells which
     * emails were due while the workspace was suspended.
     */
    statusChangedAt: timestamp("status_changed_at", { withTimezone: true }),

    /**
     * What the instance owner limits (#559), see `WorkspaceLimits`. Null,
     * the default, is no limit; 0 is not allowed, so it can never be
     * mistaken for one.
     */
    limitDailyRecipients: integer("limit_daily_recipients"),
    limitMonthlyRecipients: integer("limit_monthly_recipients"),
    limitDomains: integer("limit_domains"),
    limitApiKeys: integer("limit_api_keys"),
    limitMembers: integer("limit_members"),
    limitAttachmentMb: integer("limit_attachment_mb"),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("workspaces_slug_unique").on(table.slug),
    check(
      "workspaces_status_check",
      sql`${table.status} IN (${literals(WORKSPACE_STATUSES)})`,
    ),
    check("workspaces_slug_format_check", sql`${table.slug} ~ '^[a-z0-9][a-z0-9-]*$'`),
    /** Every limit is empty or at least 1: `LEAST` ignores nulls. */
    check(
      "workspaces_limits_check",
      sql`LEAST(${table.limitDailyRecipients}, ${table.limitMonthlyRecipients}, ${table.limitDomains}, ${table.limitApiKeys}, ${table.limitMembers}, ${table.limitAttachmentMb}) >= 1`,
    ),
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
 * No default (#528): every insert names its workspace, or it neither
 * compiles nor passes PostgreSQL. Nothing can fall into the default
 * workspace by omission.
 */
export function workspaceIdColumn() {
  return varchar("workspace_id", { length: 36 })
    .notNull()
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
