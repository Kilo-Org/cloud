CREATE INDEX CONCURRENTLY "third_party_grant_families_expires_idx" ON "uts"."third_party_grant_families" USING btree ("expires_at");
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "third_party_grant_families_revoked_idx" ON "uts"."third_party_grant_families" USING btree ("id") WHERE (status = 'revoked'::uts.grant_status);
