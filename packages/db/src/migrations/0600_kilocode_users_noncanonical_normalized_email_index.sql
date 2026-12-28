COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_noncanonical_normalized_email";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_noncanonical_normalized_email" ON "kilocode_users" USING btree ("id") WHERE "kilocode_users"."normalized_email" IS NOT NULL AND octet_length(substring("kilocode_users"."normalized_email" from '@([^@]*)$')) > length(substring("kilocode_users"."normalized_email" from '@([^@]*)$')) AND substring("kilocode_users"."normalized_email" from '@([^@]*)$') !~ '[[:space:][:cntrl:]/?#:@%]' AND strpos(substring("kilocode_users"."normalized_email" from '@([^@]*)$'), chr(92)) = 0 AND ("kilocode_users"."blocked_reason" IS NULL OR NOT ("kilocode_users"."blocked_reason" LIKE 'soft-deleted at %' OR "kilocode_users"."blocked_reason" LIKE 'deletion-in-progress at %'));
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
