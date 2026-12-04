-- Keeps the GitLab credential read on the five-minute exchange lifetime and keeps the git-forge
-- retirement function GitHub-only now that no GitLab retirement target exists. Recomposed on the
-- 0069 Bitbucket Code Reviewer body (D377): token_lifetimes gains only the GitLab row. The 0068
-- 2-arg revoke_github_user_forge_grant is replaced by the 3-arg Git forge function the UTS route
-- calls with its exact scope.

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
        'git-token-service:gitlab.credentials.read',
        'git-token-service:bitbucket.code-review.pull-request',
        'git-token-service:bitbucket.code-review.webhooks.delete',
        'git-token-service:bitbucket.code-review.webhooks.ensure',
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

CREATE FUNCTION uts.revoke_git_forge_grant(p_environment text, p_grant uuid, p_scope text)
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
      OR g.allowed_scopes <> ARRAY[p_scope]::text[]
      OR p_scope NOT IN (
        'git-token-service:github-user-authorizations.read'
      ) THEN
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

DROP FUNCTION uts.revoke_github_user_forge_grant(text, uuid);

REVOKE ALL ON FUNCTION uts.revoke_git_forge_grant(text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.revoke_git_forge_grant(text, uuid, text) TO uts_app;
