BEGIN;
SET LOCAL statement_timeout = '15s';

DO $$
DECLARE
  relation regclass;
  violation record;
BEGIN
  FOREACH relation IN ARRAY ARRAY[
    'public.web_browser_authorities'::regclass,
    'public.web_browser_continuations'::regclass
  ] LOOP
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
    CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) AS access(name)
    WHERE actor.rolname NOT IN ('postgres', 'pg_read_all_data', 'pg_write_all_data')
      AND (has_table_privilege(target.oid, relation, access.name)
        OR CASE WHEN access.name <> 'DELETE'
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
END
$$;

SELECT format('PASS browser ACL (%s): no unauthorized SELECT, INSERT, UPDATE or DELETE on either browser table', :'setup_order');
ROLLBACK;
