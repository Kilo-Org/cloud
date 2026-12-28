CREATE TABLE "factory"."manual_assertions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"task_id" uuid NOT NULL,
	"target_kind" text NOT NULL,
	"unit_id" text,
	"condition_id" text NOT NULL,
	"asserted" boolean NOT NULL,
	"version" integer NOT NULL,
	"namespace" text DEFAULT 'planning' NOT NULL,
	"contract_publication_id" uuid,
	"contract_document_id" uuid,
	"contract_document_revision_id" uuid,
	"environment" text,
	"build" text,
	"actor" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factory_manual_assertion_owner" CHECK (length("factory"."manual_assertions"."owner_id") > 0),
	CONSTRAINT "factory_manual_assertion_actor" CHECK (length("factory"."manual_assertions"."actor") > 0),
	CONSTRAINT "factory_manual_assertion_condition" CHECK (length("factory"."manual_assertions"."condition_id") between 1 and 100),
	CONSTRAINT "factory_manual_assertion_version" CHECK ("factory"."manual_assertions"."version" > 0),
	CONSTRAINT "factory_manual_assertion_namespace" CHECK (length("factory"."manual_assertions"."namespace") between 1 and 100),
	CONSTRAINT "factory_manual_assertion_target" CHECK (("factory"."manual_assertions"."target_kind" = 'task' and "factory"."manual_assertions"."unit_id" is null) or ("factory"."manual_assertions"."target_kind" = 'unit' and "factory"."manual_assertions"."unit_id" is not null and length("factory"."manual_assertions"."unit_id") between 1 and 100)),
	CONSTRAINT "factory_manual_assertion_simulation" CHECK (("factory"."manual_assertions"."contract_publication_id" is null and "factory"."manual_assertions"."contract_document_id" is null and "factory"."manual_assertions"."contract_document_revision_id" is null and "factory"."manual_assertions"."environment" is null and "factory"."manual_assertions"."build" is null) or ("factory"."manual_assertions"."contract_publication_id" is not null and "factory"."manual_assertions"."contract_document_id" is not null and "factory"."manual_assertions"."contract_document_revision_id" is not null and "factory"."manual_assertions"."environment" is not null and length("factory"."manual_assertions"."environment") between 1 and 200 and "factory"."manual_assertions"."build" is not null and length("factory"."manual_assertions"."build") between 1 and 200)),
	CONSTRAINT "factory_manual_assertion_withdrawn_check" CHECK ("factory"."manual_assertions"."asserted" or ("factory"."manual_assertions"."contract_publication_id" is null and "factory"."manual_assertions"."contract_document_id" is null and "factory"."manual_assertions"."contract_document_revision_id" is null and "factory"."manual_assertions"."environment" is null and "factory"."manual_assertions"."build" is null))
);
--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD COLUMN "unit_id" text;--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD COLUMN "condition_id" text;--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD COLUMN "transition_id" text;--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD COLUMN "from_state" text;--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD COLUMN "to_state" text;--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD COLUMN "evidence" jsonb;--> statement-breakpoint
ALTER TABLE "factory"."task_revision_units" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "factory"."task_revisions" ADD COLUMN "task_state" text DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE "factory"."manual_assertions" ADD CONSTRAINT "factory_manual_assertions_task_fk" FOREIGN KEY ("task_id") REFERENCES "factory"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."manual_assertions" ADD CONSTRAINT "factory_manual_assertions_publication_fk" FOREIGN KEY ("task_id","contract_publication_id") REFERENCES "factory"."artifact_publications"("task_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."manual_assertions" ADD CONSTRAINT "factory_manual_assertions_revision_fk" FOREIGN KEY ("contract_publication_id","contract_document_id","contract_document_revision_id") REFERENCES "factory"."artifact_publications"("id","document_id","document_revision_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "factory_manual_assertions_task_condition_version_unique" ON "factory"."manual_assertions" USING btree ("task_id","condition_id","version") WHERE "factory"."manual_assertions"."target_kind" = 'task' and "factory"."manual_assertions"."unit_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "factory_manual_assertions_unit_condition_version_unique" ON "factory"."manual_assertions" USING btree ("task_id","unit_id","condition_id","version") WHERE "factory"."manual_assertions"."target_kind" = 'unit' and "factory"."manual_assertions"."unit_id" is not null;--> statement-breakpoint
CREATE INDEX "factory_manual_assertions_latest_idx" ON "factory"."manual_assertions" USING btree ("owner_id","task_id","target_kind","unit_id","condition_id","version" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD CONSTRAINT "factory_journal_unit" CHECK ("factory"."journal"."unit_id" is null or length("factory"."journal"."unit_id") between 1 and 100);--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD CONSTRAINT "factory_journal_condition" CHECK ("factory"."journal"."condition_id" is null or length("factory"."journal"."condition_id") between 1 and 100);--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD CONSTRAINT "factory_journal_transition" CHECK ("factory"."journal"."transition_id" is null or length("factory"."journal"."transition_id") between 1 and 100);--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD CONSTRAINT "factory_journal_from_state" CHECK ("factory"."journal"."from_state" is null or length("factory"."journal"."from_state") between 1 and 100);--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD CONSTRAINT "factory_journal_to_state" CHECK ("factory"."journal"."to_state" is null or length("factory"."journal"."to_state") between 1 and 100);--> statement-breakpoint
ALTER TABLE "factory"."task_revision_units" ADD CONSTRAINT "factory_task_unit_version" CHECK ("factory"."task_revision_units"."version" > 0);--> statement-breakpoint
ALTER TABLE "factory"."task_revisions" ADD CONSTRAINT "factory_task_revision_task_state" CHECK (length("factory"."task_revisions"."task_state") between 1 and 100);
--> statement-breakpoint
-- Older releases omit task_state and write the 'open' default; readers resolve states not declared by the pinned task machine to the machine initial.
UPDATE "factory"."task_revisions" tr
SET "task_state" = initial.state
FROM (
  SELECT
    cr.configuration_id,
    cr.id,
    cr.workflow->'taskMachine'->>'initial' AS state
  FROM "factory"."configuration_revisions" cr
) initial
WHERE tr.configuration_id = initial.configuration_id
  AND tr.configuration_revision_id = initial.id
  AND initial.state IS NOT NULL
  AND length(initial.state) BETWEEN 1 AND 100;
