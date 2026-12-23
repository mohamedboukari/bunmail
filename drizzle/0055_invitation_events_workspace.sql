-- #533: an invitation is into one workspace, so sending, resending, revoking
-- and accepting it are that workspace's events. File each past one there:
-- under the invitation's workspace, or the default one when the invitation is
-- gone (every invitation was into it so far).
--
-- The append-only trigger is off for this statement only; the migration is one
-- transaction, and a failure restores it. Only "workspace_id" is written.
ALTER TABLE "audit_events" DISABLE TRIGGER "audit_events_no_update";--> statement-breakpoint
UPDATE "audit_events" e SET "workspace_id" = COALESCE(
  (SELECT t."workspace_id" FROM "user_tokens" t WHERE t."id" = e."target_id" AND t."purpose" = 'invite'),
  'ws_default')
WHERE e."workspace_id" IS NULL AND e."action" LIKE 'user.invitation.%';--> statement-breakpoint
ALTER TABLE "audit_events" ENABLE TRIGGER "audit_events_no_update";
