COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_microdollar_usage_metadata_auto_model_id_created_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_microdollar_usage_metadata_auto_model_id_created_at" ON "microdollar_usage_metadata" USING btree ("auto_model_id","created_at") WHERE "microdollar_usage_metadata"."auto_model_id" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
