SET LOCAL ROLE uts_owner;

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
        'kilo-gateway:kiloclaw.runtime.inference'
      ) THEN '300'
      ELSE '600'
    END
    FROM unnest($1) WITH ORDINALITY AS item(scope, position)
    ORDER BY item.position
  ))
$$;

-- The C2 grant retains its owner, exact scopes, tenant and revocation SID. An immutable source
-- binds it to one actor's exchange policy and one application resource.
CREATE TABLE uts.work_sources (
  grant_id uuid PRIMARY KEY REFERENCES uts.workflow_grants (id) ON DELETE CASCADE,
  environment text NOT NULL CHECK (environment IN ('production', 'staging', 'development')),
  kind text NOT NULL CHECK (kind IN ('run', 'installation', 'sandbox', 'root')),
  audience text NOT NULL CHECK (audience ~ '^[a-z][a-z0-9-]{0,62}$'),
  target text NOT NULL CHECK (
    char_length(target) BETWEEN 1 AND 512 AND target !~ '[[:space:][:cntrl:]]'
  ),
  principal text NOT NULL CHECK (principal IN ('session', 'security_actor', 'webhook_bot')),
  sso_connection_id text,
  sso_organization_id text,
  parent_grant_id uuid REFERENCES uts.work_sources (grant_id) ON DELETE CASCADE,
  derivation_scope text,
  CHECK ((parent_grant_id IS NULL) = (derivation_scope IS NULL)),
  CHECK (parent_grant_id IS NULL OR (kind <> 'root' AND parent_grant_id <> grant_id)),
  UNIQUE (parent_grant_id, target, derivation_scope)
);

-- A fixed product bot losing its account or membership ends the grants that act as it, even
-- when a different account authorized the trigger.
CREATE OR REPLACE FUNCTION uts.end_workflow_grants_of(p_account_id text, p_org_id uuid) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  WITH affected AS (
    SELECT workflow.id FROM uts.workflow_grants AS workflow
    WHERE workflow.account_id = p_account_id
      AND (p_org_id IS NULL OR workflow.org_id = p_org_id)
    UNION ALL
    SELECT workflow.id FROM uts.work_sources AS source
    JOIN uts.workflow_grants AS workflow ON workflow.id = source.grant_id
    WHERE starts_with(p_account_id, 'bot-webhook-') AND source.principal = 'webhook_bot'
      AND p_account_id = 'bot-webhook-' || workflow.org_id::text
      AND (p_org_id IS NULL OR workflow.org_id = p_org_id)
  ), ended AS (
    UPDATE uts.workflow_grants AS workflow
    SET status = 'revoked', revoked_at = now()
    WHERE workflow.status = 'active' AND workflow.id IN (SELECT id FROM affected)
    RETURNING workflow.id
  )
  INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
  SELECT 'workflow_grant', ended.id::text, now() + interval '20 minutes' FROM ended
  ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO NOTHING;
END
$$;

