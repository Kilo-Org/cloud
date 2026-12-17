-- The snapshot also reflects the custom DDL already applied by 0094 and 0095.
ALTER TABLE "uts"."workflow_grants" ADD COLUMN "factory_binding" jsonb;
