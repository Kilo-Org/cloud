CREATE INDEX CONCURRENTLY "authorization_codes_issued_service_account_idx" ON "uts"."authorization_codes" USING btree ("service_account_id") WHERE ((service_account_id IS NOT NULL) AND (status = 'issued'::uts.code_status));
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "org_bot_keys_bot_user_live_idx" ON "uts"."org_bot_keys" USING btree ("bot_user_id") WHERE ((bot_user_id IS NOT NULL) AND (status <> 'revoked'::uts.bot_key_status));
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "third_party_consents_service_account_idx" ON "uts"."third_party_consents" USING btree ("service_account_id") WHERE ((service_account_id IS NOT NULL) AND (status = 'active'::uts.credential_status));
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "third_party_grant_families_service_account_idx" ON "uts"."third_party_grant_families" USING btree ("service_account_id") WHERE ((service_account_id IS NOT NULL) AND (status = 'active'::uts.grant_status));
