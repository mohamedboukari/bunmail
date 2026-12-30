ALTER TABLE "inbound_emails" ADD COLUMN "remote_ip" varchar(45);--> statement-breakpoint
ALTER TABLE "inbound_emails" ADD COLUMN "helo" text;--> statement-breakpoint
ALTER TABLE "inbound_emails" ADD COLUMN "envelope_from" text;