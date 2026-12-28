-- Dropping a foreign key locks both metadata and its lookup table. As in 0551,
-- run each DO in its own transaction so locks are released between drops.
-- Skip completed drops before locking metadata on retry. Cast to name to match
-- PostgreSQL's truncation of long Drizzle identifiers in pg_constraint.
COMMIT;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.microdollar_usage_metadata'::regclass AND contype = 'f'
      AND conname = 'microdollar_usage_metadata_http_user_agent_id_http_user_agent_http_user_agent_id_fk'::name
  ) THEN
    RETURN;
  END IF;
  SET LOCAL lock_timeout = '250ms';
  FOR attempt IN 1..5 LOOP
    BEGIN
      ALTER TABLE "microdollar_usage_metadata" DROP CONSTRAINT IF EXISTS "microdollar_usage_metadata_http_user_agent_id_http_user_agent_http_user_agent_id_fk";
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 5 THEN RAISE; END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.microdollar_usage_metadata'::regclass AND contype = 'f'
      AND conname = 'microdollar_usage_metadata_http_ip_id_http_ip_http_ip_id_fk'::name
  ) THEN
    RETURN;
  END IF;
  SET LOCAL lock_timeout = '250ms';
  FOR attempt IN 1..5 LOOP
    BEGIN
      ALTER TABLE "microdollar_usage_metadata" DROP CONSTRAINT IF EXISTS "microdollar_usage_metadata_http_ip_id_http_ip_http_ip_id_fk";
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 5 THEN RAISE; END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.microdollar_usage_metadata'::regclass AND contype = 'f'
      AND conname = 'microdollar_usage_metadata_vercel_ip_city_id_vercel_ip_city_vercel_ip_city_id_fk'::name
  ) THEN
    RETURN;
  END IF;
  SET LOCAL lock_timeout = '250ms';
  FOR attempt IN 1..5 LOOP
    BEGIN
      ALTER TABLE "microdollar_usage_metadata" DROP CONSTRAINT IF EXISTS "microdollar_usage_metadata_vercel_ip_city_id_vercel_ip_city_vercel_ip_city_id_fk";
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 5 THEN RAISE; END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.microdollar_usage_metadata'::regclass AND contype = 'f'
      AND conname = 'microdollar_usage_metadata_vercel_ip_country_id_vercel_ip_country_vercel_ip_country_id_fk'::name
  ) THEN
    RETURN;
  END IF;
  SET LOCAL lock_timeout = '250ms';
  FOR attempt IN 1..5 LOOP
    BEGIN
      ALTER TABLE "microdollar_usage_metadata" DROP CONSTRAINT IF EXISTS "microdollar_usage_metadata_vercel_ip_country_id_vercel_ip_country_vercel_ip_country_id_fk";
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 5 THEN RAISE; END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.microdollar_usage_metadata'::regclass AND contype = 'f'
      AND conname = 'microdollar_usage_metadata_ja4_digest_id_ja4_digest_ja4_digest_id_fk'::name
  ) THEN
    RETURN;
  END IF;
  SET LOCAL lock_timeout = '250ms';
  FOR attempt IN 1..5 LOOP
    BEGIN
      ALTER TABLE "microdollar_usage_metadata" DROP CONSTRAINT IF EXISTS "microdollar_usage_metadata_ja4_digest_id_ja4_digest_ja4_digest_id_fk";
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 5 THEN RAISE; END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;
--> statement-breakpoint
BEGIN;
