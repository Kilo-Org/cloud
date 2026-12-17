-- Add nullable OIDC `nonce` column to `uts.authorization_codes` without rewriting the heap
-- (plain `text` + NOT VALID check; 0106 validates the check and grants INSERT to uts_app).
SET LOCAL ROLE uts_owner;
--> statement-breakpoint
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    BEGIN
      LOCK TABLE uts.authorization_codes IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION
      WHEN lock_not_available THEN
        attempt := attempt + 1;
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
ALTER TABLE "uts"."authorization_codes" ADD COLUMN "nonce" text;--> statement-breakpoint
ALTER TABLE "uts"."authorization_codes" ADD CONSTRAINT "authorization_codes_nonce_check" CHECK (((nonce IS NULL) OR ((length(nonce) >= 1) AND (length(nonce) <= 512) AND (nonce !~ '[[:cntrl:]]'::text)))) NOT VALID;
