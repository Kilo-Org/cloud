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
        'git-token-service:github-user-authorizations.read',
        'git-token-service:bitbucket.workspace-access-token',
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

CREATE FUNCTION uts.revoke_github_user_forge_grant(p_environment text, p_grant uuid)
RETURNS TABLE (outcome text, feed_entries jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  g uts.workflow_grants%ROWTYPE;
BEGIN
  SELECT * INTO g FROM uts.workflow_grants WHERE id = p_grant FOR UPDATE;
  IF FOUND THEN
    IF g.purpose <> 'git-forge' OR g.requesting_workload <> 'web'
      OR g.org_id IS NOT NULL
      OR g.allowed_scopes <> ARRAY['git-token-service:github-user-authorizations.read']::text[] THEN
      RETURN QUERY SELECT 'not_found'::text, '[]'::jsonb;
      RETURN;
    END IF;
    IF g.status = 'active' THEN
      UPDATE uts.workflow_grants SET status = 'revoked', revoked_at = now() WHERE id = p_grant;
      INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
      VALUES ('workflow_grant', p_grant::text, now() + interval '20 minutes')
      ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO NOTHING;
      PERFORM uts.write_audit_event(
        p_environment, 'ai.kilo.uts.workflow_grant.revoked', 3002, 2, 'success', NULL, g.account_id,
        jsonb_build_object('grantId', p_grant, 'requestingWorkload', 'web')
      );
    END IF;
  END IF;
  RETURN QUERY SELECT 'revoked'::text, uts.live_feed_entries('workflow_grant', ARRAY[p_grant::text]);
END
$$;

REVOKE ALL ON FUNCTION uts.revoke_github_user_forge_grant(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.revoke_github_user_forge_grant(text, uuid) TO uts_app;

-- Ends the `git-forge` grant one organization's Bitbucket workspace access token was enrolled
-- with. Only the web app's `git-forge` consent for that exact organization, holding that one
-- scope, matches; anything else answers as an unknown grant. The answer is the live feed entries
-- of the grant, whether it was ended now or earlier, so a retried retirement is a no-op success.
CREATE FUNCTION uts.revoke_bitbucket_workspace_access_token_grant(
  p_environment text, p_grant_id uuid, p_org_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  consent_account_id text;
  ended_id uuid;
BEGIN
  SELECT workflow.account_id INTO consent_account_id
  FROM uts.workflow_grants AS workflow
  WHERE workflow.id = p_grant_id AND workflow.org_id = p_org_id
    AND workflow.purpose = 'git-forge' AND workflow.requesting_workload = 'web'
    AND workflow.allowed_scopes =
      ARRAY['git-token-service:bitbucket.workspace-access-token']::text[]
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN '[]'::jsonb;
  END IF;

  UPDATE uts.workflow_grants AS workflow SET status = 'revoked', revoked_at = now()
  WHERE workflow.id = p_grant_id AND workflow.status = 'active'
  RETURNING workflow.id INTO ended_id;
  IF ended_id IS NOT NULL THEN
    INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
    VALUES ('workflow_grant', ended_id::text, now() + interval '20 minutes')
    ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO NOTHING;
    PERFORM uts.write_audit_event(
      p_environment, 'ai.kilo.uts.workflow_grant.revoked', 3002, 2, 'success', NULL,
      consent_account_id,
      jsonb_build_object(
        'grantIds', jsonb_build_array(ended_id::text), 'org', p_org_id, 'requestingWorkload', 'web'
      )
    );
  END IF;

  RETURN uts.live_feed_entries('workflow_grant', ARRAY[p_grant_id::text]);
END
$$;

REVOKE ALL ON FUNCTION uts.revoke_bitbucket_workspace_access_token_grant(text, uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.revoke_bitbucket_workspace_access_token_grant(text, uuid, uuid)
  TO uts_app;
