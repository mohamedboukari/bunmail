CREATE TABLE "mailbox_setup_links" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"workspace_id" varchar(36) NOT NULL,
	"mailbox_id" bigint NOT NULL,
	"address" varchar(320) NOT NULL,
	"token_hash" varchar(64) NOT NULL,
	"created_by" varchar(36),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"device_name" varchar(64),
	"claim_id" varchar(36),
	"claimed_at" timestamp with time zone,
	"attempt_name" varchar(64),
	"attempt_after_device_id" bigint,
	CONSTRAINT "mailbox_setup_links_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "mailbox_setup_links_attempt_check" CHECK (("mailbox_setup_links"."attempt_name" IS NULL) = ("mailbox_setup_links"."attempt_after_device_id" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "mailbox_setup_links" ADD CONSTRAINT "mailbox_setup_links_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mailbox_setup_links" ADD CONSTRAINT "mailbox_setup_links_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mailbox_setup_links_open_unique" ON "mailbox_setup_links" USING btree ("workspace_id","mailbox_id") WHERE "mailbox_setup_links"."used_at" IS NULL AND "mailbox_setup_links"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "mailbox_setup_links_mailbox_idx" ON "mailbox_setup_links" USING btree ("workspace_id","mailbox_id","created_at");