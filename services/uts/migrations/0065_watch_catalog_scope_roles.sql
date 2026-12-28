SET LOCAL ROLE uts_owner;

CREATE OR REPLACE FUNCTION uts.scope_org_roles(p_scope text) RETURNS uts.org_role[]
LANGUAGE sql
STABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE $1
    WHEN 'ai-attribution:identity.read' THEN ARRAY['owner', 'member']::uts.org_role[]
    WHEN 'ai-attribution:attributions.write' THEN ARRAY['owner', 'member']::uts.org_role[]
    WHEN 'kilo-api:benchmark-catalog.read' THEN ARRAY['owner', 'member']::uts.org_role[]
    WHEN 'kilo-api:bouncer-watch-catalog.read' THEN ARRAY['owner', 'member']::uts.org_role[]
    WHEN 'kilo-gateway:benchmark-catalog.read' THEN ARRAY['owner', 'member']::uts.org_role[]
  END
$$;
