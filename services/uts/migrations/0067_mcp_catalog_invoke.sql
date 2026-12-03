-- The Kilo MCP ordinary-catalog invoke consent (design 5.9 extension).
--
-- `kilo-mcp:catalog.invoke` requires explicit third-party consent, and the
-- broker exchange mints its target-bound `kilo-api:mcp.call` token. The two registry mirrors must
-- know both scopes: `uts.delegated_scopes` (what a subject scope may be exchanged for) and
-- `uts.token_lifetimes` (the 300-second exchange lifetime). The parity tests compare both against
-- `UTS_SCOPE_REGISTRY`. This migration is additive: it redefines only those two functions and keeps
-- every mapping from their latest earlier definitions (0053 and 0063).

SET LOCAL ROLE uts_owner;

-- As 0053, plus the invoke consent. Invoke uses the target-bound call scope for every procedure,
-- including the two global model reads.
CREATE OR REPLACE FUNCTION uts.delegated_scopes(p_scope text) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE $1
    WHEN 'kilo-mcp:catalog.read' THEN ARRAY['kilo-api:mcp.read']
    WHEN 'kilo-mcp:catalog.invoke' THEN ARRAY['kilo-api:mcp.call']
    WHEN 'kilo-api:cloud-agent.sessions.write' THEN ARRAY['kilo-gateway:inference']
    ELSE '{}'::text[]
  END
$$;

-- As 0063, plus the 5-minute exchange scope `kilo-api:mcp.call`.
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
