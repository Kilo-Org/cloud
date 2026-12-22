ALTER TABLE "app_reported_messages" ADD COLUMN "kilo_user_id" text;--> statement-breakpoint
ALTER TABLE "app_reported_messages" ADD CONSTRAINT "app_reported_messages_kilo_user_id_kilocode_users_id_fk" FOREIGN KEY ("kilo_user_id") REFERENCES "public"."kilocode_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "IDX_app_reported_messages_kilo_user_id" ON "app_reported_messages" USING btree ("kilo_user_id");--> statement-breakpoint
CREATE INDEX "IDX_app_reported_messages_created_at" ON "app_reported_messages" USING btree ("created_at");--> statement-breakpoint
UPDATE "app_reported_messages" AS "message"
SET "kilo_user_id" = "session"."kilo_user_id"
FROM "cli_sessions" AS "session"
WHERE "message"."cli_session_id" = "session"."session_id"
  AND "message"."kilo_user_id" IS NULL
  AND "session"."kilo_user_id" IS NOT NULL;
