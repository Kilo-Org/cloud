COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_browser_fingerprint";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_browser_fingerprint" ON "stytch_fingerprints" USING btree ("browser_fingerprint");
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_network_fingerprint";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_network_fingerprint" ON "stytch_fingerprints" USING btree ("network_fingerprint");
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
