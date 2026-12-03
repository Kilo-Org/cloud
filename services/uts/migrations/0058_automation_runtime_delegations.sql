SET LOCAL ROLE uts_owner;

ALTER TABLE uts.bot_runtime_delegations ADD COLUMN automation_source jsonb;

-- Keep lease lifecycle and pepper checks in the existing workspace lease store.
CREATE FUNCTION uts.automation_runtime_source_active(p_environment text, p_source jsonb)
RETURNS boolean
LANGUAGE sql
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT FROM uts.work_sources AS source
    JOIN uts.workflow_grants AS grant_record ON grant_record.id = source.grant_id
    JOIN uts.accounts AS authorizer ON authorizer.id = grant_record.account_id
    JOIN uts.accounts AS principal ON principal.id = p_source->>'subject'
    LEFT JOIN uts.org_memberships AS member
      ON member.org_id = grant_record.org_id AND member.account_id = grant_record.account_id
    LEFT JOIN uts.org_memberships AS principal_member
      ON principal_member.org_id = grant_record.org_id AND principal_member.account_id = principal.id
    LEFT JOIN uts.org_sso_policies AS policy ON policy.org_id = grant_record.org_id
    JOIN (VALUES
      ('cloud-agent-next:security-analysis.control', 'security-auto-analysis', 'security-auto-analysis', 'run', 'security_actor', 'security-auto-analysis'),
      ('cloud-agent-next:review-session.start', 'kilo-code-review-worker', 'code-review', 'installation', 'session', 'code-review'),
      ('cloud-agent-next:webhook.personal.execute', 'cloudflare-webhook-agent-ingest', 'webhook-trigger', 'installation', 'session', 'webhook-agent-ingest'),
      ('cloud-agent-next:webhook.creator.execute', 'cloudflare-webhook-agent-ingest', 'webhook-trigger', 'installation', 'session', 'webhook-agent-ingest'),
      ('cloud-agent-next:webhook.org-bot.execute', 'cloudflare-webhook-agent-ingest', 'webhook-trigger', 'installation', 'webhook_bot', 'webhook-agent-ingest')
    ) AS expected(scope, actor, purpose, kind, principal_kind, audience)
      ON expected.scope = p_source->>'scope'
    WHERE source.environment = p_environment
      AND source.grant_id = (p_source->>'grantId')::uuid
      AND source.target = p_source->>'target'
      AND source.parent_grant_id IS NOT DISTINCT FROM (p_source->>'rootGrantId')::uuid
      AND source.kind = expected.kind AND source.principal = expected.principal_kind
      AND source.audience = expected.audience
      AND expected.scope = ANY(grant_record.allowed_scopes)
      AND grant_record.purpose = expected.purpose AND grant_record.requesting_workload = expected.actor
      AND grant_record.org_id IS NOT DISTINCT FROM (p_source->>'organizationId')::uuid
      AND grant_record.status = 'active'
      AND uts.organization_authority_unheld(grant_record.org_id)
      AND authorizer.status = 'active' AND principal.status = 'active'
      AND NOT uts.subject_revoked_since(authorizer.id, grant_record.created_at)
      AND NOT uts.subject_revoked_since(principal.id, grant_record.created_at)
      AND CASE expected.scope
        WHEN 'cloud-agent-next:webhook.personal.execute' THEN grant_record.org_id IS NULL
          AND principal.id = authorizer.id AND source.parent_grant_id IS NULL AND p_source ? 'requestId'
        WHEN 'cloud-agent-next:webhook.creator.execute' THEN grant_record.org_id IS NOT NULL
          AND principal.id = authorizer.id AND source.parent_grant_id IS NULL AND p_source ? 'requestId'
        WHEN 'cloud-agent-next:webhook.org-bot.execute' THEN grant_record.org_id IS NOT NULL
          AND principal.id = 'bot-webhook-' || grant_record.org_id::text
          AND source.parent_grant_id IS NULL AND p_source ? 'requestId'
          AND member.role IN ('owner', 'admin')
          AND principal_member.status = 'active' AND principal_member.role IN ('owner', 'member')
        WHEN 'cloud-agent-next:review-session.start' THEN principal.id = authorizer.id
          AND source.parent_grant_id IS NOT NULL AND source.derivation_scope = expected.scope
        WHEN 'cloud-agent-next:security-analysis.control' THEN source.parent_grant_id IS NOT NULL
          AND source.derivation_scope = expected.scope
          AND CASE WHEN grant_record.org_id IS NULL THEN principal.id = authorizer.id
            ELSE member.role IN ('owner', 'admin', 'billing_manager')
              AND principal_member.status = 'active' AND principal_member.role IN ('owner', 'member') END
      END
      AND (grant_record.org_id IS NULL OR (
        member.status = 'active' AND uts.role_allows_scopes(ARRAY[expected.scope], member.role)
        AND (policy.enforcement IS DISTINCT FROM 'required' OR EXISTS (
          SELECT FROM uts.sso_connections AS connection
          WHERE connection.org_id = grant_record.org_id AND connection.status = 'active'
            AND connection.workos_connection_id = source.sso_connection_id
            AND connection.workos_organization_id = source.sso_organization_id
        ))
      ))
      AND (source.parent_grant_id IS NULL OR EXISTS (
        SELECT FROM uts.find_work_source_root(
          p_environment, source.parent_grant_id, expected.actor, expected.purpose, expected.scope
        )
      ))
    FOR SHARE OF grant_record, principal, authorizer
  );
