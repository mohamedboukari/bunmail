-- #532: an account's role is its role in a workspace (workspace_members).
-- "users"."role" goes; what is left on the account is one flag, the owner of
-- the whole instance. Everything here runs in one transaction.
ALTER TABLE "sessions" ADD COLUMN "workspace_id" varchar(36);--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "is_instance_owner" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "users" SET "is_instance_owner" = true WHERE "role" = 'owner';--> statement-breakpoint
-- The membership must hold the role before the column that held it is dropped:
-- an account with no membership gets one, and a role in the default workspace
-- that differs from the account's is corrected (as 0050 did).
INSERT INTO "workspace_members" ("workspace_id", "user_id", "role")
SELECT 'ws_default', u."id", u."role" FROM "users" u
WHERE NOT EXISTS (SELECT 1 FROM "workspace_members" m WHERE m."user_id" = u."id");--> statement-breakpoint
UPDATE "workspace_members" m SET "role" = u."role" FROM "users" u
WHERE m."user_id" = u."id" AND m."workspace_id" = 'ws_default' AND m."role" <> u."role";--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT "users_role_check";--> statement-breakpoint
DROP INDEX "users_single_owner";--> statement-breakpoint
CREATE UNIQUE INDEX "users_single_instance_owner" ON "users" USING btree ("is_instance_owner") WHERE is_instance_owner;--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "role";
