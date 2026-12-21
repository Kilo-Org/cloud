-- Add schema-qualified names here only for reviewed materialized views. An
-- exception does not override the protected-relation dependency check.
CREATE TEMP TABLE browser_materialized_view_allowlist (
  schema_name name NOT NULL,
  relation_name name NOT NULL,
  PRIMARY KEY (schema_name, relation_name)
) ON COMMIT DROP;
