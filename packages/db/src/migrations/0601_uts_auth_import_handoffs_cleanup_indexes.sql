COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "web_uts_import"."IDX_uts_auth_import_handoffs_observation_cleanup";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_uts_auth_import_handoffs_observation_cleanup" ON "web_uts_import"."uts_auth_import_handoffs" USING btree ("expires_at") WHERE "web_uts_import"."uts_auth_import_handoffs"."receipt_at" IS NOT NULL AND "web_uts_import"."uts_auth_import_handoffs"."observation" IS NOT NULL AND "web_uts_import"."uts_auth_import_handoffs"."settlement" IS NULL;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "web_uts_import"."IDX_uts_auth_import_handoffs_unreceipted_expiry";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_uts_auth_import_handoffs_unreceipted_expiry" ON "web_uts_import"."uts_auth_import_handoffs" USING btree ("expires_at") WHERE "web_uts_import"."uts_auth_import_handoffs"."settlement" IS NULL AND "web_uts_import"."uts_auth_import_handoffs"."receipt_at" IS NULL;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "web_uts_import"."IDX_uts_auth_import_handoffs_receipt_fence_lookup";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_uts_auth_import_handoffs_receipt_fence_lookup" ON "web_uts_import"."uts_auth_import_handoffs" USING btree ("receipt_provider","receipt_method","receipt_at" DESC NULLS FIRST,"id" DESC NULLS FIRST,"expires_at") WHERE "web_uts_import"."uts_auth_import_handoffs"."receipt_at" IS NOT NULL AND "web_uts_import"."uts_auth_import_handoffs"."receipt_provider" IS NOT NULL AND "web_uts_import"."uts_auth_import_handoffs"."receipt_method" IS NOT NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
