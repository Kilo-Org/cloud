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
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "UQ_code_reviews_active_publisher_instance";
--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY "UQ_code_reviews_active_publisher_instance" ON "cloud_agent_code_reviews" USING btree ("platform_integration_id","repo_full_name","pr_number",COALESCE("gitlab_instance_url", '')) WHERE "cloud_agent_code_reviews"."platform_integration_id" IS NOT NULL
        AND "cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running')
        AND ("cloud_agent_code_reviews"."manual_config" IS NULL OR "cloud_agent_code_reviews"."manual_config"->>'outputMode' = 'provider');
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;