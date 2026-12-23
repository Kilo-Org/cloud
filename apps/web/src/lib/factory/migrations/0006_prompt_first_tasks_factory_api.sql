CREATE TABLE "factory"."task_revision_milestones" (
	"revision_id" uuid NOT NULL,
	"milestone_id" text NOT NULL,
	"position" integer NOT NULL,
	"plan_content_id" uuid,
	"exit_criteria_content_id" uuid,
	"outline" boolean DEFAULT false NOT NULL,
	CONSTRAINT "task_revision_milestones_revision_id_milestone_id_pk" PRIMARY KEY("revision_id","milestone_id"),
	CONSTRAINT "factory_task_milestones_position_unique" UNIQUE("revision_id","position"),
	CONSTRAINT "factory_task_milestone_id" CHECK (length("factory"."task_revision_milestones"."milestone_id") between 1 and 100),
	CONSTRAINT "factory_task_milestone_position" CHECK ("factory"."task_revision_milestones"."position" >= 0)
);
--> statement-breakpoint
CREATE TABLE "factory"."task_revision_unit_checklist" (
	"revision_id" uuid NOT NULL,
	"unit_id" text NOT NULL,
	"checklist_item_id" text NOT NULL,
	"position" integer NOT NULL,
	"label_content_id" uuid NOT NULL,
	"done" boolean DEFAULT false NOT NULL,
	"completed_by" text,
	"completed_at" timestamp with time zone,
	CONSTRAINT "task_revision_unit_checklist_revision_id_unit_id_checklist_item_id_pk" PRIMARY KEY("revision_id","unit_id","checklist_item_id"),
	CONSTRAINT "factory_task_unit_checklist_position_unique" UNIQUE("revision_id","unit_id","position"),
	CONSTRAINT "factory_task_unit_checklist_item_id" CHECK (length("factory"."task_revision_unit_checklist"."checklist_item_id") between 1 and 100),
	CONSTRAINT "factory_task_unit_checklist_position" CHECK ("factory"."task_revision_unit_checklist"."position" >= 0),
	CONSTRAINT "factory_task_unit_checklist_completion" CHECK (("factory"."task_revision_unit_checklist"."done" and "factory"."task_revision_unit_checklist"."completed_by" is not null and "factory"."task_revision_unit_checklist"."completed_at" is not null) or (not "factory"."task_revision_unit_checklist"."done" and "factory"."task_revision_unit_checklist"."completed_by" is null and "factory"."task_revision_unit_checklist"."completed_at" is null))
);
--> statement-breakpoint
CREATE TABLE "factory"."task_revision_unit_conditions" (
	"revision_id" uuid NOT NULL,
	"unit_id" text NOT NULL,
	"position" integer NOT NULL,
	"condition" text DEFAULT 'builtin:work_item_state' NOT NULL,
	"prerequisite_unit_id" text NOT NULL,
	"prerequisite_state" text NOT NULL,
	CONSTRAINT "task_revision_unit_conditions_revision_id_unit_id_position_pk" PRIMARY KEY("revision_id","unit_id","position"),
	CONSTRAINT "factory_task_unit_conditions_unique" UNIQUE("revision_id","unit_id","condition","prerequisite_unit_id","prerequisite_state"),
	CONSTRAINT "factory_task_unit_condition_key" CHECK ("factory"."task_revision_unit_conditions"."condition" = 'builtin:work_item_state'),
	CONSTRAINT "factory_task_unit_condition_position" CHECK ("factory"."task_revision_unit_conditions"."position" >= 0),
	CONSTRAINT "factory_task_unit_condition_state" CHECK (length("factory"."task_revision_unit_conditions"."prerequisite_state") between 1 and 100)
);
--> statement-breakpoint
CREATE TABLE "factory"."task_revision_units" (
	"revision_id" uuid NOT NULL,
	"unit_id" text NOT NULL,
	"milestone_id" text,
	"position" integer NOT NULL,
	"description_content_id" uuid NOT NULL,
	"machine_version" integer DEFAULT 1 NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	CONSTRAINT "task_revision_units_revision_id_unit_id_pk" PRIMARY KEY("revision_id","unit_id"),
	CONSTRAINT "factory_task_units_position_unique" UNIQUE("revision_id","position"),
	CONSTRAINT "factory_task_unit_id" CHECK (length("factory"."task_revision_units"."unit_id") between 1 and 100),
	CONSTRAINT "factory_task_unit_position" CHECK ("factory"."task_revision_units"."position" >= 0),
	CONSTRAINT "factory_task_unit_machine_version" CHECK ("factory"."task_revision_units"."machine_version" > 0),
	CONSTRAINT "factory_task_unit_state" CHECK (length("factory"."task_revision_units"."state") between 1 and 100)
);
--> statement-breakpoint
CREATE TABLE "factory"."task_revisions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"task_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"prompt_content_id" uuid NOT NULL,
	"configuration_id" uuid NOT NULL,
	"configuration_revision_id" uuid NOT NULL,
	"machine_version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factory_task_revisions_version_unique" UNIQUE("task_id","version"),
	CONSTRAINT "factory_task_revisions_identity_unique" UNIQUE("task_id","id"),
	CONSTRAINT "factory_task_revision_version" CHECK ("factory"."task_revisions"."version" > 0),
	CONSTRAINT "factory_task_revision_machine_version" CHECK ("factory"."task_revisions"."machine_version" > 0)
);
--> statement-breakpoint
CREATE TABLE "factory"."tasks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"current_revision_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factory_task_owner" CHECK (length("factory"."tasks"."owner_id") > 0),
	CONSTRAINT "factory_task_version" CHECK ("factory"."tasks"."version" > 0)
);
--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD COLUMN "task_id" uuid;--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD COLUMN "task_revision_id" uuid;--> statement-breakpoint
ALTER TABLE "factory"."task_revision_milestones" ADD CONSTRAINT "task_revision_milestones_revision_id_task_revisions_id_fk" FOREIGN KEY ("revision_id") REFERENCES "factory"."task_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."task_revision_milestones" ADD CONSTRAINT "task_revision_milestones_plan_content_id_content_versions_id_fk" FOREIGN KEY ("plan_content_id") REFERENCES "factory"."content_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."task_revision_milestones" ADD CONSTRAINT "task_revision_milestones_exit_criteria_content_id_content_versions_id_fk" FOREIGN KEY ("exit_criteria_content_id") REFERENCES "factory"."content_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."task_revision_unit_checklist" ADD CONSTRAINT "task_revision_unit_checklist_label_content_id_content_versions_id_fk" FOREIGN KEY ("label_content_id") REFERENCES "factory"."content_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."task_revision_unit_checklist" ADD CONSTRAINT "factory_task_unit_checklist_unit_fk" FOREIGN KEY ("revision_id","unit_id") REFERENCES "factory"."task_revision_units"("revision_id","unit_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."task_revision_unit_conditions" ADD CONSTRAINT "factory_task_unit_conditions_unit_fk" FOREIGN KEY ("revision_id","unit_id") REFERENCES "factory"."task_revision_units"("revision_id","unit_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."task_revision_unit_conditions" ADD CONSTRAINT "factory_task_unit_conditions_prerequisite_fk" FOREIGN KEY ("revision_id","prerequisite_unit_id") REFERENCES "factory"."task_revision_units"("revision_id","unit_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."task_revision_units" ADD CONSTRAINT "task_revision_units_revision_id_task_revisions_id_fk" FOREIGN KEY ("revision_id") REFERENCES "factory"."task_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."task_revision_units" ADD CONSTRAINT "task_revision_units_description_content_id_content_versions_id_fk" FOREIGN KEY ("description_content_id") REFERENCES "factory"."content_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."task_revision_units" ADD CONSTRAINT "factory_task_units_milestone_fk" FOREIGN KEY ("revision_id","milestone_id") REFERENCES "factory"."task_revision_milestones"("revision_id","milestone_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."task_revisions" ADD CONSTRAINT "task_revisions_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "factory"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."task_revisions" ADD CONSTRAINT "task_revisions_prompt_content_id_content_versions_id_fk" FOREIGN KEY ("prompt_content_id") REFERENCES "factory"."content_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."task_revisions" ADD CONSTRAINT "factory_task_revisions_configuration_revision_fk" FOREIGN KEY ("configuration_id","configuration_revision_id") REFERENCES "factory"."configuration_revisions"("configuration_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "factory_task_milestones_plan_content_idx" ON "factory"."task_revision_milestones" USING btree ("plan_content_id");--> statement-breakpoint
CREATE INDEX "factory_task_milestones_exit_content_idx" ON "factory"."task_revision_milestones" USING btree ("exit_criteria_content_id");--> statement-breakpoint
CREATE INDEX "factory_task_unit_checklist_label_content_idx" ON "factory"."task_revision_unit_checklist" USING btree ("label_content_id");--> statement-breakpoint
CREATE INDEX "factory_task_units_description_content_idx" ON "factory"."task_revision_units" USING btree ("description_content_id");--> statement-breakpoint
CREATE INDEX "factory_task_revisions_prompt_content_idx" ON "factory"."task_revisions" USING btree ("prompt_content_id");--> statement-breakpoint
CREATE INDEX "factory_tasks_owner_idx" ON "factory"."tasks" USING btree ("owner_id","created_at","id");--> statement-breakpoint
CREATE INDEX "factory_journal_task_cursor_idx" ON "factory"."journal" USING btree ("owner_id","task_id","timestamp","id") WHERE "factory"."journal"."task_id" is not null;--> statement-breakpoint
ALTER TABLE "factory"."tasks" ADD CONSTRAINT "factory_tasks_current_revision_fk" FOREIGN KEY ("id","current_revision_id") REFERENCES "factory"."task_revisions"("task_id","id") DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
