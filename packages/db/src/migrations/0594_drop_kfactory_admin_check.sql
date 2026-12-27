-- Drop the admin guard under a bounded lock timeout with retries so a long
-- transaction on kilocode_users cannot queue auth/admin reads behind this DDL.
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '500ms';--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.kilocode_users'::regclass
      AND conname = 'kilocode_users_can_access_factory_requires_admin_check'
      AND contype = 'c'
  ) THEN
    RETURN;
  END IF;
  FOR attempt IN 1..10 LOOP
    BEGIN
      ALTER TABLE "kilocode_users" DROP CONSTRAINT "kilocode_users_can_access_factory_requires_admin_check";
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 10 THEN RAISE; END IF;
      PERFORM pg_sleep(0.2);
    END;
  END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;
