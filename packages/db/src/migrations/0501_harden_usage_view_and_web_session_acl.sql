-- Each statement that takes a lock on an existing relation runs in its own short transaction
-- with a bounded lock wait and retry. A transaction that holds a lock on one busy table while
-- waiting for another deadlocks with live traffic that locks the tables in the opposite order,
-- and PostgreSQL kills one side. A failed attempt releases its lock request, so traffic is
-- stalled for at most the timeout per attempt. The table statements follow the erasure order in
-- `anonymizeCloudUserData`: `web_session_signout_attempts` before `web_session_revoked_sessions`.
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
DO $$
DECLARE
  attempt int := 0;
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL pg_catalog.pg_options_to_table(c.reloptions) o
    WHERE n.nspname = 'public'
      AND c.relname = 'microdollar_usage_view'
      AND c.relkind = 'v'
      AND o.option_name = 'security_invoker'
      AND o.option_value = 'true'
  ) THEN
    RETURN;
  END IF;
  LOOP
    BEGIN
      ALTER VIEW "public"."microdollar_usage_view" SET (security_invoker = true);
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
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
DO $$
DECLARE
  attempt int := 0;
BEGIN
  IF (SELECT c.relrowsecurity FROM pg_catalog.pg_class c WHERE c.oid = 'public.web_session_signout_attempts'::regclass)
    AND (to_regrole('kilocode_web') IS NULL OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
      WHERE p.polrelid = 'public.web_session_signout_attempts'::regclass
        AND p.polname = 'web_session_signout_attempts_runtime_web'
    ))
    AND (to_regrole('kilocode_worker') IS NULL OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
      WHERE p.polrelid = 'public.web_session_signout_attempts'::regclass
        AND p.polname = 'web_session_signout_attempts_runtime_worker'
    )) THEN
    RETURN;
  END IF;
  LOOP
    BEGIN
      ALTER TABLE "web_session_signout_attempts" ENABLE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS "web_session_signout_attempts_runtime_web" ON public.web_session_signout_attempts;
      IF to_regrole('kilocode_web') IS NOT NULL THEN
        EXECUTE 'CREATE POLICY "web_session_signout_attempts_runtime_web" ON public.web_session_signout_attempts FOR ALL TO kilocode_web USING (true) WITH CHECK (true)';
      END IF;
      DROP POLICY IF EXISTS "web_session_signout_attempts_runtime_worker" ON public.web_session_signout_attempts;
      IF to_regrole('kilocode_worker') IS NOT NULL THEN
        EXECUTE 'CREATE POLICY "web_session_signout_attempts_runtime_worker" ON public.web_session_signout_attempts FOR ALL TO kilocode_worker USING (true) WITH CHECK (true)';
      END IF;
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
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
DO $$
DECLARE
  attempt int := 0;
BEGIN
  IF (SELECT c.relrowsecurity FROM pg_catalog.pg_class c WHERE c.oid = 'public.web_session_revoked_sessions'::regclass)
    AND (to_regrole('kilocode_web') IS NULL OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
      WHERE p.polrelid = 'public.web_session_revoked_sessions'::regclass
        AND p.polname = 'web_session_revoked_sessions_runtime_web'
    ))
    AND (to_regrole('kilocode_worker') IS NULL OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
      WHERE p.polrelid = 'public.web_session_revoked_sessions'::regclass
        AND p.polname = 'web_session_revoked_sessions_runtime_worker'
    )) THEN
    RETURN;
  END IF;
  LOOP
    BEGIN
      ALTER TABLE "web_session_revoked_sessions" ENABLE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS "web_session_revoked_sessions_runtime_web" ON public.web_session_revoked_sessions;
      IF to_regrole('kilocode_web') IS NOT NULL THEN
        EXECUTE 'CREATE POLICY "web_session_revoked_sessions_runtime_web" ON public.web_session_revoked_sessions FOR ALL TO kilocode_web USING (true) WITH CHECK (true)';
      END IF;
      DROP POLICY IF EXISTS "web_session_revoked_sessions_runtime_worker" ON public.web_session_revoked_sessions;
      IF to_regrole('kilocode_worker') IS NOT NULL THEN
        EXECUTE 'CREATE POLICY "web_session_revoked_sessions_runtime_worker" ON public.web_session_revoked_sessions FOR ALL TO kilocode_worker USING (true) WITH CHECK (true)';
      END IF;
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
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
DO $$
DECLARE
  attempt int := 0;
BEGIN
  IF (SELECT c.relrowsecurity FROM pg_catalog.pg_class c WHERE c.oid = 'public.play_integrity_decode_budget'::regclass)
    AND (to_regrole('kilocode_web') IS NULL OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
      WHERE p.polrelid = 'public.play_integrity_decode_budget'::regclass
        AND p.polname = 'play_integrity_decode_budget_runtime_web'
    ))
    AND (to_regrole('kilocode_worker') IS NULL OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
      WHERE p.polrelid = 'public.play_integrity_decode_budget'::regclass
        AND p.polname = 'play_integrity_decode_budget_runtime_worker'
    )) THEN
    RETURN;
  END IF;
  LOOP
    BEGIN
      ALTER TABLE "play_integrity_decode_budget" ENABLE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS "play_integrity_decode_budget_runtime_web" ON public.play_integrity_decode_budget;
      IF to_regrole('kilocode_web') IS NOT NULL THEN
        EXECUTE 'CREATE POLICY "play_integrity_decode_budget_runtime_web" ON public.play_integrity_decode_budget FOR ALL TO kilocode_web USING (true) WITH CHECK (true)';
      END IF;
      DROP POLICY IF EXISTS "play_integrity_decode_budget_runtime_worker" ON public.play_integrity_decode_budget;
      IF to_regrole('kilocode_worker') IS NOT NULL THEN
        EXECUTE 'CREATE POLICY "play_integrity_decode_budget_runtime_worker" ON public.play_integrity_decode_budget FOR ALL TO kilocode_worker USING (true) WITH CHECK (true)';
      END IF;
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
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
DO $$
DECLARE
  restricted_role text;
  attempt int := 0;
BEGIN
  LOOP
    BEGIN
      REVOKE ALL ON TABLE public.web_session_signout_attempts, public.web_session_revoked_sessions, public.play_integrity_decode_budget, public.microdollar_usage_view FROM PUBLIC RESTRICT;
      FOREACH restricted_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'kilo_lease_replica_read', 'uts_reader'] LOOP
        IF to_regrole(restricted_role) IS NOT NULL THEN
          EXECUTE pg_catalog.format(
            'REVOKE ALL ON TABLE public.web_session_signout_attempts, public.web_session_revoked_sessions, public.play_integrity_decode_budget, public.microdollar_usage_view FROM %I RESTRICT',
            restricted_role
          );
        END IF;
      END LOOP;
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
