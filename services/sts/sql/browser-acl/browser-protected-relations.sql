-- Loaded by the CI privilege check, inside its transaction.
CREATE TEMP TABLE browser_protected_relations (
  schema_name name NOT NULL,
  relation_name name NOT NULL,
  PRIMARY KEY (schema_name, relation_name)
) ON COMMIT DROP;

INSERT INTO pg_temp.browser_protected_relations VALUES
  ('public', 'web_browser_authorities'),
  ('public', 'web_browser_continuations'),
  ('public', 'microdollar_usage_view'),
  ('public', 'play_integrity_decode_budget'),
  ('public', 'web_session_revoked_sessions'),
  ('public', 'web_session_signout_attempts'),
  ('public', 'kiloclaw_access_codes');

-- Invoker views require the reader's own permissions along that path. Keep
-- walking past them: a materialized view stores data from its refresh, so its
-- readers do not need those underlying permissions.
CREATE TEMP TABLE browser_protected_views ON COMMIT DROP AS
WITH RECURSIVE reaches_protected(oid, needs_reader_access) AS (
  SELECT c.oid, false
  FROM pg_temp.browser_protected_relations p
  JOIN pg_catalog.pg_namespace n ON n.nspname = p.schema_name
  JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = p.relation_name
  UNION
  SELECT v.oid, v.relkind <> 'm' AND (parent.needs_reader_access OR EXISTS (
    SELECT FROM pg_catalog.pg_options_to_table(v.reloptions)
    WHERE option_name = 'security_invoker' AND option_value::boolean
  ))
  FROM reaches_protected parent
  JOIN pg_catalog.pg_depend d ON d.refobjid = parent.oid
    AND d.refclassid = 'pg_catalog.pg_class'::regclass
    AND d.classid = 'pg_catalog.pg_rewrite'::regclass AND d.deptype = 'n'
  JOIN pg_catalog.pg_rewrite rule ON rule.oid = d.objid AND rule.rulename = '_RETURN'
  JOIN pg_catalog.pg_class v ON v.oid = rule.ev_class AND v.relkind IN ('v', 'm')
)
SELECT reached.oid
FROM reaches_protected reached
JOIN pg_catalog.pg_class v ON v.oid = reached.oid
WHERE v.relkind IN ('v', 'm') AND NOT reached.needs_reader_access;
