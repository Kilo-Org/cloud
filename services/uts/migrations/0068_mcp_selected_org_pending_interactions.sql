SET LOCAL ROLE uts_owner;

ALTER TABLE uts.third_party_consents
  ADD COLUMN selected_sso_activation uuid,
  ADD CONSTRAINT third_party_consent_selected_sso_shape CHECK (
    CASE WHEN 'kilo-mcp:cloud-agent.pending-interactions.read' = ANY (scopes)
      THEN org_id IS NOT NULL AND selected_sso_activation IS NOT NULL
        AND scopes = ARRAY['kilo-mcp:cloud-agent.pending-interactions.read']
      ELSE selected_sso_activation IS NULL
    END
  );

DROP INDEX uts.third_party_consents_active_key;
CREATE UNIQUE INDEX third_party_consents_active_key
  ON uts.third_party_consents (account_id, client_id, org_id, scopes, selected_sso_activation)
  NULLS NOT DISTINCT WHERE status = 'active';

CREATE FUNCTION uts.find_selected_org_mcp_consent(
  p_browser_session_id uuid, p_subject text, p_client_id text, p_org uuid, p_auth_time timestamptz
) RETURNS TABLE (id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT consent.id
  FROM uts.selected_org_sso_from_browser(p_browser_session_id, p_subject, p_org, p_auth_time) AS source
  JOIN uts.third_party_consents AS consent ON consent.selected_sso_activation = source.selected_sso_activation
  WHERE consent.account_id = p_subject AND consent.client_id = p_client_id AND consent.org_id = p_org
    AND consent.scopes = ARRAY['kilo-mcp:cloud-agent.pending-interactions.read']
    AND consent.status = 'active'
$$;

REVOKE ALL ON FUNCTION uts.find_selected_org_mcp_consent(uuid, text, text, uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.find_selected_org_mcp_consent(uuid, text, text, uuid, timestamptz) TO uts_app;

CREATE OR REPLACE FUNCTION uts.grant_third_party_consent(
  p_environment text, p_session_token_hash bytea, p_client_id text, p_org_id uuid, p_scopes text[]
) RETURNS TABLE (outcome text, consent_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  live record;
  activation uuid;
  checks uts.gate_check[];
  pass_id uuid;
  event_id uuid;
BEGIN
  PERFORM uts.require_inputs('uts.grant_third_party_consent',
    num_nulls(p_environment, p_session_token_hash, p_client_id, p_scopes) = 0);
  SELECT * INTO live FROM uts.live_browser_session(p_session_token_hash);
  IF NOT FOUND THEN
    outcome := 'no_session';
    RETURN NEXT;
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM uts.third_party_clients AS client
    WHERE client.client_id = p_client_id AND client.status = 'active') THEN
    outcome := 'unknown_client';
    RETURN NEXT;
    RETURN;
  END IF;
  PERFORM 1 FROM uts.accounts AS account WHERE account.id = live.account_id FOR NO KEY UPDATE;
  IF p_org_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM uts.org_memberships AS member
    WHERE member.org_id = p_org_id AND member.account_id = live.account_id AND member.status = 'active') THEN
    outcome := 'org_denied';
    RETURN NEXT;
    RETURN;
  END IF;
  IF 'kilo-mcp:cloud-agent.pending-interactions.read' = ANY (p_scopes) THEN
    SELECT source.selected_sso_activation INTO activation
    FROM uts.selected_org_sso_from_browser(live.id, live.account_id, p_org_id,
      date_trunc('milliseconds', live.auth_time)) AS source;
    IF NOT FOUND OR p_scopes IS DISTINCT FROM ARRAY['kilo-mcp:cloud-agent.pending-interactions.read'] THEN
      outcome := 'org_denied';
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;

  SELECT consent.id INTO consent_id FROM uts.third_party_consents AS consent
  WHERE consent.account_id = live.account_id AND consent.client_id = p_client_id
    AND consent.org_id IS NOT DISTINCT FROM p_org_id AND consent.scopes = p_scopes
    AND consent.selected_sso_activation IS NOT DISTINCT FROM activation AND consent.status = 'active';
  IF FOUND THEN
    outcome := 'granted';
    RETURN NEXT;
    RETURN;
  END IF;

  checks := uts.tier_b_checks(live.account_id, live.id, NULL);
  IF checks IS NULL OR cardinality(checks) = 0 THEN
    PERFORM uts.audit_session_gate_refusal(p_environment, live.account_id, live.id,
      'third_party_approve', 'sign-in or passkey check required');
    outcome := 'gate_required';
    RETURN NEXT;
    RETURN;
  END IF;
  INSERT INTO uts.gate_passes (account_id, browser_session_id, tier, action, satisfied_by, expires_at, status, consumed_at)
  VALUES (live.account_id, live.id, 'b', 'third_party_approve', checks, now() + interval '10 minutes', 'consumed', now())
  RETURNING id INTO pass_id;
  INSERT INTO uts.third_party_consents (account_id, client_id, org_id, scopes, gate_pass_id, selected_sso_activation)
  VALUES (live.account_id, p_client_id, p_org_id, p_scopes, pass_id, activation)
  RETURNING id INTO consent_id;
  event_id := uts.write_audit_event(p_environment, 'ai.kilo.uts.consent.granted', 3002, 1, 'success', NULL, live.account_id,
    jsonb_build_object('clientId', uts.audit_client_id(p_client_id), 'clientKind', 'third_party',
      'consentId', consent_id, 'gatePassId', pass_id, 'gateChecks', to_jsonb(checks::text[]),
      'scopes', to_jsonb(p_scopes), 'org', p_org_id, 'sessionId', live.id));
  INSERT INTO uts.notices (account_id, kind, details, audit_event_id)
  VALUES (live.account_id, 'third_party_client_approved', jsonb_build_object('clientId', uts.audit_client_id(p_client_id)), event_id);
  outcome := 'granted';
  RETURN NEXT;
END
$$;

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
  source record;
BEGIN
  IF p_scope IS DISTINCT FROM 'kilo-api:mcp.cloud-agent.pending-interactions.read' THEN
    RETURN false;
  END IF;
  SELECT family.*, consent.selected_sso_activation AS consent_activation INTO source
  FROM uts.third_party_grant_families AS family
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
  FOR SHARE OF family, client;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM uts.selected_org_sso_from_browser(
      source.selected_sso_browser_session_id, p_subject, p_org, date_trunc('milliseconds', source.auth_time)
    ) AS browser
    WHERE browser.selected_sso_connection = source.selected_sso_connection
      AND browser.selected_sso_organization = source.selected_sso_organization
      AND browser.selected_sso_activation = source.consent_activation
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
  consent_activation uuid;
BEGIN
  IF selected = ANY (p_scopes) THEN
    IF p_client_kind IS DISTINCT FROM 'third_party'
      OR p_scopes IS DISTINCT FROM ARRAY[selected]
      OR p_resources IS DISTINCT FROM ARRAY['kilo-mcp']
    THEN
      RETURN QUERY SELECT 'invalid_scope'::text, NULL::uts.org_role;
      RETURN;
    END IF;
    SELECT consent.selected_sso_activation INTO consent_activation FROM uts.third_party_consents AS consent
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
    IF source.selected_sso_activation IS DISTINCT FROM consent_activation THEN
      RETURN QUERY SELECT 'consent_required'::text, NULL::uts.org_role;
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
  p_scopes text[], p_resources text[], p_selected_mcp_enabled boolean DEFAULT false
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
  IF FOUND AND p_selected_mcp_enabled IS NOT TRUE THEN
    outcome := 'invalid_scope';
    RETURN NEXT;
    RETURN;
  END IF;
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

REVOKE ALL ON FUNCTION uts.refresh_third_party(text, bytea, text, bytea, text[], text[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.refresh_third_party(text, bytea, text, bytea, text[], text[], boolean) TO uts_app;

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
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE $1
    WHEN 'kilo-mcp:catalog.read' THEN ARRAY['kilo-api:mcp.read']
    WHEN 'kilo-mcp:catalog.invoke' THEN ARRAY['kilo-api:mcp.call']
    WHEN 'kilo-api:cloud-agent.sessions.write' THEN ARRAY['kilo-gateway:inference']
    WHEN 'kilo-mcp:cloud-agent.pending-interactions.read'
      THEN ARRAY['kilo-api:mcp.cloud-agent.pending-interactions.read']
    ELSE '{}'::text[]
  END
$$;

CREATE OR REPLACE FUNCTION uts.token_lifetimes(p_scopes text[]) RETURNS jsonb
LANGUAGE sql
IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT to_jsonb(ARRAY(
    SELECT CASE
      WHEN uts.is_personal_runtime_control_scope(item.scope) THEN '60'
      WHEN item.scope IN (
        'user-data-export:exports.dispatch',
        'user-data-export:exports.download',
        'git-token-service:github-user-authorizations.disconnect',
        'pages-dev:tools.use',
        'kilo-api:mcp.read',
        'kilo-api:mcp.call',
        'kilo-api:mcp.cloud-agent.pending-interactions.read',
        'cloud-agent-next:review-session.start',
        'cloud-agent-next:review-session.resume',
        'cloud-agent-next:security-analysis.control',
        'kilo-gateway:security-analysis.inference',
        'cloud-agent-next:webhook.creator.execute',
        'cloud-agent-next:webhook.personal.execute',
        'cloud-agent-next:webhook.org-bot.execute',
        'kilo-gateway:slack.inference',
        'kilo-gateway:github-bot.inference',
        'cloud-agent-next:slack.session.launch',
        'cloud-agent-next:slack.session.continue',
        'cloud-agent-next:github-bot.session.launch',
        'cloud-agent-next:github-bot.session.continue',
        'cloud-agent-next:discord.session.launch',
        'cloud-agent-next:discord.session.continue',
        'kilo-gateway:kiloclaw.runtime.inference',
        'cloud-agent-next:worktrees.chat.create',
        'cloud-agent-next:workspaces.parent.register'
      ) THEN '300'
      ELSE '600'
    END
    FROM unnest($1) WITH ORDINALITY AS item(scope, position)
    ORDER BY item.position
  ))
$$;
