BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL statement_timeout = '15s';
\ir browser-protected-relations.sql
\ir browser-materialized-view-allowlist.sql

CREATE TEMP VIEW browser_acl_roles AS
SELECT DISTINCT target.oid, target.rolname
FROM pg_roles AS actor
JOIN pg_roles AS target ON pg_has_role(actor.oid, target.oid, 'SET')
WHERE actor.rolname IN ('anon', 'authenticated', 'service_role', 'browser_acl_public_probe');

DO $$
DECLARE
  relation regclass;
  violation record;
  protected_tables regclass[];
  unclassified text;
BEGIN
  SELECT pg_catalog.format('%I.%I', n.nspname, c.relname) INTO unclassified
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_temp.browser_protected_relations p ON (p.schema_name, p.relation_name) = (n.nspname, c.relname)
  WHERE (starts_with(c.relname::text, 'web_browser_')
      OR starts_with(c.relname::text, 'web_session_'))
    AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND p.relation_name IS NULL
  ORDER BY n.nspname, c.relname
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'unclassified browser relation %', unclassified;
  END IF;

  SELECT pg_catalog.format('%I.%I', n.nspname, c.relname) INTO unclassified
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE (n.nspname, c.relname) IN (
      ('public', 'web_session_signout_attempts'),
      ('public', 'web_session_revoked_sessions'),
      ('public', 'play_integrity_decode_budget')
    )
    AND NOT c.relrowsecurity
  ORDER BY n.nspname, c.relname
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'protected relation % does not have row level security enabled', unclassified;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL pg_catalog.pg_options_to_table(c.reloptions) AS option_row(option_name, option_value)
    WHERE n.nspname = 'public'
      AND c.relname = 'microdollar_usage_view'
      AND option_row.option_name = 'security_invoker'
      AND option_row.option_value::boolean
  ) THEN
    RAISE EXCEPTION 'view public.microdollar_usage_view does not set security_invoker = true';
  END IF;

  SELECT array_agg(pg_catalog.format('%I.%I', schema_name, relation_name)::regclass ORDER BY schema_name, relation_name)
  INTO protected_tables FROM pg_temp.browser_protected_relations;

  FOREACH relation IN ARRAY protected_tables LOOP
    IF (SELECT relowner FROM pg_class WHERE oid = relation) <> 'postgres'::regrole THEN
      RAISE EXCEPTION 'fixture Web role postgres does not own %', relation;
    END IF;

    -- Check every role, including one with no grants of its own to detect PUBLIC
    -- access. The predefined data roles bypass ACLs by design; any membership
    -- giving a checked role their access is still detected.
    SELECT actor.rolname AS actor, target.rolname AS target, access.name AS privilege
    INTO violation
    FROM pg_roles AS actor
    JOIN pg_roles AS target ON pg_has_role(actor.oid, target.oid, 'SET')
    CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) AS access(name)
    WHERE actor.rolname NOT IN ('postgres', 'pg_read_all_data', 'pg_write_all_data')
      AND (has_table_privilege(target.oid, relation, access.name)
        OR CASE WHEN access.name IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
             THEN has_any_column_privilege(target.oid, relation, access.name)
             ELSE false
           END)
    ORDER BY actor.rolname <> 'browser_acl_public_probe', actor.rolname, actor.oid <> target.oid,
             target.rolname, access.name
    LIMIT 1;

    IF FOUND THEN
      RAISE EXCEPTION 'role % has % on % (as %)',
        violation.actor, violation.privilege, relation, violation.target;
    END IF;
  END LOOP;

  SELECT r.rolname, pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) AS routine
  INTO violation
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_temp.browser_acl_roles r ON has_function_privilege(r.oid, p.oid, 'EXECUTE')
  WHERE p.prosecdef AND n.nspname <> 'information_schema' AND NOT starts_with(n.nspname::text, 'pg_')
  ORDER BY r.rolname, routine
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'role % has EXECUTE on SECURITY DEFINER routine %', violation.rolname, violation.routine;
  END IF;

  SELECT r.rolname, pg_catalog.format('%I.%I', n.nspname, c.relname) AS view_name,
         CASE WHEN c.relkind = 'm' THEN 'materialized view' ELSE 'view' END AS view_kind
  INTO violation
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_temp.browser_acl_roles r ON has_any_column_privilege(r.oid, c.oid, 'SELECT')
  WHERE c.oid IN (SELECT oid FROM pg_temp.browser_protected_views)
     OR (c.relkind = 'm' AND n.nspname <> 'information_schema' AND NOT starts_with(n.nspname::text, 'pg_')
         AND NOT EXISTS (
           SELECT FROM pg_temp.browser_materialized_view_allowlist a
           WHERE (a.schema_name, a.relation_name) = (n.nspname, c.relname)
         ))
  ORDER BY r.rolname, view_name
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'role % has SELECT on restricted % %', violation.rolname, violation.view_kind, violation.view_name;
  END IF;
END
$$;

SELECT 'PASS browser ACL: no unauthorized table privileges or browser-reachable routines or views';
ROLLBACK;
