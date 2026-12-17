CREATE INDEX CONCURRENTLY "notices_pending_created_idx" ON "uts"."notices" USING btree ("created_at","next_attempt_at") WHERE (delivery = 'pending'::uts.notice_delivery);--> statement-breakpoint
CREATE INDEX CONCURRENTLY "notices_due_created_idx" ON "uts"."notices" USING btree ("next_attempt_at","created_at") WHERE (delivery = 'pending'::uts.notice_delivery);
