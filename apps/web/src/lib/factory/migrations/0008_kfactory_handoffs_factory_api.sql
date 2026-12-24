CREATE TABLE "factory"."artifact_acceptances" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"task_id" uuid NOT NULL,
	"publication_id" uuid NOT NULL,
	"action" text NOT NULL,
	"actor" text NOT NULL,
	"version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factory_artifact_acceptances_publication_version_unique" UNIQUE("publication_id","version"),
	CONSTRAINT "factory_artifact_acceptance_action" CHECK ("factory"."artifact_acceptances"."action" in ('accept', 'withdraw')),
	CONSTRAINT "factory_artifact_acceptance_owner" CHECK (length("factory"."artifact_acceptances"."owner_id") > 0),
	CONSTRAINT "factory_artifact_acceptance_actor" CHECK (length("factory"."artifact_acceptances"."actor") > 0),
	CONSTRAINT "factory_artifact_acceptance_version" CHECK ("factory"."artifact_acceptances"."version" > 0)
);
--> statement-breakpoint
CREATE TABLE "factory"."artifact_acknowledgments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"task_id" uuid NOT NULL,
	"consumption_id" uuid NOT NULL,
	"consumer_unit_id" text NOT NULL,
	"publication_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"document_revision_id" uuid NOT NULL,
	"actor" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factory_artifact_acknowledgments_consumption_publication_unique" UNIQUE("consumption_id","publication_id"),
	CONSTRAINT "factory_artifact_acknowledgment_owner" CHECK (length("factory"."artifact_acknowledgments"."owner_id") > 0),
	CONSTRAINT "factory_artifact_acknowledgment_consumer" CHECK (length("factory"."artifact_acknowledgments"."consumer_unit_id") between 1 and 100),
	CONSTRAINT "factory_artifact_acknowledgment_actor" CHECK (length("factory"."artifact_acknowledgments"."actor") > 0)
);
--> statement-breakpoint
CREATE TABLE "factory"."artifact_consumptions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"task_id" uuid NOT NULL,
	"consumer_unit_id" text NOT NULL,
	"publication_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"document_revision_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"attempt_id" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factory_artifact_consumptions_task_identity_unique" UNIQUE("task_id","id"),
	CONSTRAINT "factory_artifact_consumptions_consumer_version_unique" UNIQUE("task_id","consumer_unit_id","document_id","version"),
	CONSTRAINT "factory_artifact_consumption_owner" CHECK (length("factory"."artifact_consumptions"."owner_id") > 0),
	CONSTRAINT "factory_artifact_consumption_consumer" CHECK (length("factory"."artifact_consumptions"."consumer_unit_id") between 1 and 100),
	CONSTRAINT "factory_artifact_consumption_version" CHECK ("factory"."artifact_consumptions"."version" > 0),
	CONSTRAINT "factory_artifact_consumption_attempt" CHECK ("factory"."artifact_consumptions"."attempt_id" is null or length("factory"."artifact_consumptions"."attempt_id") between 1 and 200),
	CONSTRAINT "factory_artifact_consumption_creator" CHECK (length("factory"."artifact_consumptions"."created_by") > 0)
);
--> statement-breakpoint
CREATE TABLE "factory"."artifact_publications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"task_id" uuid NOT NULL,
	"producer_unit_id" text NOT NULL,
	"document_id" uuid NOT NULL,
	"document_revision_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"supersedes_publication_id" uuid,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factory_artifact_publications_task_identity_unique" UNIQUE("task_id","id"),
	CONSTRAINT "factory_artifact_publications_revision_identity_unique" UNIQUE("id","document_id","document_revision_id"),
	CONSTRAINT "factory_artifact_publications_producer_identity_unique" UNIQUE("id","producer_unit_id","task_id"),
	CONSTRAINT "factory_artifact_publications_document_version_unique" UNIQUE("task_id","document_id","version"),
	CONSTRAINT "factory_artifact_publication_owner" CHECK (length("factory"."artifact_publications"."owner_id") > 0),
	CONSTRAINT "factory_artifact_publication_producer" CHECK (length("factory"."artifact_publications"."producer_unit_id") between 1 and 100),
	CONSTRAINT "factory_artifact_publication_version" CHECK ("factory"."artifact_publications"."version" > 0),
	CONSTRAINT "factory_artifact_publication_creator" CHECK (length("factory"."artifact_publications"."created_by") > 0)
);
--> statement-breakpoint
CREATE TABLE "factory"."context_links" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"task_id" uuid NOT NULL,
	"source_unit_id" text NOT NULL,
	"target_kind" text NOT NULL,
	"target_unit_id" text,
	"target_publication_id" uuid,
	"target_document_id" uuid,
	"target_document_revision_id" uuid,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factory_context_link_owner" CHECK (length("factory"."context_links"."owner_id") > 0),
	CONSTRAINT "factory_context_link_source" CHECK (length("factory"."context_links"."source_unit_id") between 1 and 100),
	CONSTRAINT "factory_context_link_creator" CHECK (length("factory"."context_links"."created_by") > 0),
	CONSTRAINT "factory_context_link_target" CHECK (("factory"."context_links"."target_kind" = 'unit' and "factory"."context_links"."target_unit_id" is not null and "factory"."context_links"."target_publication_id" is null and "factory"."context_links"."target_document_id" is null and "factory"."context_links"."target_document_revision_id" is null) or ("factory"."context_links"."target_kind" = 'artifact' and "factory"."context_links"."target_unit_id" is null and "factory"."context_links"."target_publication_id" is not null and "factory"."context_links"."target_document_id" is not null and "factory"."context_links"."target_document_revision_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "factory"."handoff_revision_outputs" (
	"revision_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"producer_unit_id" text NOT NULL,
	"position" integer NOT NULL,
	"publication_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"document_revision_id" uuid NOT NULL,
	CONSTRAINT "handoff_revision_outputs_revision_id_publication_id_pk" PRIMARY KEY("revision_id","publication_id"),
	CONSTRAINT "factory_handoff_revision_outputs_position_unique" UNIQUE("revision_id","position"),
	CONSTRAINT "factory_handoff_revision_output_position" CHECK ("factory"."handoff_revision_outputs"."position" >= 0),
	CONSTRAINT "factory_handoff_revision_output_producer" CHECK (length("factory"."handoff_revision_outputs"."producer_unit_id") between 1 and 100)
);
--> statement-breakpoint
CREATE TABLE "factory"."handoff_revisions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"handoff_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"producer_unit_id" text NOT NULL,
	"version" integer NOT NULL,
	"kind" text NOT NULL,
	"attempt_id" text,
	"summary_content_id" uuid NOT NULL,
	"notes_content_id" uuid NOT NULL,
	"implementation_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factory_handoff_revisions_handoff_version_unique" UNIQUE("handoff_id","version"),
	CONSTRAINT "factory_handoff_revisions_handoff_identity_unique" UNIQUE("handoff_id","id"),
	CONSTRAINT "factory_handoff_revisions_producer_identity_unique" UNIQUE("id","producer_unit_id","task_id"),
	CONSTRAINT "factory_handoff_revision_kind" CHECK ("factory"."handoff_revisions"."kind" in ('intermediate', 'attempt', 'final')),
	CONSTRAINT "factory_handoff_revision_version" CHECK ("factory"."handoff_revisions"."version" > 0),
	CONSTRAINT "factory_handoff_revision_attempt" CHECK ("factory"."handoff_revisions"."attempt_id" is null or length("factory"."handoff_revisions"."attempt_id") between 1 and 200),
	CONSTRAINT "factory_handoff_revision_refs" CHECK (jsonb_typeof("factory"."handoff_revisions"."implementation_refs") = 'array' and jsonb_array_length("factory"."handoff_revisions"."implementation_refs") <= 20),
	CONSTRAINT "factory_handoff_revision_creator" CHECK (length("factory"."handoff_revisions"."created_by") > 0)
);
--> statement-breakpoint
CREATE TABLE "factory"."handoffs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"task_id" uuid NOT NULL,
	"producer_unit_id" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"current_revision_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factory_handoffs_task_identity_unique" UNIQUE("task_id","id"),
	CONSTRAINT "factory_handoffs_producer_identity_unique" UNIQUE("id","producer_unit_id","task_id"),
	CONSTRAINT "factory_handoffs_task_producer_unique" UNIQUE("task_id","producer_unit_id"),
	CONSTRAINT "factory_handoff_owner" CHECK (length("factory"."handoffs"."owner_id") > 0),
	CONSTRAINT "factory_handoff_producer" CHECK (length("factory"."handoffs"."producer_unit_id") between 1 and 100),
	CONSTRAINT "factory_handoff_version" CHECK ("factory"."handoffs"."version" > 0)
);
--> statement-breakpoint
ALTER TABLE "factory"."artifact_acceptances" ADD CONSTRAINT "factory_artifact_acceptances_publication_fk" FOREIGN KEY ("task_id","publication_id") REFERENCES "factory"."artifact_publications"("task_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."artifact_acknowledgments" ADD CONSTRAINT "factory_artifact_acknowledgments_consumption_fk" FOREIGN KEY ("task_id","consumption_id") REFERENCES "factory"."artifact_consumptions"("task_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."artifact_acknowledgments" ADD CONSTRAINT "factory_artifact_acknowledgments_publication_fk" FOREIGN KEY ("task_id","publication_id") REFERENCES "factory"."artifact_publications"("task_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."artifact_acknowledgments" ADD CONSTRAINT "factory_artifact_acknowledgments_revision_fk" FOREIGN KEY ("publication_id","document_id","document_revision_id") REFERENCES "factory"."artifact_publications"("id","document_id","document_revision_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."artifact_consumptions" ADD CONSTRAINT "factory_artifact_consumptions_publication_fk" FOREIGN KEY ("task_id","publication_id") REFERENCES "factory"."artifact_publications"("task_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."artifact_consumptions" ADD CONSTRAINT "factory_artifact_consumptions_revision_fk" FOREIGN KEY ("publication_id","document_id","document_revision_id") REFERENCES "factory"."artifact_publications"("id","document_id","document_revision_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."artifact_publications" ADD CONSTRAINT "factory_artifact_publications_task_fk" FOREIGN KEY ("task_id") REFERENCES "factory"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."artifact_publications" ADD CONSTRAINT "factory_artifact_publications_document_fk" FOREIGN KEY ("task_id","document_id") REFERENCES "factory"."documents"("task_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."artifact_publications" ADD CONSTRAINT "factory_artifact_publications_document_revision_fk" FOREIGN KEY ("document_id","document_revision_id") REFERENCES "factory"."document_revisions"("document_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."artifact_publications" ADD CONSTRAINT "factory_artifact_publications_supersedes_fk" FOREIGN KEY ("supersedes_publication_id") REFERENCES "factory"."artifact_publications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."context_links" ADD CONSTRAINT "factory_context_links_task_fk" FOREIGN KEY ("task_id") REFERENCES "factory"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."context_links" ADD CONSTRAINT "factory_context_links_publication_task_fk" FOREIGN KEY ("task_id","target_publication_id") REFERENCES "factory"."artifact_publications"("task_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."context_links" ADD CONSTRAINT "factory_context_links_publication_revision_fk" FOREIGN KEY ("target_publication_id","target_document_id","target_document_revision_id") REFERENCES "factory"."artifact_publications"("id","document_id","document_revision_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."handoff_revision_outputs" ADD CONSTRAINT "factory_handoff_revision_outputs_revision_fk" FOREIGN KEY ("revision_id","producer_unit_id","task_id") REFERENCES "factory"."handoff_revisions"("id","producer_unit_id","task_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."handoff_revision_outputs" ADD CONSTRAINT "factory_handoff_revision_outputs_publication_producer_fk" FOREIGN KEY ("publication_id","producer_unit_id","task_id") REFERENCES "factory"."artifact_publications"("id","producer_unit_id","task_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."handoff_revision_outputs" ADD CONSTRAINT "factory_handoff_revision_outputs_revision_identity_fk" FOREIGN KEY ("publication_id","document_id","document_revision_id") REFERENCES "factory"."artifact_publications"("id","document_id","document_revision_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."handoff_revisions" ADD CONSTRAINT "factory_handoff_revisions_handoff_fk" FOREIGN KEY ("task_id","handoff_id") REFERENCES "factory"."handoffs"("task_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."handoff_revisions" ADD CONSTRAINT "factory_handoff_revisions_producer_fk" FOREIGN KEY ("handoff_id","producer_unit_id","task_id") REFERENCES "factory"."handoffs"("id","producer_unit_id","task_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."handoff_revisions" ADD CONSTRAINT "factory_handoff_revisions_summary_content_fk" FOREIGN KEY ("summary_content_id") REFERENCES "factory"."content_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."handoff_revisions" ADD CONSTRAINT "factory_handoff_revisions_notes_content_fk" FOREIGN KEY ("notes_content_id") REFERENCES "factory"."content_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."handoffs" ADD CONSTRAINT "factory_handoffs_task_fk" FOREIGN KEY ("task_id") REFERENCES "factory"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "factory_artifact_acceptances_publication_idx" ON "factory"."artifact_acceptances" USING btree ("owner_id","task_id","publication_id","version");--> statement-breakpoint
CREATE INDEX "factory_artifact_acknowledgments_task_list_idx" ON "factory"."artifact_acknowledgments" USING btree ("owner_id","task_id","created_at","id");--> statement-breakpoint
CREATE INDEX "factory_artifact_acknowledgments_publication_idx" ON "factory"."artifact_acknowledgments" USING btree ("task_id","publication_id","created_at","id");--> statement-breakpoint
CREATE INDEX "factory_artifact_consumptions_task_list_idx" ON "factory"."artifact_consumptions" USING btree ("owner_id","task_id","created_at","id");--> statement-breakpoint
CREATE INDEX "factory_artifact_consumptions_publication_idx" ON "factory"."artifact_consumptions" USING btree ("task_id","publication_id","created_at","id");--> statement-breakpoint
CREATE INDEX "factory_artifact_consumptions_consumer_idx" ON "factory"."artifact_consumptions" USING btree ("task_id","consumer_unit_id","document_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "factory_artifact_publications_supersedes_unique" ON "factory"."artifact_publications" USING btree ("supersedes_publication_id") WHERE "factory"."artifact_publications"."supersedes_publication_id" is not null;--> statement-breakpoint
CREATE INDEX "factory_artifact_publications_task_list_idx" ON "factory"."artifact_publications" USING btree ("owner_id","task_id","created_at","id");--> statement-breakpoint
CREATE INDEX "factory_artifact_publications_producer_idx" ON "factory"."artifact_publications" USING btree ("task_id","producer_unit_id","created_at","id");--> statement-breakpoint
CREATE INDEX "factory_artifact_publications_document_idx" ON "factory"."artifact_publications" USING btree ("task_id","document_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "factory_context_links_unit_unique" ON "factory"."context_links" USING btree ("task_id","source_unit_id","target_unit_id") WHERE "factory"."context_links"."target_kind" = 'unit';--> statement-breakpoint
CREATE UNIQUE INDEX "factory_context_links_artifact_unique" ON "factory"."context_links" USING btree ("task_id","source_unit_id","target_publication_id") WHERE "factory"."context_links"."target_kind" = 'artifact';--> statement-breakpoint
CREATE INDEX "factory_context_links_task_list_idx" ON "factory"."context_links" USING btree ("owner_id","task_id","created_at","id");--> statement-breakpoint
CREATE INDEX "factory_context_links_source_idx" ON "factory"."context_links" USING btree ("task_id","source_unit_id","created_at","id");--> statement-breakpoint
CREATE INDEX "factory_context_links_target_unit_idx" ON "factory"."context_links" USING btree ("task_id","target_unit_id") WHERE "factory"."context_links"."target_unit_id" is not null;--> statement-breakpoint
CREATE INDEX "factory_context_links_target_publication_idx" ON "factory"."context_links" USING btree ("task_id","target_publication_id") WHERE "factory"."context_links"."target_publication_id" is not null;--> statement-breakpoint
CREATE INDEX "factory_handoff_revision_outputs_publication_idx" ON "factory"."handoff_revision_outputs" USING btree ("task_id","publication_id");--> statement-breakpoint
CREATE INDEX "factory_handoff_revisions_summary_content_idx" ON "factory"."handoff_revisions" USING btree ("summary_content_id");--> statement-breakpoint
CREATE INDEX "factory_handoff_revisions_notes_content_idx" ON "factory"."handoff_revisions" USING btree ("notes_content_id");--> statement-breakpoint
CREATE INDEX "factory_handoff_revisions_handoff_idx" ON "factory"."handoff_revisions" USING btree ("task_id","handoff_id","version");--> statement-breakpoint
CREATE INDEX "factory_handoffs_task_list_idx" ON "factory"."handoffs" USING btree ("owner_id","task_id","created_at","id");--> statement-breakpoint
ALTER TABLE "factory"."handoffs" ADD CONSTRAINT "factory_handoffs_current_revision_fk" FOREIGN KEY ("id","current_revision_id") REFERENCES "factory"."handoff_revisions"("handoff_id","id") DEFERRABLE INITIALLY DEFERRED;
