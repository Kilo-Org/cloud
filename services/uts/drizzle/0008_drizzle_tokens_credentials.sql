SET LOCAL ROLE uts_owner;
--> statement-breakpoint

GRANT INSERT (account_id, name, token_hash, last_four, audience, scope, org_id, gate_pass_id, expires_at),
  UPDATE (status, revoked_at, revoke_reason) ON uts.personal_access_tokens TO uts_app;
--> statement-breakpoint
GRANT INSERT (org_id, created_by, name, token_hash, last_four, audience, scope, gate_pass_id, expires_at),
  UPDATE (status, revoked_at, revoked_by, kept_at, kept_by) ON uts.org_bot_keys TO uts_app;
--> statement-breakpoint

-- PostgreSQL requires UPDATE privilege for a locking SELECT. Keep the locking paths
-- narrow instead of granting unrelated writes to accounts or memberships.
CREATE FUNCTION uts.lock_credential_account(p_account_id text, p_pat boolean) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT FROM uts.accounts WHERE id = p_account_id AND p_pat IS TRUE FOR NO KEY UPDATE;
  SELECT FROM uts.accounts WHERE id = p_account_id AND p_pat IS FALSE FOR KEY SHARE;
$$;
--> statement-breakpoint

CREATE FUNCTION uts.lock_credential_member(
  p_org_id uuid, p_account_id text, p_admin boolean, p_check_sso boolean, p_sso boolean
) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
RETURN EXISTS (
  SELECT 1 FROM uts.org_memberships AS member
  LEFT JOIN uts.org_sso_policies AS policy ON policy.org_id = member.org_id
  WHERE member.org_id = p_org_id AND member.account_id = p_account_id AND member.status = 'active'
    AND (NOT p_admin OR member.role IN ('owner', 'admin'))
    AND (NOT p_check_sso OR policy.enforcement IS DISTINCT FROM 'required' OR p_sso)
  FOR SHARE OF member
);
--> statement-breakpoint

GRANT EXECUTE ON FUNCTION uts.lock_credential_account(text, boolean),
  uts.lock_credential_member(uuid, text, boolean, boolean, boolean) TO uts_app;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.lock_credential_account(text, boolean),
  uts.lock_credential_member(uuid, text, boolean, boolean, boolean) FROM PUBLIC;
--> statement-breakpoint

-- A credential may only use a consumed, session-bound pass issued in this transaction.
-- The unique gate_pass_id on each credential table prevents a second use.
CREATE FUNCTION uts.require_fresh_credential_gate() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.gate_passes AS pass
    WHERE pass.id = NEW.gate_pass_id
      AND pass.tier = 'b' AND pass.status = 'consumed'
      AND pass.passed_at = now() AND pass.consumed_at = now() AND pass.expires_at > now()
      AND pass.satisfied_by = uts.tier_b_checks(pass.account_id, pass.browser_session_id, pass.device_session_id)
  ) THEN
    RAISE EXCEPTION 'a new credential needs a fresh consumed tier B pass' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

CREATE TRIGGER personal_access_tokens_fresh_gate BEFORE INSERT ON uts.personal_access_tokens
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.require_fresh_credential_gate();
--> statement-breakpoint
CREATE TRIGGER org_bot_keys_fresh_gate BEFORE INSERT ON uts.org_bot_keys
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.require_fresh_credential_gate();
--> statement-breakpoint

-- App-role lifecycle writes cannot edit history or make an unaudited credential change.
-- Legacy SECURITY DEFINER writers still supply their own effects during the overlap.
CREATE FUNCTION uts.require_credential_effects() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  credential_kind text;
  id_field text;
  verb text;
  stored_event uts.audit_events%ROWTYPE;
  holder record;
