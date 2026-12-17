-- The snapshot also records DDL already applied by 0094, 0095, 0097, and 0098.
ALTER TABLE "uts"."workflow_grants" ADD COLUMN "factory_binding" jsonb;
--> statement-breakpoint
GRANT INSERT (factory_binding) ON uts.workflow_grants TO uts_app;
