SET LOCAL ROLE uts_owner;

ALTER TABLE uts.authorization_codes
  ADD COLUMN selected_sso_connection text,
  ADD COLUMN selected_sso_organization text,
  ADD CONSTRAINT authorization_codes_selected_sso_shape CHECK (
    num_nulls(selected_sso_connection, selected_sso_organization) = 2
    OR (org_id IS NOT NULL AND num_nulls(selected_sso_connection, selected_sso_organization) = 0)
  );

ALTER TABLE uts.refresh_grants
  ADD COLUMN selected_sso_connection text,
  ADD COLUMN selected_sso_organization text,
  ADD CONSTRAINT refresh_grants_selected_sso_shape CHECK (
    num_nulls(selected_sso_connection, selected_sso_organization) = 2
    OR (org_id IS NOT NULL AND num_nulls(selected_sso_connection, selected_sso_organization) = 0)
  );

CREATE FUNCTION uts.selected_org_sso_is_current(
  p_subject text, p_org uuid, p_connection text, p_workos_organization text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF num_nulls(p_subject, p_org, p_connection, p_workos_organization) <> 0
    OR NOT pg_try_advisory_xact_lock_shared(hashtextextended('uts.subject:' || p_subject, 0))
    OR NOT uts.organization_authority_unheld(p_org)
  THEN
    RETURN false;
  END IF;

  PERFORM 1
  FROM uts.sso_connections AS connection
  JOIN uts.org_memberships AS member ON member.org_id = connection.org_id
  JOIN uts.accounts AS account ON account.id = member.account_id
  WHERE connection.org_id = p_org
    AND connection.workos_connection_id = p_connection
    AND connection.workos_organization_id = p_workos_organization
    AND connection.status = 'active'
    AND member.account_id = p_subject
    AND member.status = 'active'
    AND account.status = 'active'
  FOR SHARE OF connection, member, account;
  RETURN FOUND;
END
$$;

REVOKE ALL ON FUNCTION uts.selected_org_sso_is_current(text, uuid, text, text) FROM PUBLIC;

CREATE FUNCTION uts.selected_org_sso_from_browser(
  p_browser_session_id uuid, p_subject text, p_org uuid, p_auth_time timestamptz
) RETURNS TABLE (selected_sso_connection text, selected_sso_organization text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  source uts.browser_sessions%ROWTYPE;
BEGIN
  SELECT session.* INTO source FROM uts.browser_sessions AS session
  WHERE session.id = p_browser_session_id AND session.account_id = p_subject
    AND session.status = 'active' AND now() < least(session.expires_at, session.idle_expires_at)
    AND date_trunc('milliseconds', session.auth_time) = p_auth_time AND 'sso' = ANY (session.amr)
  FOR SHARE;
  IF FOUND AND uts.selected_org_sso_is_current(
    p_subject, p_org, source.sso_connection_id, source.sso_organization_id
  ) THEN
    RETURN QUERY SELECT source.sso_connection_id, source.sso_organization_id;
  END IF;
END
$$;

REVOKE ALL ON FUNCTION uts.selected_org_sso_from_browser(uuid, text, uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.selected_org_sso_from_browser(uuid, text, uuid, timestamptz) TO uts_app;

ALTER FUNCTION uts.issue_authorization_code(
  text, bytea, text, uts.client_kind, text, uuid, text, text[], text[], uuid, text, bytea,
  timestamptz, text[], uuid
) RENAME TO issue_authorization_code_before_selected_sso;

REVOKE ALL ON FUNCTION uts.issue_authorization_code_before_selected_sso(
  text, bytea, text, uts.client_kind, text, uuid, text, text[], text[], uuid, text, bytea,
  timestamptz, text[], uuid
) FROM PUBLIC, uts_app;

CREATE FUNCTION uts.issue_authorization_code(
  p_environment text, p_code_hash bytea, p_client_id text, p_client_kind uts.client_kind,
  p_account_id text, p_browser_session_id uuid, p_redirect_uri text, p_resources text[],
  p_scopes text[], p_org_id uuid, p_code_challenge text, p_dpop_jkt bytea,
  p_auth_time timestamptz, p_amr text[], p_consent_id uuid
) RETURNS TABLE (outcome text, org_role uts.org_role)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  selected CONSTANT text := 'kilo-api:cloud-agent.pending-interactions.read';
  source record;
  result record;
BEGIN
  IF selected = ANY (p_scopes) THEN
    IF p_client_id IS DISTINCT FROM 'kilo-mobile'
      OR p_client_kind IS DISTINCT FROM 'first_party'
      OR p_redirect_uri IS DISTINCT FROM 'com.kilocode.kiloapp:/oauth/callback'
      OR p_scopes IS DISTINCT FROM ARRAY[selected]
      OR p_resources IS DISTINCT FROM ARRAY['kilo-api']
    THEN
      RETURN QUERY SELECT 'invalid_scope'::text, NULL::uts.org_role;
      RETURN;
    END IF;
    SELECT * INTO source FROM uts.selected_org_sso_from_browser(
      p_browser_session_id, p_account_id, p_org_id, p_auth_time
    );
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'access_denied'::text, NULL::uts.org_role;
      RETURN;
    END IF;
  END IF;

  SELECT * INTO result FROM uts.issue_authorization_code_before_selected_sso(
    p_environment, p_code_hash, p_client_id, p_client_kind, p_account_id, p_browser_session_id,
    p_redirect_uri, p_resources, p_scopes, p_org_id, p_code_challenge, p_dpop_jkt,
    p_auth_time, p_amr, p_consent_id
  );
  IF result.outcome = 'issued' AND selected = ANY (p_scopes) THEN
    UPDATE uts.authorization_codes AS code
    SET selected_sso_connection = source.selected_sso_connection,
      selected_sso_organization = source.selected_sso_organization
    WHERE code.code_hash = p_code_hash;
  END IF;
  RETURN QUERY SELECT result.outcome, result.org_role;
END
$$;

REVOKE ALL ON FUNCTION uts.issue_authorization_code(
  text, bytea, text, uts.client_kind, text, uuid, text, text[], text[], uuid, text, bytea,
  timestamptz, text[], uuid
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.issue_authorization_code(
  text, bytea, text, uts.client_kind, text, uuid, text, text[], text[], uuid, text, bytea,
  timestamptz, text[], uuid
) TO uts_app;

ALTER FUNCTION uts.exchange_authorization_code(
  text, bytea, text, text, text, bytea, text, uuid, bytea, uts.client_class, text, text,
  inet, integer, text, text, text[], text[]
) RENAME TO exchange_authorization_code_before_selected_sso;

REVOKE ALL ON FUNCTION uts.exchange_authorization_code_before_selected_sso(
  text, bytea, text, text, text, bytea, text, uuid, bytea, uts.client_class, text, text,
  inet, integer, text, text, text[], text[]
) FROM PUBLIC, uts_app;

CREATE FUNCTION uts.exchange_authorization_code(
  p_environment text, p_code_hash bytea, p_client_id text, p_redirect_uri text,
  p_code_challenge text, p_dpop_jkt bytea, p_dpop_jti text, p_grant_id uuid,
  p_refresh_token_hash bytea, p_client_class uts.client_class, p_device_label text,
  p_device_platform text, p_client_ip inet, p_asn integer, p_country text, p_city text,
  p_scopes text[], p_resources text[]
) RETURNS TABLE (
  outcome text, subject_id text, bound_org_id uuid, signed_in_at timestamptz,
  sign_in_methods text[], token_ids uuid[], token_scopes text[],
  refresh_expires_at timestamptz, org_role uts.org_role
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  selected CONSTANT text := 'kilo-api:cloud-agent.pending-interactions.read';
  source uts.authorization_codes%ROWTYPE;
  result record;
BEGIN
  IF p_client_id = 'kilo-mobile' THEN
    SELECT code.* INTO source FROM uts.authorization_codes AS code
    WHERE code.code_hash = p_code_hash AND selected = ANY (code.scopes)
    FOR UPDATE;
    IF FOUND AND NOT uts.selected_org_sso_is_current(
      source.account_id, source.org_id, source.selected_sso_connection, source.selected_sso_organization
    ) THEN
      outcome := 'invalid_grant';
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;

  SELECT * INTO result FROM uts.exchange_authorization_code_before_selected_sso(
    p_environment, p_code_hash, p_client_id, p_redirect_uri, p_code_challenge, p_dpop_jkt,
    p_dpop_jti, p_grant_id, p_refresh_token_hash, p_client_class, p_device_label,
    p_device_platform, p_client_ip, p_asn, p_country, p_city, p_scopes, p_resources
  );
  IF result.outcome = 'issued' AND source.code_hash IS NOT NULL THEN
    UPDATE uts.refresh_grants AS stored
    SET selected_sso_connection = source.selected_sso_connection,
      selected_sso_organization = source.selected_sso_organization
    WHERE stored.id = p_grant_id AND stored.selected_sso_connection IS NULL;
  END IF;
  RETURN QUERY SELECT result.outcome, result.subject_id, result.bound_org_id, result.signed_in_at,
    result.sign_in_methods, result.token_ids, result.token_scopes, result.refresh_expires_at,
    result.org_role;
END
$$;

REVOKE ALL ON FUNCTION uts.exchange_authorization_code(
  text, bytea, text, text, text, bytea, text, uuid, bytea, uts.client_class, text, text,
  inet, integer, text, text, text[], text[]
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.exchange_authorization_code(
  text, bytea, text, text, text, bytea, text, uuid, bytea, uts.client_class, text, text,
  inet, integer, text, text, text[], text[]
) TO uts_app;

ALTER FUNCTION uts.refresh_first_party(text, bytea, uuid, text, bytea, text, text[], text[])
  RENAME TO refresh_first_party_before_selected_sso;
REVOKE ALL ON FUNCTION uts.refresh_first_party_before_selected_sso(
  text, bytea, uuid, text, bytea, text, text[], text[]
) FROM PUBLIC, uts_app;

CREATE FUNCTION uts.refresh_first_party(
  p_environment text, p_token_hash bytea, p_grant_id uuid, p_client_id text,
  p_dpop_jkt bytea, p_dpop_jti text, p_scopes text[], p_resources text[]
) RETURNS TABLE (
  outcome text, subject_id text, bound_org_id uuid, signed_in_at timestamptz,
  sign_in_methods text[], token_ids uuid[], token_scopes text[], org_role uts.org_role
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  source uts.refresh_grants%ROWTYPE;
BEGIN
  IF p_client_id = 'kilo-mobile' THEN
    SELECT stored.* INTO source FROM uts.refresh_grants AS stored
    WHERE stored.token_hash = p_token_hash
      AND 'kilo-api:cloud-agent.pending-interactions.read' = ANY (stored.allowed_scopes)
    FOR NO KEY UPDATE;
    IF FOUND AND NOT uts.selected_org_sso_is_current(
      source.account_id, source.org_id, source.selected_sso_connection, source.selected_sso_organization
    ) THEN
      outcome := 'invalid_grant';
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;
  RETURN QUERY SELECT * FROM uts.refresh_first_party_before_selected_sso(
    p_environment, p_token_hash, p_grant_id, p_client_id, p_dpop_jkt, p_dpop_jti,
    p_scopes, p_resources
  );
END
$$;

REVOKE ALL ON FUNCTION uts.refresh_first_party(text, bytea, uuid, text, bytea, text, text[], text[])
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.refresh_first_party(text, bytea, uuid, text, bytea, text, text[], text[])
  TO uts_app;

ALTER FUNCTION uts.exchange_home_widget_grant(
  text, bytea, uuid, text, bytea, text, uuid, bytea, text, uuid
) RENAME TO exchange_home_widget_grant_before_selected_sso;
REVOKE ALL ON FUNCTION uts.exchange_home_widget_grant_before_selected_sso(
  text, bytea, uuid, text, bytea, text, uuid, bytea, text, uuid
) FROM PUBLIC, uts_app;

CREATE FUNCTION uts.exchange_home_widget_grant(
  p_environment text, p_parent_token_hash bytea, p_parent_grant_id uuid, p_client_id text,
  p_dpop_jkt bytea, p_dpop_jti text, p_widget_grant_id uuid, p_widget_token_hash bytea,
  p_scope text, p_org_id uuid
) RETURNS TABLE (
  outcome text, subject_id text, bound_org_id uuid, signed_in_at timestamptz,
  sign_in_methods text[], token_ids uuid[], token_scopes text[], refresh_expires_at timestamptz,
  org_role uts.org_role, retry_after_seconds integer
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM uts.refresh_grants AS parent
    WHERE parent.token_hash = p_parent_token_hash
      AND 'kilo-api:cloud-agent.pending-interactions.read' = ANY (parent.allowed_scopes)
  ) THEN
    outcome := 'invalid_grant';
    RETURN NEXT;
    RETURN;
  END IF;
  RETURN QUERY SELECT * FROM uts.exchange_home_widget_grant_before_selected_sso(
    p_environment, p_parent_token_hash, p_parent_grant_id, p_client_id, p_dpop_jkt, p_dpop_jti,
    p_widget_grant_id, p_widget_token_hash, p_scope, p_org_id
  );
END
$$;

REVOKE ALL ON FUNCTION uts.exchange_home_widget_grant(
  text, bytea, uuid, text, bytea, text, uuid, bytea, text, uuid
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.exchange_home_widget_grant(
  text, bytea, uuid, text, bytea, text, uuid, bytea, text, uuid
) TO uts_app;

CREATE FUNCTION uts.selected_org_mobile_grant_is_current(
  p_subject text, p_grant_id uuid, p_client_id text, p_org uuid, p_scope text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  source uts.refresh_grants%ROWTYPE;
BEGIN
  IF p_client_id IS DISTINCT FROM 'kilo-mobile'
    OR p_scope IS DISTINCT FROM 'kilo-api:cloud-agent.pending-interactions.read'
  THEN
    RETURN false;
  END IF;
  SELECT stored.* INTO source FROM uts.refresh_grants AS stored
  JOIN uts.device_sessions AS device ON device.id = stored.device_session_id
  WHERE stored.id = p_grant_id AND stored.account_id = p_subject
    AND stored.client_id = p_client_id AND stored.org_id = p_org
    AND stored.allowed_scopes = ARRAY[p_scope] AND stored.status = 'active'
    AND now() < least(stored.idle_expires_at, stored.expires_at)
    AND device.status = 'active' AND device.account_id = p_subject
  FOR SHARE OF stored, device;
  RETURN FOUND AND uts.selected_org_sso_is_current(
    p_subject, p_org, source.selected_sso_connection, source.selected_sso_organization
  );
END
$$;

REVOKE ALL ON FUNCTION uts.selected_org_mobile_grant_is_current(text, uuid, text, uuid, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.selected_org_mobile_grant_is_current(text, uuid, text, uuid, text)
  TO uts_app;
