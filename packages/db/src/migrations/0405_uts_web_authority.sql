CREATE SCHEMA "web_uts_authority";
--> statement-breakpoint
CREATE TABLE "web_uts_authority"."uts_web_authority_outbox" (
	"operation_id" uuid PRIMARY KEY NOT NULL,
	"stream" text NOT NULL,
	"subject" text NOT NULL,
	"source_version" bigint NOT NULL,
	"kind" text NOT NULL,
	"body" jsonb NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_id" uuid,
	"dead_reason" text,
	CONSTRAINT "uts_web_authority_outbox_stream_version" UNIQUE("stream","subject","source_version")
);
--> statement-breakpoint
CREATE TABLE "web_uts_authority"."uts_web_authority_versions" (
	"stream" text NOT NULL,
	"subject" text NOT NULL,
	"source_version" bigint NOT NULL,
	"workos_organization_id" text,
	"deleted" boolean DEFAULT false NOT NULL,
	CONSTRAINT "uts_web_authority_versions_stream_subject_pk" PRIMARY KEY("stream","subject")
);
--> statement-breakpoint
CREATE INDEX "uts_web_authority_outbox_due_idx" ON "web_uts_authority"."uts_web_authority_outbox" USING btree ("due_at","operation_id") WHERE "web_uts_authority"."uts_web_authority_outbox"."dead_reason" IS NULL;