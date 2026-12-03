SET LOCAL ROLE uts_owner;

ALTER TABLE uts.third_party_grant_families
  ADD COLUMN selected_sso_browser_session_id uuid,
  ADD COLUMN selected_sso_connection text,
  ADD COLUMN selected_sso_organization text,
  ADD CONSTRAINT third_party_selected_sso_shape CHECK (
    num_nulls(selected_sso_browser_session_id, selected_sso_connection, selected_sso_organization) = 3
    OR (org_id IS NOT NULL AND
      num_nulls(selected_sso_browser_session_id, selected_sso_connection, selected_sso_organization) = 0)
  );

CREATE FUNCTION uts.selected_org_mcp_grant_is_current(
  p_subject text, p_grant_id uuid, p_client_id text, p_org uuid, p_scope text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  consent_scope CONSTANT text := 'kilo-mcp:cloud-agent.pending-interactions.read';
  source uts.third_party_grant_families%ROWTYPE;
BEGIN
  IF p_scope IS DISTINCT FROM 'kilo-api:mcp.cloud-agent.pending-interactions.read' THEN
    RETURN false;
  END IF;
  SELECT family.* INTO source FROM uts.third_party_grant_families AS family
  JOIN uts.third_party_clients AS client ON client.client_id = family.client_id
  JOIN uts.third_party_consents AS consent ON consent.id = family.consent_id
  JOIN uts.third_party_refresh_tokens AS token ON token.family_id = family.id
  WHERE family.id = p_grant_id AND family.account_id = p_subject
    AND family.client_id = p_client_id AND family.org_id = p_org
    AND family.scopes = ARRAY[consent_scope] AND family.status = 'active'
    AND now() < least(family.expires_at, token.idle_expires_at)
    AND client.status = 'active'
    AND consent.status = 'active' AND consent.account_id = p_subject
    AND consent.client_id = p_client_id AND consent.org_id = p_org
    AND consent.scopes = ARRAY[consent_scope]
  FOR SHARE OF family, consent, client;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM uts.selected_org_sso_from_browser(
      source.selected_sso_browser_session_id, p_subject, p_org, date_trunc('milliseconds', source.auth_time)
    ) AS browser
    WHERE browser.selected_sso_connection = source.selected_sso_connection
      AND browser.selected_sso_organization = source.selected_sso_organization
  );
END
$$;

