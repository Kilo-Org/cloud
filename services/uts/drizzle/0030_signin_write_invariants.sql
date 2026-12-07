SET LOCAL ROLE uts_owner;
--> statement-breakpoint
ALTER TABLE uts.step_ups ADD COLUMN challenge_hash uts.sha256,
  ADD CONSTRAINT step_ups_challenge_hash_key UNIQUE (challenge_hash);
--> statement-breakpoint
ALTER TABLE uts.passkey_credentials ADD COLUMN last_challenge_hash uts.sha256;
--> statement-breakpoint
ALTER TABLE uts.app_attest_keys ADD COLUMN last_code_hash uts.sha256;
--> statement-breakpoint
GRANT INSERT (challenge_hash) ON uts.step_ups TO uts_app;
--> statement-breakpoint
REVOKE UPDATE (last_used_at) ON uts.passkey_credentials, uts.app_attest_keys FROM uts_app;
--> statement-breakpoint
GRANT UPDATE (last_challenge_hash) ON uts.passkey_credentials TO uts_app;
--> statement-breakpoint
GRANT INSERT (last_code_hash), UPDATE (last_code_hash) ON uts.app_attest_keys TO uts_app;
--> statement-breakpoint

CREATE FUNCTION uts.guard_passkey_counter_use() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.last_challenge_hash IS NULL OR NEW.last_challenge_hash IS NOT DISTINCT FROM OLD.last_challenge_hash
    OR (NEW.sign_count <= OLD.sign_count AND (NEW.sign_count <> 0 OR OLD.sign_count <> 0))
  THEN
    RAISE EXCEPTION 'a passkey use requires a new challenge and a valid counter'
      USING ERRCODE = '23514', CONSTRAINT = 'passkey_counter_use';
  END IF;
  NEW.last_used_at := now();
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_passkey_counter_use() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER passkey_counter_use BEFORE UPDATE OF sign_count, last_challenge_hash ON uts.passkey_credentials
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_passkey_counter_use();
--> statement-breakpoint

CREATE FUNCTION uts.check_step_up_challenge() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.purpose <> 'gate' OR NOT EXISTS (
    SELECT 1 FROM uts.webauthn_challenges AS c
    JOIN uts.browser_sessions AS b ON b.id = c.browser_session_id AND b.account_id = c.account_id
    JOIN uts.accounts AS a ON a.id = b.account_id AND a.status = 'active'
    WHERE c.challenge_hash = NEW.challenge_hash AND c.ceremony = 'step_up' AND c.status = 'consumed'
      AND c.account_id = NEW.account_id AND c.browser_session_id = NEW.browser_session_id
      AND c.consumed_at = NEW.completed_at AND c.expires_at > NEW.completed_at
      AND c.xmin = pg_current_xact_id()::xid
      AND b.status = 'active' AND b.token_hash IS NOT NULL
      AND b.expires_at > NEW.completed_at AND b.idle_expires_at > NEW.completed_at
  ) THEN
    RAISE EXCEPTION 'step-up requires a challenge consumed for its live browser session'
      USING ERRCODE = '23514', CONSTRAINT = 'step_up_challenge';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_step_up_challenge() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER step_up_challenge BEFORE INSERT ON uts.step_ups
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.check_step_up_challenge();
--> statement-breakpoint

CREATE FUNCTION uts.check_step_up_counter() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.passkey_credentials AS p
    JOIN uts.webauthn_challenges AS c ON c.challenge_hash = NEW.challenge_hash AND c.rp_id = p.rp_id
    WHERE p.id = NEW.passkey_credential_id AND p.account_id = NEW.account_id
      AND p.last_challenge_hash = NEW.challenge_hash AND p.last_used_at = NEW.completed_at
      AND p.xmin = pg_current_xact_id()::xid
  ) THEN
    RAISE EXCEPTION 'step-up requires a counter use of the session account passkey'
      USING ERRCODE = '23514', CONSTRAINT = 'step_up_counter';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_step_up_counter() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER step_up_counter BEFORE INSERT ON uts.step_ups
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.check_step_up_counter();
--> statement-breakpoint

