COMMIT;
--> statement-breakpoint
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '500ms';
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'cloud_agent_code_reviews'::regclass AND attname = 'gitlab_instance_url' AND NOT attisdropped) THEN
    FOR attempt IN 1..10 LOOP
      BEGIN
        ALTER TABLE "cloud_agent_code_reviews" ADD COLUMN "gitlab_instance_url" text;
        EXIT;
      EXCEPTION WHEN lock_not_available THEN
        IF attempt = 10 THEN RAISE; END IF;
        PERFORM pg_sleep(0.2);
      END;
    END LOOP;
  END IF;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '500ms';
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'cloud_agent_code_reviews'::regclass AND attname = 'provider_repository_id' AND NOT attisdropped) THEN
    FOR attempt IN 1..10 LOOP
      BEGIN
        ALTER TABLE "cloud_agent_code_reviews" ADD COLUMN "provider_repository_id" text;
        EXIT;
      EXCEPTION WHEN lock_not_available THEN
        IF attempt = 10 THEN RAISE; END IF;
        PERFORM pg_sleep(0.2);
      END;
    END LOOP;
  END IF;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "UQ_code_reviews_webhook_integration_repo_pr_sha_identity";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "UQ_code_reviews_active_publisher_instance";
--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY "UQ_code_reviews_webhook_integration_repo_pr_sha_identity" ON "cloud_agent_code_reviews" USING btree ("platform_integration_id","repo_full_name","pr_number","head_sha",(CASE WHEN "platform" = 'gitlab' THEN COALESCE("provider_repository_id", '') ELSE '' END)) WHERE "cloud_agent_code_reviews"."manual_config" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY "UQ_code_reviews_active_publisher_instance" ON "cloud_agent_code_reviews" USING btree ("platform_integration_id","repo_full_name","pr_number",COALESCE("gitlab_instance_url", '')) WHERE "cloud_agent_code_reviews"."platform_integration_id" IS NOT NULL
        AND "cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running')
        AND ("cloud_agent_code_reviews"."manual_config" IS NULL OR "cloud_agent_code_reviews"."manual_config"->>'outputMode' = 'provider');
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
SET statement_timeout = '20min';
--> statement-breakpoint
-- Run outside Drizzle's transaction so each page releases its row locks on commit.
DO $$
DECLARE
  first_id uuid := '00000000-0000-0000-0000-000000000000';
  last_id uuid;
BEGIN
  LOOP
    -- Page by the primary key before filtering to GitLab. Even a page with no
    -- matching reviews advances, and the next page never rescans earlier rows.
    SELECT id INTO last_id
    FROM cloud_agent_code_reviews
    WHERE id >= first_id
    ORDER BY id
    OFFSET 999 LIMIT 1;

    WITH connected AS (
      SELECT id,
             COALESCE(NULLIF(metadata->>'gitlab_instance_url', ''), 'https://gitlab.com') AS instance_url
      FROM platform_integrations
      WHERE platform = 'gitlab'
        AND COALESCE(jsonb_typeof(metadata->'gitlab_instance_url'), 'string') = 'string'
    )
    UPDATE cloud_agent_code_reviews AS review
    SET gitlab_instance_url = connected.instance_url
    FROM connected
    WHERE review.id BETWEEN first_id AND COALESCE(last_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff')
      AND review.platform = 'gitlab'
      AND review.platform_integration_id = connected.id
      AND review.gitlab_instance_url IS NULL
      AND connected.instance_url ~ '^https://[a-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~-]+)*$'
      AND review.pr_url = connected.instance_url || '/' || review.repo_full_name || '/-/merge_requests/' || review.pr_number;
    COMMIT;

    EXIT WHEN last_id IS NULL;
    SELECT id INTO first_id
    FROM cloud_agent_code_reviews
    WHERE id > last_id
    ORDER BY id
    LIMIT 1;
    EXIT WHEN first_id IS NULL;
  END LOOP;
END $$;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;