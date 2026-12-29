COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_magic_link_tokens_email_purpose_expires_at";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_magic_link_tokens_email_purpose_expires_at" ON "magic_link_tokens" USING btree ("email","purpose","expires_at");
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