REVOKE ALL ON FUNCTION uts.selected_org_mcp_grant_is_current(text, uuid, text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.selected_org_mcp_grant_is_current(text, uuid, text, uuid, text) TO uts_app;

ALTER FUNCTION uts.issue_authorization_code(
  text, bytea, text, uts.client_kind, text, uuid, text, text[], text[], uuid, text, bytea,
  timestamptz, text[], uuid
) RENAME TO issue_authorization_code_before_mcp_selected_sso;
REVOKE ALL ON FUNCTION uts.issue_authorization_code_before_mcp_selected_sso(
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
  selected CONSTANT text := 'kilo-mcp:cloud-agent.pending-interactions.read';
  source record;
  result record;
BEGIN
  IF selected = ANY (p_scopes) THEN
    IF p_client_kind IS DISTINCT FROM 'third_party'
      OR p_scopes IS DISTINCT FROM ARRAY[selected]
      OR p_resources IS DISTINCT FROM ARRAY['kilo-mcp']
    THEN
      RETURN QUERY SELECT 'invalid_scope'::text, NULL::uts.org_role;
      RETURN;
    END IF;
    PERFORM 1 FROM uts.third_party_consents AS consent
    WHERE consent.id = p_consent_id AND consent.account_id = p_account_id
      AND consent.client_id = p_client_id AND consent.org_id = p_org_id
      AND consent.status = 'active' AND consent.scopes = p_scopes
    FOR SHARE;
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'consent_required'::text, NULL::uts.org_role;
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

  SELECT * INTO result FROM uts.issue_authorization_code_before_mcp_selected_sso(
    p_environment, p_code_hash, p_client_id, p_client_kind, p_account_id, p_browser_session_id,
    p_redirect_uri, p_resources, p_scopes, p_org_id, p_code_challenge, p_dpop_jkt,
    p_auth_time, p_amr, p_consent_id
  );
  IF result.outcome = 'issued' AND selected = ANY (p_scopes) THEN
    UPDATE uts.authorization_codes AS code
    SET selected_sso_connection = source.selected_sso_connection,
      selected_sso_organization = source.selected_sso_organization,
      selected_sso_activation = source.selected_sso_activation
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
) RENAME TO exchange_authorization_code_before_mcp_selected_sso;
REVOKE ALL ON FUNCTION uts.exchange_authorization_code_before_mcp_selected_sso(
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
  source uts.authorization_codes%ROWTYPE;
  result record;
BEGIN
  IF p_client_class IS NULL THEN
    SELECT code.* INTO source FROM uts.authorization_codes AS code
    WHERE code.code_hash = p_code_hash AND code.client_id = p_client_id
      AND code.scopes = ARRAY['kilo-mcp:cloud-agent.pending-interactions.read']
    FOR UPDATE;
    IF FOUND AND NOT EXISTS (
      SELECT 1 FROM uts.selected_org_sso_from_browser(
        source.browser_session_id, source.account_id, source.org_id,
        date_trunc('milliseconds', source.auth_time)
      ) AS browser
      WHERE browser.selected_sso_connection = source.selected_sso_connection
        AND browser.selected_sso_organization = source.selected_sso_organization
        AND browser.selected_sso_activation = source.selected_sso_activation
    ) THEN
      outcome := 'invalid_grant';
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;

  SELECT * INTO result FROM uts.exchange_authorization_code_before_mcp_selected_sso(
    p_environment, p_code_hash, p_client_id, p_redirect_uri, p_code_challenge, p_dpop_jkt,
    p_dpop_jti, p_grant_id, p_refresh_token_hash, p_client_class, p_device_label,
    p_device_platform, p_client_ip, p_asn, p_country, p_city, p_scopes, p_resources
  );
  IF result.outcome = 'issued' AND source.code_hash IS NOT NULL THEN
    UPDATE uts.third_party_grant_families AS family
    SET selected_sso_browser_session_id = source.browser_session_id,
      selected_sso_connection = source.selected_sso_connection,
      selected_sso_organization = source.selected_sso_organization
    WHERE family.id = p_grant_id;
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

ALTER FUNCTION uts.refresh_third_party(text, bytea, text, bytea, text[], text[])
  RENAME TO refresh_third_party_before_selected_sso;
REVOKE ALL ON FUNCTION uts.refresh_third_party_before_selected_sso(text, bytea, text, bytea, text[], text[])
  FROM PUBLIC, uts_app;

CREATE FUNCTION uts.refresh_third_party(
  p_environment text, p_token_hash bytea, p_client_id text, p_new_token_hash bytea,
  p_scopes text[], p_resources text[]
) RETURNS TABLE (
  outcome text, subject_id text, bound_org_id uuid, signed_in_at timestamptz,
  sign_in_methods text[], token_ids uuid[], token_scopes text[], family_id uuid,
  refresh_expires_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  source uts.third_party_grant_families%ROWTYPE;
BEGIN
  SELECT family.* INTO source FROM uts.third_party_refresh_tokens AS token
  JOIN uts.third_party_grant_families AS family ON family.id = token.family_id
  WHERE token.token_hash = p_token_hash AND family.client_id = p_client_id
    AND family.scopes = ARRAY['kilo-mcp:cloud-agent.pending-interactions.read']
  FOR UPDATE OF token, family;
  IF FOUND AND NOT uts.selected_org_mcp_grant_is_current(
    source.account_id, source.id, p_client_id, source.org_id, 'kilo-api:mcp.cloud-agent.pending-interactions.read'
  ) THEN
    outcome := 'invalid_grant';
    RETURN NEXT;
    RETURN;
  END IF;
  RETURN QUERY SELECT * FROM uts.refresh_third_party_before_selected_sso(
    p_environment, p_token_hash, p_client_id, p_new_token_hash, p_scopes, p_resources
  );
END
$$;

REVOKE ALL ON FUNCTION uts.refresh_third_party(text, bytea, text, bytea, text[], text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.refresh_third_party(text, bytea, text, bytea, text[], text[]) TO uts_app;

ALTER FUNCTION uts.exchange_delegated_token(
  text, uts.client_kind, text, text, uuid, uuid, text, timestamptz, uuid, text, text, text, integer
) RENAME TO exchange_delegated_token_before_selected_sso;
REVOKE ALL ON FUNCTION uts.exchange_delegated_token_before_selected_sso(
  text, uts.client_kind, text, text, uuid, uuid, text, timestamptz, uuid, text, text, text, integer
) FROM PUBLIC, uts_app;

CREATE FUNCTION uts.exchange_delegated_token(
  p_environment text, p_client_kind uts.client_kind, p_account_id text, p_client_id text,
  p_grant_id uuid, p_org_id uuid, p_subject_scope text, p_subject_issued_at timestamptz,
  p_subject_token_id uuid, p_subject_kid text, p_scope text, p_actor text, p_lifetime_seconds integer
) RETURNS TABLE (outcome text, token_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_scope = 'kilo-api:mcp.cloud-agent.pending-interactions.read' AND (
    p_client_kind IS DISTINCT FROM 'third_party'
    OR p_actor IS DISTINCT FROM 'kilo-mcp'
    OR p_subject_scope IS DISTINCT FROM 'kilo-mcp:cloud-agent.pending-interactions.read'
    OR NOT uts.selected_org_mcp_grant_is_current(p_account_id, p_grant_id, p_client_id, p_org_id, p_scope)
  ) THEN
    RETURN QUERY SELECT 'invalid_grant'::text, NULL::uuid;
    RETURN;
  END IF;
  RETURN QUERY SELECT * FROM uts.exchange_delegated_token_before_selected_sso(
    p_environment, p_client_kind, p_account_id, p_client_id, p_grant_id, p_org_id,
    p_subject_scope, p_subject_issued_at, p_subject_token_id, p_subject_kid, p_scope, p_actor, p_lifetime_seconds
  );
END
$$;

REVOKE ALL ON FUNCTION uts.exchange_delegated_token(
  text, uts.client_kind, text, text, uuid, uuid, text, timestamptz, uuid, text, text, text, integer
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.exchange_delegated_token(
  text, uts.client_kind, text, text, uuid, uuid, text, timestamptz, uuid, text, text, text, integer
) TO uts_app;

CREATE OR REPLACE FUNCTION uts.delegated_scopes(p_scope text) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE $1
    WHEN 'kilo-mcp:catalog.read' THEN ARRAY['kilo-api:mcp.read']
    WHEN 'kilo-mcp:catalog.invoke' THEN ARRAY['kilo-api:mcp.call']
    WHEN 'kilo-mcp:cloud-agent.pending-interactions.read' THEN ARRAY['kilo-api:mcp.cloud-agent.pending-interactions.read']
    ELSE '{}'::text[]
  END
$$;

CREATE OR REPLACE FUNCTION uts.token_lifetimes(p_scopes text[]) RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT to_jsonb(ARRAY(
    SELECT CASE item.scope
      WHEN 'user-data-export:exports.dispatch' THEN '300'
      WHEN 'user-data-export:exports.download' THEN '300'
      WHEN 'git-token-service:github-user-authorizations.disconnect' THEN '300'
      WHEN 'pages-dev:tools.use' THEN '300'
      WHEN 'kilo-api:mcp.read' THEN '300'
      WHEN 'kilo-api:mcp.call' THEN '300'
      WHEN 'kilo-api:mcp.cloud-agent.pending-interactions.read' THEN '300'
      ELSE '600'
    END
    FROM unnest($1) WITH ORDINALITY AS item(scope, position)
    ORDER BY item.position
  ))
$$;
