-- Add the nullable RFC 9396 `authorization_details` column to `uts.authorization_codes` and
-- `uts.third_party_grant_families` without rewriting either heap (plain `jsonb` + NOT VALID
-- checks; 0112 validates the checks and grants INSERT to uts_app), and `requires_review` to
-- `uts.third_party_consents` (a constant default is metadata-only): a consent written for a
-- request with details never approves a later request silently.
SET LOCAL ROLE uts_owner;
--> statement-breakpoint
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    BEGIN
      LOCK TABLE uts.authorization_codes, uts.third_party_grant_families, uts.third_party_consents
        IN ACCESS EXCLUSIVE MODE NOWAIT;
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
ALTER TABLE "uts"."authorization_codes" ADD COLUMN "authorization_details" jsonb;--> statement-breakpoint
ALTER TABLE "uts"."third_party_grant_families" ADD COLUMN "authorization_details" jsonb;--> statement-breakpoint
ALTER TABLE "uts"."third_party_consents" ADD COLUMN "requires_review" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "uts"."authorization_codes" ADD CONSTRAINT "authorization_codes_authorization_details_check" CHECK (((authorization_details IS NULL) OR ((jsonb_typeof(authorization_details) = 'array'::text) AND (octet_length((authorization_details)::text) <= 4096)))) NOT VALID;--> statement-breakpoint
ALTER TABLE "uts"."third_party_grant_families" ADD CONSTRAINT "third_party_grant_families_authorization_details_check" CHECK (((authorization_details IS NULL) OR ((jsonb_typeof(authorization_details) = 'array'::text) AND (octet_length((authorization_details)::text) <= 4096)))) NOT VALID;
