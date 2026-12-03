-- Run with psql as postgres on the reviewed primary: -v block=create | rotate.
-- A Supabase CLI temporary login must first SET ROLE postgres on the same connection.
-- The create block refuses existing roles and commits the exact journal grants and login together.
-- No ownership transfers, schema/database CREATE, managed schema privileges or PUBLIC changes.
-- See rollback-scoped-login.sql for the inverse of the setup.
-- Deliver MIGRATION_PROXY_DB_PASSWORD to psql's environment, never argv. The local COPY program
-- sends the value as data, not query text. Do not run with psql -a or -e.
\set ON_ERROR_STOP 1
\getenv proxy_password MIGRATION_PROXY_DB_PASSWORD
\if :{?proxy_password}
\else
  \echo 'MIGRATION_PROXY_DB_PASSWORD is not set'
  DO $$ BEGIN RAISE EXCEPTION 'MIGRATION_PROXY_DB_PASSWORD is not set'; END $$;
\endif
\unset proxy_password
SELECT :'block' = 'create' AS is_create, :'block' = 'rotate' AS is_rotate \gset
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL password_encryption = 'scram-sha-256';
DO $$
BEGIN
  IF session_user NOT IN ('postgres', 'cli_login_postgres') OR current_user <> 'postgres' THEN
    RAISE EXCEPTION 'expected postgres or the Supabase CLI temporary login acting as postgres';
  END IF;
  IF current_database() <> 'postgres' OR pg_catalog.pg_is_in_recovery() THEN
    RAISE EXCEPTION 'expected the primary postgres database';
  END IF;
  IF coalesce(current_setting('pgaudit.log', true), 'none') <> 'none' THEN
    RAISE EXCEPTION 'pgAudit must not log nested statements';
  END IF;
END
$$;
\if :is_create
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles
             WHERE rolname IN ('kilo_migration_proxy', 'kilo_migration_owner')) THEN
    RAISE EXCEPTION 'kilo_migration_proxy or kilo_migration_owner already exists';
  END IF;
  IF pg_catalog.pg_get_serial_sequence('drizzle.__drizzle_migrations', 'id')
       IS DISTINCT FROM 'drizzle.__drizzle_migrations_id_seq' THEN
    RAISE EXCEPTION 'unexpected migration journal sequence';
  END IF;
  CREATE ROLE kilo_migration_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
    NOREPLICATION NOBYPASSRLS;
  CREATE ROLE kilo_migration_proxy NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
    NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2;
END
$$;
GRANT kilo_migration_owner TO kilo_migration_proxy;
ALTER ROLE kilo_migration_proxy SET role = 'kilo_migration_owner';
GRANT USAGE ON SCHEMA drizzle TO kilo_migration_owner;
GRANT SELECT (hash, created_at), INSERT (hash, created_at)
  ON TABLE drizzle.__drizzle_migrations TO kilo_migration_owner;
GRANT USAGE ON SEQUENCE drizzle.__drizzle_migrations_id_seq TO kilo_migration_owner;
DO $$
BEGIN
  IF NOT (
    has_schema_privilege('kilo_migration_owner', 'drizzle', 'USAGE')
    AND has_column_privilege('kilo_migration_owner', 'drizzle.__drizzle_migrations', 'hash', 'SELECT')
    AND has_column_privilege('kilo_migration_owner', 'drizzle.__drizzle_migrations', 'created_at', 'SELECT')
    AND has_column_privilege('kilo_migration_owner', 'drizzle.__drizzle_migrations', 'hash', 'INSERT')
    AND has_column_privilege('kilo_migration_owner', 'drizzle.__drizzle_migrations', 'created_at', 'INSERT')
    AND has_sequence_privilege('kilo_migration_owner', 'drizzle.__drizzle_migrations_id_seq', 'USAGE')
    AND NOT has_database_privilege('kilo_migration_owner', current_database(), 'CREATE')
  ) THEN
    RAISE EXCEPTION 'unexpected scoped journal privileges';
  END IF;
