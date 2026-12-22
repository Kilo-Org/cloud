CREATE INDEX CONCURRENTLY "third_party_refresh_tokens_idle_expires_idx" ON "uts"."third_party_refresh_tokens" USING btree ("idle_expires_at");
