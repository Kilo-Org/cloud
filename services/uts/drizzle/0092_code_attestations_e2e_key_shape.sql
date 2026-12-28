SET LOCAL ROLE uts_owner;
--> statement-breakpoint
DO $$
BEGIN
  FOR attempt IN 1..60 LOOP
    BEGIN
      LOCK TABLE uts.code_attestations IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 60 THEN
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
ALTER TABLE "uts"."code_attestations" DROP CONSTRAINT "code_attestations_key_shape";
--> statement-breakpoint
ALTER TABLE "uts"."code_attestations" ADD CONSTRAINT "code_attestations_key_shape" CHECK (
CASE
    WHEN (attestation_type IS NULL) THEN (key_id IS NULL)
    ELSE ((attestation_type = ANY (ARRAY['play_integrity'::uts.attestation_type, 'e2e_ed25519'::uts.attestation_type])) = (key_id IS NULL))
END) NOT VALID;
