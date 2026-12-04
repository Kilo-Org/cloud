DROP INDEX "idx_work_grant_root_retirements_created";--> statement-breakpoint
ALTER TABLE "work_grant_root_retirements" ADD COLUMN "authorizer_id" text;--> statement-breakpoint
ALTER TABLE "work_grant_root_retirements" ADD COLUMN "due_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_work_grant_root_retirements_due" ON "work_grant_root_retirements" USING btree ("due_at","grant_id");