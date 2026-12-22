ALTER TABLE "play_integrity_decode_budget" ADD COLUMN "unauthenticated_decodes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "play_integrity_decode_budget" ADD CONSTRAINT "play_integrity_decode_budget_unauthenticated_decodes_nonnegative" CHECK ("play_integrity_decode_budget"."unauthenticated_decodes" >= 0);
