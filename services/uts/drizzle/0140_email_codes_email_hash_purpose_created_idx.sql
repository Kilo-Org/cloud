CREATE INDEX CONCURRENTLY "email_codes_email_hash_purpose_created_idx" ON "uts"."email_codes" USING btree ("email_hash","purpose","created_at" DESC NULLS FIRST);
