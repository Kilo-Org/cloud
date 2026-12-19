CREATE INDEX CONCURRENTLY "notices_pending_created_idx" ON "uts"."notices" USING btree ("created_at","next_attempt_at") WHERE (delivery = 'pending'::uts.notice_delivery);
