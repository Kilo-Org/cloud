CREATE INDEX CONCURRENTLY "gate_passes_device_session_idx" ON "uts"."gate_passes" USING btree ("device_session_id") WHERE (device_session_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX CONCURRENTLY "step_ups_device_session_idx" ON "uts"."step_ups" USING btree ("device_session_id") WHERE (device_session_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX CONCURRENTLY "step_ups_passkey_credential_idx" ON "uts"."step_ups" USING btree ("passkey_credential_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "sign_ins_device_session_idx" ON "uts"."sign_ins" USING btree ("device_session_id") WHERE (device_session_id IS NOT NULL);
