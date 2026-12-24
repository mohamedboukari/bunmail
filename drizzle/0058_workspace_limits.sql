CREATE TABLE "workspace_usage" (
	"workspace_id" varchar(36) NOT NULL,
	"day" date NOT NULL,
	"shard" smallint NOT NULL,
	"recipients" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "workspace_usage_workspace_id_day_shard_pk" PRIMARY KEY("workspace_id","day","shard"),
	CONSTRAINT "workspace_usage_recipients_check" CHECK ("workspace_usage"."recipients" >= 0)
);
--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "limit_daily_recipients" integer;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "limit_monthly_recipients" integer;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "limit_domains" integer;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "limit_api_keys" integer;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "limit_members" integer;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "limit_attachment_mb" integer;--> statement-breakpoint
ALTER TABLE "workspace_usage" ADD CONSTRAINT "workspace_usage_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_limits_check" CHECK (LEAST("workspaces"."limit_daily_recipients", "workspaces"."limit_monthly_recipients", "workspaces"."limit_domains", "workspaces"."limit_api_keys", "workspaces"."limit_members", "workspaces"."limit_attachment_mb") >= 1);