-- Run with psql as postgres after disabling the proxy and draining its database sessions.
-- A Supabase CLI temporary login must first SET ROLE postgres on the same connection.
-- This undoes setup only. It never reassigns objects or removes migration data or journal rows.
\set ON_ERROR_STOP 1
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DO $$
BEGIN
  IF session_user NOT IN ('postgres', 'cli_login_postgres') OR current_user <> 'postgres'
     OR current_database() <> 'postgres' OR pg_catalog.pg_is_in_recovery() THEN
    RAISE EXCEPTION 'expected postgres on the primary postgres database';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'kilo_migration_proxy'
      AND rolconfig @> ARRAY['role=kilo_migration_owner']
  ) OR NOT pg_has_role('kilo_migration_proxy', 'kilo_migration_owner', 'MEMBER')
    OR pg_has_role('kilo_migration_proxy', 'postgres', 'MEMBER') THEN
    RAISE EXCEPTION 'not the scoped migration-proxy login';
  END IF;
END
$$;
ALTER ROLE kilo_migration_proxy NOLOGIN;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename = 'kilo_migration_proxy') THEN
    RAISE EXCEPTION 'migration-proxy sessions remain; login stays disabled';
  END IF;
END
$$;
ALTER ROLE kilo_migration_proxy RESET role;
REVOKE USAGE ON SEQUENCE drizzle.__drizzle_migrations_id_seq FROM kilo_migration_owner;
REVOKE SELECT (hash, created_at), INSERT (hash, created_at)
  ON TABLE drizzle.__drizzle_migrations FROM kilo_migration_owner;
REVOKE USAGE ON SCHEMA drizzle FROM kilo_migration_owner;
REVOKE kilo_migration_owner FROM kilo_migration_proxy;
DROP ROLE kilo_migration_proxy;
-- With new objects or grants this fails without removing them. Leave the login disabled.
DROP ROLE kilo_migration_owner;
COMMIT;
SELECT rolname FROM pg_roles WHERE rolname IN ('kilo_migration_proxy', 'kilo_migration_owner');
