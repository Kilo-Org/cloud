CREATE TABLE "store_credit_purchase_aliases" (
	"id" uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
	"payment_provider" text NOT NULL,
	"provider_transaction_id" text NOT NULL,
	"credit_transaction_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "store_credit_purchase_aliases_payment_provider_check" CHECK ("store_credit_purchase_aliases"."payment_provider" IN ('stripe', 'app_store', 'google_play'))
);
--> statement-breakpoint
ALTER TABLE "store_credit_purchase_aliases" ADD CONSTRAINT "store_credit_purchase_aliases_credit_transaction_id_credit_transactions_id_fk" FOREIGN KEY ("credit_transaction_id") REFERENCES "public"."credit_transactions"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_store_credit_purchase_aliases_provider_transaction" ON "store_credit_purchase_aliases" USING btree ("payment_provider","provider_transaction_id");--> statement-breakpoint
CREATE INDEX "IDX_store_credit_purchase_aliases_credit_transaction" ON "store_credit_purchase_aliases" USING btree ("credit_transaction_id");--> statement-breakpoint
INSERT INTO "store_credit_purchase_aliases" ("payment_provider", "provider_transaction_id", "credit_transaction_id")
SELECT DISTINCT
	"e"."payment_provider",
	'token-sha256:' || encode(sha256(convert_to("e"."provider_subscription_id", 'UTF8')), 'hex'),
	"ct"."id"
FROM "kilo_pass_store_events" AS "e"
INNER JOIN "credit_transactions" AS "ct"
	ON "ct"."stripe_payment_id" = 'store-credit:google_play:' || "e"."provider_transaction_id"
WHERE "e"."payment_provider" = 'google_play'
	AND "e"."provider_subscription_id" IS NOT NULL
	AND "e"."provider_subscription_id" <> ''
	AND "e"."provider_transaction_id" IS NOT NULL
	AND "e"."provider_transaction_id" <> ''
ON CONFLICT DO NOTHING;
