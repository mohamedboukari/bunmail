CREATE TABLE "counted_bounces" (
	"email_id" varchar(36) NOT NULL,
	"recipient_index" integer NOT NULL,
	CONSTRAINT "counted_bounces_email_id_recipient_index_pk" PRIMARY KEY("email_id","recipient_index")
);
--> statement-breakpoint
ALTER TABLE "counted_bounces" ADD CONSTRAINT "counted_bounces_email_id_emails_id_fk" FOREIGN KEY ("email_id") REFERENCES "public"."emails"("id") ON DELETE cascade ON UPDATE no action;