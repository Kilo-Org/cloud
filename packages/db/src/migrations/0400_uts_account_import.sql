-- The private schema and its tables commit together before the concurrent index build.
DO $$
BEGIN
	IF to_regnamespace('web_uts_import') IS NULL THEN
CREATE SCHEMA "web_uts_import";
CREATE TABLE "web_uts_import"."uts_account_import_checkpoint" (
	"mode" text NOT NULL,
	"scan" text NOT NULL,
	"cursor" integer,
	"finished" boolean DEFAULT false NOT NULL,
	"candidate_count" bigint DEFAULT 0 NOT NULL,
	"eligible_count" bigint DEFAULT 0 NOT NULL,
	"queued_count" bigint DEFAULT 0 NOT NULL,
	"refusal_counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "uts_account_import_checkpoint_mode_scan_pk" PRIMARY KEY("mode","scan"),
	CONSTRAINT "uts_import_checkpoint_mode_check" CHECK ("web_uts_import"."uts_account_import_checkpoint"."mode" IN ('dry-run', 'canary', 'all'))
);
CREATE TABLE "web_uts_import"."uts_account_import_drain_state" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"lease_id" uuid,
	"lease_expires_at" timestamp with time zone DEFAULT now() NOT NULL,
	"next_dispatch_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uts_import_drain_state_singleton_check" CHECK ("web_uts_import"."uts_account_import_drain_state"."singleton")
);
CREATE TABLE "web_uts_import"."uts_account_import_outbox" (
	"subject_key" text PRIMARY KEY NOT NULL,
	"user_id" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"enqueued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claim_id" uuid,
	"signaled_during_claim" boolean DEFAULT false NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_outcome" text,
	CONSTRAINT "uts_account_import_outbox_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "uts_import_outbox_status_check" CHECK ("web_uts_import"."uts_account_import_outbox"."status" IN ('pending', 'completed', 'deleted', 'refused', 'conflict')),
	CONSTRAINT "uts_import_outbox_deleted_id_check" CHECK (("web_uts_import"."uts_account_import_outbox"."status" = 'deleted') = ("web_uts_import"."uts_account_import_outbox"."user_id" IS NULL)),
	CONSTRAINT "uts_import_outbox_claim_check" CHECK (("web_uts_import"."uts_account_import_outbox"."status" = 'pending' OR "web_uts_import"."uts_account_import_outbox"."claim_id" IS NULL)
          AND (NOT "web_uts_import"."uts_account_import_outbox"."signaled_during_claim" OR "web_uts_import"."uts_account_import_outbox"."claim_id" IS NOT NULL))
);
CREATE INDEX "uts_import_outbox_due_idx" ON "web_uts_import"."uts_account_import_outbox" USING btree ("available_at","subject_key") WHERE "web_uts_import"."uts_account_import_outbox"."status" = 'pending';
CREATE INDEX "uts_import_outbox_oldest_idx" ON "web_uts_import"."uts_account_import_outbox" USING btree ("enqueued_at") WHERE "web_uts_import"."uts_account_import_outbox"."status" = 'pending';
	END IF;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS public."IDX_organizations_live_normalized_sso_domain";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_organizations_live_normalized_sso_domain" ON "organizations" USING btree (lower("sso_domain")) WHERE "organizations"."deleted_at" IS NULL AND "organizations"."sso_domain" IS NOT NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;