CREATE FUNCTION uts.check_step_up_audit() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.audit_events AS audit
    WHERE audit.created_at = now() AND audit.txid = pg_current_xact_id()
      AND audit.shard = ANY(ARRAY[0, 1, 2, 3, 4, 5, 6, 7]::smallint[])
      AND audit.account_id = NEW.account_id AND audit.event_type = 'ai.kilo.uts.step_up.completed'
      AND audit.event #>> '{data,attributes,stepUpId}' = NEW.id::text
      AND audit.event #>> '{data,attributes,sessionId}' = NEW.browser_session_id::text
      AND audit.event #>> '{data,attributes,passkeyId}' = NEW.passkey_credential_id::text
      AND audit.event #>> '{data,attributes,purpose}' = NEW.purpose::text
  ) THEN
    RAISE EXCEPTION 'step-up requires its completion audit'
      USING ERRCODE = '23514', CONSTRAINT = 'step_up_audit';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_step_up_audit() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER step_up_audit AFTER INSERT ON uts.step_ups DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.check_step_up_audit();
--> statement-breakpoint

CREATE FUNCTION uts.guard_sign_in_failure_window() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.window_started_at = now() AND NEW.failures = 1 THEN RETURN NEW; END IF;
  ELSIF OLD.window_started_at > now() - interval '1 hour' THEN
    IF NEW.window_started_at = OLD.window_started_at AND NEW.failures >= OLD.failures THEN RETURN NEW; END IF;
  ELSIF NEW.window_started_at = now() AND NEW.failures = 1 THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a sign-in failure window cannot reset before expiry'
    USING ERRCODE = '23514', CONSTRAINT = 'sign_in_failure_window';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_sign_in_failure_window() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER account_user_code_failure_window BEFORE INSERT OR UPDATE ON uts.account_user_code_failures
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_sign_in_failure_window();
--> statement-breakpoint
CREATE TRIGGER network_user_code_failure_window BEFORE INSERT OR UPDATE ON uts.network_user_code_failures
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_sign_in_failure_window();
--> statement-breakpoint
CREATE TRIGGER network_email_code_failure_window BEFORE INSERT OR UPDATE ON uts.network_email_code_failures
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_sign_in_failure_window();
--> statement-breakpoint