$$;

CREATE FUNCTION uts.register_workspace_runtime_delegation(
  p_environment text, p_id uuid, p_grant uuid, p_scope text, p_subject text, p_org uuid,
  p_target text, p_issued_at timestamptz, p_kid text, p_deadline timestamptz,
  p_generation integer, p_tag bytea, p_source jsonb
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  lease uts.bot_runtime_delegations%ROWTYPE;
  active_source boolean;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('bot_runtime:' || p_environment || ':' || p_id::text, 0));
  PERFORM FROM uts.runtime_delegation_pepper_generations
  WHERE environment = p_environment AND generation = p_generation FOR SHARE;
  IF NOT FOUND THEN RETURN 'pepper_unavailable'; END IF;
  IF p_id = p_grant OR p_id = (p_source->>'rootGrantId')::uuid
    OR p_deadline <= clock_timestamp()
    OR uts.subject_revoked_since(p_subject, p_issued_at)
    OR EXISTS (SELECT FROM uts.runtime_delegation_revoked_keys WHERE kid = p_kid)
    OR EXISTS (
      SELECT FROM uts.bot_runtime_stops
      WHERE environment = p_environment AND id = p_id AND expires_at > clock_timestamp()
    )
  THEN RETURN 'invalid_grant'; END IF;
  IF p_source IS NULL THEN
    active_source := EXISTS (
      SELECT FROM uts.bot_runtime_source(p_environment, p_grant, p_scope) AS source
      WHERE source.subject = p_subject AND source.target = p_target
        AND source.organization_id IS NOT DISTINCT FROM p_org
    );
  ELSE
    active_source := uts.automation_runtime_source_active(p_environment, p_source);
  END IF;
  IF NOT active_source THEN RETURN 'invalid_grant'; END IF;

  INSERT INTO uts.bot_runtime_delegations (
    id, environment, work_grant_id, launch_scope, launch_issued_at, launch_kid, deadline,
    pepper_generation, pepper_tag, automation_source
  ) VALUES (
    p_id, p_environment, p_grant, p_scope, p_issued_at, p_kid, p_deadline,
    p_generation, p_tag, p_source
  ) ON CONFLICT (id) DO NOTHING;
  SELECT * INTO lease FROM uts.bot_runtime_delegations WHERE id = p_id FOR UPDATE;
  IF lease.environment IS DISTINCT FROM p_environment
    OR lease.work_grant_id IS DISTINCT FROM p_grant OR lease.launch_scope IS DISTINCT FROM p_scope
    OR lease.automation_source IS DISTINCT FROM p_source
    OR lease.deadline IS DISTINCT FROM p_deadline
    OR lease.revoked_at IS NOT NULL
  THEN RETURN 'invalid_grant'; END IF;
  RETURN 'registered';
