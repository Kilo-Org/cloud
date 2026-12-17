ALTER TABLE "uts"."workflow_grants" ADD COLUMN "factory_binding" jsonb;
--> statement-breakpoint
GRANT INSERT (factory_binding) ON uts.workflow_grants TO uts_app;
