CREATE TABLE "uts_account_import_checkpoint" (
	"mode" text NOT NULL,
	"scan" text NOT NULL,
	"cursor" text,
	"finished" boolean DEFAULT false NOT NULL,
	"candidate_count" bigint DEFAULT 0 NOT NULL,
	"eligible_count" bigint DEFAULT 0 NOT NULL,
	"queued_count" bigint DEFAULT 0 NOT NULL,
	"refusal_counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "uts_account_import_checkpoint_mode_scan_pk" PRIMARY KEY("mode","scan"),
	CONSTRAINT "uts_import_checkpoint_mode_check" CHECK ("uts_account_import_checkpoint"."mode" IN ('dry-run', 'canary', 'all'))
);
--> statement-breakpoint
CREATE TABLE "uts_account_import_drain_state" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"lease_id" uuid,
	"lease_expires_at" timestamp with time zone DEFAULT now() NOT NULL,
	"next_dispatch_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uts_import_drain_state_singleton_check" CHECK ("uts_account_import_drain_state"."singleton")
);
--> statement-breakpoint
CREATE TABLE "uts_account_import_outbox" (
	"user_id" text PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"enqueued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claim_id" uuid,
	"signaled_during_claim" boolean DEFAULT false NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_outcome" text,
	CONSTRAINT "uts_import_outbox_status_check" CHECK ("uts_account_import_outbox"."status" IN ('pending', 'completed', 'deleted', 'refused', 'conflict')),
	CONSTRAINT "uts_import_outbox_claim_check" CHECK (("uts_account_import_outbox"."status" = 'pending' OR "uts_account_import_outbox"."claim_id" IS NULL)
          AND (NOT "uts_account_import_outbox"."signaled_during_claim" OR "uts_account_import_outbox"."claim_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX "uts_import_outbox_due_idx" ON "uts_account_import_outbox" USING btree ("available_at","user_id") WHERE "uts_account_import_outbox"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "uts_import_outbox_oldest_idx" ON "uts_account_import_outbox" USING btree ("enqueued_at") WHERE "uts_account_import_outbox"."status" = 'pending';