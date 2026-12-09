CREATE TABLE "uts"."retired_workflow_migrations" (
	"grant_id" uuid PRIMARY KEY NOT NULL,
	"retired_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "uts"."workflow_grants" ADD COLUMN "server_migration" boolean DEFAULT false NOT NULL;