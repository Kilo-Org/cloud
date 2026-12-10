-- Hand-written from the generated DDL in the shape of 0426: the column drop takes ACCESS EXCLUSIVE
-- on the busy "microdollar_usage", so it runs in its own short transaction with a short lock
-- timeout, retried inside the block, so traffic waits behind it for at most one timeout per
-- attempt. The usage view depends on the column, so it is dropped and recreated in the same
-- transaction and no committed state is missing the view. The block is skipped once the column is
-- gone, so a retried deploy takes no lock again.
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_attribute
		WHERE attrelid = 'public.microdollar_usage'::regclass AND attname = 'cache_discount' AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			DROP VIEW IF EXISTS "public"."microdollar_usage_view";
			ALTER TABLE "microdollar_usage" DROP COLUMN IF EXISTS "cache_discount";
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
