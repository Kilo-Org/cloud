-- The Kilo MCP ordinary-catalog invoke consent (design 5.9 extension).
--
-- `kilo-mcp:catalog.invoke` is a third-party grant exactly like `kilo-mcp:catalog.read`, and the
-- broker exchange mints its target-bound `kilo-api:mcp.call` token. The two registry mirrors must
-- know both scopes: `uts.delegated_scopes` (what a subject scope may be exchanged for) and
-- `uts.token_lifetimes` (the 300-second exchange lifetime). The parity tests compare both against
-- `UTS_SCOPE_REGISTRY`, so this migration is additive and only redefines the two functions.

SET LOCAL ROLE uts_owner;

-- Mirrors `UTS_SCOPE_REGISTRY`, as 0012 does. `kilo-mcp:catalog.invoke` also covers the two global
-- model reads, so an invoke connection never loses them.
CREATE OR REPLACE FUNCTION uts.delegated_scopes(p_scope text) RETURNS text[]
LANGUAGE sql
IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE $1
    WHEN 'kilo-mcp:catalog.read' THEN ARRAY['kilo-api:mcp.read']
    WHEN 'kilo-mcp:catalog.invoke' THEN ARRAY['kilo-api:mcp.call', 'kilo-api:mcp.read']
    ELSE '{}'::text[]
  END
$$;

-- As in 0012: the 5-minute exchange scope `kilo-api:mcp.call` is the only new short scope.
CREATE OR REPLACE FUNCTION uts.token_lifetimes(p_scopes text[]) RETURNS jsonb
LANGUAGE sql
IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT to_jsonb(ARRAY(
    SELECT CASE item.scope
      WHEN 'user-data-export:exports.dispatch' THEN '300'
      WHEN 'user-data-export:exports.download' THEN '300'
      WHEN 'git-token-service:github-user-authorizations.disconnect' THEN '300'
      WHEN 'pages-dev:tools.use' THEN '300'
      WHEN 'kilo-api:mcp.read' THEN '300'
      WHEN 'kilo-api:mcp.call' THEN '300'
      ELSE '600'
    END
    FROM unnest($1) WITH ORDINALITY AS item(scope, position)
    ORDER BY item.position
  ))
$$;
