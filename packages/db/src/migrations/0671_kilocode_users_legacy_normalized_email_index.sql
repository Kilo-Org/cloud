COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_legacy_normalized_email";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_legacy_normalized_email" ON "kilocode_users" USING btree (((case when strpos(lower(btrim("google_user_email", E'\t\n\x0b\f\r ')), '@') = 0 then lower(btrim("google_user_email", E'\t\n\x0b\f\r ')) when split_part(lower(btrim("google_user_email", E'\t\n\x0b\f\r ')), '@', -1) in ('gmail.com', 'googlemail.com') then regexp_replace(regexp_replace(regexp_replace(lower(btrim("google_user_email", E'\t\n\x0b\f\r ')), '^([^+]+)\+.*(@[^@]*)$', '\1\2'), '@[^@]*$', ''), '^(\.+)$|\.', '\1', 'g') || '@gmail.com' else regexp_replace(lower(btrim("google_user_email", E'\t\n\x0b\f\r ')), '^([^+]+)\+.*(@[^@]*)$', '\1\2') end))) WHERE "kilocode_users"."normalized_email" IS NULL;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_magic_link_tokens_unconsumed_normalized_email";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_magic_link_tokens_unconsumed_normalized_email" ON "magic_link_tokens" USING btree (((case when strpos(lower(btrim("email", E'\t\n\x0b\f\r ')), '@') = 0 then lower(btrim("email", E'\t\n\x0b\f\r ')) when split_part(lower(btrim("email", E'\t\n\x0b\f\r ')), '@', -1) in ('gmail.com', 'googlemail.com') then regexp_replace(regexp_replace(regexp_replace(lower(btrim("email", E'\t\n\x0b\f\r ')), '^([^+]+)\+.*(@[^@]*)$', '\1\2'), '@[^@]*$', ''), '^(\.+)$|\.', '\1', 'g') || '@gmail.com' else regexp_replace(lower(btrim("email", E'\t\n\x0b\f\r ')), '^([^+]+)\+.*(@[^@]*)$', '\1\2') end))) WHERE "magic_link_tokens"."consumed_at" IS NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;