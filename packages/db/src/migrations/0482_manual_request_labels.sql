CREATE TABLE "manual_request_label_attempts" (
	"usage_id" uuid PRIMARY KEY NOT NULL,
	"user_numeric_id" integer NOT NULL,
	"request_claim" text NOT NULL
) PARTITION BY HASH ("usage_id");
--> statement-breakpoint
-- Hand-written: Drizzle cannot express partitions. 16 fixed hash partitions per table, which need
-- no maintenance cron. `schema.test.ts` asserts the layout. IF NOT EXISTS on the partition CREATE
-- makes rerunning this block a no-op.
DO $$
BEGIN
  FOR remainder IN 0..15 LOOP
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF "manual_request_label_attempts" FOR VALUES WITH (MODULUS 16, REMAINDER %s)',
      'manual_request_label_attempts_p' || lpad(remainder::text, 2, '0'),
      remainder
    );
  END LOOP;
END $$;
--> statement-breakpoint
CREATE TABLE "manual_request_labels" (
	"request_claim" text PRIMARY KEY NOT NULL,
	"user_numeric_id" integer NOT NULL,
	"session_numeric_id" bigint,
	"step_kind" smallint NOT NULL,
	"turn_message_id" text,
	"first_usage_id" uuid NOT NULL,
	"task_type" smallint,
	"subtask_type" smallint,
	"context_complexity" smallint,
	"reasoning_complexity" smallint,
	"risk_level" smallint,
	"execution_mode" smallint,
	"requires_tools" boolean,
	"confidence" real,
	"requested_model_id" integer NOT NULL,
	"classifier_model_id" integer,
	"status" smallint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"labelled_at" timestamp with time zone,
	CONSTRAINT "manual_request_labels_step_kind_check" CHECK ("manual_request_labels"."step_kind" IN (1, 2)),
	CONSTRAINT "manual_request_labels_first_step_turn_check" CHECK ("manual_request_labels"."step_kind" <> 1 OR "manual_request_labels"."turn_message_id" IS NOT NULL),
	CONSTRAINT "manual_request_labels_status_check" CHECK ("manual_request_labels"."status" IN (1, 2, 3)
        AND (("manual_request_labels"."status" = 2 AND "manual_request_labels"."labelled_at" IS NOT NULL AND "manual_request_labels"."task_type" IS NOT NULL)
          OR ("manual_request_labels"."status" <> 2 AND "manual_request_labels"."labelled_at" IS NULL AND "manual_request_labels"."task_type" IS NULL)))
) PARTITION BY HASH ("request_claim");
--> statement-breakpoint
-- Hand-written, like the block above.
DO $$
BEGIN
  FOR remainder IN 0..15 LOOP
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF "manual_request_labels" FOR VALUES WITH (MODULUS 16, REMAINDER %s)',
      'manual_request_labels_p' || lpad(remainder::text, 2, '0'),
      remainder
    );
  END LOOP;
END $$;
--> statement-breakpoint
CREATE INDEX "IDX_manual_request_label_attempts_user_numeric_id" ON "manual_request_label_attempts" USING btree ("user_numeric_id");--> statement-breakpoint
CREATE INDEX "IDX_manual_request_labels_user_numeric_id" ON "manual_request_labels" USING btree ("user_numeric_id");