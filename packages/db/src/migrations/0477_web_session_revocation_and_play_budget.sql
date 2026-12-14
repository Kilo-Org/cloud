CREATE TABLE "play_integrity_decode_budget" (
	"budget_day" date PRIMARY KEY NOT NULL,
	"decodes" integer NOT NULL,
	CONSTRAINT "play_integrity_decode_budget_decodes_positive" CHECK ("play_integrity_decode_budget"."decodes" >= 1)
);
--> statement-breakpoint
CREATE TABLE "web_session_revoked_sessions" (
	"session_id_hash" text PRIMARY KEY NOT NULL,
	"kilo_user_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "IDX_web_session_revoked_sessions_expires_at" ON "web_session_revoked_sessions" USING btree ("expires_at");