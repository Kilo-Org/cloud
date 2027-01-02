COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_legacy_unicode_normalized_email";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_legacy_unicode_normalized_email" ON "kilocode_users" USING btree ("id") WHERE "kilocode_users"."normalized_email" IS NOT NULL AND strpos("kilocode_users"."normalized_email", '@') > 0 AND strpos(split_part("kilocode_users"."normalized_email", '@', -1), '.') > 0 AND octet_length(split_part("kilocode_users"."normalized_email", '@', -1)) > char_length(split_part("kilocode_users"."normalized_email", '@', -1)) AND char_length(split_part("kilocode_users"."normalized_email", '@', -1)) <= 35 AND char_length(normalize(split_part("kilocode_users"."normalized_email", '@', -1), NFKC)) <= 35 AND split_part("kilocode_users"."normalized_email", '@', -1) !~ '[^.]{9,}' AND normalize(split_part("kilocode_users"."normalized_email", '@', -1), NFKC) !~ '[^.]{9,}' AND split_part("kilocode_users"."normalized_email", '@', -1) ~ U&'^([[:alnum:]](([[:alnum:]!0300-!036f-]*[[:alnum:]])?)\.)+[[:alnum:]][[:alnum:]!0300-!036f-]*[[:alnum:]]$' UESCAPE '!' AND normalize(split_part("kilocode_users"."normalized_email", '@', -1), NFKC) ~ U&'^([[:alnum:]](([[:alnum:]!0300-!036f-]*[[:alnum:]])?)\.)+[[:alnum:]][[:alnum:]!0300-!036f-]*[[:alnum:]]$' UESCAPE '!' AND split_part("kilocode_users"."normalized_email", '@', -1) !~ '(^|\.)xn--' AND normalize(split_part("kilocode_users"."normalized_email", '@', -1), NFKC) !~ '(^|\.)xn--' AND normalize(split_part("kilocode_users"."normalized_email", '@', -1), NFKC) ~ '[[:alpha:]]' AND char_length(normalize(split_part("kilocode_users"."normalized_email", '@', -1), NFKC)) - char_length(replace(normalize(split_part("kilocode_users"."normalized_email", '@', -1), NFKC), '.', '')) = char_length(split_part("kilocode_users"."normalized_email", '@', -1)) - char_length(replace(split_part("kilocode_users"."normalized_email", '@', -1), '.', '')) AND normalize(split_part("kilocode_users"."normalized_email", '@', -1), NFKC) !~ U&'[!0590-!08FF!FB1D-!FDFF!FE70-!FEFF!+010800-!+010FFF!+01E800-!+01EFFF!115F!1160]' UESCAPE '!' AND split_part("kilocode_users"."normalized_email", '@', -1) !~* '(^|\.)(0x[0-9a-f]+|[0-9]+)$' AND normalize(split_part("kilocode_users"."normalized_email", '@', -1), NFKC) !~* '(^|\.)(0x[0-9a-f]+|[0-9]+)$' AND ("kilocode_users"."blocked_reason" IS NULL OR NOT ("kilocode_users"."blocked_reason" LIKE 'soft-deleted at %' OR "kilocode_users"."blocked_reason" LIKE 'deletion-in-progress at %'));
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;