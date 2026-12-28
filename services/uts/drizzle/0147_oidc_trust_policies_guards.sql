SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Bind new OIDC trust policies to a fresh, single-use Tier B gate pass owned by the creator,
-- matching the guards on uts.org_bot_keys and uts.personal_access_tokens. Existing rows keep a
-- NULL gate_pass_id (the unique constraint and composite FK admit NULLs).
ALTER TABLE uts.oidc_trust_policies
  ADD COLUMN IF NOT EXISTS gate_pass_id uuid;
--> statement-breakpoint
ALTER TABLE uts.oidc_trust_policies
  ADD COLUMN IF NOT EXISTS gate_pass_action uts.gated_action NOT NULL DEFAULT 'oidc_policy_create'::uts.gated_action;
--> statement-breakpoint
ALTER TABLE uts.oidc_trust_policies
  ADD CONSTRAINT oidc_trust_policies_gate_pass_action_check
  CHECK (gate_pass_action = 'oidc_policy_create'::uts.gated_action);
--> statement-breakpoint
ALTER TABLE uts.oidc_trust_policies
  ADD CONSTRAINT oidc_trust_policies_gate_pass_key UNIQUE (gate_pass_id);
--> statement-breakpoint
ALTER TABLE uts.oidc_trust_policies
  ADD CONSTRAINT oidc_trust_policies_gate_pass_fkey
  FOREIGN KEY (gate_pass_id, created_by, gate_pass_action)
  REFERENCES uts.gate_passes (id, account_id, action)
  ON DELETE SET NULL (gate_pass_id);
--> statement-breakpoint
GRANT INSERT (gate_pass_id) ON uts.oidc_trust_policies TO uts_app;
--> statement-breakpoint
DROP TRIGGER IF EXISTS oidc_trust_policies_fresh_gate ON uts.oidc_trust_policies;
--> statement-breakpoint
CREATE TRIGGER oidc_trust_policies_fresh_gate BEFORE INSERT ON uts.oidc_trust_policies
  FOR EACH ROW WHEN (current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.require_fresh_credential_gate();
--> statement-breakpoint

-- Extend credential lifecycle evidence to OIDC trust policies: creation needs the same-
-- transaction created audit event and credential_created notice, revocation needs now() and a
-- grant revocation feed entry, and display-only last_used_at updates only move forward.
CREATE OR REPLACE FUNCTION uts.check_credential_lifecycle_evidence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  credential_kind text := CASE TG_TABLE_NAME
    WHEN 'personal_access_tokens' THEN 'pat'
    WHEN 'org_bot_keys' THEN 'bot_key'
    ELSE 'oidc_policy'
  END;
  id_field text := CASE credential_kind
    WHEN 'pat' THEN 'patId'
    WHEN 'bot_key' THEN 'botKeyId'
    ELSE 'policyId'
  END;
  verb text;
  stored_event record;
BEGIN
  IF TG_OP = 'UPDATE'
    AND (
      (TG_TABLE_NAME IN ('personal_access_tokens', 'org_bot_keys')
        AND OLD.status = NEW.status
        AND OLD.status::text IN ('active', 'kept', 'flagged'))
      OR (TG_TABLE_NAME = 'oidc_trust_policies'
        AND OLD.status = 'active' AND NEW.status = 'active')
    )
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
  ELSIF OLD.status <> 'revoked' AND NEW.status = 'revoked' AND NEW.revoked_at = now() THEN
    verb := 'revoked';
  ELSIF credential_kind = 'bot_key' THEN
    IF OLD.status IN ('active', 'kept') AND NEW.status = 'flagged' AND NEW.flagged_at = now()
      AND NEW.kept_at IS NULL AND NEW.kept_by IS NULL THEN
      verb := 'flagged';
    ELSIF OLD.status = 'flagged' AND NEW.status = 'kept' AND NEW.kept_at = now() THEN
      verb := 'kept';
    END IF;
  END IF;

  IF verb IS NULL THEN
    RAISE EXCEPTION 'invalid credential lifecycle change' USING ERRCODE = '23514';
  END IF;

  SELECT event.event_id, event.account_id INTO stored_event FROM uts.audit_events AS event
  WHERE event.created_at = now() AND event.txid = pg_current_xact_id()
    AND event.shard = ANY (ARRAY[0,1,2,3,4,5,6,7]::smallint[])
    AND ((event.event_type = 'ai.kilo.uts.' || credential_kind || '.' || verb
      AND event.event #>> ARRAY['data', 'attributes', id_field] = NEW.id::text)
      OR (credential_kind = 'pat' AND verb = 'revoked' AND event.account_id = (to_jsonb(NEW) ->> 'account_id')
        AND event.event_type IN ('ai.kilo.uts.subject.revoked', 'ai.kilo.uts.api_credentials.revoked')))
    AND (verb <> 'kept' OR event.account_id = (to_jsonb(NEW) ->> 'kept_by'))
    AND (
      credential_kind <> 'oidc_policy'
      OR (verb = 'created' AND event.account_id = (to_jsonb(NEW) ->> 'created_by'))
      OR (verb = 'revoked' AND event.account_id = (to_jsonb(NEW) ->> 'revoked_by'))
    )
    AND event.event #>> '{data,outcome}' = 'success';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'credential lifecycle change needs an audit event' USING ERRCODE = '23514';
  END IF;

  IF verb = 'created' AND NOT EXISTS (
    SELECT 1 FROM uts.notices AS notice
    WHERE notice.audit_event_id = stored_event.event_id AND notice.kind = 'credential_created'
      AND notice.account_id = stored_event.account_id AND notice.created_at = now()
      AND notice.details ->> id_field = NEW.id::text
      AND (credential_kind <> 'oidc_policy' OR notice.details ->> 'credential' = 'oidc_policy')
  ) THEN
    RAISE EXCEPTION 'credential creation needs a notice' USING ERRCODE = '23514';
  END IF;
  IF verb = 'revoked' AND NOT EXISTS (
    SELECT 1 FROM uts.revocations AS entry
    WHERE entry.kind = (CASE WHEN credential_kind = 'oidc_policy' THEN 'grant' ELSE credential_kind END)::uts.revocation_kind
      AND entry.subject_id = NEW.id::text
      AND entry.feed_expires_at >= NEW.revoked_at + interval '15 minutes'
      AND (credential_kind <> 'oidc_policy' OR entry.revoked_at = NEW.revoked_at)
  ) THEN
    RAISE EXCEPTION 'credential revocation needs a feed entry' USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_credential_lifecycle_evidence() FROM PUBLIC;
--> statement-breakpoint
DROP TRIGGER IF EXISTS oidc_trust_policies_lifecycle_evidence ON uts.oidc_trust_policies;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER oidc_trust_policies_lifecycle_evidence
  AFTER INSERT OR UPDATE ON uts.oidc_trust_policies DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.check_credential_lifecycle_evidence();
--> statement-breakpoint

-- Retain browser sessions referenced by OIDC policy gate passes, as sibling credential tables do.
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
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_browser_session_retention() FROM PUBLIC;
--> statement-breakpoint
RESET ROLE;
