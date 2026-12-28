CREATE INDEX CONCURRENTLY "device_codes_account_approved_idx" ON "uts"."device_codes" USING btree ("account_id","approved_at" DESC NULLS FIRST) WHERE (approved_at IS NOT NULL);
