SET LOCAL ROLE uts_owner;
--> statement-breakpoint

GRANT INSERT (id, account_id, client_id, org_id, scopes, gate_pass_id, selected_sso_activation),
      UPDATE (status, revoked_at) ON uts.third_party_consents TO uts_app;
--> statement-breakpoint

CREATE FUNCTION uts.require_consent_families_revoked() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM uts.third_party_grant_families WHERE consent_id = NEW.id AND status = 'active') THEN
    RAISE EXCEPTION 'withdrawn consent requires revocation of active families' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER third_party_consents_require_family_revocation
AFTER UPDATE ON uts.third_party_consents DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND OLD.status = 'active' AND NEW.status = 'revoked')
EXECUTE FUNCTION uts.require_consent_families_revoked();
--> statement-breakpoint

GRANT DELETE ON uts.authorization_codes, uts.third_party_clients, uts.third_party_refresh_tokens,
  uts.third_party_rotated_tokens, uts.dpop_proofs TO uts_app;
--> statement-breakpoint

CREATE FUNCTION uts.protect_live_oauth_row() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  can_delete boolean;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'authorization_codes' THEN can_delete := OLD.expires_at < now() - interval '1 hour'
      OR (OLD.status = 'issued' AND EXISTS (SELECT 1 FROM uts.revocations
        WHERE kind = 'subject' AND subject_id = OLD.account_id AND revoked_at = now()));
    WHEN 'third_party_clients' THEN can_delete := OLD.status = 'active'
      AND OLD.cache_expires_at < now() - interval '1 day'
      AND NOT EXISTS (SELECT 1 FROM uts.third_party_consents WHERE client_id = OLD.client_id);
    WHEN 'third_party_refresh_tokens' THEN can_delete := EXISTS (
      SELECT 1 FROM uts.third_party_grant_families WHERE id = OLD.family_id
        AND (status = 'revoked' OR expires_at <= now())
    );
    WHEN 'third_party_rotated_tokens' THEN can_delete := OLD.family_expires_at <= now()
      AND NOT EXISTS (SELECT 1 FROM uts.third_party_grant_families WHERE id = OLD.family_id AND expires_at > now());
    WHEN 'dpop_proofs' THEN can_delete := OLD.expires_at < now();
    ELSE can_delete := false;
  END CASE;
  IF can_delete IS NOT TRUE THEN
    RAISE EXCEPTION 'OAuth row remains live or within its replay window' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER authorization_codes_keep_replay_window BEFORE DELETE ON uts.authorization_codes
FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.protect_live_oauth_row();
--> statement-breakpoint
CREATE TRIGGER third_party_clients_keep_live_metadata BEFORE DELETE ON uts.third_party_clients
FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.protect_live_oauth_row();
--> statement-breakpoint
CREATE TRIGGER third_party_refresh_tokens_keep_active BEFORE DELETE ON uts.third_party_refresh_tokens
FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.protect_live_oauth_row();
--> statement-breakpoint
CREATE TRIGGER third_party_rotated_tokens_keep_replay_window BEFORE DELETE ON uts.third_party_rotated_tokens
FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.protect_live_oauth_row();
--> statement-breakpoint
CREATE TRIGGER dpop_proofs_keep_replay_window BEFORE DELETE ON uts.dpop_proofs
FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.protect_live_oauth_row();
