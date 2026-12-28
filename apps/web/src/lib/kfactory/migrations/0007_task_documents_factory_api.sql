CREATE TABLE "factory"."document_revisions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"document_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"content_id" uuid NOT NULL,
	"role" text,
	"media_type" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factory_document_revisions_document_version_unique" UNIQUE("document_id","version"),
	CONSTRAINT "factory_document_revisions_document_identity_unique" UNIQUE("document_id","id"),
	CONSTRAINT "factory_document_revision_version" CHECK ("factory"."document_revisions"."version" > 0),
	CONSTRAINT "factory_document_revision_role" CHECK ("factory"."document_revisions"."role" is null or length("factory"."document_revisions"."role") between 1 and 64),
	CONSTRAINT "factory_document_revision_media_type" CHECK (length("factory"."document_revisions"."media_type") between 1 and 100),
	CONSTRAINT "factory_document_revision_creator" CHECK (length("factory"."document_revisions"."created_by") > 0)
);
--> statement-breakpoint
CREATE TABLE "factory"."documents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"task_id" uuid NOT NULL,
	"unit_id" text,
	"name" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"current_revision_id" uuid NOT NULL,
	"retired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factory_documents_identity_unique" UNIQUE("task_id","id"),
	CONSTRAINT "factory_document_owner" CHECK (length("factory"."documents"."owner_id") > 0),
	CONSTRAINT "factory_document_version" CHECK ("factory"."documents"."version" > 0),
	CONSTRAINT "factory_document_name" CHECK (length("factory"."documents"."name") between 1 and 200),
	CONSTRAINT "factory_document_unit" CHECK ("factory"."documents"."unit_id" is null or length("factory"."documents"."unit_id") between 1 and 100)
);
--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD COLUMN "document_id" uuid;--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD COLUMN "document_revision_id" uuid;--> statement-breakpoint
ALTER TABLE "factory"."document_revisions" ADD CONSTRAINT "document_revisions_content_id_content_versions_id_fk" FOREIGN KEY ("content_id") REFERENCES "factory"."content_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."document_revisions" ADD CONSTRAINT "factory_document_revisions_document_fk" FOREIGN KEY ("task_id","document_id") REFERENCES "factory"."documents"("task_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."documents" ADD CONSTRAINT "documents_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "factory"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "factory_document_revisions_content_idx" ON "factory"."document_revisions" USING btree ("content_id");--> statement-breakpoint
CREATE UNIQUE INDEX "factory_documents_task_name_unique" ON "factory"."documents" USING btree ("task_id","name") WHERE "factory"."documents"."unit_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "factory_documents_unit_name_unique" ON "factory"."documents" USING btree ("task_id","unit_id","name") WHERE "factory"."documents"."unit_id" is not null;--> statement-breakpoint
CREATE INDEX "factory_documents_owner_task_list_idx" ON "factory"."documents" USING btree ("owner_id","task_id","name","id");--> statement-breakpoint
ALTER TABLE "factory"."documents" ADD CONSTRAINT "factory_documents_current_revision_fk" FOREIGN KEY ("id","current_revision_id") REFERENCES "factory"."document_revisions"("document_id","id") DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint