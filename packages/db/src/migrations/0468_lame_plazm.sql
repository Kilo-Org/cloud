CREATE TABLE "cloud_agent_environment_secret_reads" (
	"id" uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
	"environment_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "IDX_cloud_agent_environment_secret_reads_environment" ON "cloud_agent_environment_secret_reads" USING btree ("environment_id","expires_at");