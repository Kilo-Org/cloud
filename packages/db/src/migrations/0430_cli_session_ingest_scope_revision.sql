COMMIT;
--> statement-breakpoint
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'cli_sessions_v2'::regclass
      AND attname = 'ingest_scope_revision'
      AND NOT attisdropped
  ) THEN
    ALTER TABLE "cli_sessions_v2" ADD COLUMN "ingest_scope_revision" uuid;
  END IF;
END;
$$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
BEGIN;