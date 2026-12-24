ALTER TABLE "workspace_usage" ADD COLUMN "bounces" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_usage" ADD COLUMN "complaints" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_usage" ADD CONSTRAINT "workspace_usage_feedback_check" CHECK ("workspace_usage"."bounces" >= 0 AND "workspace_usage"."complaints" >= 0);