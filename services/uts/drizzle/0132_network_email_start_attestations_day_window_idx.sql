CREATE INDEX CONCURRENTLY "network_email_start_attestations_day_window_idx" ON "uts"."network_email_start_attestations" USING btree ("day_started_at","window_started_at");
