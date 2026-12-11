SET LOCAL ROLE uts_owner;
--> statement-breakpoint

GRANT INSERT (code_hash, client_id, client_kind, account_id, browser_session_id, redirect_uri,
              resources, scopes, org_id, code_challenge, dpop_jkt, auth_time, amr, expires_at,
              consent_id, selected_sso_connection, selected_sso_organization, selected_sso_activation),
      UPDATE (status, consumed_at, grant_id)
ON uts.authorization_codes TO uts_app;
--> statement-breakpoint

GRANT INSERT (account_id, client_class, device_label, platform, auth_time, amr, client_ip, asn, country, city),
      UPDATE (last_seen_at)
ON uts.device_sessions TO uts_app;
--> statement-breakpoint

GRANT INSERT (id, account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
              allowed_scopes, org_id, idle_expires_at, expires_at, parent_grant_id, audit_environment,
              selected_sso_connection, selected_sso_organization, selected_sso_activation),
      UPDATE (last_used_at, idle_expires_at, status, revoked_at, revoke_reason, denied_audited_at, token_hash)
ON uts.refresh_grants TO uts_app;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE uts.refresh_grants_widget_revision_seq TO uts_app;
--> statement-breakpoint

CREATE FUNCTION uts.require_live_device_code_for_token_rotation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.status <> 'active' OR NOT EXISTS (
    SELECT 1 FROM uts.device_codes AS code
    WHERE code.grant_id = OLD.id AND code.account_id = OLD.account_id
      AND code.client_id = OLD.client_id AND code.dpop_jkt = OLD.dpop_jkt
      AND code.status = 'consumed' AND code.expires_at > now()
  ) THEN
    RAISE EXCEPTION 'refresh token rotation requires a live consumed device code' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER first_party_refresh_tokens_require_device_code
BEFORE UPDATE OF token_hash ON uts.refresh_grants
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND OLD.token_hash IS DISTINCT FROM NEW.token_hash)
EXECUTE FUNCTION uts.require_live_device_code_for_token_rotation();
--> statement-breakpoint

GRANT INSERT (id, account_id, client_id, consent_id, scopes, org_id, auth_time, amr, expires_at,
              selected_sso_browser_session_id, selected_sso_connection, selected_sso_organization),
      UPDATE (status, revoked_at, revoke_reason, denied_audited_at)
ON uts.third_party_grant_families TO uts_app;
--> statement-breakpoint
GRANT INSERT (family_id, token_hash, idle_expires_at), UPDATE (token_hash, issued_at, idle_expires_at)
ON uts.third_party_refresh_tokens TO uts_app;
--> statement-breakpoint
GRANT INSERT (token_key, family_id, family_expires_at) ON uts.third_party_rotated_tokens TO uts_app;
--> statement-breakpoint

CREATE FUNCTION uts.protect_consumed_authorization_code() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.status = 'consumed' AND (NEW.status, NEW.consumed_at, NEW.grant_id)
    IS DISTINCT FROM (OLD.status, OLD.consumed_at, OLD.grant_id) THEN
    RAISE EXCEPTION 'consumed authorization code cannot be changed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER authorization_codes_stay_consumed
BEFORE UPDATE OF status, consumed_at, grant_id ON uts.authorization_codes
FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.protect_consumed_authorization_code();
--> statement-breakpoint

CREATE FUNCTION uts.require_refresh_rotation_tombstone() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (NEW.token_hash, NEW.issued_at, NEW.idle_expires_at)
    IS DISTINCT FROM (OLD.token_hash, OLD.issued_at, OLD.idle_expires_at)
    AND NOT EXISTS (
      SELECT 1 FROM uts.third_party_rotated_tokens AS rotated
      JOIN uts.third_party_grant_families AS family ON family.id = rotated.family_id
      WHERE rotated.token_key = encode(substring(OLD.token_hash FROM 1 FOR 16), 'hex')::uuid
        AND rotated.family_id = OLD.family_id AND rotated.family_expires_at = family.expires_at
        AND NEW.idle_expires_at <= family.expires_at
    ) THEN
    RAISE EXCEPTION 'refresh rotation requires a family tombstone' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER third_party_refresh_tokens_require_tombstone
BEFORE UPDATE OF token_hash, issued_at, idle_expires_at ON uts.third_party_refresh_tokens
FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.require_refresh_rotation_tombstone();
--> statement-breakpoint

CREATE FUNCTION uts.require_grant_revocation_feed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.revocations
    WHERE kind = TG_ARGV[0]::uts.revocation_kind AND subject_id = NEW.id::text
  ) THEN
    RAISE EXCEPTION 'revoked grant requires a feed entry' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER refresh_grants_require_revocation_feed
AFTER UPDATE ON uts.refresh_grants DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND OLD.status = 'active' AND NEW.status = 'revoked')
EXECUTE FUNCTION uts.require_grant_revocation_feed('grant');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER third_party_families_require_revocation_feed
AFTER UPDATE ON uts.third_party_grant_families DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND OLD.status = 'active' AND NEW.status = 'revoked')
EXECUTE FUNCTION uts.require_grant_revocation_feed('third_party_family');
