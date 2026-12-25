CREATE TABLE "factory"."messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"sequence" bigserial NOT NULL,
	"owner_id" text NOT NULL,
	"task_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"actor_kind" text NOT NULL,
	"actor_id" text NOT NULL,
	"source_unit_id" text,
	"target_unit_id" text,
	"reply_to_message_id" uuid,
	"thread_id" uuid NOT NULL,
	"document_id" uuid,
	"document_revision_id" uuid,
	"body_content_id" uuid NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factory_messages_sequence_unique" UNIQUE("sequence"),
	CONSTRAINT "factory_messages_task_identity_unique" UNIQUE("task_id","id"),
	CONSTRAINT "factory_messages_owner" CHECK (length("factory"."messages"."owner_id") > 0),
	CONSTRAINT "factory_messages_actor_id" CHECK (length("factory"."messages"."actor_id") > 0),
	CONSTRAINT "factory_messages_actor_kind" CHECK ("factory"."messages"."actor_kind" in ('user', 'factory')),
	CONSTRAINT "factory_messages_kind" CHECK ("factory"."messages"."kind" in ('update', 'question', 'reply', 'blocker', 'result')),
	CONSTRAINT "factory_messages_source_unit" CHECK ("factory"."messages"."source_unit_id" is null or length("factory"."messages"."source_unit_id") between 1 and 100),
	CONSTRAINT "factory_messages_target_unit" CHECK ("factory"."messages"."target_unit_id" is null or length("factory"."messages"."target_unit_id") between 1 and 100),
	CONSTRAINT "factory_messages_version" CHECK ("factory"."messages"."version" > 0),
	CONSTRAINT "factory_messages_reply_kind" CHECK (("factory"."messages"."kind" = 'reply' and "factory"."messages"."reply_to_message_id" is not null) or ("factory"."messages"."kind" <> 'reply' and "factory"."messages"."reply_to_message_id" is null)),
	CONSTRAINT "factory_messages_thread_root" CHECK (("factory"."messages"."reply_to_message_id" is null and "factory"."messages"."thread_id" = "factory"."messages"."id") or ("factory"."messages"."reply_to_message_id" is not null)),
	CONSTRAINT "factory_messages_document_pair" CHECK (("factory"."messages"."document_id" is null and "factory"."messages"."document_revision_id" is null) or ("factory"."messages"."document_id" is not null and "factory"."messages"."document_revision_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "factory"."messages" ADD CONSTRAINT "factory_messages_task_fk" FOREIGN KEY ("task_id") REFERENCES "factory"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."messages" ADD CONSTRAINT "factory_messages_thread_fk" FOREIGN KEY ("task_id","thread_id") REFERENCES "factory"."messages"("task_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."messages" ADD CONSTRAINT "factory_messages_reply_fk" FOREIGN KEY ("task_id","reply_to_message_id") REFERENCES "factory"."messages"("task_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."messages" ADD CONSTRAINT "factory_messages_document_fk" FOREIGN KEY ("task_id","document_id") REFERENCES "factory"."documents"("task_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."messages" ADD CONSTRAINT "factory_messages_document_revision_fk" FOREIGN KEY ("document_id","document_revision_id") REFERENCES "factory"."document_revisions"("document_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."messages" ADD CONSTRAINT "factory_messages_body_content_fk" FOREIGN KEY ("body_content_id") REFERENCES "factory"."content_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "factory_messages_owner_task_cursor_idx" ON "factory"."messages" USING btree ("owner_id","task_id","sequence");--> statement-breakpoint
CREATE INDEX "factory_messages_owner_task_kind_seq_idx" ON "factory"."messages" USING btree ("owner_id","task_id","kind","sequence");--> statement-breakpoint
CREATE INDEX "factory_messages_task_thread_seq_idx" ON "factory"."messages" USING btree ("task_id","thread_id","sequence");--> statement-breakpoint
CREATE INDEX "factory_messages_task_target_seq_idx" ON "factory"."messages" USING btree ("task_id","target_unit_id","sequence") WHERE "factory"."messages"."target_unit_id" is not null;--> statement-breakpoint
CREATE INDEX "factory_messages_task_source_seq_idx" ON "factory"."messages" USING btree ("task_id","source_unit_id","sequence") WHERE "factory"."messages"."source_unit_id" is not null;--> statement-breakpoint
CREATE INDEX "factory_messages_task_reply_seq_idx" ON "factory"."messages" USING btree ("task_id","reply_to_message_id","sequence") WHERE "factory"."messages"."reply_to_message_id" is not null;--> statement-breakpoint
CREATE INDEX "factory_messages_body_content_idx" ON "factory"."messages" USING btree ("body_content_id");--> statement-breakpoint
CREATE INDEX "factory_messages_document_idx" ON "factory"."messages" USING btree ("task_id","document_id") WHERE "factory"."messages"."document_id" is not null;--> statement-breakpoint
CREATE INDEX "factory_messages_document_revision_idx" ON "factory"."messages" USING btree ("document_id","document_revision_id") WHERE "factory"."messages"."document_id" is not null;