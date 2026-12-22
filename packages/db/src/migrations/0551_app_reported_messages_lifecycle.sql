ALTER TABLE "app_reported_messages" ADD COLUMN "kilo_user_id" text;--> statement-breakpoint
ALTER TABLE "app_reported_messages" ADD CONSTRAINT "app_reported_messages_kilo_user_id_kilocode_users_id_fk" FOREIGN KEY ("kilo_user_id") REFERENCES "public"."kilocode_users"("id") ON DELETE set null ON UPDATE cascade;--> statement-breakpoint
UPDATE "app_reported_messages" AS report
SET "kilo_user_id" = session."kilo_user_id"
FROM "cli_sessions" AS session
WHERE report."cli_session_id" = session."session_id"
  AND report."kilo_user_id" IS NULL;
