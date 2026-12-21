CREATE INDEX CONCURRENTLY "secret_crud_confirmations_browser_session_idx" ON "uts"."secret_crud_confirmations" USING btree ("browser_session_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "secret_crud_confirmations_account_idx" ON "uts"."secret_crud_confirmations" USING btree ("account_id");
