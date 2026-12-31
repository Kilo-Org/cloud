COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_stytch_fingerprints_visitor_fingerprint_kilo_user_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_stytch_fingerprints_visitor_fingerprint_kilo_user_id" ON "stytch_fingerprints" USING btree ("visitor_fingerprint","kilo_user_id");
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
