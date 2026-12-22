ALTER TABLE "app_reported_messages" ADD COLUMN "kilo_user_id" text;--> statement-breakpoint
ALTER TABLE "app_reported_messages" ADD CONSTRAINT "app_reported_messages_kilo_user_id_kilocode_users_id_fk" FOREIGN KEY ("kilo_user_id") REFERENCES "public"."kilocode_users"("id") ON DELETE set null ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "idx_app_reported_messages_kilo_user_id" ON "app_reported_messages" USING btree ("kilo_user_id");--> statement-breakpoint
CREATE INDEX "idx_app_reported_messages_created_at" ON "app_reported_messages" USING btree ("created_at");--> statement-breakpoint
UPDATE "app_reported_messages" AS reported
SET "kilo_user_id" = sessions."kilo_user_id"
FROM "cli_sessions" AS sessions
WHERE reported."cli_session_id" = sessions."session_id"
  AND reported."kilo_user_id" IS NULL;
