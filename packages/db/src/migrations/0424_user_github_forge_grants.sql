CREATE TABLE "user_github_forge_grants" (
	"authorization_id" uuid PRIMARY KEY NOT NULL,
	"grant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "UQ_user_github_forge_grants_grant_id" UNIQUE("grant_id")
);
--> statement-breakpoint
ALTER TABLE "user_github_forge_grants" ADD CONSTRAINT "user_github_forge_grants_authorization_id_user_github_app_tokens_id_fk" FOREIGN KEY ("authorization_id") REFERENCES "public"."user_github_app_tokens"("id") ON DELETE cascade ON UPDATE no action;