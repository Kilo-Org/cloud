SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Expand-and-contract: accept either legacy plaintext `workosEmail` or the SHA-256 hex digest
-- `workosEmailSha256` of the account's primary address so zero-downtime deploys can switch
-- writers to the hashed attribute without breaking in-flight or rolling workers.
CREATE OR REPLACE FUNCTION uts.is_current_workos_relink(p_account text, p_connection text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM uts.accounts AS target
    JOIN uts.audit_events AS event ON event.account_id = target.id AND event.created_at = now()
      AND event.txid = pg_current_xact_id() AND event.event_type = 'ai.kilo.uts.workos_relink.synced'
      AND event.event #>> '{data,attributes,workosAdded}' = 'true'
      AND event.event #>> '{data,attributes,workosConnectionId}' = p_connection
      AND (
        event.event #>> '{data,attributes,workosEmail}' = target.primary_email
        OR event.event #>> '{data,attributes,workosEmailSha256}'
          = encode(sha256(convert_to(target.primary_email::text, 'UTF8')), 'hex')
      )
    WHERE target.id = p_account AND target.imported_at IS NOT NULL
  )
$$;
--> statement-breakpoint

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
    IF NEW.provider_flow_hash IS NULL AND NEW.gate_pass_id IS NULL AND NEW.email_code_id IS NULL
      AND NEW.verified_email = NEW.provider_subject AND EXISTS (
      SELECT 1 FROM uts.subject_operations AS receipt
      JOIN uts.accounts AS a ON a.id = receipt.target AND a.primary_email = NEW.provider_subject
        AND a.imported_at IS NOT NULL
      JOIN uts.audit_events AS event ON event.account_id = receipt.target AND event.created_at = now()
        AND event.txid = pg_current_xact_id() AND event.event_type = 'ai.kilo.uts.credential_reset.synced'
        AND event.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
        AND event.event #>> '{data,attributes,mailboxAdded}' = 'true'
      WHERE receipt.target = NEW.account_id AND receipt.operation = 'credential_reset_sync'
        AND receipt.created_at = now()
        AND receipt.credential_target_ref = sha256(convert_to('identity:email:' || NEW.provider_subject, 'UTF8'))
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
  IF TG_OP = 'INSERT' AND NEW.provider = 'workos' AND NEW.legacy_credential_ref IS NULL
    AND NEW.verified_email IS NULL
    AND NEW.provider_flow_hash IS NULL AND NEW.gate_pass_id IS NULL AND NEW.email_code_id IS NULL
    AND EXISTS (
      SELECT 1 FROM uts.subject_operations AS receipt
      JOIN uts.accounts AS a ON a.id = receipt.target AND a.imported_at IS NOT NULL
      JOIN uts.audit_events AS event ON event.account_id = receipt.target AND event.created_at = now()
        AND event.txid = pg_current_xact_id() AND event.event_type = 'ai.kilo.uts.workos_relink.synced'
        AND event.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
        AND event.event #>> '{data,attributes,workosAdded}' = 'true'
        AND event.event #>> '{data,attributes,workosConnectionId}' = NEW.workos_connection_id
        AND (
          event.event #>> '{data,attributes,workosEmail}' = a.primary_email
          OR event.event #>> '{data,attributes,workosEmailSha256}'
            = encode(sha256(convert_to(a.primary_email::text, 'UTF8')), 'hex')
        )
      WHERE receipt.target = NEW.account_id AND receipt.operation = 'workos_relink_sync'
        AND receipt.created_at = now()
        AND receipt.credential_target_ref = sha256(convert_to('identity:workos:' || NEW.provider_subject, 'UTF8'))
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a sign-in method requires an exact consumed proof or a trusted import receipt'
    USING ERRCODE = '23514', CONSTRAINT = 'sign_in_method_proof';
END
$$;