END
$$;
DO $$
DECLARE
  entry text;
BEGIN
  FOR entry IN SELECT unnest(rolconfig) FROM pg_roles WHERE rolname = 'postgres' LOOP
    IF split_part(entry, '=', 1) IN ('statement_timeout', 'lock_timeout',
                                     'idle_in_transaction_session_timeout') THEN
      EXECUTE format('ALTER ROLE kilo_migration_proxy SET %I = %L',
        split_part(entry, '=', 1), substr(entry, strpos(entry, '=') + 1));
    END IF;
  END LOOP;
END
$$;
\elif :is_rotate
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'kilo_migration_proxy'
      AND rolconfig @> ARRAY['role=kilo_migration_owner']
  )
    OR NOT pg_has_role('kilo_migration_proxy', 'kilo_migration_owner', 'MEMBER')
    OR pg_has_role('kilo_migration_proxy', 'postgres', 'MEMBER') THEN
    RAISE EXCEPTION 'not the scoped migration-proxy login';
  END IF;
END
$$;
\else
DO $$ BEGIN RAISE EXCEPTION 'block must be create or rotate'; END $$;
\endif
CREATE TEMP TABLE migration_proxy_password (value text NOT NULL) ON COMMIT DROP;
\copy pg_temp.migration_proxy_password (value) FROM PROGRAM 'printenv MIGRATION_PROXY_DB_PASSWORD'
DO $$
DECLARE
  password_value text;
BEGIN
  SELECT value INTO STRICT password_value FROM pg_temp.migration_proxy_password;
  IF password_value !~ '^[A-Za-z0-9_-]{40,}$' THEN
    RAISE EXCEPTION 'invalid migration-proxy password format';
  END IF;
  EXECUTE format('ALTER ROLE kilo_migration_proxy PASSWORD %L', password_value);
EXCEPTION WHEN query_canceled OR OTHERS THEN
  RAISE EXCEPTION USING MESSAGE = 'could not set scoped migration-proxy password', ERRCODE = SQLSTATE;
END
$$;
\if :is_create
ALTER ROLE kilo_migration_proxy LOGIN;
\endif
COMMIT;
SELECT rolname, rolinherit, rolconnlimit, rolcanlogin, rolsuper, rolbypassrls, rolconfig
  FROM pg_roles WHERE rolname IN ('kilo_migration_proxy', 'kilo_migration_owner')
  ORDER BY rolname;
SELECT roleid::regrole AS role, member::regrole
  FROM pg_auth_members
  WHERE member IN ('kilo_migration_proxy'::regrole, 'kilo_migration_owner'::regrole)
  ORDER BY 1, 2;
SELECT n.nspowner::regrole AS journal_schema_owner, c.relowner::regrole AS journal_owner,
       s.relowner::regrole AS journal_sequence_owner,
       has_schema_privilege('kilo_migration_owner', n.oid, 'USAGE') AS schema_usage,
       has_column_privilege('kilo_migration_owner', c.oid, 'hash', 'SELECT')
         AND has_column_privilege('kilo_migration_owner', c.oid, 'created_at', 'SELECT') AS journal_read,
       has_column_privilege('kilo_migration_owner', c.oid, 'hash', 'INSERT')
         AND has_column_privilege('kilo_migration_owner', c.oid, 'created_at', 'INSERT') AS journal_insert,
       has_sequence_privilege('kilo_migration_owner', s.oid, 'USAGE') AS sequence_usage,
       has_database_privilege('kilo_migration_owner', current_database(), 'CREATE') AS database_create
  FROM pg_namespace n
  JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = '__drizzle_migrations'
  JOIN pg_class s ON s.relnamespace = n.oid AND s.relname = '__drizzle_migrations_id_seq'
  WHERE n.nspname = 'drizzle';
