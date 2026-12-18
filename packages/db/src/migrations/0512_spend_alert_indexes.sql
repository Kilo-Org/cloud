COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_spend_alert_settings_kilo_user_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_spend_alert_settings_kilo_user_id" ON "spend_alert_settings" USING btree ("kilo_user_id") WHERE "spend_alert_settings"."kilo_user_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_spend_alert_rule_state_firing";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_spend_alert_rule_state_firing" ON "spend_alert_rule_state" USING btree ("rule_id") WHERE "spend_alert_rule_state"."firing" = true;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_spend_alert_deliveries_pending_due";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_spend_alert_deliveries_pending_due" ON "spend_alert_deliveries" USING btree ("next_attempt_at","attempt_count","id") WHERE "spend_alert_deliveries"."status" = 'pending';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_spend_alert_deliveries_rule_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_spend_alert_deliveries_rule_id" ON "spend_alert_deliveries" USING btree ("rule_id") WHERE "spend_alert_deliveries"."rule_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_spend_alert_deliveries_scope_key";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_spend_alert_deliveries_scope_key" ON "spend_alert_deliveries" USING btree ("scope_key");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
