-- All six indexes already exist in production. Check before taking a table lock.
-- Outside the migrator transaction each DO is its own transaction, so a missing
-- index releases its write-blocking lock before the next build. A retry skips
-- completed builds; a failed non-concurrent build rolls back atomically.
COMMIT;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_index
    WHERE indexrelid = to_regclass('public."idx_app_reported_messages_cli_session_id"')
      AND indrelid = 'public.app_reported_messages'::regclass AND indisvalid
  ) THEN
    RETURN;
  END IF;
  SET LOCAL lock_timeout = '500ms';
  FOR attempt IN 1..3 LOOP
    BEGIN
      CREATE INDEX "idx_app_reported_messages_cli_session_id" ON "app_reported_messages" USING btree ("cli_session_id");
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 3 THEN RAISE; END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_index
    WHERE indexrelid = to_regclass('public."idx_cli_sessions_forked_from"')
      AND indrelid = 'public.cli_sessions'::regclass AND indisvalid
  ) THEN
    RETURN;
  END IF;
  SET LOCAL lock_timeout = '500ms';
  FOR attempt IN 1..3 LOOP
    BEGIN
      CREATE INDEX "idx_cli_sessions_forked_from" ON "cli_sessions" USING btree ("forked_from");
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 3 THEN RAISE; END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_index
    WHERE indexrelid = to_regclass('public."idx_cli_sessions_parent_session_id"')
      AND indrelid = 'public.cli_sessions'::regclass AND indisvalid
  ) THEN
    RETURN;
  END IF;
  SET LOCAL lock_timeout = '500ms';
  FOR attempt IN 1..3 LOOP
    BEGIN
      CREATE INDEX "idx_cli_sessions_parent_session_id" ON "cli_sessions" USING btree ("parent_session_id");
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 3 THEN RAISE; END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_index
    WHERE indexrelid = to_regclass('public."IDX_coding_plan_terms_credit_transaction"')
      AND indrelid = 'public.coding_plan_terms'::regclass AND indisvalid
  ) THEN
    RETURN;
  END IF;
  SET LOCAL lock_timeout = '500ms';
  FOR attempt IN 1..3 LOOP
    BEGIN
      CREATE INDEX "IDX_coding_plan_terms_credit_transaction" ON "coding_plan_terms" USING btree ("credit_transaction_id");
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 3 THEN RAISE; END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_index
    WHERE indexrelid = to_regclass('public."IDX_credit_transactions_user_negative_created"')
      AND indrelid = 'public.credit_transactions'::regclass AND indisvalid
  ) THEN
    RETURN;
  END IF;
  SET LOCAL lock_timeout = '500ms';
  FOR attempt IN 1..3 LOOP
    BEGIN
      CREATE INDEX "IDX_credit_transactions_user_negative_created" ON "credit_transactions" USING btree ("kilo_user_id","created_at") WHERE "credit_transactions"."amount_microdollars" < 0;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 3 THEN RAISE; END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_index
    WHERE indexrelid = to_regclass('public."IDX_credit_transactions_org_negative_created"')
      AND indrelid = 'public.credit_transactions'::regclass AND indisvalid
  ) THEN
    RETURN;
  END IF;
  SET LOCAL lock_timeout = '500ms';
  FOR attempt IN 1..3 LOOP
    BEGIN
      CREATE INDEX "IDX_credit_transactions_org_negative_created" ON "credit_transactions" USING btree ("organization_id","created_at") WHERE "credit_transactions"."amount_microdollars" < 0 AND "credit_transactions"."organization_id" IS NOT NULL;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 3 THEN RAISE; END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;
--> statement-breakpoint
BEGIN;
--> statement-breakpoint
-- Never replace the externally owned reporting view or change its grants.
DO $$
BEGIN
  IF to_regclass('public.microdollar_usage_with_metadata') IS NULL THEN
    SET LOCAL lock_timeout = '500ms';
    CREATE VIEW "public"."microdollar_usage_with_metadata" AS (
      SELECT
        u.id, u.kilo_user_id, u.cost, u.input_tokens, u.output_tokens,
        u.cache_write_tokens, u.cache_hit_tokens, u.created_at, u.provider, u.model,
        u.cache_discount, u.has_error, u.organization_id, u.inference_provider,
        u.project_id, u.requested_model,
        m.vercel_ip_country_id, m.latency, m.generation_time, m.is_byok, m.is_user_byok,
        m.is_free, m.cancelled, m.feature_id, m.session_id, m.mode_id, m.auto_model_id,
        m.machine_id, m.market_cost, m.http_ip_id, m.finish_reason_id
      FROM public.microdollar_usage u
      LEFT JOIN public.microdollar_usage_metadata m ON u.id = m.id
      WHERE u.created_at >= TIMESTAMPTZ '2026-09-03 16:00:00+00'
        AND u.created_at < CURRENT_TIMESTAMP
    );
  END IF;
END $$;
