SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- The cold-login SSO paths stop reading the organization mirror (PR 2, expand-only). The two
-- transitional triggers below fill the new text ids on rows an old worker writes between this
-- migration and the worker deploy, so both shapes stay valid and no flow or method loses its
-- authority. The flow trigger also fires on an update, so consuming a row an earlier worker
-- inserted with only the mirror uuid fills its text ids before the callback's proof guards read
-- them. PR 4 drops them with the mirror.
--
-- The method trigger also fires when the Web account mirror changes `sso_connection_id` (its
-- import update), so a re-bound WorkOS method keeps the text id its connection names. A statement
-- that writes a new `workos_connection_id` of its own keeps that value.
CREATE FUNCTION uts.fill_method_workos_id() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  next_workos_connection_id text;
BEGIN
  IF NEW.sso_connection_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.sso_connection_id IS NOT DISTINCT FROM OLD.sso_connection_id
      OR NEW.workos_connection_id IS DISTINCT FROM OLD.workos_connection_id THEN
      RETURN NEW;
    END IF;
  ELSIF NEW.workos_connection_id IS NOT NULL THEN
    RETURN NEW;
  END IF;
  SELECT connection.workos_connection_id INTO next_workos_connection_id
    FROM uts.sso_connections AS connection
    WHERE connection.id = NEW.sso_connection_id AND connection.status = 'active';
  IF FOUND THEN
    NEW.workos_connection_id := next_workos_connection_id;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER fill_method_workos_id BEFORE INSERT OR UPDATE OF sso_connection_id ON uts.sign_in_methods
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.fill_method_workos_id();
--> statement-breakpoint

CREATE FUNCTION uts.fill_flow_workos_ids() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.workos_connection_id IS NULL AND NEW.sso_connection_id IS NOT NULL THEN
    SELECT connection.workos_connection_id, connection.workos_organization_id, connection.org_id
      INTO NEW.workos_connection_id, NEW.workos_organization_id, NEW.app_organization_id
      FROM uts.sso_connections AS connection WHERE connection.id = NEW.sso_connection_id;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER fill_flow_workos_ids BEFORE INSERT OR UPDATE ON uts.sign_in_flows
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.fill_flow_workos_ids();
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.fill_method_workos_id(), uts.fill_flow_workos_ids() FROM PUBLIC;
--> statement-breakpoint

-- The pin trigger used to overwrite a flow's activation from its `sso_connection_id`. A flow now
-- names its connection by the WorkOS id, so the pin reads that one and leaves the value the worker
-- wrote: the worker resolves the same marker before it inserts. An old worker still writes only the
-- uuid, which the fill trigger has just copied, so both shapes pin the same marker.
CREATE OR REPLACE FUNCTION uts.pin_selected_sso_activation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.selected_sso_activation IS NULL THEN
    SELECT connection.selected_sso_activation INTO NEW.selected_sso_activation
    FROM uts.sso_connections AS connection
    WHERE connection.status = 'active'
      AND (connection.workos_connection_id = NEW.workos_connection_id
        OR (NEW.workos_connection_id IS NULL AND connection.id = NEW.sso_connection_id));
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

-- The hold fence locates the flow's organization through its own app organization, keeping the
-- mirror join only for a row an old worker wrote before the fill trigger ran. When the flow names a
-- mirrored connection, its rows must agree with that connection: a flow cannot claim one
-- organization while its connection serves another. A WorkOS flow that names no organization at
-- all is malformed: it is refused instead of pinning an unknown lock.
CREATE OR REPLACE FUNCTION uts.fence_workos_callback_during_organization_hold() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  organization_id uuid := NEW.app_organization_id;
  connection_org_id uuid;
  connection_workos_connection_id text;
BEGIN
  IF NEW.sso_connection_id IS NOT NULL THEN
    SELECT connection.org_id, connection.workos_connection_id
      INTO connection_org_id, connection_workos_connection_id
      FROM uts.sso_connections AS connection
      WHERE connection.id = NEW.sso_connection_id FOR SHARE;
    IF FOUND THEN
      IF (NEW.app_organization_id IS NOT NULL AND NEW.app_organization_id <> connection_org_id)
        OR (NEW.workos_connection_id IS NOT NULL
          AND NEW.workos_connection_id <> connection_workos_connection_id) THEN
        RAISE EXCEPTION 'a WorkOS flow disagrees with its connection'
          USING ERRCODE = '23514', CONSTRAINT = 'sign_in_flows_workos_shape';
      END IF;
      organization_id := COALESCE(connection_org_id, organization_id);
    END IF;
  END IF;
  IF organization_id IS NULL THEN
    RAISE EXCEPTION 'a WorkOS flow names no organization'
      USING ERRCODE = '23514', CONSTRAINT = 'sign_in_flows_workos_shape';
  END IF;
  IF NOT uts.organization_authority_unheld(organization_id) THEN
    RAISE EXCEPTION 'Web organization authority is being changed' USING ERRCODE = '40001';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

