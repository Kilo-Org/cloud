CREATE INDEX CONCURRENTLY "org_bot_keys_org_expires_live_idx" ON "uts"."org_bot_keys" USING btree ("org_id","expires_at") WHERE (status <> 'revoked'::uts.bot_key_status);
