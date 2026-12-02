CREATE TABLE "platform_bot_grants" (
	"grant_id" uuid PRIMARY KEY NOT NULL,
	"environment" text NOT NULL,
	"platform_integration_id" uuid NOT NULL,
	"platform" text NOT NULL,
	"provider_installation_id" text NOT NULL,
	"provider_account_id" text,
	"kilo_user_id" text,
	"organization_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "platform_bot_grants" ADD CONSTRAINT "platform_bot_grants_kilo_user_id_kilocode_users_id_fk" FOREIGN KEY ("kilo_user_id") REFERENCES "public"."kilocode_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "platform_bot_grants_active_actor_idx" ON "platform_bot_grants" USING btree ("environment","platform_integration_id","provider_account_id") WHERE "platform_bot_grants"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "platform_bot_grants_integration_idx" ON "platform_bot_grants" USING btree ("platform_integration_id");--> statement-breakpoint
CREATE INDEX "platform_bot_grants_user_idx" ON "platform_bot_grants" USING btree ("kilo_user_id");