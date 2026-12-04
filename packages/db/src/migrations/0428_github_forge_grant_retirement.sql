CREATE TABLE "user_github_forge_grants" (
	"grant_id" uuid PRIMARY KEY NOT NULL,
	"authorization_id" uuid NOT NULL,
	"connection_generation" uuid NOT NULL,
	"environment" text NOT NULL,
	"next_retire_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "UQ_user_github_forge_grants_generation" UNIQUE("connection_generation")
);
--> statement-breakpoint
ALTER TABLE "user_github_app_tokens" ADD COLUMN "connection_generation" uuid;--> statement-breakpoint
CREATE INDEX "idx_user_github_forge_grants_retirement" ON "user_github_forge_grants" USING btree ("environment","next_retire_attempt_at","grant_id");--> statement-breakpoint
CREATE INDEX "idx_user_github_forge_grants_authorization" ON "user_github_forge_grants" USING btree ("authorization_id");