CREATE TABLE "bitbucket_grant_retirement_intents" (
	"grant_id" uuid PRIMARY KEY NOT NULL,
	"platform" text NOT NULL,
	"organization_id" uuid NOT NULL,
	"platform_integration_id" uuid NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "CHK_bitbucket_grant_retirement_intents_platform" CHECK ("bitbucket_grant_retirement_intents"."platform" IN ('bitbucketWorkspace', 'bitbucketCodeReview'))
);
--> statement-breakpoint
CREATE INDEX "IDX_bitbucket_grant_retirement_intents_due" ON "bitbucket_grant_retirement_intents" USING btree ("next_attempt_at","grant_id");--> statement-breakpoint
CREATE INDEX "IDX_bitbucket_grant_retirement_intents_integration" ON "bitbucket_grant_retirement_intents" USING btree ("platform","platform_integration_id");