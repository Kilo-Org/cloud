COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_external_side_effect_outbox_invite_terminal_cleanup";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_external_side_effect_outbox_invite_terminal_cleanup" ON "external_side_effect_outbox" USING btree ("created_at","id") WHERE "external_side_effect_outbox"."operation" = 'send_org_invite_email' AND "external_side_effect_outbox"."status" IN ('delivered', 'failed');
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_external_side_effect_outbox_invite_terminal_redact";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_external_side_effect_outbox_invite_terminal_redact" ON "external_side_effect_outbox" USING btree ("created_at","id") WHERE "external_side_effect_outbox"."operation" = 'send_org_invite_email' AND "external_side_effect_outbox"."status" IN ('delivered', 'failed') AND (coalesce("external_side_effect_outbox"."payload"->>'redacted', 'false') <> 'true' OR "external_side_effect_outbox"."last_error" IS NOT NULL);
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
