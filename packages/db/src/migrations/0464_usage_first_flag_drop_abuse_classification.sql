-- Hand-written from the generated DDL so that traffic waits behind a lock for at most one short
-- lock timeout per attempt:
--
-- 1. `kilocode_users.has_usage` is added with a catalog-only `ADD COLUMN ... DEFAULT false NOT NULL`
--    in its own short transaction, retried on a short lock timeout, as in 0412.
-- 2. `idx_kilo_user_id_abuse_agg1` is dropped concurrently, as in 0413. It must go before step 3:
--    it carries `abuse_classification` as an INCLUDE column, so the column drop would otherwise
--    drop it under ACCESS EXCLUSIVE. `idx_kilo_user_id_created_at2` serves its queries index-only.
-- 3. `microdollar_usage.abuse_classification` is dropped, and the usage view that depends on it is
--    dropped and recreated in the same short transaction, as in 0426.
--
-- Each step is skipped once applied, so a retried deploy takes no lock again.
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '500ms';--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.kilocode_users'::regclass AND attname = 'has_usage' AND NOT attisdropped) THEN
		FOR attempt IN 1..10 LOOP
			BEGIN
				ALTER TABLE "kilocode_users" ADD COLUMN "has_usage" boolean DEFAULT false NOT NULL;
				EXIT;
			EXCEPTION WHEN lock_not_available THEN
				IF attempt = 10 THEN RAISE; END IF;
				PERFORM pg_sleep(0.2);
			END;
		END LOOP;
	END IF;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_kilo_user_id_abuse_agg1";--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_attribute
		WHERE attrelid = 'public.microdollar_usage'::regclass AND attname = 'abuse_classification' AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			DROP VIEW IF EXISTS "public"."microdollar_usage_view";
			ALTER TABLE "microdollar_usage" DROP COLUMN IF EXISTS "abuse_classification";
			CREATE VIEW "public"."microdollar_usage_view" AS (
			  SELECT
			    mu.id,
			    mu.kilo_user_id,
			    meta.message_id,
			    mu.cost,
			    mu.input_tokens,
			    mu.output_tokens,
			    mu.cache_write_tokens,
			    mu.cache_hit_tokens,
			    mu.created_at,
			    ip.http_ip AS http_x_forwarded_for,
			    city.vercel_ip_city AS http_x_vercel_ip_city,
			    country.vercel_ip_country AS http_x_vercel_ip_country,
			    ja4.ja4_digest AS http_x_vercel_ja4_digest,
			    mu.provider,
			    mu.model,
			    mu.requested_model,
			    meta.system_prompt_length,
			    ua.http_user_agent,
			    mu.cache_discount,
			    meta.max_tokens,
			    mu.has_error,
			    mu.organization_id,
			    mu.inference_provider,
			    mu.project_id,
			    meta.status_code,
			    frfr.finish_reason,
			    meta.latency,
			    meta.generation_time,
			    meta.is_byok,
			    meta.is_user_byok,
			    meta.streamed,
			    meta.cancelled,
			    edit.editor_name,
			    ak.api_kind,
			    meta.has_tools,
			    meta.machine_id,
			    feat.feature,
			    meta.session_id,
			    md.mode,
			    am.auto_model,
			    rs.reasoning_setting,
			    meta.market_cost,
			    meta.non_inference_cost,
			    meta.is_free,
			    spk.system_prompt_kind
			  FROM "microdollar_usage" mu
			  LEFT JOIN "microdollar_usage_metadata" meta ON mu.id = meta.id
			  LEFT JOIN "http_ip" ip ON meta.http_ip_id = ip.http_ip_id
			  LEFT JOIN "vercel_ip_city" city ON meta.vercel_ip_city_id = city.vercel_ip_city_id
			  LEFT JOIN "vercel_ip_country" country ON meta.vercel_ip_country_id = country.vercel_ip_country_id
			  LEFT JOIN "ja4_digest" ja4 ON meta.ja4_digest_id = ja4.ja4_digest_id
			  LEFT JOIN "http_user_agent" ua ON meta.http_user_agent_id = ua.http_user_agent_id
			  LEFT JOIN "finish_reason" frfr ON meta.finish_reason_id = frfr.finish_reason_id
			  LEFT JOIN "editor_name" edit ON meta.editor_name_id = edit.editor_name_id
			  LEFT JOIN "api_kind" ak ON meta.api_kind_id = ak.api_kind_id
			  LEFT JOIN "feature" feat ON meta.feature_id = feat.feature_id
			  LEFT JOIN "mode" md ON meta.mode_id = md.mode_id
			  LEFT JOIN "auto_model" am ON meta.auto_model_id = am.auto_model_id
			  LEFT JOIN "reasoning_setting" rs ON meta.reasoning_setting_id = rs.reasoning_setting_id
			  LEFT JOIN "system_prompt_kind" spk ON meta.system_prompt_kind_id = spk.system_prompt_kind_id
			);
			RETURN;
		EXCEPTION WHEN lock_not_available THEN
			attempt := attempt + 1;
			IF attempt >= 10 THEN
				RAISE;
			END IF;
			PERFORM pg_sleep(least(attempt, 5));
		END;
	END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;
