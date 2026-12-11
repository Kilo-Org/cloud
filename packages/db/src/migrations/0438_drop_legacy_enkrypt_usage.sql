-- Each transaction locks at most one busy table, so no lock cycle with live traffic can form.
-- lock_timeout makes the migration fail fast instead of queueing writes behind it. Dropping a
-- foreign key from the partitioned parent also drops it from every partition.
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
ALTER TABLE IF EXISTS "enkrypt_usage" DROP CONSTRAINT IF EXISTS "enkrypt_usage_api_kind_id_api_kind_api_kind_id_fk";--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
ALTER TABLE IF EXISTS "enkrypt_usage" DROP CONSTRAINT IF EXISTS "enkrypt_usage_decision_id_enkrypt_usage_decision_decision_id_fk";--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
ALTER TABLE IF EXISTS "enkrypt_usage" DROP CONSTRAINT IF EXISTS "enkrypt_usage_guardrail_id_enkrypt_usage_guardrail_guardrail_id";--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
-- Drops the monthly partitions with the parent.
DROP TABLE IF EXISTS "enkrypt_usage";--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
