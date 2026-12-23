CREATE TABLE "factory"."configuration_revision_skills" (
	"revision_id" uuid NOT NULL,
	"name" text NOT NULL,
	"content_id" uuid NOT NULL,
	CONSTRAINT "configuration_revision_skills_revision_id_name_pk" PRIMARY KEY("revision_id","name"),
	CONSTRAINT "factory_configuration_skill_name" CHECK (length("factory"."configuration_revision_skills"."name") between 1 and 100)
);
--> statement-breakpoint
CREATE TABLE "factory"."configuration_revisions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"configuration_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"prompt_content_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factory_configuration_revisions_version_unique" UNIQUE("configuration_id","version"),
	CONSTRAINT "factory_configuration_revisions_identity_unique" UNIQUE("configuration_id","id"),
	CONSTRAINT "factory_configuration_revision_version" CHECK ("factory"."configuration_revisions"."version" > 0)
);
--> statement-breakpoint
CREATE TABLE "factory"."configurations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"current_revision_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factory_configuration_owner" CHECK (length("factory"."configurations"."owner_id") > 0),
	CONSTRAINT "factory_configuration_version" CHECK ("factory"."configurations"."version" > 0)
);
--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD COLUMN "configuration_id" uuid;--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD COLUMN "revision_id" uuid;--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD COLUMN "version" integer;--> statement-breakpoint
ALTER TABLE "factory"."configuration_revision_skills" ADD CONSTRAINT "configuration_revision_skills_revision_id_configuration_revisions_id_fk" FOREIGN KEY ("revision_id") REFERENCES "factory"."configuration_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."configuration_revision_skills" ADD CONSTRAINT "configuration_revision_skills_content_id_content_versions_id_fk" FOREIGN KEY ("content_id") REFERENCES "factory"."content_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."configuration_revisions" ADD CONSTRAINT "configuration_revisions_configuration_id_configurations_id_fk" FOREIGN KEY ("configuration_id") REFERENCES "factory"."configurations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."configuration_revisions" ADD CONSTRAINT "configuration_revisions_prompt_content_id_content_versions_id_fk" FOREIGN KEY ("prompt_content_id") REFERENCES "factory"."content_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "factory_configuration_skills_content_idx" ON "factory"."configuration_revision_skills" USING btree ("content_id");--> statement-breakpoint
CREATE INDEX "factory_configuration_revisions_prompt_content_idx" ON "factory"."configuration_revisions" USING btree ("prompt_content_id");--> statement-breakpoint
CREATE INDEX "factory_configurations_owner_idx" ON "factory"."configurations" USING btree ("owner_id","created_at","id");--> statement-breakpoint
CREATE INDEX "factory_journal_configuration_cursor_idx" ON "factory"."journal" USING btree ("owner_id","configuration_id","timestamp","id") WHERE "factory"."journal"."configuration_id" is not null;--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD CONSTRAINT "factory_journal_version" CHECK ("factory"."journal"."version" is null or "factory"."journal"."version" > 0);