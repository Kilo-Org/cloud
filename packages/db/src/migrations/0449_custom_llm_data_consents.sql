CREATE TABLE "custom_llm_data_consents" (
	"user_numeric_id" integer NOT NULL,
	"model_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "custom_llm_data_consents_user_numeric_id_model_id_pk" PRIMARY KEY("user_numeric_id","model_id")
);
--> statement-breakpoint
ALTER TABLE "custom_llm_data_consents" ADD CONSTRAINT "custom_llm_data_consents_user_numeric_id_kilocode_users_user_numeric_id_fk" FOREIGN KEY ("user_numeric_id") REFERENCES "public"."kilocode_users"("user_numeric_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_llm_data_consents" ADD CONSTRAINT "custom_llm_data_consents_model_id_custom_llm2_public_id_fk" FOREIGN KEY ("model_id") REFERENCES "public"."custom_llm2"("public_id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "IDX_custom_llm_data_consents_model_id" ON "custom_llm_data_consents" USING btree ("model_id");
--> statement-breakpoint
-- `require_data_consent` replaces `require_authentication`. The old key stays until the row is next
-- saved, so code deployed before this migration keeps refusing anonymous callers. A priced model
-- cannot require consent and already refuses anonymous callers, so it is left unchanged.
UPDATE "custom_llm2"
SET "definition" = jsonb_set("definition", '{public,require_data_consent}', 'true'::jsonb)
WHERE "definition" #> '{public,require_authentication}' = 'true'::jsonb
  AND NOT ("definition" ? 'pricing');
