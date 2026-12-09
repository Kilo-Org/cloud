SET LOCAL ROLE uts_owner;
--> statement-breakpoint
-- A first-party device code names the organization its grant acts in (`org`). Its approval
-- records the SSO proof the redemption and every refresh re-check.
GRANT INSERT (org_id) ON uts.device_codes TO uts_app;
--> statement-breakpoint
GRANT UPDATE (selected_sso_connection, selected_sso_organization, selected_sso_activation) ON uts.device_codes TO uts_app;
--> statement-breakpoint
-- The proof is a fact of the approval, frozen once recorded: a later statement can neither set it
-- on a decided row nor overwrite the proof the redemption re-checks.
CREATE FUNCTION uts.guard_device_selected_sso() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.status <> 'pending' OR NEW.status <> 'approved' THEN
    RAISE EXCEPTION 'a device selected-organization proof is recorded only on approval'
      USING ERRCODE = '23514', CONSTRAINT = 'device_selected_sso';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_device_selected_sso() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER device_codes_guard_selected_sso
  BEFORE UPDATE OF selected_sso_connection, selected_sso_organization, selected_sso_activation
  ON uts.device_codes
  FOR EACH ROW
  WHEN (current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.guard_device_selected_sso();
--> statement-breakpoint
