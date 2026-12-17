CREATE INDEX CONCURRENTLY "refresh_grants_revoked_account_idx" ON "uts"."refresh_grants" USING btree ("account_id","revoked_at") WHERE ((parent_grant_id IS NULL) AND (revoked_at IS NOT NULL));
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "third_party_grant_families_revoked_account_idx" ON "uts"."third_party_grant_families" USING btree ("account_id","revoked_at") WHERE (revoked_at IS NOT NULL);
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "authorization_codes_account_expires_idx" ON "uts"."authorization_codes" USING btree ("account_id","expires_at");
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "device_codes_account_approved_idx" ON "uts"."device_codes" USING btree ("account_id","approved_at") WHERE (approved_at IS NOT NULL);
