COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_byok_api_keys_user_provider_created_at";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_byok_api_keys_user_provider_created_at" ON "byok_api_keys" USING btree ("provider_id","created_at") WHERE "byok_api_keys"."management_source" = 'user';
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
