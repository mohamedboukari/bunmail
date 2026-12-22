-- #528: events recorded before workspaces name none, so a workspace's admins
-- would lose the history of their keys, domains, webhooks, suppressions and
-- exports. File each past workspace event once: under the workspace of the
-- API key that acted, else under the default one, the only workspace the
-- dashboard could act in. Instance events (sign-ins, accounts) stay null.
--
-- audit_events is append-only: its trigger is off for this one UPDATE only.
-- The migration runs in a single transaction, and ALTER TABLE locks the table
-- against every other write until it commits, so nothing else can use the gap
-- and a failure restores the trigger. Only "workspace_id" is written.
ALTER TABLE "audit_events" DISABLE TRIGGER "audit_events_no_update";--> statement-breakpoint
UPDATE "audit_events" e SET "workspace_id" = COALESCE(
  (SELECT k."workspace_id" FROM "api_keys" k WHERE e."actor_type" = 'api_key' AND k."id" = e."actor_id"),
  'ws_default')
WHERE e."workspace_id" IS NULL
  AND (split_part(e."action", '.', 1) IN ('api_key', 'domain', 'webhook', 'suppression')
    OR e."action" = 'export.downloaded');--> statement-breakpoint
ALTER TABLE "audit_events" ENABLE TRIGGER "audit_events_no_update";
