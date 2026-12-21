-- A concurrent index failure can leave this column committed before Drizzle records the migration.
COMMIT;
--> statement-breakpoint
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.cloud_agent_worktrees'::regclass
      AND attname = 'version'
      AND NOT attisdropped
  ) THEN
    RETURN;
  END IF;
  LOOP
    BEGIN
      ALTER TABLE "cloud_agent_worktrees" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      attempt := attempt + 1;
      IF attempt >= 10 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(least(attempt, 5));
    END;
  END LOOP;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_operation_ledgers_sandbox_v1_expires_at";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_operation_ledgers_sandbox_v1_expires_at" ON "operation_ledgers" USING btree ("expires_at") WHERE "operation_ledgers"."domain" = 'sandbox_v1';
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
