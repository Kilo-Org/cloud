SET LOCAL ROLE uts_owner;
--> statement-breakpoint
GRANT SELECT, DELETE, INSERT (request_hash, client_id, params, expires_at), UPDATE (consumed_at)
  ON uts.pushed_authorization_requests TO uts_app;
--> statement-breakpoint
CREATE FUNCTION uts.guard_pushed_authorization_request_consume() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.consumed_at IS NOT NULL OR NEW.consumed_at IS NULL THEN
    RAISE EXCEPTION 'pushed authorization request may only be consumed once' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER pushed_authorization_requests_single_use BEFORE UPDATE ON uts.pushed_authorization_requests
FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_pushed_authorization_request_consume();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION uts.protect_live_oauth_row() RETURNS trigger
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
    WHEN 'backchannel_logout_tokens' THEN can_delete := OLD.expires_at < now();
    WHEN 'pushed_authorization_requests' THEN can_delete := OLD.expires_at < now();
    ELSE can_delete := false;
  END CASE;
  IF can_delete IS NOT TRUE THEN
    RAISE EXCEPTION 'OAuth row remains live or within its replay window' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER pushed_authorization_requests_keep_replay_window BEFORE DELETE ON uts.pushed_authorization_requests
FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.protect_live_oauth_row();
