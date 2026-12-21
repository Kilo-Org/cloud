CREATE INDEX CONCURRENTLY "authorization_codes_account_expires_idx" ON "uts"."authorization_codes" USING btree ("account_id","expires_at");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "refresh_grants_account_revoked_idx" ON "uts"."refresh_grants" USING btree ("account_id","revoked_at" DESC NULLS FIRST) WHERE (revoked_at IS NOT NULL);--> statement-breakpoint
CREATE INDEX CONCURRENTLY "third_party_grant_families_account_revoked_idx" ON "uts"."third_party_grant_families" USING btree ("account_id","revoked_at" DESC NULLS FIRST) WHERE (revoked_at IS NOT NULL);
