SET LOCAL ROLE uts_owner;

CREATE TABLE uts.workspace_sidebar_grants (
  id uuid PRIMARY KEY,
  authorization_id uuid NOT NULL UNIQUE,
  account_id uts.account_id NOT NULL REFERENCES uts.accounts(id) ON DELETE CASCADE,
  browser_session_id uuid NOT NULL REFERENCES uts.browser_sessions(id) ON DELETE CASCADE,
  org_id uuid,
  subject_issued_at timestamptz NOT NULL,
  subject_kid text NOT NULL,
  parent_binding jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  ended_at timestamptz
);

CREATE FUNCTION uts.workspace_sidebar_grant(
  p_environment text, p_action text, p_parent jsonb, p_browser_session_id uuid,
  p_subject_issued_at timestamptz, p_subject_kid text
) RETURNS TABLE (deadline double precision)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  grant_id uuid := (p_parent->>'grantId')::uuid;
  owner_id text := p_parent->>'ownerId';
  org_id uuid := (p_parent->>'organizationId')::uuid;
  cutoff timestamptz := to_timestamp((p_parent->>'deadline')::double precision);
  source_deadline timestamptz;
  stored uts.workspace_sidebar_grants;
BEGIN
  PERFORM uts.lock_subject(owner_id);
  IF p_action = 'register' THEN
    source_deadline := uts.check_worktree_browser_source(
      owner_id, p_browser_session_id, org_id, p_subject_issued_at, p_subject_kid);
    IF source_deadline IS NULL OR cutoff <= clock_timestamp()
      OR cutoff > now() + interval '24 hours' THEN RETURN; END IF;
    INSERT INTO uts.workspace_sidebar_grants (
      id, authorization_id, account_id, browser_session_id, org_id,
      subject_issued_at, subject_kid, parent_binding, expires_at
    ) VALUES (
      grant_id, (p_parent->>'authorizationId')::uuid, owner_id, p_browser_session_id, org_id,
      p_subject_issued_at, p_subject_kid, p_parent, least(cutoff, date_trunc('second', source_deadline))
    ) ON CONFLICT DO NOTHING;
    -- A later admission from a live browser session of the same owner renews the identical
    -- binding: the source moves to that session and the deadline to its fresh bound. An ended
    -- grant stays ended; a different binding or an older admission changes nothing.
    UPDATE uts.workspace_sidebar_grants AS g
       SET browser_session_id = p_browser_session_id, subject_issued_at = p_subject_issued_at,
           subject_kid = p_subject_kid, expires_at = least(cutoff, date_trunc('second', source_deadline))
     WHERE g.id = grant_id AND g.parent_binding = p_parent AND g.ended_at IS NULL
       AND g.subject_issued_at < p_subject_issued_at;
  END IF;

  SELECT g.* INTO stored FROM uts.workspace_sidebar_grants AS g WHERE g.id = grant_id FOR UPDATE;
  IF NOT FOUND OR stored.parent_binding IS DISTINCT FROM p_parent THEN RETURN; END IF;
  IF p_action = 'revoke' THEN
    UPDATE uts.workspace_sidebar_grants SET ended_at = now() WHERE id = grant_id AND ended_at IS NULL;
    RETURN;
  END IF;
  IF p_action NOT IN ('register', 'derive', 'verify') OR stored.ended_at IS NOT NULL
    OR stored.expires_at <= clock_timestamp()
    OR (p_action = 'register' AND stored.browser_session_id IS DISTINCT FROM p_browser_session_id)
    OR uts.check_worktree_browser_source(stored.account_id, stored.browser_session_id,
      stored.org_id, stored.subject_issued_at, stored.subject_kid) IS NULL
  THEN RETURN; END IF;

  IF p_action IN ('register', 'derive') THEN
    PERFORM uts.write_audit_event(p_environment, 'ai.kilo.uts.token.issued', 6003, 1, 'success', NULL,
      stored.account_id, jsonb_build_object('grantType', 'workspace_sidebar', 'grantId', stored.id,
        'org', stored.org_id, 'workspace', stored.parent_binding->>'workspaceSessionId',
        'workload', 'cloud-agent-next', 'action', p_action));
  END IF;
  RETURN QUERY SELECT extract(epoch FROM stored.expires_at)::double precision;
END
$$;
REVOKE ALL ON FUNCTION uts.workspace_sidebar_grant(text, text, jsonb, uuid, timestamptz, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.workspace_sidebar_grant(text, text, jsonb, uuid, timestamptz, text) TO uts_app;

-- The workspace parent and worktree chat admissions live 5 minutes, as the scope registry says.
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
