CREATE TABLE "work_grant_root_retirements" (
	"grant_id" uuid PRIMARY KEY NOT NULL,
	"target" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_work_grant_root_retirements_created" ON "work_grant_root_retirements" USING btree ("created_at","grant_id");