ALTER TABLE "github_app_token" ADD COLUMN "policy_identity_digest" text;--> statement-breakpoint
ALTER TABLE "github_app_token" ADD COLUMN "sealed_token" text;
