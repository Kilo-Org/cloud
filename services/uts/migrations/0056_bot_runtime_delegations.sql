SET LOCAL ROLE uts_owner;

CREATE TABLE uts.bot_runtime_delegations (
  -- Workspace UUID: one immutable lease per reserved Worker workspace, including retries.
  id uuid PRIMARY KEY,
  environment text NOT NULL CHECK (environment IN ('production', 'development')),
  work_grant_id uuid NOT NULL REFERENCES uts.work_sources (grant_id) ON DELETE CASCADE,
  launch_scope text NOT NULL,
  launch_issued_at timestamptz NOT NULL,
  launch_kid text NOT NULL,
  deadline timestamptz NOT NULL,
  pepper_generation integer NOT NULL CHECK (pepper_generation > 0),
  pepper_tag bytea NOT NULL CHECK (octet_length(pepper_tag) = 32),
  revoked_at timestamptz
);
CREATE INDEX bot_runtime_delegations_work_grant_idx ON uts.bot_runtime_delegations (work_grant_id);
CREATE INDEX bot_runtime_delegations_deadline_idx ON uts.bot_runtime_delegations (deadline);

CREATE TABLE uts.bot_runtime_stops (
  environment text NOT NULL CHECK (environment IN ('production', 'development')),
  id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (environment, id)
);
CREATE INDEX bot_runtime_stops_expires_idx ON uts.bot_runtime_stops (expires_at);

CREATE FUNCTION uts.bot_runtime_source(p_environment text, p_grant uuid, p_launch_scope text)
RETURNS TABLE (subject text, organization_id uuid, purpose text, target text)
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  source_org uuid;
BEGIN
  SELECT g.org_id INTO source_org FROM uts.workflow_grants AS g
  WHERE g.id = p_grant AND g.requesting_workload = 'web' AND g.status = 'active';
  IF NOT FOUND OR NOT uts.organization_authority_unheld(source_org) THEN RETURN; END IF;
  RETURN QUERY
  SELECT g.account_id::text, g.org_id, g.purpose, s.target
  FROM uts.workflow_grants AS g
  JOIN uts.work_sources AS s ON s.grant_id = g.id
  JOIN uts.accounts AS account ON account.id = g.account_id
  LEFT JOIN uts.org_memberships AS member ON member.org_id = g.org_id AND member.account_id = g.account_id
  LEFT JOIN uts.org_sso_policies AS policy ON policy.org_id = g.org_id
  WHERE g.id = p_grant AND s.environment = p_environment
    AND g.status = 'active' AND g.requesting_workload = 'web'
    AND s.kind = 'installation' AND s.principal = 'session' AND s.parent_grant_id IS NULL
    AND p_launch_scope = ANY(g.allowed_scopes)
    AND p_launch_scope = CASE g.purpose
      WHEN 'slack-bot' THEN 'cloud-agent-next:slack.session.launch'
      WHEN 'github-bot' THEN 'cloud-agent-next:github-bot.session.launch'
      WHEN 'discord-bot' THEN 'cloud-agent-next:discord.session.launch'
    END
    AND account.status = 'active' AND NOT uts.subject_revoked_since(g.account_id, g.created_at)
    AND (g.org_id IS NULL OR (
      member.status = 'active' AND uts.role_allows_scopes(ARRAY[p_launch_scope], member.role)
      AND (policy.enforcement IS DISTINCT FROM 'required' OR EXISTS (
        SELECT FROM uts.sso_connections AS connection
        WHERE connection.org_id = g.org_id AND connection.status = 'active'
          AND connection.workos_connection_id = s.sso_connection_id
          AND connection.workos_organization_id = s.sso_organization_id
      ))
    ))
  FOR SHARE OF g;
END
$$;

