-- Shared by lease setup and the CI privilege check, inside their transactions.
CREATE TEMP TABLE browser_protected_relations (
  schema_name name NOT NULL,
  relation_name name NOT NULL,
  PRIMARY KEY (schema_name, relation_name)
) ON COMMIT DROP;

INSERT INTO pg_temp.browser_protected_relations VALUES
  ('public', 'web_browser_authorities'),
  ('public', 'web_browser_continuations');
