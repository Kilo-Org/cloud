SET LOCAL ROLE uts_owner;
--> statement-breakpoint
CREATE TABLE "uts"."backchannel_logout_tokens" (
	"issuer" text NOT NULL,
	"client_id" text NOT NULL,
	"jti" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"feed_entries" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "backchannel_logout_tokens_pkey" PRIMARY KEY("issuer","client_id","jti"),
	CONSTRAINT "backchannel_logout_tokens_issuer_check" CHECK (((length(issuer) >= 1) AND (length(issuer) <= 2048))),
	CONSTRAINT "backchannel_logout_tokens_client_id_check" CHECK (((length(client_id) >= 1) AND (length(client_id) <= 512))),
	CONSTRAINT "backchannel_logout_tokens_jti_check" CHECK (((length(jti) >= 1) AND (length(jti) <= 512))),
	CONSTRAINT "backchannel_logout_tokens_feed_entries_check" CHECK ((jsonb_typeof(feed_entries) = 'array'::text))
);
--> statement-breakpoint
CREATE INDEX "backchannel_logout_tokens_expires_idx" ON "uts"."backchannel_logout_tokens" USING btree ("expires_at");
--> statement-breakpoint
-- Acquire ACCESS EXCLUSIVE with bounded NOWAIT retries so live sessions never queue behind DDL.
-- Plain nullable text columns + NOT VALID checks stay metadata-only; 0120 builds the partial
-- indexes CONCURRENTLY and 0121 validates constraints under SHARE UPDATE EXCLUSIVE and grants access.
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.browser_sessions, uts.device_sessions, uts.sign_in_pending_signups IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt >= 60 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.05);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "uts"."browser_sessions" ADD COLUMN "provider_issuer" text;--> statement-breakpoint
ALTER TABLE "uts"."browser_sessions" ADD COLUMN "provider_client_id" text;--> statement-breakpoint
ALTER TABLE "uts"."browser_sessions" ADD COLUMN "provider_sid" text;--> statement-breakpoint
ALTER TABLE "uts"."device_sessions" ADD COLUMN "provider_issuer" text;--> statement-breakpoint
ALTER TABLE "uts"."device_sessions" ADD COLUMN "provider_client_id" text;--> statement-breakpoint
ALTER TABLE "uts"."device_sessions" ADD COLUMN "provider_sid" text;--> statement-breakpoint
ALTER TABLE "uts"."sign_in_pending_signups" ADD COLUMN "provider_issuer" text;--> statement-breakpoint
ALTER TABLE "uts"."sign_in_pending_signups" ADD COLUMN "provider_sid" text;--> statement-breakpoint
ALTER TABLE "uts"."browser_sessions" ADD CONSTRAINT "browser_sessions_provider_sid_shape" CHECK (((num_nonnulls(provider_issuer, provider_client_id, provider_sid) = ANY (ARRAY[0, 3])) AND ((provider_issuer IS NULL) OR ((length(provider_issuer) >= 1) AND (length(provider_issuer) <= 2048))) AND ((provider_client_id IS NULL) OR ((length(provider_client_id) >= 1) AND (length(provider_client_id) <= 512))) AND ((provider_sid IS NULL) OR ((length(provider_sid) >= 1) AND (length(provider_sid) <= 512))))) NOT VALID;--> statement-breakpoint
ALTER TABLE "uts"."device_sessions" ADD CONSTRAINT "device_sessions_provider_sid_shape" CHECK (((num_nonnulls(provider_issuer, provider_client_id, provider_sid) = ANY (ARRAY[0, 3])) AND ((provider_issuer IS NULL) OR ((length(provider_issuer) >= 1) AND (length(provider_issuer) <= 2048))) AND ((provider_client_id IS NULL) OR ((length(provider_client_id) >= 1) AND (length(provider_client_id) <= 512))) AND ((provider_sid IS NULL) OR ((length(provider_sid) >= 1) AND (length(provider_sid) <= 512))))) NOT VALID;--> statement-breakpoint
ALTER TABLE "uts"."sign_in_pending_signups" ADD CONSTRAINT "sign_in_pending_signups_provider_sid_shape" CHECK (((num_nonnulls(provider_issuer, provider_sid) = ANY (ARRAY[0, 2])) AND ((provider_issuer IS NULL) OR ((length(provider_issuer) >= 1) AND (length(provider_issuer) <= 2048))) AND ((provider_sid IS NULL) OR ((length(provider_sid) >= 1) AND (length(provider_sid) <= 512))))) NOT VALID;