CREATE FUNCTION uts.register_bot_runtime_delegation(
  p_environment text, p_id uuid, p_grant uuid, p_scope text, p_subject text, p_org uuid,
  p_target text, p_issued_at timestamptz, p_kid text, p_deadline timestamptz,
  p_generation integer, p_tag bytea
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  lease uts.bot_runtime_delegations%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('bot_runtime:' || p_environment || ':' || p_id::text, 0));
  PERFORM FROM uts.runtime_delegation_pepper_generations
  WHERE environment = p_environment AND generation = p_generation FOR SHARE;
  IF NOT FOUND THEN
    RETURN 'pepper_unavailable';
  END IF;
  IF p_id = p_grant OR p_deadline <= clock_timestamp() OR uts.subject_revoked_since(p_subject, p_issued_at)
    OR EXISTS (SELECT FROM uts.runtime_delegation_revoked_keys WHERE kid = p_kid)
    OR EXISTS (
      SELECT FROM uts.bot_runtime_stops
      WHERE environment = p_environment AND id = p_id AND expires_at > clock_timestamp()
    )
    OR NOT EXISTS (
      SELECT FROM uts.bot_runtime_source(p_environment, p_grant, p_scope) AS source
      WHERE source.subject = p_subject AND source.target = p_target
        AND source.organization_id IS NOT DISTINCT FROM p_org
    )
  THEN
    RETURN 'invalid_grant';
  END IF;
  INSERT INTO uts.bot_runtime_delegations (
    id, environment, work_grant_id, launch_scope, launch_issued_at, launch_kid, deadline,
    pepper_generation, pepper_tag
  ) VALUES (
    p_id, p_environment, p_grant, p_scope, p_issued_at, p_kid, p_deadline, p_generation, p_tag
  ) ON CONFLICT (id) DO NOTHING;
  SELECT * INTO lease FROM uts.bot_runtime_delegations WHERE id = p_id FOR UPDATE;
  IF lease.environment IS DISTINCT FROM p_environment OR lease.work_grant_id IS DISTINCT FROM p_grant
    OR lease.launch_scope IS DISTINCT FROM p_scope OR lease.deadline IS DISTINCT FROM p_deadline
    OR lease.revoked_at IS NOT NULL
  THEN
    RETURN 'invalid_grant';
  END IF;
  RETURN 'registered';
END
$$;

CREATE FUNCTION uts.read_bot_runtime_delegation(p_environment text, p_id uuid)
RETURNS TABLE (grant_id uuid, subject text, organization_id uuid, purpose text, target text)
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT lease.work_grant_id, source.subject, source.organization_id, source.purpose, source.target
  FROM uts.bot_runtime_delegations AS lease
  JOIN uts.runtime_delegation_pepper_generations AS pepper
    ON pepper.environment = lease.environment AND pepper.generation = lease.pepper_generation
  CROSS JOIN LATERAL uts.bot_runtime_source(p_environment, lease.work_grant_id, lease.launch_scope) AS source
  WHERE lease.id = p_id AND lease.environment = p_environment
    AND lease.revoked_at IS NULL AND lease.deadline > clock_timestamp()
    AND NOT uts.subject_revoked_since(source.subject, lease.launch_issued_at)
    AND NOT EXISTS (SELECT FROM uts.runtime_delegation_revoked_keys WHERE kid = lease.launch_kid);
$$;

