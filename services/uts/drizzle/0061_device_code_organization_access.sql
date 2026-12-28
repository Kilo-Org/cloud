SET LOCAL ROLE uts_owner;
--> statement-breakpoint
-- A first-party device code names the organization its grant acts in (`org`). Its approval
-- records the SSO proof the redemption and every refresh re-check.
GRANT INSERT (org_id) ON uts.device_codes TO uts_app;
--> statement-breakpoint
GRANT UPDATE (selected_sso_connection, selected_sso_organization, selected_sso_activation) ON uts.device_codes TO uts_app;
--> statement-breakpoint
-- Account revocation and mailbox moves settle device codes as the import role, which clears the
-- proof with the rest of the approval.
GRANT UPDATE (selected_sso_connection, selected_sso_organization, selected_sso_activation) ON uts.device_codes TO uts_import;
--> statement-breakpoint
-- The proof is a fact of the approval, frozen once recorded: only the pending -> approved
-- transition records it, and only the approved -> denied transition of a revocation clears it.
CREATE FUNCTION uts.guard_device_selected_sso() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.status = 'pending' AND NEW.status = 'approved' THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'approved' AND NEW.status = 'denied'
    AND num_nulls(NEW.selected_sso_connection, NEW.selected_sso_organization,
      NEW.selected_sso_activation) = 3
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a device selected-organization proof is recorded only on approval'
    USING ERRCODE = '23514', CONSTRAINT = 'device_selected_sso';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_device_selected_sso() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER device_codes_guard_selected_sso
  BEFORE UPDATE OF selected_sso_connection, selected_sso_organization, selected_sso_activation
  ON uts.device_codes
  FOR EACH ROW
  WHEN ((OLD.selected_sso_connection, OLD.selected_sso_organization, OLD.selected_sso_activation)
      IS DISTINCT FROM
      (NEW.selected_sso_connection, NEW.selected_sso_organization, NEW.selected_sso_activation)
    AND current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.guard_device_selected_sso();
--> statement-breakpoint
