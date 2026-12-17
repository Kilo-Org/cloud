-- Migration 0095: Add nullable `service_account_id` delegation column to
-- `uts.third_party_consents`, `uts.authorization_codes`, and
-- `uts.third_party_grant_families` so an org admin can authorize a third-party
-- OAuth 2.1 app to act as an organization Service Account (`bot-sa-<uuid>`)
-- while preserving `account_id` as the approving human for gate_passes,
-- browser_sessions, and audit records.

DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.third_party_consents IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt >= 20 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.1);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
ALTER TABLE uts.third_party_consents ADD COLUMN service_account_id text;
--> statement-breakpoint
ALTER TABLE uts.third_party_consents
  ADD CONSTRAINT third_party_consents_service_account_id_check
  CHECK (service_account_id IS NULL OR (length(service_account_id) BETWEEN 1 AND 128 AND service_account_id LIKE 'bot-sa-%'))
  NOT VALID;
--> statement-breakpoint
GRANT INSERT (service_account_id) ON uts.third_party_consents TO uts_app;
--> statement-breakpoint
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.authorization_codes IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt >= 20 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.1);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
ALTER TABLE uts.authorization_codes ADD COLUMN service_account_id text;
--> statement-breakpoint
ALTER TABLE uts.authorization_codes
  ADD CONSTRAINT authorization_codes_service_account_id_check
  CHECK (service_account_id IS NULL OR (length(service_account_id) BETWEEN 1 AND 128 AND service_account_id LIKE 'bot-sa-%'))
  NOT VALID;
--> statement-breakpoint
GRANT INSERT (service_account_id) ON uts.authorization_codes TO uts_app;
--> statement-breakpoint
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.third_party_grant_families IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt >= 20 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.1);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
ALTER TABLE uts.third_party_grant_families ADD COLUMN service_account_id text;
--> statement-breakpoint
ALTER TABLE uts.third_party_grant_families
  ADD CONSTRAINT third_party_grant_families_service_account_id_check
  CHECK (service_account_id IS NULL OR (length(service_account_id) BETWEEN 1 AND 128 AND service_account_id LIKE 'bot-sa-%'))
  NOT VALID;
--> statement-breakpoint
GRANT INSERT (service_account_id) ON uts.third_party_grant_families TO uts_app;
