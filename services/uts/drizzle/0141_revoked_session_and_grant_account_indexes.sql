CREATE INDEX CONCURRENTLY "browser_sessions_account_revoked_idx" ON "uts"."browser_sessions" USING btree ("account_id","revoked_at") WHERE (status = 'revoked'::uts.session_status);--> statement-breakpoint
CREATE INDEX CONCURRENTLY "refresh_grants_account_revoked_status_idx" ON "uts"."refresh_grants" USING btree ("account_id","client_id","revoked_at") WHERE (status = 'revoked'::uts.grant_status);