CREATE FUNCTION uts.create_work_source(
  p_environment text,
  p_handle_hash bytea,
  p_assertion_jkt bytea,
  p_assertion_jti text,
  p_assertion_expires_at timestamptz,
  p_purpose text,
  p_actor text,
  p_scopes text[],
  p_org uuid,
  p_kind text,
  p_audience text,
  p_target text,
  p_principal text
) RETURNS TABLE (outcome text, grant_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  live uts.browser_sessions%ROWTYPE;
  member_role uts.org_role;
  target_prefix text;
BEGIN
  SELECT * INTO live FROM uts.live_web_session(p_handle_hash);
  IF NOT FOUND THEN
    outcome := 'invalid_session';
    RETURN NEXT;
    RETURN;
  END IF;
  PERFORM uts.lock_subject(live.account_id);
  IF NOT uts.organization_authority_unheld(p_org) THEN
    outcome := 'org_denied';
    RETURN NEXT;
    RETURN;
  END IF;
  IF p_purpose = 'webhook-trigger' THEN
    target_prefix := CASE WHEN p_org IS NULL THEN 'user/' || live.account_id || '/'
      ELSE 'org/' || p_org::text || '/' END;
    IF NOT starts_with(p_target, target_prefix)
      OR substring(p_target FROM char_length(target_prefix) + 1) !~ '^[a-zA-Z0-9_-]+$'
    THEN
      outcome := 'org_denied';
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;
  IF p_principal = 'webhook_bot' OR (p_org IS NOT NULL AND (p_principal = 'security_actor' OR p_kind = 'root')) THEN
    SELECT role INTO member_role FROM uts.org_memberships
    WHERE account_id = live.account_id AND org_id = p_org AND status = 'active';
    IF member_role IS NULL
      OR (p_principal = 'security_actor' AND member_role NOT IN ('owner', 'admin', 'billing_manager'))
      OR (p_principal = 'webhook_bot' AND member_role NOT IN ('owner', 'admin'))
      OR (p_kind = 'root' AND p_principal = 'session' AND member_role NOT IN ('owner', 'admin'))
      OR (p_principal = 'webhook_bot' AND NOT EXISTS (
        SELECT FROM uts.accounts AS account
        JOIN uts.org_memberships AS membership ON membership.account_id = account.id
        WHERE account.id = 'bot-webhook-' || p_org::text AND account.status = 'active'
          AND membership.org_id = p_org AND membership.status = 'active'
          AND membership.role IN ('owner', 'member')
      ))
    THEN
      outcome := 'org_denied';
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;

  SELECT result.outcome, result.grant_id INTO outcome, grant_id
  FROM uts.create_workflow_grant(
    p_environment, p_handle_hash, p_assertion_jkt, p_assertion_jti, p_assertion_expires_at,
    p_purpose, p_actor, p_scopes, p_org
  ) AS result;
  IF outcome = 'created' THEN
    INSERT INTO uts.work_sources (
      grant_id, environment, kind, audience, target, principal, sso_connection_id, sso_organization_id
    ) VALUES (
      grant_id, p_environment, p_kind, p_audience, p_target, p_principal, live.sso_connection_id, live.sso_organization_id
    );
  END IF;
  RETURN NEXT;
END
$$;

CREATE FUNCTION uts.find_work_source_root(
  p_environment text, p_grant uuid, p_actor text, p_purpose text, p_scope text
) RETURNS TABLE (target text, org_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  source_org uuid;
BEGIN
  SELECT g.org_id INTO source_org FROM uts.workflow_grants AS g
  WHERE g.id = p_grant AND g.requesting_workload = p_actor AND g.status = 'active';
  IF NOT FOUND OR NOT uts.organization_authority_unheld(source_org) THEN RETURN; END IF;
  RETURN QUERY
  SELECT s.target, g.org_id
  FROM uts.work_sources AS s
  JOIN uts.workflow_grants AS g ON g.id = s.grant_id
  JOIN uts.accounts AS authorizer ON authorizer.id = g.account_id
  LEFT JOIN uts.org_memberships AS member ON member.org_id = g.org_id AND member.account_id = g.account_id
  LEFT JOIN uts.org_sso_policies AS sso ON sso.org_id = g.org_id
  WHERE g.id = p_grant AND s.environment = p_environment AND s.kind = 'root'
    AND g.status = 'active' AND g.requesting_workload = p_actor
    AND g.purpose = p_purpose AND p_scope = ANY(g.allowed_scopes)
    AND authorizer.status = 'active' AND NOT uts.subject_revoked_since(g.account_id, g.created_at)
    AND (g.org_id IS NULL OR (
      member.status = 'active' AND uts.role_allows_scopes(ARRAY[p_scope], member.role)
      AND (member.role IN ('owner', 'admin') OR (s.principal = 'security_actor' AND member.role = 'billing_manager'))
      AND (sso.enforcement IS DISTINCT FROM 'required' OR EXISTS (
        SELECT FROM uts.sso_connections AS connection
        WHERE connection.org_id = g.org_id AND connection.status = 'active'
          AND connection.workos_connection_id = s.sso_connection_id
          AND connection.workos_organization_id = s.sso_organization_id
      ))
    ))
  FOR SHARE OF g;
END
$$;

CREATE FUNCTION uts.derive_work_source(
  p_environment text, p_grant uuid, p_actor text, p_purpose text, p_scope text, p_kind text, p_target text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  child_id uuid;
  root uts.workflow_grants%ROWTYPE;
BEGIN
  -- Serialize retries and revocation on the root. Recheck after the Web authorization round trip.
  SELECT g.* INTO root FROM uts.workflow_grants AS g
  JOIN uts.work_sources AS s ON s.grant_id = g.id AND s.kind = 'root'
  WHERE g.id = p_grant AND g.requesting_workload = p_actor
  FOR UPDATE OF g;
  IF NOT FOUND OR NOT EXISTS (
    SELECT FROM uts.find_work_source_root(p_environment, p_grant, p_actor, p_purpose, p_scope)
  ) THEN
    RETURN NULL;
  END IF;

  SELECT g.id INTO child_id FROM uts.work_sources AS s
  JOIN uts.workflow_grants AS g ON g.id = s.grant_id
  WHERE s.parent_grant_id = p_grant AND s.target = p_target AND s.derivation_scope = p_scope;
  IF FOUND THEN
    -- A retry never reopens a revoked child.
    IF EXISTS (SELECT FROM uts.workflow_grants WHERE id = child_id AND status = 'active') THEN
      RETURN child_id;
    END IF;
    RETURN NULL;
  END IF;

  INSERT INTO uts.workflow_grants (account_id, purpose, requesting_workload, client_id, allowed_scopes, org_id)
  VALUES (root.account_id, root.purpose, root.requesting_workload, root.client_id, ARRAY[p_scope], root.org_id)
  RETURNING id INTO child_id;
  INSERT INTO uts.work_sources (
    grant_id, environment, kind, audience, target, principal, sso_connection_id, sso_organization_id,
    parent_grant_id, derivation_scope
  )
  SELECT child_id, s.environment, p_kind, s.audience, p_target, s.principal, s.sso_connection_id,
    s.sso_organization_id, p_grant, p_scope
  FROM uts.work_sources AS s WHERE s.grant_id = p_grant;
  PERFORM uts.write_audit_event(
    p_environment, 'ai.kilo.uts.workflow_grant.created', 3002, 1, 'success', NULL, root.account_id,
    jsonb_strip_nulls(jsonb_build_object(
      'grantId', child_id, 'parentGrantId', p_grant, 'purpose', root.purpose,
      'requestingWorkload', p_actor, 'org', root.org_id, 'scopes', to_jsonb(ARRAY[p_scope])
    ))
  );
  RETURN child_id;
END
$$;

-- The unbound C2 route cannot mint a resource-bound grant. The old implementation is private.
ALTER FUNCTION uts.mint_workflow_token(text, text, uuid, text, text[], integer)
  RENAME TO mint_unbound_workflow_token;
REVOKE ALL ON FUNCTION uts.mint_unbound_workflow_token(text, text, uuid, text, text[], integer)
  FROM uts_app, PUBLIC;

CREATE FUNCTION uts.mint_workflow_token(text, text, uuid, text, text[], integer)
RETURNS TABLE (outcome text, token_id uuid, subject_id text, org_id uuid, purpose text, grant_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT FROM uts.work_sources WHERE work_sources.grant_id = $3) THEN
    outcome := 'grant_inactive';
    RETURN NEXT;
  ELSE
    RETURN QUERY SELECT * FROM uts.mint_unbound_workflow_token($1, $2, $3, $4, $5, $6);
  END IF;
END
$$;

CREATE FUNCTION uts.exchange_work_source(
  p_environment text,
  p_grant uuid,
  p_actor text,
  p_kind text,
  p_audience text,
  p_purpose text,
  p_scope text,
  p_target text,
  p_principal text,
  p_resolved_subject text,
  p_link_validated boolean
) RETURNS TABLE (outcome text, token_id uuid, subject_id text, org_id uuid, parent_grant_id uuid, root text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  source record;
  source_org uuid;
BEGIN
  SELECT g.org_id INTO source_org FROM uts.workflow_grants AS g
  WHERE g.id = p_grant AND g.requesting_workload = p_actor AND g.status = 'active';
  IF NOT FOUND OR NOT uts.organization_authority_unheld(source_org) THEN
    outcome := 'invalid_grant';
    RETURN NEXT;
    RETURN;
  END IF;
  SELECT g.account_id, g.org_id, g.created_at, s.principal, s.parent_grant_id, parent.target AS root_target INTO source
  FROM uts.work_sources AS s
  LEFT JOIN uts.work_sources AS parent ON parent.grant_id = s.parent_grant_id
  JOIN uts.workflow_grants AS g ON g.id = s.grant_id
  JOIN uts.accounts AS authorizer ON authorizer.id = g.account_id
  LEFT JOIN uts.org_memberships AS member ON member.org_id = g.org_id AND member.account_id = g.account_id
  LEFT JOIN uts.org_sso_policies AS sso ON sso.org_id = g.org_id
  WHERE g.id = p_grant AND g.status = 'active' AND g.requesting_workload = p_actor
    AND g.purpose = p_purpose AND p_scope = ANY(g.allowed_scopes)
    AND s.environment = p_environment AND s.kind <> 'root'
    AND s.kind = p_kind AND s.audience = p_audience AND s.target = p_target
    AND (g.purpose NOT IN ('security-auto-analysis', 'code-review') OR s.parent_grant_id IS NOT NULL)
    AND (s.parent_grant_id IS NULL OR EXISTS (
      SELECT FROM uts.find_work_source_root(p_environment, s.parent_grant_id, p_actor, p_purpose, p_scope)
    ))
    AND s.principal = p_principal
    AND authorizer.status = 'active' AND NOT uts.subject_revoked_since(g.account_id, g.created_at)
    AND (g.org_id IS NULL OR (
      member.status = 'active' AND uts.role_allows_scopes(ARRAY[p_scope], member.role)
      AND (s.principal = 'session'
        OR member.role IN ('owner', 'admin')
        OR (s.principal = 'security_actor' AND member.role = 'billing_manager'))
      AND (sso.enforcement IS DISTINCT FROM 'required' OR EXISTS (
        SELECT FROM uts.sso_connections AS connection
        WHERE connection.org_id = g.org_id AND connection.status = 'active'
          AND connection.workos_connection_id = s.sso_connection_id
          AND connection.workos_organization_id = s.sso_organization_id
      ))
    ))
  FOR SHARE OF g;

  IF NOT FOUND THEN
    outcome := 'invalid_grant';
    RETURN NEXT;
    RETURN;
  END IF;
  org_id := source.org_id;
  parent_grant_id := source.parent_grant_id;
  IF parent_grant_id IS NOT NULL AND p_link_validated IS NOT TRUE THEN
    outcome := 'validate_link';
    root := source.root_target;
    RETURN NEXT;
    RETURN;
  END IF;
  IF source.principal = 'security_actor' AND org_id IS NOT NULL THEN
    IF p_resolved_subject IS NULL THEN
      outcome := 'resolve_principal';
      RETURN NEXT;
      RETURN;
    END IF;
    subject_id := p_resolved_subject;
  ELSIF source.principal = 'webhook_bot' THEN
    subject_id := 'bot-webhook-' || org_id::text;
  ELSE
    subject_id := source.account_id;
  END IF;
  IF (source.principal = 'webhook_bot' OR (source.principal = 'security_actor' AND org_id IS NOT NULL))
    AND NOT EXISTS (
    SELECT FROM uts.accounts AS account
    JOIN uts.org_memberships AS member ON member.account_id = account.id
    WHERE account.id = subject_id AND account.status = 'active'
      AND member.org_id = source.org_id AND member.status = 'active'
      AND member.role IN ('owner', 'member')
      AND NOT uts.subject_revoked_since(account.id, source.created_at)
  ) THEN
    outcome := 'invalid_grant';
    subject_id := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  token_id := gen_random_uuid();
  PERFORM uts.write_audit_event(
    p_environment, 'ai.kilo.uts.workflow_token.issued', 3002, 1, 'success', NULL, subject_id,
    jsonb_strip_nulls(jsonb_build_object(
      'grantId', p_grant, 'purpose', p_purpose, 'requestingWorkload', p_actor, 'org', org_id,
      'scopes', to_jsonb(ARRAY[p_scope]), 'audiences', to_jsonb(uts.scope_audiences(ARRAY[p_scope])),
      'tokenRefs', to_jsonb(ARRAY[token_id::text])
    ))
  );
  outcome := 'issued';
  RETURN NEXT;
END
$$;

CREATE FUNCTION uts.revoke_work_source(p_environment text, p_actor text, p_grant uuid, p_target text)
RETURNS TABLE (outcome text, feed_entries jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  source record;
BEGIN
  SELECT g.account_id, g.status INTO source FROM uts.work_sources AS s
  JOIN uts.workflow_grants AS g ON g.id = s.grant_id
  WHERE g.id = p_grant AND s.target = p_target
    AND (
      (p_actor <> 'web' AND g.requesting_workload = p_actor)
      OR (p_actor = 'web' AND (
        (s.kind = 'root' AND (
          (g.requesting_workload = 'security-auto-analysis' AND g.purpose = 'security-auto-analysis')
          OR (g.requesting_workload = 'kilo-code-review-worker' AND g.purpose = 'code-review')
        ))
        OR (s.kind = 'installation' AND g.requesting_workload = 'web' AND s.parent_grant_id IS NULL
          AND g.purpose IN ('slack-bot', 'github-bot', 'discord-bot')
          AND p_target ~ '^installation:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
      ))
    )
    AND s.environment = p_environment
  FOR UPDATE OF g;
  IF NOT FOUND THEN
    outcome := 'not_found';
    feed_entries := '[]'::jsonb;
    RETURN NEXT;
    RETURN;
  END IF;
  IF source.status = 'active' THEN
    UPDATE uts.workflow_grants SET status = 'revoked', revoked_at = now() WHERE id = p_grant;
    INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
    VALUES ('workflow_grant', p_grant::text, now() + interval '20 minutes')
    ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO NOTHING;
    PERFORM uts.write_audit_event(
      p_environment, 'ai.kilo.uts.workflow_grant.revoked', 3002, 2, 'success', NULL, source.account_id,
      jsonb_build_object('grantId', p_grant, 'requestingWorkload', p_actor)
    );
  END IF;
  -- The same caller can retry a committed revoke when the previous response or feed write failed.
  outcome := 'revoked';
  feed_entries := uts.live_feed_entries('workflow_grant', ARRAY[p_grant::text]);
  RETURN NEXT;
END
$$;

REVOKE ALL ON FUNCTION
  uts.create_work_source(text, bytea, bytea, text, timestamptz, text, text, text[], uuid, text, text, text, text),
  uts.find_work_source_root(text, uuid, text, text, text),
  uts.derive_work_source(text, uuid, text, text, text, text, text),
  uts.mint_workflow_token(text, text, uuid, text, text[], integer),
  uts.exchange_work_source(text, uuid, text, text, text, text, text, text, text, text, boolean),
  uts.revoke_work_source(text, text, uuid, text)
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  uts.create_work_source(text, bytea, bytea, text, timestamptz, text, text, text[], uuid, text, text, text, text),
  uts.find_work_source_root(text, uuid, text, text, text),
  uts.derive_work_source(text, uuid, text, text, text, text, text),
  uts.mint_workflow_token(text, text, uuid, text, text[], integer),
  uts.exchange_work_source(text, uuid, text, text, text, text, text, text, text, text, boolean),
  uts.revoke_work_source(text, text, uuid, text)
TO uts_app;
