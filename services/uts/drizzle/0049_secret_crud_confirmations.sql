CREATE TABLE "uts"."secret_crud_confirmations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" "uts"."account_id" NOT NULL,
	"browser_session_id" uuid NOT NULL,
	"action" text NOT NULL,
	"request_id" uuid NOT NULL,
	"nonce" text NOT NULL,
	"target" text NOT NULL,
	"challenge_hash" "uts"."sha256" NOT NULL,
	"confirmation_code_hash" "uts"."sha256",
	"status" text DEFAULT 'pending'::text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "secret_crud_confirmations_challenge_hash_key" UNIQUE("challenge_hash"),
	CONSTRAINT "secret_crud_confirmations_code_hash_key" UNIQUE("confirmation_code_hash"),
	CONSTRAINT "secret_crud_confirmations_action_shape" CHECK ((action = ANY (ARRAY['secret_crud_approve'::text, 'secret_crud_reject'::text]))),
	CONSTRAINT "secret_crud_confirmations_status_shape" CHECK ((((status = 'pending'::text) AND (confirmation_code_hash IS NULL) AND (consumed_at IS NULL)) OR ((status = 'confirmed'::text) AND (confirmation_code_hash IS NOT NULL) AND (consumed_at IS NULL)) OR ((status = 'redeemed'::text) AND (confirmation_code_hash IS NOT NULL) AND (consumed_at IS NOT NULL)))),
	CONSTRAINT "secret_crud_confirmations_lifetime" CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '00:05:00'::interval))))
);
--> statement-breakpoint
ALTER TABLE "uts"."secret_crud_confirmations" ADD CONSTRAINT "secret_crud_confirmations_browser_session_id_fkey" FOREIGN KEY ("browser_session_id") REFERENCES "uts"."browser_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."secret_crud_confirmations" ADD CONSTRAINT "secret_crud_confirmations_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "secret_crud_confirmations_expires_idx" ON "uts"."secret_crud_confirmations" USING btree ("expires_at");