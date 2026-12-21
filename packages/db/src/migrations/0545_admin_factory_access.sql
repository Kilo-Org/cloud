-- Release ACCESS EXCLUSIVE before scanning existing rows. Each phase can be retried
-- if a deploy stops before Drizzle records the migration.
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '500ms';--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.kilocode_users'::regclass
      AND attname = 'can_access_factory'
      AND NOT attisdropped
  ) THEN
    RETURN;
  END IF;
  FOR attempt IN 1..10 LOOP
    BEGIN
      ALTER TABLE "kilocode_users" ADD COLUMN "can_access_factory" boolean DEFAULT false NOT NULL;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 10 THEN RAISE; END IF;
      PERFORM pg_sleep(0.2);
    END;
  END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '500ms';--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.kilocode_users'::regclass
      AND conname = 'kilocode_users_can_access_factory_requires_admin_check'
      AND contype = 'c'
  ) THEN
    RETURN;
  END IF;
  FOR attempt IN 1..10 LOOP
    BEGIN
      ALTER TABLE "kilocode_users" ADD CONSTRAINT "kilocode_users_can_access_factory_requires_admin_check" CHECK (NOT "kilocode_users"."can_access_factory" OR "kilocode_users"."is_admin") NOT VALID;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 10 THEN RAISE; END IF;
      PERFORM pg_sleep(0.2);
    END;
  END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = 0;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.kilocode_users'::regclass
      AND conname = 'kilocode_users_can_access_factory_requires_admin_check'
      AND contype = 'c'
      AND convalidated
  ) THEN
    RETURN;
  END IF;
  FOR attempt IN 1..10 LOOP
    BEGIN
      ALTER TABLE "kilocode_users" VALIDATE CONSTRAINT "kilocode_users_can_access_factory_requires_admin_check";
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 10 THEN RAISE; END IF;
      PERFORM pg_sleep(0.2);
    END;
  END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;
