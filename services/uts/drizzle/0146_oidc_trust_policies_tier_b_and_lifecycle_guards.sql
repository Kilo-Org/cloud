SET LOCAL ROLE uts_owner;
--> statement-breakpoint
ALTER TABLE uts.oidc_trust_policies
  ADD COLUMN IF NOT EXISTS gate_pass_id uuid;
--> statement-breakpoint
ALTER TABLE uts.oidc_trust_policies
  ADD COLUMN IF NOT EXISTS gate_pass_action uts.gated_action NOT NULL DEFAULT 'oidc_policy_create'::uts.gated_action;
--> statement-breakpoint
ALTER TABLE uts.oidc_trust_policies
  DROP CONSTRAINT IF EXISTS oidc_trust_policies_gate_pass_action_check;
--> statement-breakpoint
ALTER TABLE uts.oidc_trust_policies
  ADD CONSTRAINT oidc_trust_policies_gate_pass_action_check
  CHECK (gate_pass_action = 'oidc_policy_create'::uts.gated_action);
--> statement-breakpoint
ALTER TABLE uts.oidc_trust_policies
  DROP CONSTRAINT IF EXISTS oidc_trust_policies_gate_pass_key;
--> statement-breakpoint
ALTER TABLE uts.oidc_trust_policies
  ADD CONSTRAINT oidc_trust_policies_gate_pass_key UNIQUE (gate_pass_id);
--> statement-breakpoint
ALTER TABLE uts.oidc_trust_policies
  DROP CONSTRAINT IF EXISTS oidc_trust_policies_gate_pass_fkey;
--> statement-breakpoint
ALTER TABLE uts.oidc_trust_policies
  ADD CONSTRAINT oidc_trust_policies_gate_pass_fkey
  FOREIGN KEY (gate_pass_id, created_by, gate_pass_action)
  REFERENCES uts.gate_passes (id, account_id, action)
  ON DELETE SET NULL (gate_pass_id);
--> statement-breakpoint
GRANT INSERT (gate_pass_id) ON uts.oidc_trust_policies TO uts_app;
--> statement-breakpoint
CREATE TRIGGER oidc_trust_policies_fresh_gate BEFORE INSERT ON uts.oidc_trust_policies
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.require_fresh_credential_gate();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION uts.check_oidc_policy_lifecycle_evidence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  verb text;
BEGIN
  IF TG_OP = 'UPDATE'
    AND OLD.status = NEW.status
    AND OLD.status = 'active'
    AND NEW.last_used_at IS NOT NULL
    AND isfinite(NEW.last_used_at)
    AND NEW.last_used_at >= OLD.created_at
    AND (OLD.last_used_at IS NULL OR NEW.last_used_at > OLD.last_used_at)
    AND NEW.last_used_at <= now()
    AND (to_jsonb(NEW) - 'last_used_at') = (to_jsonb(OLD) - 'last_used_at') THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'INSERT' THEN
    verb := 'created';
  ELSIF OLD.status <> 'revoked' AND NEW.status = 'revoked' AND NEW.revoked_at = now()
    AND (to_jsonb(NEW) - 'status' - 'revoked_at' - 'revoked_by')
      = (to_jsonb(OLD) - 'status' - 'revoked_at' - 'revoked_by') THEN
    verb := 'revoked';
  END IF;

  IF verb IS NULL THEN
    RAISE EXCEPTION 'invalid oidc trust policy lifecycle change' USING ERRCODE = '23514';
  END IF;

  IF verb = 'created' THEN
    IF NOT EXISTS (
      SELECT 1 FROM uts.audit_events AS event
      WHERE event.created_at = now() AND event.txid = pg_current_xact_id()
        AND event.shard = ANY (ARRAY[0,1,2,3,4,5,6,7]::smallint[])
        AND event.event_type = 'ai.kilo.uts.oidc_policy.created'
        AND event.event #>> ARRAY['data','attributes','policyId'] = NEW.id::text
        AND event.event #>> ARRAY['data','attributes','gatePassId'] = NEW.gate_pass_id::text
        AND event.event #>> ARRAY['data','outcome'] = 'success'
    ) THEN
      RAISE EXCEPTION 'OIDC trust policy creation needs an audit event' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF NOT EXISTS (
      SELECT 1 FROM uts.audit_events AS event
      WHERE event.created_at = now() AND event.txid = pg_current_xact_id()
        AND event.shard = ANY (ARRAY[0,1,2,3,4,5,6,7]::smallint[])
        AND event.event_type = 'ai.kilo.uts.oidc_policy.revoked'
        AND event.event #>> ARRAY['data','attributes','policyId'] = NEW.id::text
        AND event.event #>> ARRAY['data','outcome'] = 'success'
    ) THEN
      RAISE EXCEPTION 'OIDC trust policy revocation needs an audit event' USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM uts.revocations AS entry
      WHERE entry.kind = 'grant' AND entry.subject_id = NEW.id::text
        AND entry.feed_expires_at >= NEW.revoked_at + interval '15 minutes'
    ) THEN
      RAISE EXCEPTION 'OIDC trust policy revocation needs a feed entry' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_oidc_policy_lifecycle_evidence() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER oidc_trust_policies_lifecycle_evidence
  AFTER INSERT OR UPDATE ON uts.oidc_trust_policies DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.check_oidc_policy_lifecycle_evidence();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION uts.guard_browser_session_retention() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF greatest(least(OLD.idle_expires_at, OLD.expires_at, coalesce(OLD.revoked_at, 'infinity')),
      coalesce(OLD.cleanup_kept_at, '-infinity')) >= now() - interval '1 day'
    OR EXISTS (
      SELECT 1 FROM uts.gate_passes AS pass WHERE pass.browser_session_id = OLD.id AND (
        EXISTS (SELECT 1 FROM uts.passkey_credentials AS row WHERE row.gate_pass_id = pass.id)
        OR EXISTS (SELECT 1 FROM uts.personal_access_tokens AS row WHERE row.gate_pass_id = pass.id)
        OR EXISTS (SELECT 1 FROM uts.org_bot_keys AS row WHERE row.gate_pass_id = pass.id)
        OR EXISTS (SELECT 1 FROM uts.oidc_trust_policies AS row WHERE row.gate_pass_id = pass.id)
        OR EXISTS (SELECT 1 FROM uts.ci_trust_policies AS row WHERE row.gate_pass_id = pass.id)
        OR EXISTS (SELECT 1 FROM uts.third_party_consents AS row WHERE row.gate_pass_id = pass.id)
        OR EXISTS (SELECT 1 FROM uts.device_codes AS row WHERE row.gate_pass_id = pass.id)
        OR EXISTS (SELECT 1 FROM uts.sign_in_methods AS row WHERE row.gate_pass_id = pass.id)
        OR EXISTS (SELECT 1 FROM uts.sign_in_flows AS row WHERE row.gate_pass_id = pass.id)
      )
    ) THEN
    RAISE EXCEPTION 'a retained browser session cannot be deleted' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END;
$$;
