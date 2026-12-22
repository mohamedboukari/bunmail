import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  pgTable,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";

/**
 * Dashboard user accounts (#214): the identity only. Credentials live in
 * `user_credentials`, so a password, a TOTP secret, passkeys and SSO links
 * were added without touching this table.
 *
 * Roles live on the workspace membership (`workspace_members.role`, #532):
 * an account has one per workspace. The only thing decided here is who
 * owns the instance: exactly one account, enforced by the partial unique
 * index below. It is bootstrapped from `BUNMAIL_OWNER_EMAIL` (#215);
 * everyone else arrives by invitation only (#217).
 */
export const users = pgTable(
  "users",
  {
    /** Unique identifier, prefixed with `usr_` */
    id: varchar("id", { length: 36 }).primaryKey(),

    /** Login identity. Stored lower-cased (enforced below) and unique. */
    email: varchar("email", { length: 255 }).notNull().unique(),

    /**
     * When the address was confirmed: set by future email verification.
     * Owner setup (#215) leaves it null: its link arrives through server
     * logs, which does not prove control of the mailbox. Invite acceptance
     * (#217) leaves it null too: the link may have been shared by hand
     * when no system sender is configured.
     */
    emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),

    /** Display name, set by the user. */
    name: varchar("name", { length: 100 }),

    /** The one account that runs the instance (#532): accounts, workspaces, instance events. */
    isInstanceOwner: boolean("is_instance_owner").notNull().default(false),

    /** Set when the account is deactivated: no login, sessions revoked. */
    disabledAt: timestamp("disabled_at", { withTimezone: true }),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    /** At most one owner: every owner row holds the same value, so a
     *  unique index restricted to them allows a single one. */
    uniqueIndex("users_single_instance_owner")
      .on(table.isInstanceOwner)
      .where(sql`is_instance_owner`),

    /** Lower-cased so uniqueness is case-insensitive without a functional index. */
    check("users_email_lowercase_check", sql`${table.email} = lower(${table.email})`),
  ],
);
