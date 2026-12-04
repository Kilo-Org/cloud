SET LOCAL ROLE uts_owner;
--> statement-breakpoint
ALTER TABLE uts.sign_in_flows ADD COLUMN method_proof_hash uts.sha256;
--> statement-breakpoint
ALTER TABLE uts.sign_in_methods ADD COLUMN provider_flow_hash uts.sha256,
  ADD COLUMN email_code_id uuid,
  ADD CONSTRAINT sign_in_methods_provider_flow_key UNIQUE (provider_flow_hash),
  ADD CONSTRAINT sign_in_methods_email_code_key UNIQUE (email_code_id);
--> statement-breakpoint
GRANT UPDATE (method_proof_hash) ON uts.sign_in_flows TO uts_app;
--> statement-breakpoint
GRANT INSERT (provider_flow_hash, email_code_id) ON uts.sign_in_methods TO uts_app;
--> statement-breakpoint

CREATE FUNCTION uts.guard_sign_in_flow_method_proof() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.status <> 'issued' OR NEW.status <> 'consumed' OR OLD.expires_at <= now()
    OR NEW.consumed_at IS DISTINCT FROM now()
  THEN
    RAISE EXCEPTION 'a provider proof must be bound on consumption of a live flow'
      USING ERRCODE = '23514', CONSTRAINT = 'sign_in_flow_method_proof';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_sign_in_flow_method_proof() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER sign_in_flow_method_proof BEFORE UPDATE OF method_proof_hash ON uts.sign_in_flows
  FOR EACH ROW WHEN (OLD.method_proof_hash IS DISTINCT FROM NEW.method_proof_hash AND current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.guard_sign_in_flow_method_proof();
--> statement-breakpoint

CREATE FUNCTION uts.check_sign_in_method_proof() RETURNS trigger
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
      AND f.sso_connection_id IS NOT DISTINCT FROM NEW.sso_connection_id
      AND f.method_proof_hash = sha256(convert_to(jsonb_build_array(NEW.provider_subject, NEW.verified_email::text)::text, 'UTF8'))
      AND f.status = 'consumed' AND f.consumed_at = now() AND f.expires_at > now() AND f.xmin = pg_current_xact_id()::xid
      AND (
        (f.intent = 'link' AND EXISTS (
          SELECT 1 FROM uts.gate_passes AS g JOIN uts.browser_sessions AS b ON b.id = g.browser_session_id
          WHERE g.id = NEW.gate_pass_id AND g.id = f.gate_pass_id AND b.id = f.link_session_id
            AND g.account_id = a.id AND b.account_id = a.id AND g.tier = 'a' AND g.action = 'method_add'
            AND g.status = 'consumed' AND g.consumed_at = now() AND g.expires_at > now()
            AND g.xmin = pg_current_xact_id()::xid
            AND b.status = 'active' AND b.token_hash IS NOT NULL AND b.idle_expires_at > now() AND b.expires_at > now()
        ))
        OR (f.intent = 'sign_in' AND NEW.gate_pass_id IS NULL AND NEW.verified_email = a.primary_email AND (
          (a.created_at = now() AND a.xmin = pg_current_xact_id()::xid)
          OR (NEW.provider = 'workos' AND EXISTS (
            SELECT 1 FROM uts.sso_connections AS sc
            JOIN uts.sso_domains AS d ON d.org_id = sc.org_id AND d.status = 'verified'
            JOIN uts.org_sso_policies AS policy ON policy.org_id = sc.org_id AND policy.enforcement = 'required'
            WHERE sc.id = f.sso_connection_id AND sc.status = 'active'
              AND d.domain = lower(split_part(NEW.verified_email::text, '@', 2))
          ))
        ))
      )
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a sign-in method requires an exact consumed proof or a trusted import receipt'
    USING ERRCODE = '23514', CONSTRAINT = 'sign_in_method_proof';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_sign_in_method_proof() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER sign_in_method_proof
  AFTER INSERT OR UPDATE OF verified_email, sso_connection_id ON uts.sign_in_methods DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.check_sign_in_method_proof();
--> statement-breakpoint

CREATE TRIGGER method_add_gate_proof BEFORE INSERT ON uts.gate_passes
  FOR EACH ROW WHEN (NEW.action = 'method_add' AND current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.check_passkey_gate_proof();
--> statement-breakpoint

CREATE FUNCTION uts.check_method_add_gate_audit() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.audit_events AS audit
    WHERE audit.created_at = now() AND audit.txid = pg_current_xact_id()
      AND audit.shard = ANY(ARRAY[0, 1, 2, 3, 4, 5, 6, 7]::smallint[])
      AND audit.account_id = NEW.account_id AND audit.event_type = 'ai.kilo.uts.gate.passed'
      AND audit.event #>> '{data,outcome}' = 'success'
      AND audit.event #>> '{data,attributes,gatePassId}' = NEW.id::text
      AND audit.event #>> '{data,attributes,action}' = 'method_add'
      AND audit.event #>> '{data,attributes,tier}' = 'a'
  ) THEN
    RAISE EXCEPTION 'a sign-in method linking gate requires its audit event'
      USING ERRCODE = '23514', CONSTRAINT = 'method_add_gate_audit';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_method_add_gate_audit() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER method_add_gate_audit AFTER INSERT ON uts.gate_passes DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.action = 'method_add' AND current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.check_method_add_gate_audit();
