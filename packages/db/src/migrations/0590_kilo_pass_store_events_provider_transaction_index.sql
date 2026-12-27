COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilo_pass_store_events_provider_transaction";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilo_pass_store_events_provider_transaction" ON "kilo_pass_store_events" USING btree ("payment_provider","provider_transaction_id") WHERE "kilo_pass_store_events"."provider_transaction_id" IS NOT NULL AND "kilo_pass_store_events"."processed_at" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
