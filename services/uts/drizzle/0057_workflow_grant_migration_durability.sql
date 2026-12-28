CREATE TABLE "uts"."retired_workflow_migrations" (
	"grant_id" uuid NOT NULL,
	"account_id" "uts"."account_id" NOT NULL,
	"retired_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "retired_workflow_migrations_grant_id_account_id_pk" PRIMARY KEY("grant_id","account_id")
);
--> statement-breakpoint
ALTER TABLE "uts"."workflow_grants" ADD COLUMN "server_migration" boolean DEFAULT false NOT NULL;