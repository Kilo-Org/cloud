CREATE TABLE "cloud_agent_environment_secret_reads" (
	"id" uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
	"environment_id" uuid NOT NULL,
	"owner_type" text NOT NULL,
	"owner_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cloud_agent_environment_secret_reads_owner_type_check" CHECK ("cloud_agent_environment_secret_reads"."owner_type" IN ('user', 'organization'))
);
--> statement-breakpoint
CREATE INDEX "IDX_cloud_agent_environment_secret_reads_owner_environment" ON "cloud_agent_environment_secret_reads" USING btree ("owner_type","owner_id","environment_id","expires_at");