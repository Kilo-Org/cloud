SET LOCAL ROLE uts_owner;

ALTER FUNCTION uts.issue_authorization_code(
  text, bytea, text, uts.client_kind, text, uuid, text, text[], text[], uuid, text, bytea,
  timestamptz, text[], uuid
) RENAME TO issue_authorization_code_before_extension_org;
REVOKE ALL ON FUNCTION uts.issue_authorization_code_before_extension_org(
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
  selected boolean := p_client_id = 'kilo-extension' AND p_org_id IS NOT NULL;
  source record;
  result record;
BEGIN
  IF selected THEN
    IF p_client_kind IS DISTINCT FROM 'first_party'
      OR p_scopes IS DISTINCT FROM ARRAY['kilo-api:cloud-agent.sessions.read', 'kilo-api:cloud-agent.sessions.write']
      OR p_resources IS DISTINCT FROM ARRAY['kilo-api']
      OR NOT coalesce(CASE p_environment
        WHEN 'production' THEN p_redirect_uri IN (
          'https://fpihhpdjnlhjpefblefklcegfmnmbmib.chromiumapp.org/kilo-account',
          'https://aa52b06c217a8f9c076b8847f49ce11bed4f885a.extensions.allizom.org/kilo-account'
        )
        WHEN 'development' THEN p_redirect_uri ~ '^https://([a-p]{32}\.chromiumapp\.org|[0-9a-f]{40}\.extensions\.allizom\.org)/kilo-account$'
      END, false)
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

  SELECT * INTO result FROM uts.issue_authorization_code_before_extension_org(
    p_environment, p_code_hash, p_client_id, p_client_kind, p_account_id, p_browser_session_id,
    p_redirect_uri, p_resources, p_scopes, p_org_id, p_code_challenge, p_dpop_jkt,
    p_auth_time, p_amr, p_consent_id
  );
  IF result.outcome = 'issued' AND selected THEN
    UPDATE uts.authorization_codes AS code SET
      selected_sso_connection = source.selected_sso_connection,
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
) RENAME TO exchange_authorization_code_before_extension_org;
REVOKE ALL ON FUNCTION uts.exchange_authorization_code_before_extension_org(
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
  IF p_client_id = 'kilo-extension' THEN
    SELECT code.* INTO source FROM uts.authorization_codes AS code
    WHERE code.code_hash = p_code_hash AND code.client_id = p_client_id AND code.org_id IS NOT NULL
    FOR UPDATE NOWAIT;
    IF FOUND AND NOT uts.selected_org_sso_is_current(
      source.account_id, source.org_id, source.selected_sso_connection,
      source.selected_sso_organization, source.selected_sso_activation
    ) THEN
      outcome := 'invalid_grant';
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;

  SELECT * INTO result FROM uts.exchange_authorization_code_before_extension_org(
    p_environment, p_code_hash, p_client_id, p_redirect_uri, p_code_challenge, p_dpop_jkt,
    p_dpop_jti, p_grant_id, p_refresh_token_hash, p_client_class, p_device_label,
    p_device_platform, p_client_ip, p_asn, p_country, p_city, p_scopes, p_resources
  );
  IF result.outcome = 'issued' AND source.code_hash IS NOT NULL THEN
    UPDATE uts.refresh_grants AS stored SET
      selected_sso_connection = source.selected_sso_connection,
      selected_sso_organization = source.selected_sso_organization,
      selected_sso_activation = source.selected_sso_activation
    WHERE stored.id = p_grant_id AND stored.selected_sso_connection IS NULL;
  END IF;
  RETURN QUERY SELECT result.outcome, result.subject_id, result.bound_org_id, result.signed_in_at,
    result.sign_in_methods, result.token_ids, result.token_scopes, result.refresh_expires_at, result.org_role;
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
  RENAME TO refresh_first_party_before_extension_org;
REVOKE ALL ON FUNCTION uts.refresh_first_party_before_extension_org(
  text, bytea, uuid, text, bytea, text, text[], text[]
) FROM PUBLIC, uts_app;

CREATE FUNCTION uts.refresh_first_party(
  p_environment text, p_token_hash bytea, p_grant_id uuid, p_client_id text,
  p_dpop_jkt bytea, p_dpop_jti text, p_scopes text[], p_resources text[]
) RETURNS TABLE (
  outcome text, subject_id text, bound_org_id uuid, signed_in_at timestamptz,
  sign_in_methods text[], token_ids uuid[], token_scopes text[], org_role uts.org_role,
  grant_revision bigint, grant_expires_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  source uts.refresh_grants%ROWTYPE;
BEGIN
  IF p_client_id = 'kilo-extension' THEN
    SELECT stored.* INTO source FROM uts.refresh_grants AS stored
    WHERE stored.token_hash = p_token_hash AND stored.id = p_grant_id
      AND stored.client_id = p_client_id AND stored.org_id IS NOT NULL
    FOR NO KEY UPDATE NOWAIT;
    IF FOUND AND NOT uts.selected_org_sso_is_current(
      source.account_id, source.org_id, source.selected_sso_connection,
      source.selected_sso_organization, source.selected_sso_activation
    ) THEN
      outcome := 'invalid_grant';
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;
  RETURN QUERY SELECT * FROM uts.refresh_first_party_before_extension_org(
    p_environment, p_token_hash, p_grant_id, p_client_id, p_dpop_jkt, p_dpop_jti,
    p_scopes, p_resources
  );
END
$$;
REVOKE ALL ON FUNCTION uts.refresh_first_party(text, bytea, uuid, text, bytea, text, text[], text[])
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.refresh_first_party(text, bytea, uuid, text, bytea, text, text[], text[])
  TO uts_app;

ALTER FUNCTION uts.exchange_delegated_token(
  text, uts.client_kind, text, text, uuid, uuid, text, timestamptz, uuid, text, text, text, integer
) RENAME TO exchange_delegated_token_before_extension_org;
REVOKE ALL ON FUNCTION uts.exchange_delegated_token_before_extension_org(
  text, uts.client_kind, text, text, uuid, uuid, text, timestamptz, uuid, text, text, text, integer
) FROM PUBLIC, uts_app;

CREATE FUNCTION uts.exchange_delegated_token(
  p_environment text, p_client_kind uts.client_kind, p_account_id text, p_client_id text,
  p_grant_id uuid, p_org_id uuid, p_subject_scope text, p_subject_issued_at timestamptz,
  p_subject_token_id uuid, p_subject_kid text, p_scope text, p_actor text, p_lifetime_seconds integer
) RETURNS TABLE (outcome text, token_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  source uts.refresh_grants%ROWTYPE;
BEGIN
  -- Both initial issuance and renewal go through this transaction; a prior JWT cannot
  -- extend runtime authority after the selected SSO connection or membership is lost.
  IF p_client_kind = 'first_party' AND p_client_id = 'kilo-extension' AND p_org_id IS NOT NULL THEN
    SELECT stored.* INTO source FROM uts.refresh_grants AS stored
    WHERE stored.id = p_grant_id AND stored.account_id = p_account_id
      AND stored.client_id = p_client_id AND stored.org_id = p_org_id;
    IF NOT FOUND OR NOT uts.selected_org_sso_is_current(
      p_account_id, p_org_id, source.selected_sso_connection,
      source.selected_sso_organization, source.selected_sso_activation
    ) THEN
      RETURN QUERY SELECT 'invalid_grant'::text, NULL::uuid;
      RETURN;
    END IF;
  END IF;
  RETURN QUERY SELECT * FROM uts.exchange_delegated_token_before_extension_org(
    p_environment, p_client_kind, p_account_id, p_client_id, p_grant_id, p_org_id,
    p_subject_scope, p_subject_issued_at, p_subject_token_id, p_subject_kid,
    p_scope, p_actor, p_lifetime_seconds
  );
END
$$;
REVOKE ALL ON FUNCTION uts.exchange_delegated_token(
  text, uts.client_kind, text, text, uuid, uuid, text, timestamptz, uuid, text, text, text, integer
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.exchange_delegated_token(
  text, uts.client_kind, text, text, uuid, uuid, text, timestamptz, uuid, text, text, text, integer
) TO uts_app;

ALTER FUNCTION uts.renew_runtime_delegation(text, text, uuid, integer, bytea, timestamptz, integer)
  RENAME TO renew_runtime_delegation_before_extension_org;
REVOKE ALL ON FUNCTION uts.renew_runtime_delegation_before_extension_org(
  text, text, uuid, integer, bytea, timestamptz, integer
) FROM PUBLIC, uts_app;

CREATE FUNCTION uts.renew_runtime_delegation(
  p_environment text, p_actor text, p_id uuid, p_pepper_generation integer, p_pepper_tag bytea,
  p_issued_at timestamptz, p_max_lifetime_seconds integer
) RETURNS TABLE (
  outcome text,
  token_id uuid, account_id text, client_id text, grant_id uuid, org_id uuid,
  lifetime_seconds integer
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  answer record;
  delegation uts.runtime_delegations%ROWTYPE;
  source uts.refresh_grants%ROWTYPE;
BEGIN
  FOR answer IN SELECT * FROM uts.renew_runtime_delegation_before_extension_org(
    p_environment, p_actor, p_id, p_pepper_generation, p_pepper_tag, p_issued_at,
    p_max_lifetime_seconds
  ) LOOP
    -- A mismatched isolate retries only a delegation the matched isolate could still renew,
    -- so a lost selected-organization SSO is terminal on both generations.
    IF answer.outcome = 'pepper_unavailable' THEN
      SELECT entry.* INTO delegation FROM uts.runtime_delegations AS entry
      WHERE entry.id = p_id AND entry.actor = p_actor AND entry.environment = p_environment;
      IF delegation.client_id = 'kilo-extension' AND delegation.org_id IS NOT NULL THEN
        SELECT stored.* INTO source FROM uts.refresh_grants AS stored
        WHERE stored.id = delegation.grant_id AND stored.account_id = delegation.account_id
          AND stored.client_id = delegation.client_id AND stored.org_id = delegation.org_id;
        IF NOT FOUND OR NOT uts.selected_org_sso_is_current(
          delegation.account_id, delegation.org_id, source.selected_sso_connection,
          source.selected_sso_organization, source.selected_sso_activation
        ) THEN
          RETURN;
        END IF;
      END IF;
    END IF;
    outcome := answer.outcome;
    token_id := answer.token_id;
    account_id := answer.account_id;
    client_id := answer.client_id;
    grant_id := answer.grant_id;
    org_id := answer.org_id;
    lifetime_seconds := answer.lifetime_seconds;
    RETURN NEXT;
  END LOOP;
END
$$;
REVOKE ALL ON FUNCTION uts.renew_runtime_delegation(
  text, text, uuid, integer, bytea, timestamptz, integer
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.renew_runtime_delegation(
  text, text, uuid, integer, bytea, timestamptz, integer
) TO uts_app;
