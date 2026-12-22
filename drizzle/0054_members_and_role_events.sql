-- Members per workspace (#533). A key is also disabled when the member who
-- created it leaves the workspace or is removed from it.
ALTER TABLE "api_keys" DROP CONSTRAINT "api_keys_disabled_reason_check";--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_disabled_reason_check" CHECK ("api_keys"."disabled_reason" IS NULL OR "api_keys"."disabled_reason" IN ('revoked', 'creator_deactivated', 'creator_removed', 'member_removed'));--> statement-breakpoint
-- A role is held in one workspace, so changing it is that workspace's event.
-- Past ones could only be about the default workspace. The append-only
-- trigger is off for this statement only; the migration is one transaction,
-- and a failure restores the trigger. Only "workspace_id" is written.
ALTER TABLE "audit_events" DISABLE TRIGGER "audit_events_no_update";--> statement-breakpoint
UPDATE "audit_events" SET "workspace_id" = 'ws_default'
WHERE "workspace_id" IS NULL AND "action" = 'user.role.changed';--> statement-breakpoint
ALTER TABLE "audit_events" ENABLE TRIGGER "audit_events_no_update";
