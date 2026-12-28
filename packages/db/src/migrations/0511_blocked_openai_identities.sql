CREATE TABLE "blocked_openai_identities" (
	"provider_account_hmac" text PRIMARY KEY NOT NULL,
	"reservation_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "blocked_openai_identities_reservation_id_unique" UNIQUE("reservation_id")
);
