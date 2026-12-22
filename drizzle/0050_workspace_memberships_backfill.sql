-- #526: migration 0049 made the accounts that existed then members of the
-- default workspace, but nothing did so for accounts created since. Only an
-- account with no membership at all is added.
INSERT INTO "workspace_members" ("workspace_id", "user_id", "role")
SELECT 'ws_default', u."id", u."role" FROM "users" u
WHERE NOT EXISTS (SELECT 1 FROM "workspace_members" m WHERE m."user_id" = u."id");--> statement-breakpoint
-- Roles changed since 0049 were not mirrored onto the membership.
UPDATE "workspace_members" m SET "role" = u."role" FROM "users" u
WHERE m."user_id" = u."id" AND m."workspace_id" = 'ws_default' AND m."role" <> u."role";--> statement-breakpoint
-- Invitations created since 0049 name no workspace.
UPDATE "user_tokens" SET "workspace_id" = 'ws_default'
WHERE "purpose" = 'invite' AND "workspace_id" IS NULL;
