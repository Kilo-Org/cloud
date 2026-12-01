CREATE SEQUENCE "web_uts_import"."uts_auth_import_receipt_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "web_uts_import"."uts_auth_import_handoffs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text,
	"observation" jsonb,
	"settlement" jsonb,
	"expires_at" timestamp with time zone NOT NULL,
	"cancelled" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user_auth_provider" ADD COLUMN "uts_import_proof" jsonb;--> statement-breakpoint
CREATE INDEX "IDX_uts_auth_import_handoffs_expiry" ON "web_uts_import"."uts_auth_import_handoffs" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "IDX_uts_auth_import_handoffs_user" ON "web_uts_import"."uts_auth_import_handoffs" USING btree ("user_id");