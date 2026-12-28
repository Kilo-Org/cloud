CREATE INDEX CONCURRENTLY "sign_ins_browser_session_idx" ON "uts"."sign_ins" USING btree ("browser_session_id") WHERE (browser_session_id IS NOT NULL);
