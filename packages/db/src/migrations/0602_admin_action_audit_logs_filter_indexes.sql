COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_admin_action_audit_logs_lower_actor_email_created_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_admin_action_audit_logs_lower_actor_email_created_id" ON "admin_action_audit_logs" USING btree (lower("actor_email"),"created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_admin_action_audit_logs_target_id_created_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_admin_action_audit_logs_target_id_created_id" ON "admin_action_audit_logs" USING btree ("target_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
