CREATE TABLE "manual_request_label_attempts" (
	"usage_id" uuid PRIMARY KEY NOT NULL,
	"kilo_user_id" text NOT NULL,
	"request_claim" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "manual_request_labels" (
	"kilo_user_id" text NOT NULL,
	"request_claim" text NOT NULL,
	"session_id" text NOT NULL,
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
	CONSTRAINT "manual_request_labels_kilo_user_id_request_claim_pk" PRIMARY KEY("kilo_user_id","request_claim"),
	CONSTRAINT "manual_request_labels_step_kind_check" CHECK ("manual_request_labels"."step_kind" IN (1, 2)),
	CONSTRAINT "manual_request_labels_first_step_turn_check" CHECK ("manual_request_labels"."step_kind" <> 1 OR "manual_request_labels"."turn_message_id" IS NOT NULL),
	CONSTRAINT "manual_request_labels_status_check" CHECK ("manual_request_labels"."status" IN (1, 2, 3)
        AND (("manual_request_labels"."status" = 2 AND "manual_request_labels"."labelled_at" IS NOT NULL AND "manual_request_labels"."task_type" IS NOT NULL)
          OR ("manual_request_labels"."status" <> 2 AND "manual_request_labels"."labelled_at" IS NULL AND "manual_request_labels"."task_type" IS NULL)))
);
--> statement-breakpoint
CREATE INDEX "IDX_manual_request_label_attempts_user_claim" ON "manual_request_label_attempts" USING btree ("kilo_user_id","request_claim");