-- The session's WorkOS provenance still comes only from its own new sign-in flow, now compared on
-- the flow's text ids: no sso_connections join remains. The activation arm stays optional because
-- a personal sign-in through another organization's identity provider records no activation.
CREATE OR REPLACE FUNCTION uts.guard_browser_selected_sso_proof() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF num_nonnulls(OLD.sso_connection_id, OLD.sso_organization_id, OLD.selected_sso_activation) <> 0
    OR NOT EXISTS (
      SELECT 1 FROM uts.browser_sessions AS session
      JOIN uts.sign_in_flows AS flow
        ON COALESCE(flow.workos_connection_id, (
          SELECT connection.workos_connection_id FROM uts.sso_connections AS connection
          WHERE connection.id = flow.sso_connection_id
        )) = NEW.sso_connection_id
      WHERE session.id = OLD.id AND session.xmin = pg_current_xact_id()::xid AND session.created_at = now()
        AND session.token_hash IS NOT NULL AND 'sso' = ANY (session.amr)
        AND flow.provider = 'workos' AND flow.intent = 'sign_in'
        AND flow.xmin = pg_current_xact_id()::xid AND flow.status = 'consumed'
        AND flow.consumed_at = now() AND flow.expires_at > now()
        AND (NEW.selected_sso_activation IS NULL OR (
          NEW.sso_organization_id = flow.workos_organization_id
          AND NEW.selected_sso_activation = flow.selected_sso_activation
        ))
    ) THEN
    RAISE EXCEPTION 'WorkOS session provenance can only be set by its new sign-in flow'
      USING ERRCODE = '23514', CONSTRAINT = 'browser_selected_sso_proof';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

-- A linked WorkOS method is proved by the flow that consumed this transaction, compared on the
-- flow's text id; the rest of the proof is unchanged.
CREATE OR REPLACE FUNCTION uts.check_sign_in_method_proof() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' OR NEW.legacy_credential_ref IS NOT NULL THEN
    IF (TG_OP = 'UPDATE' OR
        (NEW.provider_flow_hash IS NULL AND NEW.email_code_id IS NULL AND NEW.gate_pass_id IS NULL))
      AND EXISTS (
        SELECT 1 FROM uts.account_import_receipts AS receipt
        WHERE receipt.account_id = NEW.account_id AND receipt.provider = NEW.provider
          AND receipt.provider_subject = NEW.provider_subject AND receipt.xid = pg_current_xact_id()
      )
    THEN
      RETURN NEW;
    END IF;
  ELSIF NEW.provider = 'email' THEN
    IF NEW.provider_flow_hash IS NULL AND NEW.gate_pass_id IS NULL AND EXISTS (
      SELECT 1 FROM uts.email_codes AS c
      JOIN uts.accounts AS a ON a.id = NEW.account_id AND a.primary_email = c.email
      WHERE c.id = NEW.email_code_id AND c.purpose = 'sign_in' AND c.status = 'consumed'
        AND c.consumed_at = now() AND c.expires_at > now() AND c.xmin = pg_current_xact_id()::xid
        AND c.email = NEW.verified_email AND c.email::text = NEW.provider_subject AND a.status = 'active'
    ) THEN
      RETURN NEW;
    END IF;
  ELSIF NEW.email_code_id IS NULL AND EXISTS (
    SELECT 1 FROM uts.sign_in_flows AS f JOIN uts.accounts AS a ON a.id = NEW.account_id AND a.status = 'active'
    WHERE f.state_hash = NEW.provider_flow_hash AND f.provider = NEW.provider
      AND COALESCE(f.workos_connection_id, (
        SELECT connection.workos_connection_id FROM uts.sso_connections AS connection
        WHERE connection.id = f.sso_connection_id
      )) IS NOT DISTINCT FROM COALESCE(NEW.workos_connection_id, (
        SELECT connection.workos_connection_id FROM uts.sso_connections AS connection
        WHERE connection.id = NEW.sso_connection_id
      ))
      AND f.method_proof_hash = sha256(convert_to(jsonb_build_array(NEW.provider_subject, NEW.verified_email::text)::text, 'UTF8'))
      AND f.status = 'consumed' AND f.consumed_at = now() AND f.expires_at > now() AND f.xmin = pg_current_xact_id()::xid
      AND f.intent = 'link' AND EXISTS (
        SELECT 1 FROM uts.gate_passes AS g JOIN uts.browser_sessions AS b ON b.id = g.browser_session_id
        WHERE g.id = NEW.gate_pass_id AND g.id = f.gate_pass_id AND b.id = f.link_session_id
          AND g.account_id = a.id AND b.account_id = a.id AND g.tier = 'a' AND g.action = 'method_add'
          AND g.status = 'consumed' AND g.consumed_at = now() AND g.expires_at > now()
          AND g.xmin = pg_current_xact_id()::xid
          AND b.status = 'active' AND b.token_hash IS NOT NULL AND b.idle_expires_at > now() AND b.expires_at > now()
      )
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a sign-in method requires an exact consumed proof or a trusted import receipt'
    USING ERRCODE = '23514', CONSTRAINT = 'sign_in_method_proof';
END
$$;
--> statement-breakpoint
DROP TRIGGER sign_in_method_proof ON uts.sign_in_methods;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER sign_in_method_proof
  AFTER INSERT OR UPDATE OF verified_email, sso_connection_id, workos_connection_id ON uts.sign_in_methods DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.check_sign_in_method_proof();
--> statement-breakpoint

-- The columns the worker writes now. Nothing else on either table changes hands.
GRANT INSERT (workos_connection_id), UPDATE (workos_connection_id) ON uts.sign_in_methods TO uts_app;
--> statement-breakpoint
GRANT SELECT (workos_connection_id), INSERT (workos_connection_id), UPDATE (workos_connection_id) ON uts.sign_in_methods TO uts_import;
--> statement-breakpoint
GRANT INSERT (workos_connection_id, workos_organization_id, app_organization_id, selected_sso_activation) ON uts.sign_in_flows TO uts_app;
