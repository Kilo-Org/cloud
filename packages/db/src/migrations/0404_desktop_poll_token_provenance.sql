CREATE SCHEMA "web_desktop_auth";
--> statement-breakpoint
CREATE TABLE "web_desktop_auth"."desktop_poll_token_provenance" (
	"credential_hash" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "IDX_desktop_poll_token_provenance_expires_at" ON "web_desktop_auth"."desktop_poll_token_provenance" USING btree ("expires_at");