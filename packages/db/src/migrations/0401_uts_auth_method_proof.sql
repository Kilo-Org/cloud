ALTER TABLE "pending_auth_links" ADD COLUMN "uts_import_proof" jsonb;--> statement-breakpoint
ALTER TABLE "user_auth_provider" ADD COLUMN "uts_import_proof" jsonb;