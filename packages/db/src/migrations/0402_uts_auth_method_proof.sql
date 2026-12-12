CREATE SEQUENCE "web_uts_import"."uts_auth_import_receipt_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "web_uts_import"."uts_auth_import_handoffs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text,
	"observation" jsonb,
	"settlement" jsonb,
	"settlement_attempted_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"cancelled" boolean DEFAULT false NOT NULL,
	"receipt_provider" text,
	"receipt_method" text,
	"receipt_at" timestamp with time zone,
	"receipt_order" text,
	"hold_until" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "web_uts_import"."uts_mailbox_proof_corrections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"provider" text NOT NULL,
	"provider_account_id" text NOT NULL,
	"expected_verified_email" text NOT NULL,
	"observed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user_auth_provider" ADD COLUMN "uts_import_proof" jsonb;--> statement-breakpoint
ALTER TABLE "web_uts_import"."uts_auth_import_handoffs" ADD CONSTRAINT "FK_uts_auth_import_handoffs_method" FOREIGN KEY ("receipt_provider","receipt_method") REFERENCES "public"."user_auth_provider"("provider","provider_account_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_uts_import"."uts_mailbox_proof_corrections" ADD CONSTRAINT "FK_uts_mailbox_proof_corrections_method" FOREIGN KEY ("provider","provider_account_id") REFERENCES "public"."user_auth_provider"("provider","provider_account_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "IDX_uts_auth_import_handoffs_expiry" ON "web_uts_import"."uts_auth_import_handoffs" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "IDX_uts_auth_import_handoffs_settlement_sweep" ON "web_uts_import"."uts_auth_import_handoffs" USING btree (coalesce("settlement_attempted_at", "expires_at"),"id") WHERE "web_uts_import"."uts_auth_import_handoffs"."settlement" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "IDX_uts_auth_import_handoffs_user" ON "web_uts_import"."uts_auth_import_handoffs" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "IDX_uts_auth_import_handoffs_method" ON "web_uts_import"."uts_auth_import_handoffs" USING btree ("receipt_provider","receipt_method","receipt_at");--> statement-breakpoint
CREATE INDEX "IDX_uts_mailbox_proof_corrections_user" ON "web_uts_import"."uts_mailbox_proof_corrections" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "IDX_uts_mailbox_proof_corrections_method" ON "web_uts_import"."uts_mailbox_proof_corrections" USING btree ("provider","provider_account_id");