COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_security_agent_commands_org_active_created";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_security_agent_commands_org_active_created" ON "security_agent_commands" USING btree ("owned_by_organization_id","created_at" DESC NULLS FIRST) WHERE "security_agent_commands"."owned_by_organization_id" IS NOT NULL AND "security_agent_commands"."status" IN ('accepted', 'running');--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_security_agent_commands_user_active_created";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_security_agent_commands_user_active_created" ON "security_agent_commands" USING btree ("owned_by_user_id","created_at" DESC NULLS FIRST) WHERE "security_agent_commands"."owned_by_user_id" IS NOT NULL AND "security_agent_commands"."status" IN ('accepted', 'running');--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
