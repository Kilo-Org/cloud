-- The organization mirror and its 2PC holds leave the identity store: Web is the sole source of
-- truth for organization authorization, and UTS asks it live (`web:uts-sso.resolve`,
-- `web:uts-orgs.list`). Nothing here reads the seven mirror tables any more, so this migration
-- removes every routine, trigger, view and grant that named them, narrows the two transitional
-- WorkOS columns to their text connection ids, and drops the tables themselves. Nothing is
-- dropped with CASCADE: each remaining dependency is named below, so an object this list misses
-- fails the migration.
SET LOCAL ROLE uts_owner;
--> statement-breakpoint
-- Acquire ACCESS EXCLUSIVE locks on every surviving relation this migration touches (`accounts`
-- via the `org_memberships` FK drop, `subject_tombstones`, `sign_in_flows`, `sign_in_methods`)
-- up front in one `NOWAIT` call inside a savepointed retry loop. On any contention (`55P03`), the
-- subtransaction rolls back every lock immediately so this migration can neither deadlock with a
-- live transaction nor queue ahead of incoming sign-in traffic.
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.accounts, uts.subject_tombstones, uts.sign_in_flows, uts.sign_in_methods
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
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DROP TRIGGER subject_tombstones_clear_absent_membership_receipts ON uts.subject_tombstones;
--> statement-breakpoint
DROP FUNCTION uts.clear_deleted_absent_membership_receipts();
--> statement-breakpoint

-- The transitional fill triggers copied the text ids out of the mirror columns. The columns go, so
-- the triggers have nothing left to read.
DROP TRIGGER fill_flow_workos_ids ON uts.sign_in_flows;
--> statement-breakpoint
DROP FUNCTION uts.fill_flow_workos_ids();
--> statement-breakpoint
-- The activation pin and the organization hold fence both read the mirror. A flow now names its
-- own WorkOS connection, and the worker writes `selected_sso_activation` itself, so the pin has
-- nothing to fill in; no organization hold remains to fence a callback against.
DROP TRIGGER pin_selected_sso_activation ON uts.sign_in_flows;
--> statement-breakpoint
DROP FUNCTION uts.pin_selected_sso_activation();
--> statement-breakpoint
DROP TRIGGER sign_in_flows_fence_workos_organization_hold ON uts.sign_in_flows;
--> statement-breakpoint
DROP FUNCTION uts.fence_workos_callback_during_organization_hold();
--> statement-breakpoint
DROP TRIGGER fill_method_workos_id ON uts.sign_in_methods;
--> statement-breakpoint
DROP FUNCTION uts.fill_method_workos_id();
--> statement-breakpoint

-- The method proof compares the flow's own text connection id with the method's, with no mirror
-- uuid arm. The trigger loses that column from its `UPDATE OF` list as well.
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
      AND f.workos_connection_id IS NOT DISTINCT FROM NEW.workos_connection_id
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

