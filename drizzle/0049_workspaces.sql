CREATE TABLE "workspace_members" (
	"workspace_id" varchar(36) NOT NULL,
	"user_id" varchar(36) NOT NULL,
	"role" varchar(10) DEFAULT 'member' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_members_workspace_id_user_id_pk" PRIMARY KEY("workspace_id","user_id"),
	CONSTRAINT "workspace_members_role_check" CHECK ("workspace_members"."role" IN ('owner', 'admin', 'member'))
);
--> statement-breakpoint
CREATE TABLE "workspaces" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"name" varchar(100) NOT NULL,
	"slug" varchar(63) NOT NULL,
	"status" varchar(10) DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspaces_status_check" CHECK ("workspaces"."status" IN ('active', 'suspended')),
	CONSTRAINT "workspaces_slug_format_check" CHECK ("workspaces"."slug" ~ '^[a-z0-9][a-z0-9-]*$')
);
--> statement-breakpoint
-- #514: the default workspace every existing row moves into. Created before
-- any workspace_id foreign key is added, so each one validates.
INSERT INTO "workspaces" ("id", "name", "slug") VALUES ('ws_default', 'Default', 'default');--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "workspace_id" varchar(36) DEFAULT 'ws_default' NOT NULL;--> statement-breakpoint
ALTER TABLE "audit_events" ADD COLUMN "workspace_id" varchar(36);--> statement-breakpoint
ALTER TABLE "dmarc_reports" ADD COLUMN "workspace_id" varchar(36) DEFAULT 'ws_default' NOT NULL;--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "workspace_id" varchar(36) DEFAULT 'ws_default' NOT NULL;--> statement-breakpoint
ALTER TABLE "email_tombstones" ADD COLUMN "workspace_id" varchar(36) DEFAULT 'ws_default' NOT NULL;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN "workspace_id" varchar(36) DEFAULT 'ws_default' NOT NULL;--> statement-breakpoint
ALTER TABLE "inbound_emails" ADD COLUMN "workspace_id" varchar(36) DEFAULT 'ws_default' NOT NULL;--> statement-breakpoint
ALTER TABLE "suppressions" ADD COLUMN "workspace_id" varchar(36) DEFAULT 'ws_default' NOT NULL;--> statement-breakpoint
ALTER TABLE "templates" ADD COLUMN "workspace_id" varchar(36) DEFAULT 'ws_default' NOT NULL;--> statement-breakpoint
ALTER TABLE "user_tokens" ADD COLUMN "workspace_id" varchar(36);--> statement-breakpoint
-- #514: pending invitations invite into the default workspace; setup and
-- password-reset tokens belong to no workspace and stay null.
UPDATE "user_tokens" SET "workspace_id" = 'ws_default' WHERE "purpose" = 'invite';--> statement-breakpoint
ALTER TABLE "webhooks" ADD COLUMN "workspace_id" varchar(36) DEFAULT 'ws_default' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_members" ADD CONSTRAINT "workspace_members_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_members" ADD CONSTRAINT "workspace_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workspace_members_user_idx" ON "workspace_members" USING btree ("user_id");--> statement-breakpoint
-- #514: every existing account becomes a member of the default workspace
-- with the role it has today; users.role itself is unchanged (#516).
INSERT INTO "workspace_members" ("workspace_id", "user_id", "role") SELECT 'ws_default', "id", "role" FROM "users";--> statement-breakpoint
CREATE UNIQUE INDEX "workspaces_slug_unique" ON "workspaces" USING btree ("slug");--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dmarc_reports" ADD CONSTRAINT "dmarc_reports_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "domains" ADD CONSTRAINT "domains_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_tombstones" ADD CONSTRAINT "email_tombstones_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emails" ADD CONSTRAINT "emails_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbound_emails" ADD CONSTRAINT "inbound_emails_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "suppressions" ADD CONSTRAINT "suppressions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "templates" ADD CONSTRAINT "templates_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_tokens" ADD CONSTRAINT "user_tokens_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;