END
$$;

CREATE OR REPLACE FUNCTION uts.register_bot_runtime_delegation(
  p_environment text, p_id uuid, p_grant uuid, p_scope text, p_subject text, p_org uuid,
  p_target text, p_issued_at timestamptz, p_kid text, p_deadline timestamptz,
  p_generation integer, p_tag bytea
) RETURNS text
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT uts.register_workspace_runtime_delegation(
    p_environment, p_id, p_grant, p_scope, p_subject, p_org, p_target, p_issued_at,
    p_kid, p_deadline, p_generation, p_tag, NULL
  );
$$;

CREATE FUNCTION uts.register_automation_runtime_delegation(
  p_environment text, p_id uuid, p_source jsonb, p_issued_at timestamptz, p_kid text,
  p_deadline timestamptz, p_generation integer, p_tag bytea
) RETURNS text
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT uts.register_workspace_runtime_delegation(
    p_environment, p_id, (p_source->>'grantId')::uuid, p_source->>'scope',
    p_source->>'subject', (p_source->>'organizationId')::uuid, p_source->>'target',
    p_issued_at, p_kid, p_deadline, p_generation, p_tag, p_source
  ) WHERE p_source IS NOT NULL;
$$;

CREATE OR REPLACE FUNCTION uts.read_bot_runtime_delegation(p_environment text, p_id uuid)
RETURNS TABLE (grant_id uuid, subject text, organization_id uuid, purpose text, target text)
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH live AS MATERIALIZED (
    SELECT lease.* FROM uts.bot_runtime_delegations AS lease
    JOIN uts.runtime_delegation_pepper_generations AS pepper
      ON pepper.environment = lease.environment AND pepper.generation = lease.pepper_generation
    WHERE lease.id = p_id AND lease.environment = p_environment
      AND lease.revoked_at IS NULL AND lease.deadline > clock_timestamp()
      AND NOT EXISTS (SELECT FROM uts.runtime_delegation_revoked_keys WHERE kid = lease.launch_kid)
  )
  SELECT lease.work_grant_id, source.subject, source.organization_id, source.purpose, source.target
  FROM live AS lease
  CROSS JOIN LATERAL uts.bot_runtime_source(p_environment, lease.work_grant_id, lease.launch_scope) AS source
  WHERE lease.automation_source IS NULL
    AND NOT uts.subject_revoked_since(source.subject, lease.launch_issued_at)
  UNION ALL
  SELECT lease.work_grant_id, lease.automation_source->>'subject',
    (lease.automation_source->>'organizationId')::uuid, grant_record.purpose,
    lease.automation_source->>'target'
  FROM live AS lease
  JOIN uts.workflow_grants AS grant_record ON grant_record.id = lease.work_grant_id
  WHERE lease.automation_source IS NOT NULL
    AND NOT uts.subject_revoked_since(lease.automation_source->>'subject', lease.launch_issued_at)
    AND uts.automation_runtime_source_active(p_environment, lease.automation_source);
$$;

CREATE FUNCTION uts.read_workspace_runtime_link(p_environment text, p_id uuid) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce(lease.automation_source, jsonb_build_object(
    'grantId', source.grant_id, 'subject', source.subject,
    'organizationId', source.organization_id, 'target', source.target, 'purpose', source.purpose
  ))
  FROM uts.read_bot_runtime_delegation(p_environment, p_id) AS source
  JOIN uts.bot_runtime_delegations AS lease ON lease.id = p_id AND lease.environment = p_environment;
$$;

REVOKE ALL ON FUNCTION uts.automation_runtime_source_active(text, jsonb),
  uts.register_workspace_runtime_delegation(text, uuid, uuid, text, text, uuid, text, timestamptz, text, timestamptz, integer, bytea, jsonb),
  uts.register_automation_runtime_delegation(text, uuid, jsonb, timestamptz, text, timestamptz, integer, bytea),
  uts.read_workspace_runtime_link(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  uts.register_automation_runtime_delegation(text, uuid, jsonb, timestamptz, text, timestamptz, integer, bytea),
  uts.read_workspace_runtime_link(text, uuid) TO uts_app;
