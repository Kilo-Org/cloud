SET LOCAL ROLE uts_owner;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
-- Swap all four checks without queuing live traffic behind the exclusive locks. A failed
-- attempt releases every lock before retrying. The previous checks already imply the new ones.
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.authorization_codes, uts.device_codes, uts.refresh_grants, uts.third_party_grant_families
        IN ACCESS EXCLUSIVE MODE NOWAIT;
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
ALTER TABLE uts.authorization_codes
  DROP CONSTRAINT authorization_codes_selected_sso_shape,
  ADD CONSTRAINT authorization_codes_selected_sso_shape
    CHECK (num_nulls(selected_sso_connection, selected_sso_organization, selected_sso_activation) = ANY (ARRAY[0, 3])) NOT VALID;
--> statement-breakpoint
ALTER TABLE uts.device_codes
  DROP CONSTRAINT device_codes_selected_sso_shape,
  ADD CONSTRAINT device_codes_selected_sso_shape
    CHECK (
      (num_nulls(selected_sso_connection, selected_sso_organization, selected_sso_activation) = 3
        OR (client_id::text NOT LIKE 'https://%'
          AND status = ANY (ARRAY['approved'::uts.device_code_status, 'consumed'::uts.device_code_status])
          AND num_nulls(selected_sso_connection, selected_sso_organization, selected_sso_activation) = 0))
      AND (client_id::text NOT LIKE 'https://%' OR org_id IS NULL)
    ) NOT VALID;
--> statement-breakpoint
ALTER TABLE uts.refresh_grants
  DROP CONSTRAINT refresh_grants_selected_sso_shape,
  ADD CONSTRAINT refresh_grants_selected_sso_shape
    CHECK (num_nulls(selected_sso_connection, selected_sso_organization, selected_sso_activation) = ANY (ARRAY[0, 3])) NOT VALID;
--> statement-breakpoint
ALTER TABLE uts.third_party_grant_families
  DROP CONSTRAINT third_party_selected_sso_shape,
  ADD CONSTRAINT third_party_selected_sso_shape
    CHECK (num_nulls(selected_sso_browser_session_id, selected_sso_connection, selected_sso_organization) = ANY (ARRAY[0, 3])) NOT VALID;
