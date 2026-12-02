CREATE TABLE "web_uts_authority"."uts_web_authority_intents" (
	"subject" text PRIMARY KEY NOT NULL,
	"intent_id" uuid NOT NULL,
	"phase" text NOT NULL,
	"request" jsonb NOT NULL,
	"batch_digest" text,
	"lease_id" uuid NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"recovery_required" boolean DEFAULT false NOT NULL,
	CONSTRAINT "uts_web_authority_intents_intent_id_unique" UNIQUE("intent_id"),
	CONSTRAINT "uts_web_authority_intents_phase_check" CHECK ("web_uts_authority"."uts_web_authority_intents"."phase" IN ('reserved', 'prepared', 'committed', 'aborted')),
	CONSTRAINT "uts_web_authority_intents_digest_check" CHECK ("web_uts_authority"."uts_web_authority_intents"."phase" NOT IN ('prepared', 'committed') OR "web_uts_authority"."uts_web_authority_intents"."batch_digest" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "web_uts_authority"."uts_web_authority_sender_fences" (
	"id" boolean PRIMARY KEY NOT NULL,
	"held_until" timestamp with time zone NOT NULL,
	"renewal_id" uuid NOT NULL,
	CONSTRAINT "uts_web_authority_sender_fences_single_row" CHECK ("web_uts_authority"."uts_web_authority_sender_fences"."id")
);
--> statement-breakpoint
CREATE TABLE "web_uts_authority"."uts_web_organization_authority_intents" (
	"organization_id" uuid PRIMARY KEY NOT NULL,
	"intent_id" uuid NOT NULL,
	"phase" text NOT NULL,
	"request" jsonb NOT NULL,
	"batch_digest" text,
	"lease_id" uuid NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	CONSTRAINT "uts_web_organization_authority_intents_intent_id_unique" UNIQUE("intent_id")
);
--> statement-breakpoint
ALTER TABLE "web_uts_authority"."uts_web_authority_versions" ADD COLUMN "hold_required" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "uts_web_authority_intents_due_idx" ON "web_uts_authority"."uts_web_authority_intents" USING btree ("due_at","subject");--> statement-breakpoint
CREATE INDEX "uts_web_org_authority_intents_due_idx" ON "web_uts_authority"."uts_web_organization_authority_intents" USING btree ("due_at","organization_id") WHERE "web_uts_authority"."uts_web_organization_authority_intents"."phase" <> 'external_pending';