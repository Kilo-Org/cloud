-- The bulk-import tables and their foreign keys are created in one transaction. The first created
-- object marks whether it applied, because the concurrent index builds below can commit these
-- tables without recording the migration; every statement here must survive a retry.
DO $$
BEGIN
	IF to_regclass('web_uts_import.uts_account_import_bulk_activation') IS NULL THEN
		CREATE TABLE "web_uts_import"."uts_account_import_bulk_activation" (
			"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
			"mode" text NOT NULL,
			"scan" text NOT NULL,
			"generation" uuid NOT NULL,
			"starts_per_second" integer NOT NULL,
			CONSTRAINT "uts_import_bulk_activation_singleton" CHECK ("web_uts_import"."uts_account_import_bulk_activation"."singleton"),
			CONSTRAINT "uts_import_bulk_activation_mode" CHECK ("web_uts_import"."uts_account_import_bulk_activation"."mode" IN ('off', 'dry-run', 'all')),
			CONSTRAINT "uts_import_bulk_activation_rate" CHECK ("web_uts_import"."uts_account_import_bulk_activation"."starts_per_second" BETWEEN 1 AND 2000)
		);
		CREATE TABLE "web_uts_import"."uts_account_import_bulk_checkpoint" (
			"range_id" integer NOT NULL,
			"mode" text NOT NULL,
			"scan" text NOT NULL,
			"cursor" integer,
			"finished" boolean DEFAULT false NOT NULL,
			"candidate_count" bigint DEFAULT 0 NOT NULL,
			"eligible_count" bigint DEFAULT 0 NOT NULL,
			"queued_count" bigint DEFAULT 0 NOT NULL,
			"refusal_counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
			CONSTRAINT "uts_account_import_bulk_checkpoint_range_id_mode_scan_pk" PRIMARY KEY("range_id","mode","scan"),
			CONSTRAINT "uts_import_bulk_checkpoint_mode" CHECK ("web_uts_import"."uts_account_import_bulk_checkpoint"."mode" IN ('dry-run', 'all'))
		);
		CREATE TABLE "web_uts_import"."uts_account_import_bulk_pacing" (
			"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
			"next_dispatch_at" timestamp with time zone DEFAULT now() NOT NULL,
			"cooldown_until" timestamp with time zone DEFAULT now() NOT NULL,
			CONSTRAINT "uts_import_bulk_pacing_singleton" CHECK ("web_uts_import"."uts_account_import_bulk_pacing"."singleton")
		);
		CREATE TABLE "web_uts_import"."uts_account_import_bulk_partition" (
			"partition" integer PRIMARY KEY NOT NULL,
			"owner_id" uuid,
			"lease_expires_at" timestamp with time zone DEFAULT now() NOT NULL,
			CONSTRAINT "uts_import_bulk_partition_count" CHECK ("web_uts_import"."uts_account_import_bulk_partition"."partition" BETWEEN 0 AND 31)
		);
		CREATE TABLE "web_uts_import"."uts_account_import_bulk_range" (
			"range_id" integer PRIMARY KEY NOT NULL,
			"owner_partition" integer NOT NULL,
			"lower_id" text,
			"upper_id" text,
			CONSTRAINT "uts_import_bulk_range_bounds" CHECK ("web_uts_import"."uts_account_import_bulk_range"."lower_id" < "web_uts_import"."uts_account_import_bulk_range"."upper_id")
		);
		ALTER TABLE "web_uts_import"."uts_account_import_bulk_checkpoint" ADD CONSTRAINT "uts_import_bulk_checkpoint_range_fk" FOREIGN KEY ("range_id") REFERENCES "web_uts_import"."uts_account_import_bulk_range"("range_id") ON DELETE no action ON UPDATE no action;
		ALTER TABLE "web_uts_import"."uts_account_import_bulk_range" ADD CONSTRAINT "uts_import_bulk_range_owner_fk" FOREIGN KEY ("owner_partition") REFERENCES "web_uts_import"."uts_account_import_bulk_partition"("partition") ON DELETE no action ON UPDATE no action;
	END IF;
END $$;--> statement-breakpoint
COMMIT;
--> statement-breakpoint
-- Each ADD COLUMN takes an ACCESS EXCLUSIVE lock on a busy table. Give each column its own
-- transaction, take the lock with a short wait, and retry inside the block: a failed attempt
-- releases the request, so traffic is never blocked for longer than the timeout.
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
		WHERE attrelid = to_regclass('web_uts_authority.uts_web_authority_versions')
			AND attname = 'enrolled_epoch'
			AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "web_uts_authority"."uts_web_authority_versions" ADD COLUMN "enrolled_epoch" uuid;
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
		WHERE attrelid = to_regclass('web_uts_authority.uts_web_authority_versions')
			AND attname = 'settled_sso'
			AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "web_uts_authority"."uts_web_authority_versions" ADD COLUMN "settled_sso" jsonb;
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
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
-- A cancelled build leaves an INVALID index under its name; drop it so a retry rebuilds it.
DROP INDEX CONCURRENTLY IF EXISTS "web_uts_import"."uts_import_outbox_range_due_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "uts_import_outbox_range_due_idx" ON "web_uts_import"."uts_account_import_outbox" USING btree ("user_id","available_at") WHERE "web_uts_import"."uts_account_import_outbox"."status" = 'pending';
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "web_uts_import"."IDX_uts_auth_import_handoffs_active_hold";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_uts_auth_import_handoffs_active_hold" ON "web_uts_import"."uts_auth_import_handoffs" USING btree ("user_id","hold_until") WHERE "web_uts_import"."uts_auth_import_handoffs"."cancelled" = false AND "web_uts_import"."uts_auth_import_handoffs"."receipt_at" IS NOT NULL;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "web_uts_import"."IDX_uts_auth_import_handoffs_snapshot_receipt";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_uts_auth_import_handoffs_snapshot_receipt" ON "web_uts_import"."uts_auth_import_handoffs" USING btree ("user_id","receipt_provider","receipt_method","receipt_at" DESC NULLS LAST) WHERE "web_uts_import"."uts_auth_import_handoffs"."cancelled" = false AND "web_uts_import"."uts_auth_import_handoffs"."receipt_at" IS NOT NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
