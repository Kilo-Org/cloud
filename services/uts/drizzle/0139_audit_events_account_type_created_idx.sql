CREATE INDEX CONCURRENTLY "audit_events_account_type_created_idx" ON "uts"."audit_events" USING btree ("account_id","event_type","created_at") WHERE (account_id IS NOT NULL);
