-- A failed run commits every earlier transaction without recording the migration, so each step
-- below is guarded on its catalog state. The first transaction holds only the new table and its
-- indexes, so one created object marks that all of it applied.
DO $$
BEGIN
	IF to_regclass('public.github_custom_apps') IS NULL THEN
		CREATE TABLE "github_custom_apps" (
			"id" uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
			"owned_by_user_id" text,
			"owned_by_organization_id" uuid,
			"github_app_id" text NOT NULL,
			"app_slug" text NOT NULL,
			"app_name" text NOT NULL,
			"app_owner_account_id" text NOT NULL,
			"app_owner_account_login" text NOT NULL,
			"app_owner_account_type" text NOT NULL,
			"bot_user_id" text,
			"bot_login" text NOT NULL,
			"private_key_encrypted" jsonb,
			"private_key_fingerprint" text NOT NULL,
			"credential_version" integer DEFAULT 1 NOT NULL,
			"status" text DEFAULT 'active' NOT NULL,
			"created_by_user_id" text,
			"updated_by_user_id" text,
			"verified_at" timestamp with time zone NOT NULL,
			"disabled_at" timestamp with time zone,
			"created_at" timestamp with time zone DEFAULT now() NOT NULL,
			"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
			CONSTRAINT "CHK_github_custom_apps_owner_xor" CHECK ((("github_custom_apps"."owned_by_user_id" IS NOT NULL) <> ("github_custom_apps"."owned_by_organization_id" IS NOT NULL))),
			CONSTRAINT "CHK_github_custom_apps_status" CHECK ("github_custom_apps"."status" IN ('active', 'disabled')),
			CONSTRAINT "CHK_github_custom_apps_github_app_id_canonical" CHECK ("github_custom_apps"."github_app_id" ~ '^[1-9][0-9]*$'),
			CONSTRAINT "CHK_github_custom_apps_app_owner_account_id_canonical" CHECK ("github_custom_apps"."app_owner_account_id" ~ '^[1-9][0-9]*$'),
			CONSTRAINT "CHK_github_custom_apps_owner_type" CHECK ("github_custom_apps"."app_owner_account_type" IN ('Organization', 'User')),
			CONSTRAINT "CHK_github_custom_apps_bot_user_id_canonical" CHECK ("github_custom_apps"."bot_user_id" IS NULL OR "github_custom_apps"."bot_user_id" ~ '^[1-9][0-9]*$'),
			CONSTRAINT "CHK_github_custom_apps_key_state" CHECK ((("github_custom_apps"."status" = 'active' AND "github_custom_apps"."private_key_encrypted" IS NOT NULL) OR ("github_custom_apps"."status" = 'disabled' AND "github_custom_apps"."private_key_encrypted" IS NULL))),
			CONSTRAINT "CHK_github_custom_apps_credential_version" CHECK ("github_custom_apps"."credential_version" >= 1)
		);
		CREATE UNIQUE INDEX "UQ_github_custom_apps_github_app_id" ON "github_custom_apps" USING btree ("github_app_id");
		CREATE INDEX "IDX_github_custom_apps_org_status" ON "github_custom_apps" USING btree ("owned_by_organization_id","status") WHERE "github_custom_apps"."owned_by_organization_id" IS NOT NULL;
		CREATE INDEX "IDX_github_custom_apps_user_status" ON "github_custom_apps" USING btree ("owned_by_user_id","status") WHERE "github_custom_apps"."owned_by_user_id" IS NOT NULL;
	END IF;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
