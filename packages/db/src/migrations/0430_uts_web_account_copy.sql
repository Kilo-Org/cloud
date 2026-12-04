ALTER TABLE "web_uts_import"."uts_account_import_checkpoint" ADD COLUMN "high_water" integer;--> statement-breakpoint
ALTER TABLE "web_uts_import"."uts_account_import_outbox" ADD COLUMN "source_version" bigint;--> statement-breakpoint
ALTER TABLE "web_uts_authority"."uts_web_authority_versions" ADD COLUMN "last_invalidating_version" bigint;--> statement-breakpoint
ALTER TABLE "web_uts_authority"."uts_web_authority_versions" ADD COLUMN "mailbox_unconfirmed" boolean DEFAULT false NOT NULL;