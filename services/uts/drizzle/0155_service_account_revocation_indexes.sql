CREATE INDEX CONCURRENTLY "third_party_grant_families_service_account_id_idx" ON "uts"."third_party_grant_families" USING btree ("service_account_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "third_party_consents_service_account_id_idx" ON "uts"."third_party_consents" USING btree ("service_account_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "authorization_codes_service_account_id_idx" ON "uts"."authorization_codes" USING btree ("service_account_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "org_bot_keys_bot_user_id_idx" ON "uts"."org_bot_keys" USING btree ("bot_user_id");