BEGIN
  IF TG_TABLE_NAME = 'personal_access_tokens' THEN
    credential_kind := 'pat';
    id_field := 'patId';
  ELSE
    credential_kind := 'bot_key';
    id_field := 'botKeyId';
  END IF;

  IF TG_OP = 'INSERT' THEN
    verb := 'created';
  ELSIF OLD.status <> 'revoked' AND NEW.status = 'revoked' AND NEW.revoked_at = now() THEN
    verb := 'revoked';
  ELSIF credential_kind = 'bot_key' THEN
    IF OLD.status = 'active' AND NEW.status = 'flagged' AND NEW.flagged_at = now() THEN
      verb := 'flagged';
    END IF;
    IF OLD.status = 'flagged' AND NEW.status = 'kept' AND NEW.kept_at = now()
      AND OLD.flagged_at > now() - interval '168 hours' AND OLD.expires_at > now() THEN
      verb := 'kept';
    END IF;
  END IF;

  IF verb IS NULL THEN
    RAISE EXCEPTION 'invalid credential lifecycle change' USING ERRCODE = '23514';
  END IF;

  SELECT event.* INTO stored_event FROM uts.audit_events AS event
  WHERE event.created_at = now() AND event.txid = pg_current_xact_id()
    AND event.shard = ANY (ARRAY[0,1,2,3,4,5,6,7]::smallint[])
    AND ((event.event_type = 'ai.kilo.uts.' || credential_kind || '.' || verb
      AND event.event #>> ARRAY['data', 'attributes', id_field] = NEW.id::text)
      OR (credential_kind = 'pat' AND verb = 'revoked' AND event.account_id = (to_jsonb(NEW) ->> 'account_id')
        AND event.event_type IN ('ai.kilo.uts.subject.revoked', 'ai.kilo.uts.api_credentials.revoked')))
    AND event.event #>> '{data,outcome}' = 'success';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'credential lifecycle change needs an audit event' USING ERRCODE = '23514';
  END IF;

  IF verb = 'created' AND NOT EXISTS (
    SELECT 1 FROM uts.notices AS notice
    WHERE notice.audit_event_id = stored_event.event_id AND notice.kind = 'credential_created'
      AND notice.account_id = stored_event.account_id AND notice.created_at = now()
      AND notice.details ->> id_field = NEW.id::text
  ) THEN
    RAISE EXCEPTION 'credential creation needs a notice' USING ERRCODE = '23514';
  END IF;
  IF verb = 'revoked' AND NOT EXISTS (
    SELECT 1 FROM uts.revocations AS entry
    WHERE entry.kind = credential_kind::uts.revocation_kind AND entry.subject_id = NEW.id::text
      AND entry.feed_expires_at >= NEW.revoked_at + interval '15 minutes'
  ) THEN
    RAISE EXCEPTION 'credential revocation needs a feed entry' USING ERRCODE = '23514';
  END IF;
  IF verb = 'kept' THEN
    SELECT * INTO holder FROM uts.account_session(
      NEW.kept_by, (stored_event.event #>> '{data,attributes,grantId}')::uuid
    );
    IF NOT FOUND OR stored_event.account_id IS DISTINCT FROM NEW.kept_by
      OR NOT uts.org_role_met(NEW.org_id, NEW.kept_by, holder.amr, ARRAY['owner','admin']::uts.org_role[])
      OR coalesce(cardinality(uts.tier_b_checks(
        NEW.kept_by, holder.browser_session_id, holder.device_session_id
      )), 0) = 0 THEN
      RAISE EXCEPTION 'keeping a bot key needs a fresh tier B check' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint

CREATE CONSTRAINT TRIGGER personal_access_tokens_require_effects
  AFTER INSERT OR UPDATE ON uts.personal_access_tokens DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.require_credential_effects();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER org_bot_keys_require_effects
  AFTER INSERT OR UPDATE ON uts.org_bot_keys DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.require_credential_effects();
--> statement-breakpoint

REVOKE ALL ON FUNCTION uts.require_fresh_credential_gate(), uts.require_credential_effects() FROM PUBLIC;
