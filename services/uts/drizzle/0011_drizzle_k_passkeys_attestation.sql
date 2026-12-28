SET LOCAL ROLE uts_owner;
--> statement-breakpoint

GRANT INSERT (challenge_hash, ceremony, rp_id, account_id, browser_session_id, user_handle, expires_at),
  UPDATE (status, consumed_at) ON uts.webauthn_challenges TO uts_app;
--> statement-breakpoint
GRANT INSERT (account_id, credential_id, public_key, sign_count, aaguid, transports, backup_eligible, backed_up,
  rp_id, name, user_handle, gate_pass_id), UPDATE (sign_count, backed_up, last_used_at, denied_audited_at)
  ON uts.passkey_credentials TO uts_app;
--> statement-breakpoint
GRANT INSERT (account_id, browser_session_id, purpose, passkey_credential_id, expires_at) ON uts.step_ups TO uts_app;
--> statement-breakpoint
GRANT INSERT (account_id, browser_session_id, device_session_id, tier, action, satisfied_by, expires_at, status, consumed_at),
  UPDATE (status, consumed_at) ON uts.gate_passes TO uts_app;
--> statement-breakpoint
GRANT SELECT, DELETE, INSERT (key_id, public_key, sign_count), UPDATE (sign_count, last_used_at)
  ON uts.app_attest_keys TO uts_app;
--> statement-breakpoint
GRANT SELECT, DELETE, INSERT (code_hash, attestation_type, key_id, claim_id),
  UPDATE (attestation_type, key_id, claim_id, claimed_at, state, settled_at) ON uts.code_attestations TO uts_app;
--> statement-breakpoint
GRANT DELETE ON uts.webauthn_challenges, uts.step_ups TO uts_app;
--> statement-breakpoint

CREATE FUNCTION uts.guard_consumed_proof() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.status::text = 'consumed' AND
    (NEW.status IS DISTINCT FROM OLD.status OR NEW.consumed_at IS DISTINCT FROM OLD.consumed_at)
  THEN
    RAISE EXCEPTION 'a consumed proof cannot be reopened' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_consumed_proof() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER webauthn_challenges_guard_consumed BEFORE UPDATE ON uts.webauthn_challenges
  FOR EACH ROW EXECUTE FUNCTION uts.guard_consumed_proof();
--> statement-breakpoint
CREATE TRIGGER gate_passes_guard_consumed BEFORE UPDATE ON uts.gate_passes
  FOR EACH ROW EXECUTE FUNCTION uts.guard_consumed_proof();
--> statement-breakpoint

CREATE FUNCTION uts.guard_expiring_sign_in_row() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.expires_at >= now() - interval '1 hour' THEN
    RAISE EXCEPTION 'a sign-in row is still within retention' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_expiring_sign_in_row() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER webauthn_challenges_guard_retention BEFORE DELETE ON uts.webauthn_challenges
  FOR EACH ROW WHEN (current_user <> 'uts_owner' AND pg_trigger_depth() = 0)
  EXECUTE FUNCTION uts.guard_expiring_sign_in_row();
--> statement-breakpoint
CREATE TRIGGER step_ups_guard_retention BEFORE DELETE ON uts.step_ups
  FOR EACH ROW WHEN (current_user <> 'uts_owner' AND pg_trigger_depth() = 0)
  EXECUTE FUNCTION uts.guard_expiring_sign_in_row();
--> statement-breakpoint

CREATE FUNCTION uts.guard_runtime_attestation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
  IF current_user = 'uts_owner' OR NOT pg_has_role(current_user, 'uts_app', 'USAGE') THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'app_attest_keys' THEN
    IF TG_OP = 'DELETE' THEN
      IF OLD.last_used_at >= now() - interval '400 days' THEN
        RAISE EXCEPTION 'a live attestation key cannot be deleted' USING ERRCODE = '23514';
      END IF;
      RETURN OLD;
    END IF;
    IF NEW.sign_count <= OLD.sign_count THEN
      RAISE EXCEPTION 'an attestation counter must increase' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF OLD.state <> 'verifying' THEN
      RAISE EXCEPTION 'a settled attestation is immutable' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    IF NEW.state = 'exempt' THEN
      RAISE EXCEPTION 'an attestation cannot be made exempt' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_runtime_attestation() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER code_attestations_guard_runtime BEFORE UPDATE OR DELETE ON uts.code_attestations
  FOR EACH ROW EXECUTE FUNCTION uts.guard_runtime_attestation();
--> statement-breakpoint
CREATE TRIGGER app_attest_keys_guard_runtime BEFORE UPDATE OR DELETE ON uts.app_attest_keys
  FOR EACH ROW EXECUTE FUNCTION uts.guard_runtime_attestation();
