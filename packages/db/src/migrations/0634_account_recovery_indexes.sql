COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_auth_provider_email_lower_btrim_account";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_user_auth_provider_email_lower_btrim_account" ON "user_auth_provider" USING btree (lower(btrim("provider_account_id"))) WHERE "user_auth_provider"."provider" = 'email';
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_magic_link_tokens_unconsumed_normalized_email";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_magic_link_tokens_unconsumed_normalized_email" ON "magic_link_tokens" USING btree ((case when strpos(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32))), '@') = 0 then lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32))) when split_part(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32))), '@', -1) in ('gmail.com', 'googlemail.com') then regexp_replace((case when left(left(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32))), length(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32)))) - length(split_part(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32))), '@', -1)) - 1), 1) = '+' then left(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32))), length(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32)))) - length(split_part(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32))), '@', -1)) - 1) else split_part(left(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32))), length(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32)))) - length(split_part(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32))), '@', -1)) - 1), '+', 1) end), '^(\.+)$|\.', '\1', 'g') || '@gmail.com' else (case when left(left(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32))), length(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32)))) - length(split_part(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32))), '@', -1)) - 1), 1) = '+' then left(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32))), length(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32)))) - length(split_part(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32))), '@', -1)) - 1) else split_part(left(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32))), length(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32)))) - length(split_part(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32))), '@', -1)) - 1), '+', 1) end) || '@' || split_part(lower(btrim("email", chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32))), '@', -1) end)) WHERE "magic_link_tokens"."consumed_at" IS NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
