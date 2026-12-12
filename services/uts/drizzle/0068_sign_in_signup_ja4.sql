SET LOCAL ROLE uts_owner;
--> statement-breakpoint
CREATE TABLE "uts"."sign_in_signup_ja4" (
	"tx_hash" "uts"."sha256" PRIMARY KEY NOT NULL,
	"ja4" text NOT NULL,
	"binder_hash" "uts"."sha256",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"bound_at" timestamp with time zone,
	CONSTRAINT "sign_in_signup_ja4_digest" CHECK ((ja4 ~ '^[a-z0-9_]{1,128}$'::text)),
	CONSTRAINT "sign_in_signup_ja4_lifetime" CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '00:10:00'::interval)))),
	CONSTRAINT "sign_in_signup_ja4_bind_shape" CHECK (((binder_hash IS NULL) = (bound_at IS NULL)))
);
--> statement-breakpoint
CREATE INDEX "sign_in_signup_ja4_expires_idx" ON "uts"."sign_in_signup_ja4" USING btree ("expires_at");
--> statement-breakpoint
-- Acquire ACCESS EXCLUSIVE on sign_in_pending_signups with bounded NOWAIT retries so live sign-up
-- transactions never queue behind DDL; validate the check constraint separately in 0069.
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.sign_in_pending_signups IN ACCESS EXCLUSIVE MODE NOWAIT;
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
ALTER TABLE "uts"."sign_in_pending_signups" ADD COLUMN "vercel_ja4" text;
--> statement-breakpoint
ALTER TABLE "uts"."sign_in_pending_signups" ADD CONSTRAINT "sign_in_pending_signups_vercel_ja4" CHECK (((vercel_ja4 IS NULL) OR (vercel_ja4 ~ '^[a-z0-9_]{1,128}$'::text))) NOT VALID;
