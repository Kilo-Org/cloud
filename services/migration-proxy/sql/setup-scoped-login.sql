-- Production scoped-member mode only. Run as postgres: -v block=create | rotate.
-- Creates two roles and nothing else:
--   kilo_migration_owner  NOLOGIN, not a superuser; owns the app's migration objects.
--   kilo_migration_proxy  the login (2 connections), member of kilo_migration_owner alone,
--                         which it acts as by its role setting. Never a member of postgres.
-- Schema and database privileges, and any ownership transfer, are a separate reviewed manifest
-- with its reverse statements; this script never grants or reassigns them.
-- The password comes from MIGRATION_PROXY_DB_PASSWORD (\getenv), never argv. It passes through a
-- transaction-local setting, so no DDL statement carries it, and the script turns statement
-- logging and pgaudit off for its own session first. Never run it with psql -a or -e.
\set ON_ERROR_STOP 1
\getenv proxy_password MIGRATION_PROXY_DB_PASSWORD
\if :{?proxy_password}
\else
  \echo 'MIGRATION_PROXY_DB_PASSWORD is not set'
  DO $$ BEGIN RAISE EXCEPTION 'MIGRATION_PROXY_DB_PASSWORD is not set'; END $$;
\endif
SET log_statement = 'none';
SET pgaudit.log = 'none';
SELECT :'block' = 'create' AS is_create, :'block' = 'rotate' AS is_rotate \gset
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DO $$
BEGIN
  IF session_user <> 'postgres' OR current_user <> 'postgres' THEN
    RAISE EXCEPTION 'run as postgres';
  END IF;
END
$$;
SELECT FROM pg_catalog.set_config('kilo_migration_proxy.password', :'proxy_password', true);
\if :is_create
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles
             WHERE rolname IN ('kilo_migration_proxy', 'kilo_migration_owner')) THEN
    RAISE EXCEPTION 'kilo_migration_proxy or kilo_migration_owner already exists';
  END IF;
  IF length(current_setting('kilo_migration_proxy.password')) < 40 THEN
    RAISE EXCEPTION 'password shorter than 40 characters';
  END IF;
  CREATE ROLE kilo_migration_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
    NOREPLICATION NOBYPASSRLS;
  EXECUTE format('CREATE ROLE kilo_migration_proxy LOGIN NOINHERIT NOSUPERUSER NOCREATEDB '
    'NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2 PASSWORD %L',
    current_setting('kilo_migration_proxy.password'));
  PERFORM pg_catalog.set_config('kilo_migration_proxy.password', '', true);
END
$$;
GRANT kilo_migration_owner TO kilo_migration_proxy;
ALTER ROLE kilo_migration_proxy SET role = 'kilo_migration_owner';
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
  IF length(current_setting('kilo_migration_proxy.password')) < 40 THEN
    RAISE EXCEPTION 'password shorter than 40 characters';
  END IF;
  EXECUTE format('ALTER ROLE kilo_migration_proxy PASSWORD %L',
    current_setting('kilo_migration_proxy.password'));
  PERFORM pg_catalog.set_config('kilo_migration_proxy.password', '', true);
END
$$;
\else
  \echo 'block must be create or rotate'
  ROLLBACK;
  \quit
\endif
COMMIT;
SELECT rolname, rolinherit, rolconnlimit, rolcanlogin, rolsuper, rolbypassrls, rolconfig
  FROM pg_roles WHERE rolname IN ('kilo_migration_proxy', 'kilo_migration_owner')
  ORDER BY rolname;
SELECT roleid::regrole AS role, member::regrole
  FROM pg_auth_members
  WHERE member IN ('kilo_migration_proxy'::regrole, 'kilo_migration_owner'::regrole)
  ORDER BY 1, 2;
