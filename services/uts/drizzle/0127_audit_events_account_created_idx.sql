CREATE INDEX CONCURRENTLY "audit_events_account_created_idx" ON "uts"."audit_events" USING btree ("account_id", "created_at") WHERE (account_id IS NOT NULL);
