-- Add immutable `mobile_browser_verified` provenance column to `uts.authorization_codes` without
-- rewriting the heap (PG 17 metadata-only boolean default + NOT VALID check; 0185 validates the
-- check and grants INSERT to uts_app) and update `uts.require_code_attestation()` to permit
-- proofless consumption only for marked codes with no `uts.code_attestations` row.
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
ALTER TABLE "uts"."authorization_codes" ADD COLUMN "mobile_browser_verified" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "uts"."authorization_codes" ADD CONSTRAINT "authorization_codes_mobile_browser_verified_shape" CHECK (((NOT mobile_browser_verified) OR (((client_id)::text = 'kilo-mobile'::text) AND (client_kind = 'first_party'::uts.client_kind) AND (browser_session_id IS NOT NULL)))) NOT VALID;--> statement-breakpoint
CREATE OR REPLACE FUNCTION uts.require_code_attestation() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.client_id IN ('kilo-mobile')
    AND NOT (
      NEW.mobile_browser_verified
      AND NOT EXISTS (
        SELECT 1 FROM uts.code_attestations AS existing
        WHERE existing.code_hash = NEW.code_hash
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM uts.code_attestations AS attested
      WHERE attested.code_hash = NEW.code_hash AND attested.state IN ('attested', 'exempt')
    ) THEN
    RAISE EXCEPTION 'an attestation-required code is consumed only once attested'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
