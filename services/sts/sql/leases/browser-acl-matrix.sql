-- Final privilege assertion for the browser credential tables. Run it against a
-- database that has every shared Postgres migration and the STS lease setup
-- applied; check-browser-acl.sh builds that database.
BEGIN;
SET LOCAL statement_timeout = '15s';

DO $$
DECLARE
  web_role text := current_user;
  relation text;
  readers text[];
BEGIN
  -- The Web application role is the role that owns and migrates the schema: it
  -- must read and write both tables.
  FOREACH relation IN ARRAY ARRAY['web_browser_authorities', 'web_browser_continuations'] LOOP
    IF NOT has_table_privilege(web_role, format('public.%I', relation), 'SELECT') THEN
      RAISE EXCEPTION 'web role % cannot read public.%', web_role, relation;
    END IF;
    IF NOT has_table_privilege(web_role, format('public.%I', relation), 'UPDATE') THEN
      RAISE EXCEPTION 'web role % cannot update public.%', web_role, relation;
    END IF;

    -- A role with no grant of its own still sees every grant to PUBLIC, so this
    -- probe covers a migration that widens the tables to PUBLIC.
    IF has_table_privilege('browser_acl_public_probe', format('public.%I', relation), 'SELECT')
      OR has_any_column_privilege('browser_acl_public_probe', format('public.%I', relation), 'SELECT') THEN
      RAISE EXCEPTION 'a grant to PUBLIC lets public.% be read', relation;
    END IF;
  END LOOP;

  -- The denial above is only meaningful if the lease setup's grant loop ran: it
  -- must have granted the ordinary tables it did not exclude.
  IF NOT has_table_privilege('kilo_lease_replica_read', 'public.kiloclaw_instances', 'SELECT') THEN
    RAISE EXCEPTION 'the lease role lost ordinary table access, so the denial below proves nothing';
  END IF;

  -- Every role with a table-level or column-level SELECT on either table. This
  -- names kilo_lease_replica_read, uts_reader, anon and authenticated whenever
  -- they exist and hold a grant.
  SELECT coalesce(array_agg(r.rolname ORDER BY r.rolname), '{}'::text[])
  INTO readers
  FROM pg_roles r
  WHERE has_table_privilege(r.oid, 'public.web_browser_authorities', 'SELECT')
    OR has_any_column_privilege(r.oid, 'public.web_browser_authorities', 'SELECT')
    OR has_table_privilege(r.oid, 'public.web_browser_continuations', 'SELECT')
    OR has_any_column_privilege(r.oid, 'public.web_browser_continuations', 'SELECT');

  IF readers IS DISTINCT FROM ARRAY[web_role] THEN
    RAISE EXCEPTION 'browser tables are readable by %, expected only %', readers, web_role;
  END IF;
END
$$;

SELECT format('PASS browser ACL: only %s can read the browser tables', current_user);
ROLLBACK;
