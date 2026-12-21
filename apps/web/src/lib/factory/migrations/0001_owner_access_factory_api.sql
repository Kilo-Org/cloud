CREATE TYPE "factory"."content_state" AS ENUM('pending', 'ready', 'abandoned');--> statement-breakpoint
CREATE TABLE "factory"."content_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"object_key" text NOT NULL,
	"state" "factory"."content_state" DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "content_versions_object_key_unique" UNIQUE("object_key"),
	CONSTRAINT "factory_content_key" CHECK ("factory"."content_versions"."object_key" = 'content/' || "factory"."content_versions"."id"::text),
	CONSTRAINT "factory_content_owner" CHECK (length("factory"."content_versions"."owner_id") > 0)
);
--> statement-breakpoint
CREATE TABLE "factory"."idempotency_records" (
	"owner_id" text NOT NULL,
	"scope" text NOT NULL,
	"key" text NOT NULL,
	"request_hash" text NOT NULL,
	"response" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotency_records_owner_id_scope_key_pk" PRIMARY KEY("owner_id","scope","key"),
	CONSTRAINT "factory_idempotency_owner" CHECK (length("factory"."idempotency_records"."owner_id") > 0),
	CONSTRAINT "factory_idempotency_scope" CHECK (length("factory"."idempotency_records"."scope") > 0),
	CONSTRAINT "factory_idempotency_key" CHECK (length("factory"."idempotency_records"."key") > 0),
	CONSTRAINT "factory_idempotency_hash" CHECK (length("factory"."idempotency_records"."request_hash") = 64)
);
--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD COLUMN "owner_id" text;--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD COLUMN "actor_kind" text;--> statement-breakpoint
ALTER TABLE "factory"."instruction_versions" ADD COLUMN "owner_id" text;--> statement-breakpoint
CREATE INDEX "factory_content_cleanup_idx" ON "factory"."content_versions" USING btree ("created_at","id") WHERE "factory"."content_versions"."state" in ('pending', 'abandoned');--> statement-breakpoint
CREATE INDEX "factory_attempt_instructions_version_idx" ON "factory"."attempt_instructions" USING btree ("version_id");--> statement-breakpoint
CREATE INDEX "factory_journal_owner_cursor_idx" ON "factory"."journal" USING btree ("owner_id","timestamp","id");--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD CONSTRAINT "factory_journal_actor_kind" CHECK ("factory"."journal"."actor_kind" is null or "factory"."journal"."actor_kind" in ('user', 'factory'));--> statement-breakpoint
ALTER TABLE "factory"."journal" ADD CONSTRAINT "factory_journal_owner" CHECK ("factory"."journal"."owner_id" is null or length("factory"."journal"."owner_id") > 0);--> statement-breakpoint
ALTER TABLE "factory"."instruction_versions" ADD CONSTRAINT "factory_instruction_owner" CHECK ("factory"."instruction_versions"."owner_id" is null or length("factory"."instruction_versions"."owner_id") > 0);