CREATE FUNCTION uts.renew_bot_runtime_delegation(
  p_environment text, p_id uuid, p_generation integer, p_tag bytea, p_issued_at timestamptz
) RETURNS TABLE (outcome text, grant_id uuid, subject text, organization_id uuid, purpose text, token_id uuid, lifetime_seconds integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  lease uts.bot_runtime_delegations%ROWTYPE;
  principal record;
  active_generation integer;
BEGIN
  SELECT generation INTO active_generation FROM uts.runtime_delegation_pepper_generations
  WHERE environment = p_environment FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO lease FROM uts.bot_runtime_delegations
  WHERE id = p_id AND environment = p_environment AND pepper_generation = active_generation
  FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO principal FROM uts.read_bot_runtime_delegation(p_environment, p_id);
  IF NOT FOUND THEN RETURN; END IF;
  lifetime_seconds := least(300, floor(extract(epoch FROM lease.deadline - p_issued_at)))::integer;
  IF lifetime_seconds < 1 THEN RETURN; END IF;
  IF active_generation IS DISTINCT FROM p_generation THEN
    outcome := 'pepper_unavailable';
    lifetime_seconds := NULL;
    RETURN NEXT;
    RETURN;
  END IF;
  IF lease.pepper_tag IS DISTINCT FROM p_tag THEN RETURN; END IF;
  outcome := 'issued';
  grant_id := principal.grant_id;
  subject := principal.subject;
  purpose := principal.purpose;
  organization_id := principal.organization_id;
  token_id := gen_random_uuid();
  PERFORM uts.write_audit_event(
    p_environment, 'ai.kilo.uts.workflow_token.issued', 3002, 1, 'success', NULL, subject,
    jsonb_strip_nulls(jsonb_build_object(
      'grantId', grant_id, 'delegationId', p_id, 'purpose', principal.purpose,
      'requestingWorkload', 'cloud-agent-next', 'org', organization_id,
      'scopes', jsonb_build_array('kilo-gateway:inference'), 'tokenRefs', jsonb_build_array(token_id)
    ))
  );
  RETURN NEXT;
END
$$;

CREATE FUNCTION uts.revoke_bot_runtime_delegation(p_environment text, p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('bot_runtime:' || p_environment || ':' || p_id::text, 0));
  UPDATE uts.bot_runtime_delegations SET revoked_at = now()
  WHERE id = p_id AND environment = p_environment AND revoked_at IS NULL;
  IF FOUND THEN
    INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
    VALUES ('workflow_grant', p_id::text, now() + interval '20 minutes')
    ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO NOTHING;
  ELSIF NOT EXISTS (
    SELECT FROM uts.bot_runtime_delegations WHERE id = p_id AND environment = p_environment
  ) THEN
    INSERT INTO uts.bot_runtime_stops (environment, id, expires_at)
    VALUES (p_environment, p_id, now() + interval '20 minutes')
    ON CONFLICT (environment, id) DO NOTHING;
    RETURN '[]'::jsonb;
  END IF;
  RETURN uts.live_feed_entries('workflow_grant', ARRAY[p_id::text]);
END
$$;

CREATE FUNCTION uts.maintain_bot_runtime_delegations() RETURNS TABLE (kind text, deleted integer)
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH expired AS (
    SELECT id FROM uts.bot_runtime_delegations WHERE deadline <= now()
    ORDER BY deadline LIMIT 5000 FOR UPDATE SKIP LOCKED
  ), cleared AS (
    DELETE FROM uts.bot_runtime_delegations AS lease USING expired WHERE lease.id = expired.id RETURNING 1
  ), expired_stops AS (
    SELECT environment, id FROM uts.bot_runtime_stops WHERE expires_at <= now()
    ORDER BY expires_at LIMIT 5000 FOR UPDATE SKIP LOCKED
  ), cleared_stops AS (
    DELETE FROM uts.bot_runtime_stops AS stop USING expired_stops
    WHERE stop.environment = expired_stops.environment AND stop.id = expired_stops.id RETURNING 1
  )
  SELECT 'bot_runtime_delegations'::text, count(*)::integer FROM cleared
  UNION ALL
  SELECT 'bot_runtime_stops'::text, count(*)::integer FROM cleared_stops;
$$;

REVOKE ALL ON FUNCTION uts.bot_runtime_source(text, uuid, text),
  uts.register_bot_runtime_delegation(text, uuid, uuid, text, text, uuid, text, timestamptz, text, timestamptz, integer, bytea),
  uts.read_bot_runtime_delegation(text, uuid), uts.renew_bot_runtime_delegation(text, uuid, integer, bytea, timestamptz),
  uts.revoke_bot_runtime_delegation(text, uuid), uts.maintain_bot_runtime_delegations() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  uts.register_bot_runtime_delegation(text, uuid, uuid, text, text, uuid, text, timestamptz, text, timestamptz, integer, bytea),
  uts.read_bot_runtime_delegation(text, uuid), uts.renew_bot_runtime_delegation(text, uuid, integer, bytea, timestamptz),
  uts.revoke_bot_runtime_delegation(text, uuid), uts.maintain_bot_runtime_delegations() TO uts_app;