CREATE FUNCTION uts.guard_mailbox_code_windows() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.hour_started_at = now() AND NEW.day_started_at = now() THEN RETURN NEW; END IF;
  ELSIF (
      (NEW.hour_started_at = OLD.hour_started_at AND NEW.sent_in_hour >= OLD.sent_in_hour
        AND NEW.links_in_hour >= OLD.links_in_hour)
      OR (OLD.hour_started_at <= now() - interval '1 hour' AND NEW.hour_started_at = now())
    ) AND (
      (NEW.day_started_at = OLD.day_started_at AND NEW.failures_in_day >= OLD.failures_in_day)
      OR (OLD.day_started_at <= now() - interval '1 day' AND NEW.day_started_at = now())
    ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a mailbox code window cannot reset before expiry'
    USING ERRCODE = '23514', CONSTRAINT = 'mailbox_code_windows';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_mailbox_code_windows() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER mailbox_code_windows BEFORE INSERT OR UPDATE ON uts.email_code_limits
  FOR EACH ROW WHEN (NEW.purpose = 'sign_in' AND current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.guard_mailbox_code_windows();
--> statement-breakpoint

CREATE FUNCTION uts.guard_mailbox_code_stop() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.status <> 'stopped' OR NEW.stopped_until < OLD.stopped_until THEN
    RAISE EXCEPTION 'a mailbox stop cannot be cleared or shortened before expiry'
      USING ERRCODE = '23514', CONSTRAINT = 'mailbox_code_stop';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_mailbox_code_stop() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER mailbox_code_stop BEFORE UPDATE ON uts.email_code_limits
  FOR EACH ROW WHEN (OLD.status = 'stopped' AND OLD.stopped_until > now() AND current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.guard_mailbox_code_stop();
--> statement-breakpoint

CREATE FUNCTION uts.guard_attestation_claim() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.state = 'verifying' THEN
    IF NEW.claimed_at IS DISTINCT FROM now()
      OR (TG_OP = 'UPDATE' AND OLD.claimed_at > now() - interval '15 seconds')
      OR NOT EXISTS (
        SELECT 1 FROM uts.authorization_codes AS c
        WHERE c.code_hash = NEW.code_hash AND c.status = 'issued' AND c.expires_at > now()
          AND c.client_kind = 'first_party'
      )
      OR (NEW.attestation_type = 'app_attest_assertion' AND NOT EXISTS (
        SELECT 1 FROM uts.app_attest_keys AS k WHERE k.key_id = NEW.key_id
      ))
    THEN
      RAISE EXCEPTION 'attestation requires a claim on a live first-party code'
        USING ERRCODE = '23514', CONSTRAINT = 'attestation_claim';
    END IF;
  ELSIF TG_OP <> 'UPDATE'
    OR (NEW.claim_id, NEW.claimed_at, NEW.attestation_type, NEW.key_id)
      IS DISTINCT FROM (OLD.claim_id, OLD.claimed_at, OLD.attestation_type, OLD.key_id)
    OR NEW.settled_at IS DISTINCT FROM now()
  THEN
    RAISE EXCEPTION 'attestation settlement must preserve its claim and proof'
      USING ERRCODE = '23514', CONSTRAINT = 'attestation_claim';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_attestation_claim() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER attestation_claim BEFORE INSERT OR UPDATE ON uts.code_attestations
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_attestation_claim();
--> statement-breakpoint

CREATE FUNCTION uts.stamp_attestation_counter() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.last_used_at := now();
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.stamp_attestation_counter() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER app_attest_key_counter_stamp BEFORE UPDATE OF sign_count ON uts.app_attest_keys
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.stamp_attestation_counter();
--> statement-breakpoint

CREATE FUNCTION uts.check_attestation_key_use() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.app_attest_keys AS k
    WHERE k.key_id = NEW.key_id AND k.xmin = pg_current_xact_id()::xid AND k.last_used_at = NEW.settled_at
      AND k.last_code_hash = NEW.code_hash
      AND CASE NEW.attestation_type
        WHEN 'app_attest_key' THEN k.created_at = NEW.settled_at AND k.sign_count = 0
        WHEN 'app_attest_assertion' THEN k.created_at < NEW.settled_at
        ELSE FALSE
      END
  ) THEN
    RAISE EXCEPTION 'App Attest settlement requires the matching key enrollment or counter advance'
      USING ERRCODE = '23514', CONSTRAINT = 'attestation_key_use';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_attestation_key_use() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER attestation_key_use BEFORE UPDATE ON uts.code_attestations
  FOR EACH ROW WHEN (OLD.state = 'verifying' AND NEW.state = 'attested'
    AND NEW.attestation_type IN ('app_attest_key', 'app_attest_assertion') AND current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.check_attestation_key_use();
--> statement-breakpoint
ALTER TABLE uts.gate_passes ADD COLUMN email_proof_id uuid,
  ADD CONSTRAINT gate_passes_email_proof_key UNIQUE (email_proof_id);
--> statement-breakpoint
ALTER TABLE uts.passkey_credentials ADD COLUMN registration_challenge_hash uts.sha256,
  ADD CONSTRAINT passkey_credentials_registration_challenge_key UNIQUE (registration_challenge_hash);
--> statement-breakpoint
ALTER TABLE uts.device_codes ADD COLUMN approval_source text;
--> statement-breakpoint
GRANT INSERT (email_proof_id) ON uts.gate_passes TO uts_app;
--> statement-breakpoint
GRANT INSERT (registration_challenge_hash) ON uts.passkey_credentials TO uts_app;
--> statement-breakpoint
GRANT UPDATE (approval_source) ON uts.device_codes TO uts_app;
--> statement-breakpoint

CREATE FUNCTION uts.check_passkey_gate_proof() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  methods uts.auth_method[];
BEGIN
  SELECT session.amr INTO methods
  FROM (
    SELECT b.amr, b.auth_time FROM uts.browser_sessions AS b
    WHERE b.id = NEW.browser_session_id AND b.account_id = NEW.account_id AND b.status = 'active'
      AND b.token_hash IS NOT NULL AND b.idle_expires_at > now() AND b.expires_at > now()
    UNION ALL
    SELECT d.amr, d.auth_time FROM uts.device_sessions AS d
    WHERE d.id = NEW.device_session_id AND d.account_id = NEW.account_id AND d.status = 'active'
  ) AS session
  WHERE session.auth_time > now() - interval '10 minutes' AND session.auth_time <= now();

  IF NOT FOUND OR NEW.tier <> 'a' OR NEW.status <> 'open'
    OR NEW.satisfied_by <> '{recent_sign_in,email_code}'::uts.gate_check[]
    OR NOT EXISTS (SELECT 1 FROM uts.accounts WHERE id = NEW.account_id AND status = 'active')
    OR (CASE
      WHEN EXISTS (SELECT 1 FROM uts.passkey_credentials WHERE account_id = NEW.account_id)
        THEN NOT ('passkey' = ANY(methods))
      WHEN EXISTS (SELECT 1 FROM uts.sign_in_methods WHERE account_id = NEW.account_id AND provider = 'workos')
        THEN NOT ('sso' = ANY(methods))
      ELSE FALSE
    END)
    OR NOT EXISTS (
      SELECT 1 FROM uts.email_codes AS c
      WHERE c.id = NEW.email_proof_id AND c.purpose = 'tier_a' AND c.address = 'current'
        AND c.account_id = NEW.account_id AND c.status = 'consumed' AND c.consumed_at = now()
        AND c.expires_at > now() AND c.xmin = pg_current_xact_id()::xid
    )
  THEN
    RAISE EXCEPTION 'a passkey gate requires the strongest recent sign-in and a consumed mailbox proof'
      USING ERRCODE = '23514', CONSTRAINT = 'passkey_gate_proof';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_passkey_gate_proof() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER passkey_gate_proof BEFORE INSERT ON uts.gate_passes
  FOR EACH ROW WHEN (NEW.action = 'passkey_add' AND current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.check_passkey_gate_proof();
--> statement-breakpoint

CREATE FUNCTION uts.check_passkey_gate_audit() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.audit_events AS audit
    WHERE audit.created_at = now() AND audit.txid = pg_current_xact_id()
      AND audit.shard = ANY(ARRAY[0, 1, 2, 3, 4, 5, 6, 7]::smallint[])
      AND audit.account_id = NEW.account_id AND audit.event_type = 'ai.kilo.uts.gate.passed'
      AND audit.event #>> '{data,attributes,gatePassId}' = NEW.id::text
      AND audit.event #>> '{data,attributes,action}' = 'passkey_add'
      AND audit.event #>> '{data,attributes,tier}' = 'a'
  ) THEN
    RAISE EXCEPTION 'a passkey gate requires its audit event'
      USING ERRCODE = '23514', CONSTRAINT = 'passkey_gate_audit';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_passkey_gate_audit() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER passkey_gate_audit AFTER INSERT ON uts.gate_passes DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.action = 'passkey_add' AND current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.check_passkey_gate_audit();
--> statement-breakpoint

CREATE FUNCTION uts.check_passkey_registration_proofs() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.gate_passes AS g
    JOIN uts.webauthn_challenges AS c ON c.browser_session_id = g.browser_session_id
    JOIN uts.browser_sessions AS b ON b.id = g.browser_session_id AND b.account_id = NEW.account_id
    JOIN uts.accounts AS a ON a.id = b.account_id AND a.status = 'active'
    WHERE g.id = NEW.gate_pass_id AND g.tier = 'a' AND g.action = 'passkey_add' AND g.account_id = NEW.account_id
      AND g.status = 'consumed' AND g.consumed_at = now() AND g.expires_at > now()
      AND g.xmin = pg_current_xact_id()::xid
      AND c.challenge_hash = NEW.registration_challenge_hash AND c.ceremony = 'registration'
      AND c.account_id = NEW.account_id AND c.status = 'consumed' AND c.consumed_at = now()
      AND c.expires_at > now() AND c.xmin = pg_current_xact_id()::xid
      AND c.rp_id = NEW.rp_id AND c.user_handle = NEW.user_handle
      AND b.status = 'active' AND b.token_hash IS NOT NULL AND b.idle_expires_at > now() AND b.expires_at > now()
  ) THEN
    RAISE EXCEPTION 'passkey registration requires a gate and challenge consumed for the same session'
      USING ERRCODE = '23514', CONSTRAINT = 'passkey_registration_proofs';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_passkey_registration_proofs() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER passkey_registration_proofs BEFORE INSERT ON uts.passkey_credentials
  FOR EACH ROW WHEN (NEW.gate_pass_id IS NOT NULL AND current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.check_passkey_registration_proofs();
--> statement-breakpoint

CREATE FUNCTION uts.check_passkey_registration_cap() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM 1 FROM uts.accounts WHERE id = NEW.account_id FOR NO KEY UPDATE;
  IF (SELECT count(*) FROM uts.passkey_credentials WHERE account_id = NEW.account_id) >= 20 THEN
    RAISE EXCEPTION 'an account can register at most 20 passkeys'
      USING ERRCODE = '23514', CONSTRAINT = 'passkey_registration_cap';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_passkey_registration_cap() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER passkey_registration_cap BEFORE INSERT ON uts.passkey_credentials
  FOR EACH ROW WHEN (NEW.gate_pass_id IS NOT NULL AND current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.check_passkey_registration_cap();
--> statement-breakpoint

CREATE FUNCTION uts.check_passkey_registration_audit() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.audit_events AS audit
    JOIN uts.notices AS n ON n.audit_event_id = audit.event_id AND n.account_id = NEW.account_id
    WHERE audit.created_at = now() AND audit.txid = pg_current_xact_id()
      AND audit.shard = ANY(ARRAY[0, 1, 2, 3, 4, 5, 6, 7]::smallint[])
      AND audit.account_id = NEW.account_id AND audit.event_type = 'ai.kilo.uts.passkey.registered'
      AND audit.event #>> '{data,attributes,passkeyId}' = NEW.id::text
      AND audit.event #>> '{data,attributes,gatePassId}' = NEW.gate_pass_id::text
      AND n.created_at = now() AND n.kind = 'sign_in_method_changed'
      AND n.details ->> 'change' = 'passkey_added' AND n.details ->> 'passkeyId' = NEW.id::text
  ) THEN
    RAISE EXCEPTION 'passkey registration requires its linked audit and notice'
      USING ERRCODE = '23514', CONSTRAINT = 'passkey_registration_audit';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_passkey_registration_audit() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER passkey_registration_audit AFTER INSERT ON uts.passkey_credentials
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.gate_pass_id IS NOT NULL AND current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.check_passkey_registration_audit();
--> statement-breakpoint

CREATE FUNCTION uts.check_device_approval_proof() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  proof record;
  checks uts.gate_check[];
  methods uts.auth_method[];
BEGIN
  SELECT b.auth_time, b.amr, g.satisfied_by, (
    SELECT max(s.completed_at) FROM uts.step_ups AS s
    WHERE s.account_id = NEW.account_id AND s.browser_session_id = b.id AND s.purpose = 'gate'
      AND s.completed_at > now() - interval '10 minutes' AND s.completed_at <= now() AND s.expires_at > now()
  ) AS step_time INTO proof
  FROM uts.gate_passes AS g
  JOIN uts.browser_sessions AS b ON b.id = g.browser_session_id AND b.account_id = g.account_id
  JOIN uts.accounts AS a ON a.id = g.account_id AND a.status = 'active'
  WHERE g.id = NEW.gate_pass_id AND g.account_id = NEW.account_id AND g.action = 'device_approve'
    AND g.tier = 'b' AND g.status = 'consumed' AND g.expires_at > now()
    AND g.consumed_at = now() AND g.xmin = pg_current_xact_id()::xid
    AND b.status = 'active' AND b.token_hash IS NOT NULL AND b.idle_expires_at > now() AND b.expires_at > now();

  IF FOUND AND NEW.approval_source IN ('typed', 'link') AND OLD.expires_at > now() AND NEW.approved_at = now() THEN
    checks := array_remove(ARRAY[
      CASE WHEN NEW.approval_source = 'typed'
        AND proof.auth_time > now() - interval '10 minutes' AND proof.auth_time <= now()
        THEN 'recent_sign_in'::uts.gate_check END,
      CASE WHEN proof.step_time IS NOT NULL THEN 'passkey'::uts.gate_check END
    ], NULL);
    SELECT ARRAY(
      SELECT DISTINCT method FROM unnest(proof.amr
        || CASE WHEN proof.step_time IS NULL THEN '{}'::uts.auth_method[] ELSE '{passkey}'::uts.auth_method[] END
        || '{device_grant}'::uts.auth_method[]) AS method ORDER BY method
    ) INTO methods;
    IF cardinality(checks) > 0 AND proof.satisfied_by = checks
      AND NEW.auth_time = greatest(proof.auth_time, proof.step_time) AND NEW.amr = methods
    THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'device approval requires a qualifying sign-in or step-up of its session'
    USING ERRCODE = '23514', CONSTRAINT = 'device_approval_proof';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_device_approval_proof() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER device_approval_proof BEFORE UPDATE OF status ON uts.device_codes
  FOR EACH ROW WHEN (OLD.status = 'pending' AND NEW.status = 'approved' AND current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.check_device_approval_proof();
--> statement-breakpoint

CREATE FUNCTION uts.check_device_approval_audit() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.audit_events AS audit
    JOIN uts.notices AS n ON n.audit_event_id = audit.event_id AND n.account_id = NEW.account_id
    WHERE audit.created_at = now() AND audit.txid = pg_current_xact_id()
      AND audit.shard = ANY(ARRAY[0, 1, 2, 3, 4, 5, 6, 7]::smallint[])
      AND audit.account_id = NEW.account_id AND audit.event_type = 'ai.kilo.uts.device_code.approved'
      AND audit.event #>> '{data,attributes,deviceCodeId}' = NEW.id::text
      AND audit.event #>> '{data,attributes,gatePassId}' = NEW.gate_pass_id::text
      AND n.created_at = now() AND n.kind = 'device_sign_in_approved'
  ) THEN
    RAISE EXCEPTION 'device approval requires its linked audit and notice'
      USING ERRCODE = '23514', CONSTRAINT = 'device_approval_audit';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_device_approval_audit() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER device_approval_audit AFTER UPDATE OF status ON uts.device_codes
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD.status = 'pending' AND NEW.status = 'approved' AND current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.check_device_approval_audit();
--> statement-breakpoint

CREATE FUNCTION uts.guard_device_approval_source() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.status <> 'pending' OR NEW.status <> 'approved' THEN
    RAISE EXCEPTION 'a device approval source can only be recorded on approval'
      USING ERRCODE = '23514', CONSTRAINT = 'device_approval_source';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_device_approval_source() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER device_approval_source BEFORE UPDATE OF approval_source ON uts.device_codes
  FOR EACH ROW WHEN (OLD.approval_source IS DISTINCT FROM NEW.approval_source AND current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.guard_device_approval_source();
