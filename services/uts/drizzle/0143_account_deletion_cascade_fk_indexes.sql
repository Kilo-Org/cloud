CREATE INDEX CONCURRENTLY "email_codes_account_idx" ON "uts"."email_codes" USING btree ("account_id") WHERE (account_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX CONCURRENTLY "webauthn_challenges_account_idx" ON "uts"."webauthn_challenges" USING btree ("account_id") WHERE (account_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX CONCURRENTLY "tickets_account_idx" ON "uts"."tickets" USING btree ("account_id");