-- The browser session's WorkOS provenance comes only from its own new sign-in flow, compared on
-- the flow's text id; the mirror join is gone.
CREATE OR REPLACE FUNCTION uts.guard_browser_selected_sso_proof() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF num_nonnulls(OLD.sso_connection_id, OLD.sso_organization_id, OLD.selected_sso_activation) <> 0
    OR NOT EXISTS (
      SELECT 1 FROM uts.browser_sessions AS session
      JOIN uts.sign_in_flows AS flow ON flow.workos_connection_id = NEW.sso_connection_id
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

-- Routine whose whole body named a dropped table.
DROP FUNCTION uts.organization_authority_unheld(uuid);
--> statement-breakpoint

-- The replica view lists the method's remaining columns; it is dropped and rebuilt because
-- PostgreSQL cannot remove a column from a view in place.
DROP VIEW uts_read.sign_in_methods;
--> statement-breakpoint

-- The seven organization mirror tables, children first. Dropping each removes its indexes,
-- triggers, policies and grants.
DROP TABLE uts.web_organization_authority_domains;
--> statement-breakpoint
DROP TABLE uts.web_organization_authority_holds;
--> statement-breakpoint
DROP TABLE uts.absent_membership_receipts;
--> statement-breakpoint
DROP TABLE uts.org_memberships;
--> statement-breakpoint
DROP TABLE uts.org_sso_policies;
--> statement-breakpoint
DROP TABLE uts.sso_connections;
--> statement-breakpoint
DROP TABLE uts.sso_domains;
--> statement-breakpoint
DROP FUNCTION uts.guard_organization_domain_release();
--> statement-breakpoint

-- Every trigger that ran these routines was on a dropped table, and no remaining routine calls
-- them: each one guarded a mirror row, ended the grants of a mirrored membership, or stamped the
-- mirror's selected activation. With the tables gone they can never fire again.
DROP FUNCTION IF EXISTS uts.guard_membership_version();
--> statement-breakpoint
DROP FUNCTION IF EXISTS uts.guard_membership_evidence();
--> statement-breakpoint
DROP FUNCTION IF EXISTS uts.end_removed_member_workflow_grants();
--> statement-breakpoint
DROP FUNCTION IF EXISTS uts.end_removed_member_sandbox_grants();
--> statement-breakpoint
DROP FUNCTION IF EXISTS uts.guard_sso_policy_version();
--> statement-breakpoint
DROP FUNCTION IF EXISTS uts.guard_active_sso_connection_owner();
--> statement-breakpoint
DROP FUNCTION IF EXISTS uts.guard_sso_domain_withdrawal();
--> statement-breakpoint
DROP FUNCTION IF EXISTS uts.guard_organization_hold_lifecycle();
--> statement-breakpoint
DROP FUNCTION IF EXISTS uts.rotate_selected_sso_activation();
--> statement-breakpoint

ALTER TABLE "uts"."sign_in_flows" DROP CONSTRAINT "sign_in_flows_sso_shape";
--> statement-breakpoint
ALTER TABLE "uts"."sign_in_methods" DROP CONSTRAINT "sign_in_methods_sso_shape";
--> statement-breakpoint
DROP INDEX "uts"."sign_in_flows_sso_connection_idx";
--> statement-breakpoint
ALTER TABLE "uts"."sign_in_flows" DROP COLUMN "sso_connection_id";
--> statement-breakpoint
ALTER TABLE "uts"."sign_in_methods" DROP COLUMN "sso_connection_id";
--> statement-breakpoint
ALTER TABLE "uts"."sign_in_flows" ADD CONSTRAINT "sign_in_flows_sso_shape" CHECK (((provider = 'workos'::uts.sign_in_provider) = (workos_connection_id IS NOT NULL)));
--> statement-breakpoint
ALTER TABLE "uts"."sign_in_methods" ADD CONSTRAINT "sign_in_methods_sso_shape" CHECK (((provider = 'workos'::uts.sign_in_provider) = (workos_connection_id IS NOT NULL)));
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER sign_in_method_proof
  AFTER INSERT OR UPDATE OF verified_email, workos_connection_id ON uts.sign_in_methods DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.check_sign_in_method_proof();
--> statement-breakpoint

CREATE VIEW uts_read.sign_in_methods AS
  SELECT id, account_id, provider, verified_email, added_at, last_used_at
  FROM uts.sign_in_methods;
--> statement-breakpoint
GRANT SELECT ON uts_read.sign_in_methods TO uts_reader;
--> statement-breakpoint

DROP TYPE "uts"."membership_status";
--> statement-breakpoint
DROP TYPE "uts"."org_role";
--> statement-breakpoint
DROP TYPE "uts"."sso_connection_status";
--> statement-breakpoint
DROP TYPE "uts"."sso_domain_status";
--> statement-breakpoint
DROP TYPE "uts"."sso_enforcement";