-- Each following statement locks an existing table. Give each its own transaction with a short
-- lock wait and retry inside the block, so traffic waits for at most one timeout per attempt.
-- The foreign keys above reference existing owner tables and are staged the same way.
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.github_custom_apps')
			AND conname = 'github_custom_apps_owned_by_user_id_kilocode_users_id_fk'
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "github_custom_apps" ADD CONSTRAINT "github_custom_apps_owned_by_user_id_kilocode_users_id_fk" FOREIGN KEY ("owned_by_user_id") REFERENCES "public"."kilocode_users"("id") ON DELETE restrict ON UPDATE no action;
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
	IF EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.github_custom_apps')
			AND conname = 'github_custom_apps_owned_by_organization_id_organizations_id_fk'
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "github_custom_apps" ADD CONSTRAINT "github_custom_apps_owned_by_organization_id_organizations_id_fk" FOREIGN KEY ("owned_by_organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;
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
	IF EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.github_custom_apps')
			AND conname = 'github_custom_apps_created_by_user_id_kilocode_users_id_fk'
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "github_custom_apps" ADD CONSTRAINT "github_custom_apps_created_by_user_id_kilocode_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."kilocode_users"("id") ON DELETE set null ON UPDATE no action;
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
	IF EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.github_custom_apps')
			AND conname = 'github_custom_apps_updated_by_user_id_kilocode_users_id_fk'
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "github_custom_apps" ADD CONSTRAINT "github_custom_apps_updated_by_user_id_kilocode_users_id_fk" FOREIGN KEY ("updated_by_user_id") REFERENCES "public"."kilocode_users"("id") ON DELETE set null ON UPDATE no action;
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
	IF EXISTS (
		SELECT 1 FROM pg_attribute
		WHERE attrelid = to_regclass('public.github_app_installations')
			AND attname = 'github_custom_app_id'
			AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "github_app_installations" ADD COLUMN "github_custom_app_id" uuid;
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
	IF EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.github_app_installations')
			AND conname = 'github_app_installations_github_custom_app_id_github_custom_app'
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "github_app_installations" ADD CONSTRAINT "github_app_installations_github_custom_app_id_github_custom_apps_id_fk" FOREIGN KEY ("github_custom_app_id") REFERENCES "public"."github_custom_apps"("id") ON DELETE restrict ON UPDATE no action NOT VALID;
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
SET LOCAL statement_timeout = 0;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.github_app_installations')
			AND conname = 'github_app_installations_github_custom_app_id_github_custom_app'
			AND NOT convalidated
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "github_app_installations" VALIDATE CONSTRAINT "github_app_installations_github_custom_app_id_github_custom_apps_id_fk";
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
-- Replace the built-in-only app type check atomically in one statement as NOT VALID, then validate
-- it under SHARE UPDATE EXCLUSIVE in its own transaction.
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.github_app_installations')
			AND conname = 'github_app_installations_app_type_check'
			AND position('''custom''' in pg_get_constraintdef(oid)) > 0
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "github_app_installations" DROP CONSTRAINT IF EXISTS "github_app_installations_app_type_check", ADD CONSTRAINT "github_app_installations_app_type_check" CHECK ("github_app_installations"."github_app_type" IN ('standard', 'lite', 'custom')) NOT VALID;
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
SET LOCAL statement_timeout = 0;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.github_app_installations')
			AND conname = 'github_app_installations_app_type_check'
			AND position('''custom''' in pg_get_constraintdef(oid)) > 0
			AND NOT convalidated
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "github_app_installations" VALIDATE CONSTRAINT "github_app_installations_app_type_check";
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
	IF EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.github_app_installations')
			AND conname = 'CHK_github_app_installations_custom_app'
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "github_app_installations" ADD CONSTRAINT "CHK_github_app_installations_custom_app" CHECK ((("github_app_installations"."github_app_type" = 'custom' AND "github_app_installations"."github_custom_app_id" IS NOT NULL) OR ("github_app_installations"."github_app_type" IN ('standard', 'lite') AND "github_app_installations"."github_custom_app_id" IS NULL))) NOT VALID;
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
SET LOCAL statement_timeout = 0;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.github_app_installations')
			AND conname = 'CHK_github_app_installations_custom_app'
			AND NOT convalidated
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "github_app_installations" VALIDATE CONSTRAINT "CHK_github_app_installations_custom_app";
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
	IF EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.platform_integrations')
			AND conname = 'CHK_platform_integrations_github_app_type'
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "platform_integrations" ADD CONSTRAINT "CHK_platform_integrations_github_app_type" CHECK (("platform_integrations"."platform" <> 'github' OR "platform_integrations"."github_app_type" IS NULL OR "platform_integrations"."github_app_type" IN ('standard', 'lite', 'custom'))) NOT VALID;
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
SET LOCAL statement_timeout = 0;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.platform_integrations')
			AND conname = 'CHK_platform_integrations_github_app_type'
			AND NOT convalidated
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "platform_integrations" VALIDATE CONSTRAINT "CHK_platform_integrations_github_app_type";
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
	IF EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.platform_integrations')
			AND conname = 'CHK_platform_integrations_custom_github_agent_only'
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "platform_integrations" ADD CONSTRAINT "CHK_platform_integrations_custom_github_agent_only" CHECK (("platform_integrations"."github_app_type" IS DISTINCT FROM 'custom' OR ("platform_integrations"."platform" = 'github' AND "platform_integrations"."github_connection_role" IS NOT DISTINCT FROM 'agent_only' AND "platform_integrations"."github_installation_id" IS NOT NULL))) NOT VALID;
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
SET LOCAL statement_timeout = 0;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.platform_integrations')
			AND conname = 'CHK_platform_integrations_custom_github_agent_only'
			AND NOT convalidated
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "platform_integrations" VALIDATE CONSTRAINT "CHK_platform_integrations_custom_github_agent_only";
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
