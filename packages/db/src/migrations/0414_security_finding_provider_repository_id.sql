COMMIT;
--> statement-breakpoint
-- ADD COLUMN takes an ACCESS EXCLUSIVE lock on a busy table: take it with a short wait and retry,
-- guarded on the column so a retry after a cancelled index build skips it without a lock.
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF EXISTS (
		SELECT 1 FROM pg_attribute
		WHERE attrelid = to_regclass('public.security_findings')
			AND attname = 'provider_repository_id'
			AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "security_findings" ADD COLUMN "provider_repository_id" text;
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
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
-- A cancelled build leaves an INVALID index under its name; drop it so a retry rebuilds it.
DROP INDEX CONCURRENTLY IF EXISTS "uq_security_findings_user_repository_source";--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY "uq_security_findings_user_repository_source" ON "security_findings" USING btree ("owned_by_user_id","provider_repository_id","source","source_id") WHERE "security_findings"."owned_by_user_id" IS NOT NULL AND "security_findings"."provider_repository_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "uq_security_findings_org_repository_source";--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY "uq_security_findings_org_repository_source" ON "security_findings" USING btree ("owned_by_organization_id","provider_repository_id","source","source_id") WHERE "security_findings"."owned_by_organization_id" IS NOT NULL AND "security_findings"."provider_repository_id" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
