-- Idempotent, PostgreSQL 15 and 17 safe setup for the STS DB migration lease issuer on the main
-- application database (`target: app`).
--
-- This script touches ZERO existing app schemas, tables, views, sequences, functions, or
-- ownership. It binds leases to the existing NOLOGIN app owner role (e.g. `kilocode_app`), which
-- owns `drizzle.__drizzle_migrations` and all app objects and is the effective role of
-- `kilocode_web` and `kilocode_worker`.
--
-- First verify the existing owner with a read-only query:
--   SELECT c.relowner::regrole AS owner
--   FROM pg_catalog.pg_class c
--   JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
--   WHERE n.nspname = 'drizzle' AND c.relname = '__drizzle_migrations';
--
-- Run as `postgres` against the primary database using PG* environment variables and a 0600
-- PGPASSFILE (never pass passwords on command-line argv):
--
--   PGHOST=<host> PGPORT=5432 PGDATABASE=postgres PGUSER=postgres \
--   PGSSLMODE=verify-full PGSSLROOTCERT=services/uts/scripts/ca-bundle.pem \
--   PGPASSFILE="$pgpass" KILO_LEASE_ISSUER_PASSWORD="<43+ char random secret>" \
--     psql -v ON_ERROR_STOP=1 -v migration_role=kilocode_app \
--       -f services/sts/sql/setup-lease-issuer-app.sql
--
-- Privilege isolation: `kilo_lease_issuer` has NOCREATEROLE and NO membership in `migration_role`,
-- so it cannot SELECT/WRITE app tables or SET ROLE into `migration_role` at rest or in-session.
-- `provision_lease_role` (SECURITY DEFINER, owned by `postgres`) creates the ephemeral role as
-- NOLOGIN with NO `migration_role` membership (`finalized = false`) and grants only that empty
-- role to `kilo_lease_issuer`. `create_lease` (SECURITY INVOKER) runs `SET LOCAL ROLE`, `ALTER
-- ROLE ... SET role` / `search_path`, and `RESET ROLE` outside a SECURITY DEFINER frame. Finally
-- `finalize_lease_role` (SECURITY DEFINER, guarded by `NOT finalized` and `rolvaliduntil > now()`)
-- revokes the lease role from `kilo_lease_issuer` FIRST, then grants `migration_role` to the lease
-- role, then enables `LOGIN`. At no point does `kilo_lease_issuer` have any path to
-- `migration_role`.
--
-- Re-running rotates `kilo_lease_issuer`'s password and refreshes all `kilo_mig_lease` helpers.
-- Never run with `psql -a` or `-e` (which echo statements).

\set ON_ERROR_STOP 1

\if :{?migration_role}
\else
  \echo 'Pass -v migration_role=<existing NOLOGIN owner role> (e.g. -v migration_role=kilocode_app)'
  DO $$ BEGIN RAISE EXCEPTION 'migration_role variable is required'; END $$;
\endif

\if :{?issuer_password}
\else
  \getenv issuer_password KILO_LEASE_ISSUER_PASSWORD
\endif

\if :{?issuer_password}
\else
  \echo 'Set KILO_LEASE_ISSUER_PASSWORD in the environment'
  DO $$ BEGIN RAISE EXCEPTION 'KILO_LEASE_ISSUER_PASSWORD is not set'; END $$;
\endif

-- Suppress statement logging for this session before passing the password to set_config.
DO $$
BEGIN
  PERFORM pg_catalog.set_config('log_statement', 'none', false);
  IF pg_catalog.current_setting('pgaudit.log', true) IS NOT NULL THEN
    PERFORM pg_catalog.set_config('pgaudit.log', 'none', false);
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  NULL;
END
$$;

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

SELECT FROM pg_catalog.set_config('kilo_mig_lease.migration_role', :'migration_role', true);
SELECT FROM pg_catalog.set_config('kilo_mig_lease.issuer_password', :'issuer_password', true);

-- 1. Validate caller, password strength, and the existing migration role (fail closed).
DO $$
DECLARE
  mig_role text := pg_catalog.current_setting('kilo_mig_lease.migration_role');
  pw text := pg_catalog.current_setting('kilo_mig_lease.issuer_password');
  pg_ver int := pg_catalog.current_setting('server_version_num')::int;
  mig_oid oid;
  mig_attrs record;
  ledger_owner oid;
  pg_has_createrole boolean;
  pg_has_admin boolean;
  granted_inherit boolean := false;
BEGIN
  IF session_user <> 'postgres' OR current_user <> 'postgres' THEN
    RAISE EXCEPTION 'setup-lease-issuer-app.sql must be run as postgres, not %', session_user;
  END IF;
  IF length(pw) < 32 THEN
    RAISE EXCEPTION 'KILO_LEASE_ISSUER_PASSWORD must be at least 32 characters';
  END IF;
  IF mig_role IS NULL OR length(trim(mig_role)) = 0 THEN
    RAISE EXCEPTION 'migration_role must be non-empty';
  END IF;

  SELECT rolcreaterole INTO pg_has_createrole
  FROM pg_catalog.pg_roles WHERE rolname = 'postgres';
  IF NOT COALESCE(pg_has_createrole, false) THEN
    RAISE EXCEPTION 'postgres must have CREATEROLE to own kilo_mig_lease SECURITY DEFINER helpers';
  END IF;

  mig_oid := to_regrole(mig_role)::oid;
  IF mig_oid IS NULL THEN
    RAISE EXCEPTION 'migration_role % does not exist', mig_role;
  END IF;

  SELECT rolcanlogin, rolsuper, rolbypassrls, rolreplication, rolcreaterole, rolcreatedb
  INTO STRICT mig_attrs
  FROM pg_catalog.pg_roles
  WHERE oid = mig_oid;
  IF mig_attrs.rolcanlogin
    OR mig_attrs.rolsuper
    OR mig_attrs.rolbypassrls
    OR mig_attrs.rolreplication
    OR mig_attrs.rolcreaterole
    OR mig_attrs.rolcreatedb THEN
    RAISE EXCEPTION 'migration_role % must be NOLOGIN, NOSUPERUSER, NOBYPASSRLS, NOREPLICATION, NOCREATEROLE, NOCREATEDB',
      mig_role;
  END IF;

  SELECT c.relowner INTO ledger_owner
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'drizzle'
    AND c.relname = '__drizzle_migrations'
    AND c.relkind IN ('r', 'p');
  IF ledger_owner IS NULL THEN
    RAISE EXCEPTION 'drizzle.__drizzle_migrations does not exist';
  END IF;
  IF ledger_owner <> mig_oid THEN
    RAISE EXCEPTION 'migration_role % does not own drizzle.__drizzle_migrations (owner is %)',
      mig_role, ledger_owner::regrole;
  END IF;

  IF pg_ver < 160000 THEN
    IF NOT pg_catalog.pg_has_role('postgres', mig_oid, 'USAGE') THEN
      RAISE EXCEPTION 'on PostgreSQL 15, postgres must hold USAGE on migration_role % for REASSIGN OWNED',
        mig_role;
    END IF;
  ELSE
    IF NOT pg_catalog.pg_has_role('postgres', mig_oid, 'MEMBER') THEN
      RAISE EXCEPTION 'postgres must be a member of migration_role % for REASSIGN OWNED', mig_role;
    END IF;
    SELECT EXISTS (
      SELECT 1 FROM pg_catalog.pg_auth_members
      WHERE roleid = mig_oid AND member = 'postgres'::regrole AND admin_option
    ) INTO pg_has_admin;
    IF NOT pg_has_admin THEN
      RAISE EXCEPTION 'on PostgreSQL 16+, postgres must hold ADMIN option on % so SECURITY DEFINER finalize_lease_role can grant it',
        mig_role;
    END IF;
  END IF;

  -- Future functions created by `migration_role` are not executable by PUBLIC. Touches zero
  -- existing objects or privileges.
  IF pg_ver >= 160000 AND NOT pg_catalog.pg_has_role('postgres', mig_oid, 'USAGE') THEN
    EXECUTE format('GRANT %I TO postgres WITH INHERIT TRUE', mig_role);
    granted_inherit := true;
  END IF;
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC',
    mig_role
  );
  IF granted_inherit THEN
    EXECUTE format('REVOKE INHERIT OPTION FOR %I FROM postgres', mig_role);
  END IF;
END
$$;

-- 2. Create or update the dedicated, unprivileged `kilo_lease_issuer` login.
--    NOCREATEROLE and zero membership in `migration_role`: can only invoke the helpers in
--    `kilo_mig_lease`. CONNECTION LIMIT 6 fits Hyperdrive's `origin_connection_limit: 5` plus 1
--    spare slot.
DO $$
DECLARE
  mig_role text := pg_catalog.current_setting('kilo_mig_lease.migration_role');
  pw text := pg_catalog.current_setting('kilo_mig_lease.issuer_password');
BEGIN
  IF to_regrole('kilo_lease_issuer') IS NULL THEN
    EXECUTE format(
      'CREATE ROLE kilo_lease_issuer LOGIN NOINHERIT NOCREATEDB NOCREATEROLE CONNECTION LIMIT 6 PASSWORD %L',
      pw
    );
  ELSE
    EXECUTE format(
      'ALTER ROLE kilo_lease_issuer LOGIN NOINHERIT NOCREATEDB NOCREATEROLE CONNECTION LIMIT 6 PASSWORD %L',
      pw
    );
  END IF;
  PERFORM pg_catalog.set_config('kilo_mig_lease.issuer_password', '', true);

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname = 'kilo_lease_issuer'
      AND (rolsuper OR rolreplication OR rolbypassrls OR rolcreaterole OR rolcreatedb)
  ) THEN
    RAISE EXCEPTION 'kilo_lease_issuer has unexpected privilege attributes';
  END IF;

  -- Ensure `kilo_lease_issuer` holds no membership in `migration_role` (even if re-run after an
  -- earlier setup).
  IF pg_catalog.pg_has_role('kilo_lease_issuer', mig_role, 'MEMBER') THEN
    EXECUTE format('REVOKE %I FROM kilo_lease_issuer', mig_role);
  END IF;
END
$$;

-- Keep issuer statements out of Postgres and pgaudit logs.
DO $$
BEGIN
  ALTER ROLE kilo_lease_issuer SET log_statement = 'none';
  ALTER ROLE kilo_lease_issuer SET log_min_duration_statement = -1;
  ALTER ROLE kilo_lease_issuer SET log_min_error_statement = 'panic';
  IF pg_catalog.current_setting('pgaudit.log', true) IS NOT NULL THEN
    ALTER ROLE kilo_lease_issuer SET pgaudit.log = 'none';
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  NULL;
END
$$;

-- 3. `kilo_mig_lease` schema, configuration, and tracked lease registry (owned by `postgres`).
CREATE SCHEMA IF NOT EXISTS kilo_mig_lease AUTHORIZATION postgres;
REVOKE ALL ON SCHEMA kilo_mig_lease FROM PUBLIC;
GRANT USAGE ON SCHEMA kilo_mig_lease TO kilo_lease_issuer;

CREATE TABLE IF NOT EXISTS kilo_mig_lease.config (
  id smallint PRIMARY KEY CHECK (id = 1),
  target text NOT NULL CHECK (target = 'app'),
  migration_role regrole NOT NULL
);

DO $$
DECLARE
  mig_role text := pg_catalog.current_setting('kilo_mig_lease.migration_role');
BEGIN
  INSERT INTO kilo_mig_lease.config (id, target, migration_role)
  VALUES (1, 'app', mig_role::regrole)
  ON CONFLICT (id) DO UPDATE
    SET target = EXCLUDED.target, migration_role = EXCLUDED.migration_role;
END
$$;

CREATE TABLE IF NOT EXISTS kilo_mig_lease.lease_role (
  role oid PRIMARY KEY,
  target text NOT NULL,
  migration_role regrole NOT NULL,
  finalized boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'kilo_mig_lease'
      AND c.relname = 'lease_role'
      AND a.attname = 'finalized'
      AND NOT a.attisdropped
  ) THEN
    ALTER TABLE kilo_mig_lease.lease_role
      ADD COLUMN finalized boolean NOT NULL DEFAULT false;
  END IF;
END
$$;

REVOKE ALL ON TABLE kilo_mig_lease.config FROM PUBLIC;
REVOKE ALL ON TABLE kilo_mig_lease.lease_role FROM PUBLIC;

-- 3b. Least-privilege operator roles. Both are NOLOGIN; only an ephemeral `kilo_ro_*` /
-- `kilo_op_*` login inherits one. They must hold no membership at all.
DO $$
DECLARE
  operator_role text;
  bad_attrs boolean;
  member_of text;
BEGIN
  FOREACH operator_role IN ARRAY ARRAY['kilo_operator_readonly', 'kilo_operator_dml'] LOOP
    IF to_regrole(operator_role) IS NULL THEN
      EXECUTE format(
        'CREATE ROLE %I NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB',
        operator_role
      );
    END IF;

    SELECT rolsuper OR rolreplication OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolcanlogin
    INTO bad_attrs
    FROM pg_catalog.pg_roles
    WHERE rolname = operator_role;
    IF COALESCE(bad_attrs, true) THEN
      RAISE EXCEPTION 'operator role % has unexpected privilege attributes; drop it and rerun setup',
        operator_role;
    END IF;

    SELECT r.rolname INTO member_of
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
    WHERE m.member = to_regrole(operator_role)
    LIMIT 1;
    IF member_of IS NOT NULL THEN
      RAISE EXCEPTION 'operator role % is a member of %; drop it and rerun setup',
        operator_role, member_of;
    END IF;

    IF pg_catalog.pg_has_role('kilo_lease_issuer', operator_role, 'MEMBER') THEN
      EXECUTE format('REVOKE %I FROM kilo_lease_issuer', operator_role);
    END IF;
    IF pg_catalog.pg_has_role('kilo_lease_issuer', operator_role, 'MEMBER') THEN
      RAISE EXCEPTION 'kilo_lease_issuer still holds membership in %', operator_role;
    END IF;
  END LOOP;
END
$$;

-- 3c. Wipe every pre-existing operator privilege, then grant only the intended one. `postgres`
-- needs INHERIT on the owner role while it grants on tables it does not own.
DO $$
DECLARE
  mig_role text := pg_catalog.current_setting('kilo_mig_lease.migration_role');
  pg_ver int := pg_catalog.current_setting('server_version_num')::int;
  granted_inherit boolean := false;
  obj record;
  fn record;
BEGIN
  IF pg_ver >= 160000 AND NOT pg_catalog.pg_has_role('postgres', mig_role, 'USAGE') THEN
    EXECUTE format('GRANT %I TO postgres WITH INHERIT TRUE', mig_role);
    granted_inherit := true;
  END IF;

  EXECUTE 'REVOKE ALL ON SCHEMA public FROM kilo_operator_readonly, kilo_operator_dml';
  EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM kilo_operator_readonly, kilo_operator_dml';
  EXECUTE 'REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM kilo_operator_readonly, kilo_operator_dml';
  EXECUTE 'REVOKE ALL ON ALL ROUTINES IN SCHEMA public FROM kilo_operator_readonly, kilo_operator_dml';

  IF to_regnamespace('drizzle') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON SCHEMA drizzle FROM kilo_operator_readonly, kilo_operator_dml';
    EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA drizzle FROM kilo_operator_readonly, kilo_operator_dml';
    EXECUTE 'REVOKE ALL ON ALL SEQUENCES IN SCHEMA drizzle FROM kilo_operator_readonly, kilo_operator_dml';
    EXECUTE 'REVOKE ALL ON ALL ROUTINES IN SCHEMA drizzle FROM kilo_operator_readonly, kilo_operator_dml';
  END IF;
  EXECUTE 'REVOKE ALL ON SCHEMA kilo_mig_lease FROM kilo_operator_readonly, kilo_operator_dml';
  EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA kilo_mig_lease FROM kilo_operator_readonly, kilo_operator_dml';
  EXECUTE 'REVOKE ALL ON ALL SEQUENCES IN SCHEMA kilo_mig_lease FROM kilo_operator_readonly, kilo_operator_dml';
  EXECUTE 'REVOKE ALL ON ALL ROUTINES IN SCHEMA kilo_mig_lease FROM kilo_operator_readonly, kilo_operator_dml';

  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON TABLES FROM kilo_operator_readonly, kilo_operator_dml', mig_role);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON SEQUENCES FROM kilo_operator_readonly, kilo_operator_dml', mig_role);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM kilo_operator_readonly, kilo_operator_dml', mig_role);

  EXECUTE 'GRANT USAGE ON SCHEMA public TO kilo_operator_readonly, kilo_operator_dml';

  FOR obj IN
    SELECT c.oid::regclass AS name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND c.relname <> ALL (ARRAY[
        'web_browser_authorities',
        'web_browser_continuations',
        'uts_guided_subject_reservations'
      ])
  LOOP
    EXECUTE format('GRANT SELECT ON TABLE %s TO kilo_operator_readonly', obj.name);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %s TO kilo_operator_dml', obj.name);
  END LOOP;

  FOR obj IN
    SELECT c.oid::regclass AS name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'S'
  LOOP
    EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO kilo_operator_dml', obj.name);
  END LOOP;

  -- A PUBLIC EXECUTE grant would survive the operator-role revokes and reach any SECURITY DEFINER
  -- function through PUBLIC, so those grants are removed here and verified at the end.
  FOR fn IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prosecdef
  LOOP
    EXECUTE format('REVOKE EXECUTE ON ROUTINE %s FROM PUBLIC', fn.sig);
  END LOOP;

  IF granted_inherit THEN
    EXECUTE format('REVOKE INHERIT OPTION FOR %I FROM postgres', mig_role);
  END IF;
END
$$;

-- 3d. Fail-closed verification of the operator grants.
DO $$
DECLARE
  mig_role text := (SELECT migration_role::text FROM kilo_mig_lease.config WHERE id = 1);
  op_role text;
  op_oid oid;
  fence text;
  rel record;
  fn record;
BEGIN
  FOREACH op_role IN ARRAY ARRAY['kilo_operator_readonly', 'kilo_operator_dml'] LOOP
    op_oid := to_regrole(op_role);

    IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member = op_oid) THEN
      RAISE EXCEPTION 'operator role % holds a role membership', op_role;
    END IF;
    IF pg_catalog.has_schema_privilege(op_role, 'public', 'CREATE') THEN
      RAISE EXCEPTION 'operator role % can CREATE in public', op_role;
    END IF;
    IF pg_catalog.has_schema_privilege(op_role, 'drizzle', 'USAGE')
      OR pg_catalog.has_schema_privilege(op_role, 'kilo_mig_lease', 'USAGE') THEN
      RAISE EXCEPTION 'operator role % can use a reserved schema', op_role;
    END IF;

    FOREACH fence IN ARRAY ARRAY[
      'public.web_browser_authorities',
      'public.web_browser_continuations',
      'public.uts_guided_subject_reservations'
    ] LOOP
      IF to_regclass(fence) IS NOT NULL AND (
        pg_catalog.has_table_privilege(op_role, fence, 'SELECT')
        OR pg_catalog.has_table_privilege(op_role, fence, 'INSERT')
        OR pg_catalog.has_table_privilege(op_role, fence, 'UPDATE')
        OR pg_catalog.has_table_privilege(op_role, fence, 'DELETE')
        OR pg_catalog.has_table_privilege(op_role, fence, 'TRUNCATE')
        OR pg_catalog.has_table_privilege(op_role, fence, 'REFERENCES')
        OR pg_catalog.has_table_privilege(op_role, fence, 'TRIGGER')
      ) THEN
        RAISE EXCEPTION 'operator role % holds a privilege on %', op_role, fence;
      END IF;
    END LOOP;

    FOR rel IN
      SELECT c.oid
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm')
    LOOP
      IF pg_catalog.has_table_privilege(op_role, rel.oid, 'SELECT')
        OR pg_catalog.has_table_privilege(op_role, rel.oid, 'INSERT')
        OR pg_catalog.has_table_privilege(op_role, rel.oid, 'UPDATE')
        OR pg_catalog.has_table_privilege(op_role, rel.oid, 'DELETE')
        OR pg_catalog.has_table_privilege(op_role, rel.oid, 'TRUNCATE')
        OR pg_catalog.has_table_privilege(op_role, rel.oid, 'REFERENCES')
        OR pg_catalog.has_table_privilege(op_role, rel.oid, 'TRIGGER') THEN
        RAISE EXCEPTION 'operator role % holds a privilege on a view or matview', op_role;
      END IF;
    END LOOP;

    FOR rel IN
      SELECT c.oid
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
    LOOP
      IF pg_catalog.has_table_privilege(op_role, rel.oid, 'TRUNCATE')
        OR pg_catalog.has_table_privilege(op_role, rel.oid, 'REFERENCES')
        OR pg_catalog.has_table_privilege(op_role, rel.oid, 'TRIGGER') THEN
        RAISE EXCEPTION 'operator role % holds TRUNCATE/REFERENCES/TRIGGER on a table', op_role;
      END IF;
      IF op_role = 'kilo_operator_readonly' AND (
        pg_catalog.has_table_privilege(op_role, rel.oid, 'INSERT')
        OR pg_catalog.has_table_privilege(op_role, rel.oid, 'UPDATE')
        OR pg_catalog.has_table_privilege(op_role, rel.oid, 'DELETE')
      ) THEN
        RAISE EXCEPTION 'read-only operator role holds a write privilege';
      END IF;
    END LOOP;

    FOR fn IN
      SELECT p.oid
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.prosecdef
    LOOP
      IF pg_catalog.has_function_privilege(op_role, fn.oid, 'EXECUTE') THEN
        RAISE EXCEPTION 'operator role % can execute a SECURITY DEFINER function', op_role;
      END IF;
    END LOOP;
  END LOOP;

  IF pg_catalog.pg_has_role('kilo_lease_issuer', mig_role, 'MEMBER')
    OR pg_catalog.pg_has_role('kilo_lease_issuer', 'kilo_operator_readonly', 'MEMBER')
    OR pg_catalog.pg_has_role('kilo_lease_issuer', 'kilo_operator_dml', 'MEMBER') THEN
    RAISE EXCEPTION 'kilo_lease_issuer holds a forbidden membership';
  END IF;
END
$$;

-- 4. Internal validation and session termination helpers (not callable directly by issuer).
CREATE OR REPLACE FUNCTION kilo_mig_lease.check_username(username text) RETURNS void
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF username IS NULL OR username !~ '^kilo_(mig|ro|op)_[0-9]{1,20}_[a-z0-9]{12}$' THEN
    RAISE EXCEPTION 'invalid lease role name: %', coalesce(username, '<null>');
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION kilo_mig_lease.end_sessions(username text) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  ended int := 0;
  pid int;
BEGIN
  IF session_user NOT IN ('kilo_lease_issuer', 'postgres') THEN
    RAISE EXCEPTION 'unauthorized caller for kilo_mig_lease.end_sessions';
  END IF;
  PERFORM kilo_mig_lease.check_username(username);
  PERFORM pg_catalog.pg_stat_clear_snapshot();
  FOR pid IN
    WITH leases AS (
      SELECT l.role
      FROM kilo_mig_lease.lease_role l
      LEFT JOIN pg_catalog.pg_roles r ON r.oid = l.role
      WHERE r.oid IS NULL
        OR (NOT r.rolsuper
          AND (r.rolname = username OR NOT r.rolcanlogin OR r.rolvaliduntil < pg_catalog.now()))
    )
    SELECT a.pid
    FROM pg_catalog.pg_stat_activity a
    WHERE a.pid <> pg_catalog.pg_backend_pid()
      AND a.usesysid IN (SELECT role FROM leases)
  LOOP
    IF pg_catalog.pg_terminate_backend(pid) THEN
      ended := ended + 1;
    END IF;
  END LOOP;
  DELETE FROM kilo_mig_lease.lease_role l
  WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.oid = l.role)
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity a WHERE a.usesysid = l.role);
  RETURN ended;
END
$$;

-- 5. Lease lifecycle functions.
--    Phase 1 (`provision_lease_role`, SECURITY DEFINER): creates an empty NOLOGIN role with NO
--    `migration_role` membership, records `finalized = false`, and grants only that empty role to
--    `kilo_lease_issuer`.
--    Phase 2 (`create_lease`, SECURITY INVOKER): runs `SET LOCAL ROLE`, `ALTER ROLE ... SET role`
--    (which PostgreSQL accepts under PGC_S_TEST before membership exists) and `SET search_path`,
--    then `RESET ROLE`.
--    Phase 3 (`finalize_lease_role`, SECURITY DEFINER, guarded by `NOT finalized` and
--    `rolvaliduntil > now()`): revokes the lease role from `kilo_lease_issuer` FIRST, then grants
--    `migration_role` to the lease role, then enables `LOGIN` and sets `finalized = true`.
CREATE OR REPLACE FUNCTION kilo_mig_lease.provision_lease_role(
  username text,
  password_verifier text,
  valid_until timestamptz
) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  pg_ver int := pg_catalog.current_setting('server_version_num')::int;
  cfg record;
  mig_role text;
  lease_oid oid;
BEGIN
  IF session_user NOT IN ('kilo_lease_issuer', 'postgres') THEN
    RAISE EXCEPTION 'unauthorized caller for kilo_mig_lease.provision_lease_role';
  END IF;
  PERFORM kilo_mig_lease.check_username(username);
  -- A migration lease alone may carry the DDL-capable migration role.
  IF username !~ '^kilo_mig_[0-9]{1,20}_[a-z0-9]{12}$' THEN
    RAISE EXCEPTION 'invalid migration lease role name: %', username;
  END IF;
  IF password_verifier IS NULL
    OR password_verifier !~ '^SCRAM-SHA-256\$[0-9]+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$' THEN
    RAISE EXCEPTION 'password_verifier must be a SCRAM-SHA-256 verifier';
  END IF;
  IF valid_until IS NULL
    OR valid_until <= pg_catalog.now()
    OR valid_until > pg_catalog.now() + interval '35 minutes' THEN
    RAISE EXCEPTION 'valid_until is outside allowed migration lease bounds';
  END IF;
  IF to_regrole(username) IS NOT NULL THEN
    RAISE EXCEPTION 'migration lease role % already exists', username
      USING ERRCODE = '42710';
  END IF;

  SELECT target, migration_role INTO STRICT cfg FROM kilo_mig_lease.config WHERE id = 1;
  mig_role := cfg.migration_role::text;

  -- Empty NOLOGIN role with zero `migration_role` membership until `finalize_lease_role`.
  BEGIN
    EXECUTE format(
      'CREATE ROLE %I NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE CONNECTION LIMIT 2 PASSWORD %L VALID UNTIL %L',
      username, password_verifier, valid_until
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'migration lease role % could not be created: %', username, SQLERRM
      USING ERRCODE = SQLSTATE;
  END;

  IF pg_ver >= 160000 THEN
    EXECUTE format('GRANT %I TO kilo_lease_issuer WITH SET TRUE, INHERIT FALSE', username);
  ELSE
    EXECUTE format('GRANT %I TO kilo_lease_issuer', username);
  END IF;

  SELECT oid INTO STRICT lease_oid FROM pg_catalog.pg_roles WHERE rolname = username;
  INSERT INTO kilo_mig_lease.lease_role (role, target, migration_role, finalized)
  VALUES (lease_oid, cfg.target, cfg.migration_role, false)
  ON CONFLICT (role) DO UPDATE
    SET target = EXCLUDED.target,
        migration_role = EXCLUDED.migration_role,
        finalized = false;

  RETURN mig_role;
END
$$;

CREATE OR REPLACE FUNCTION kilo_mig_lease.finalize_lease_role(username text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  pg_ver int := pg_catalog.current_setting('server_version_num')::int;
  tracked record;
  mig_role text;
BEGIN
  IF session_user NOT IN ('kilo_lease_issuer', 'postgres') THEN
    RAISE EXCEPTION 'unauthorized caller for kilo_mig_lease.finalize_lease_role';
  END IF;
  PERFORM kilo_mig_lease.check_username(username);

  SELECT l.role, l.target, l.migration_role, l.finalized, r.rolcanlogin, r.rolsuper, r.rolvaliduntil
  INTO tracked
  FROM kilo_mig_lease.lease_role l
  JOIN pg_catalog.pg_roles r ON r.oid = l.role
  WHERE r.rolname = username
  FOR UPDATE OF l;
  IF tracked IS NULL THEN
    RAISE EXCEPTION 'role % is not a tracked migration lease', username;
  END IF;
  IF tracked.rolsuper THEN
    RAISE EXCEPTION 'refusing to finalize superuser role %', username;
  END IF;
  IF tracked.finalized OR tracked.rolcanlogin THEN
    RAISE EXCEPTION 'migration lease role % is already finalized or blocked', username;
  END IF;
  IF tracked.rolvaliduntil IS NULL OR tracked.rolvaliduntil <= pg_catalog.now() THEN
    RAISE EXCEPTION 'migration lease role % has expired or been blocked', username;
  END IF;

  mig_role := tracked.migration_role::text;

  -- 1. Sever issuer membership BEFORE granting `migration_role` or enabling `LOGIN`.
  IF pg_catalog.pg_has_role('kilo_lease_issuer', username, 'MEMBER') THEN
    EXECUTE format('REVOKE %I FROM kilo_lease_issuer', username);
  END IF;

  -- 2. Grant the tracked role to the now-isolated lease and enable LOGIN. An operator login
  --    inherits its role (it stays CURRENT_USER); a migration login is granted the owner role
  --    with SET only, and its session role was set by `create_lease`.
  IF tracked.target IN ('app-readonly', 'app-dml') THEN
    IF pg_ver >= 160000 THEN
      EXECUTE format('GRANT %I TO %I WITH INHERIT TRUE, SET FALSE', mig_role, username);
    ELSE
      EXECUTE format('GRANT %I TO %I', mig_role, username);
    END IF;
  ELSE
    IF pg_ver >= 160000 THEN
      EXECUTE format('GRANT %I TO %I WITH SET TRUE, INHERIT FALSE', mig_role, username);
    ELSE
      EXECUTE format('GRANT %I TO %I', mig_role, username);
    END IF;
  END IF;
  EXECUTE format('ALTER ROLE %I LOGIN', username);

  UPDATE kilo_mig_lease.lease_role SET finalized = true WHERE role = tracked.role;
END
$$;

CREATE OR REPLACE FUNCTION kilo_mig_lease.create_lease(
  username text,
  password_verifier text,
  valid_until timestamptz
) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  mig_role text;
BEGIN
  mig_role := kilo_mig_lease.provision_lease_role(username, password_verifier, valid_until);
  EXECUTE format('SET LOCAL ROLE %I', username);
  EXECUTE format('ALTER ROLE %I SET role = %L', username, mig_role);
  EXECUTE format('ALTER ROLE %I SET search_path = public', username);
  RESET ROLE;
  PERFORM kilo_mig_lease.finalize_lease_role(username);
END
$$;

-- Operator-script leases share the three-phase privilege isolation above but grant a
-- least-privilege role instead of `migration_role`. `provision_operator_lease_role` creates the
-- empty NOLOGIN login and records it; `create_operator_lease` (SECURITY INVOKER) configures the
-- login's session role, search path, statement timeout, and read-only mode before
-- `finalize_lease_role` severs issuer membership, grants the operator role, and enables LOGIN.
CREATE OR REPLACE FUNCTION kilo_mig_lease.provision_operator_lease_role(
  username text,
  password_verifier text,
  valid_until timestamptz,
  access_mode text
) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  pg_ver int := pg_catalog.current_setting('server_version_num')::int;
  operator_role text;
  expected_prefix text;
  operator_oid oid;
  lease_oid oid;
BEGIN
  IF session_user NOT IN ('kilo_lease_issuer', 'postgres') THEN
    RAISE EXCEPTION 'unauthorized caller for kilo_mig_lease.provision_operator_lease_role';
  END IF;
  PERFORM kilo_mig_lease.check_username(username);
  IF access_mode NOT IN ('readonly', 'dml') THEN
    RAISE EXCEPTION 'access_mode must be readonly or dml, not %', coalesce(access_mode, '<null>');
  END IF;
  expected_prefix := CASE access_mode WHEN 'readonly' THEN 'kilo_ro_' ELSE 'kilo_op_' END;
  IF left(username, length(expected_prefix)) <> expected_prefix
    OR username !~ '^kilo_(mig|ro|op)_[0-9]{1,20}_[a-z0-9]{12}$' THEN
    RAISE EXCEPTION 'role % does not match operator access_mode %', username, access_mode;
  END IF;
  IF password_verifier IS NULL
    OR password_verifier !~ '^SCRAM-SHA-256\$[0-9]+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$' THEN
    RAISE EXCEPTION 'password_verifier must be a SCRAM-SHA-256 verifier';
  END IF;
  IF valid_until IS NULL
    OR valid_until <= pg_catalog.now()
    OR valid_until > pg_catalog.now() + interval '35 minutes' THEN
    RAISE EXCEPTION 'valid_until is outside allowed operator lease bounds';
  END IF;
  IF to_regrole(username) IS NOT NULL THEN
    RAISE EXCEPTION 'operator lease role % already exists', username
      USING ERRCODE = '42710';
  END IF;

  operator_role := CASE access_mode
    WHEN 'readonly' THEN 'kilo_operator_readonly'
    ELSE 'kilo_operator_dml'
  END;
  SELECT oid INTO operator_oid FROM pg_catalog.pg_roles WHERE rolname = operator_role;
  IF operator_oid IS NULL THEN
    RAISE EXCEPTION 'operator role % is missing; run setup-lease-issuer-app.sql first',
      operator_role;
  END IF;

  BEGIN
    EXECUTE format(
      'CREATE ROLE %I NOLOGIN INHERIT NOCREATEDB NOCREATEROLE CONNECTION LIMIT 4 PASSWORD %L VALID UNTIL %L',
      username, password_verifier, valid_until
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'operator lease role % could not be created: %', username, SQLERRM
      USING ERRCODE = SQLSTATE;
  END;

  IF pg_ver >= 160000 THEN
    EXECUTE format('GRANT %I TO kilo_lease_issuer WITH SET TRUE, INHERIT FALSE', username);
  ELSE
    EXECUTE format('GRANT %I TO kilo_lease_issuer', username);
  END IF;

  SELECT oid INTO STRICT lease_oid FROM pg_catalog.pg_roles WHERE rolname = username;
  INSERT INTO kilo_mig_lease.lease_role (role, target, migration_role, finalized)
  VALUES (lease_oid, 'app-' || access_mode, operator_oid::regrole, false)
  ON CONFLICT (role) DO UPDATE
    SET target = EXCLUDED.target,
        migration_role = EXCLUDED.migration_role,
        finalized = false;

  RETURN operator_role;
END
$$;

CREATE OR REPLACE FUNCTION kilo_mig_lease.create_operator_lease(
  username text,
  password_verifier text,
  valid_until timestamptz,
  access_mode text,
  statement_timeout_ms integer
) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  operator_role text;
BEGIN
  IF session_user NOT IN ('kilo_lease_issuer', 'postgres') THEN
    RAISE EXCEPTION 'unauthorized caller for kilo_mig_lease.create_operator_lease';
  END IF;
  IF access_mode NOT IN ('readonly', 'dml') THEN
    RAISE EXCEPTION 'access_mode must be readonly or dml, not %', coalesce(access_mode, '<null>');
  END IF;
  IF statement_timeout_ms IS NULL
    OR statement_timeout_ms < 5000
    OR statement_timeout_ms > 1800000 THEN
    RAISE EXCEPTION 'statement_timeout_ms must be between 5000 and 1800000';
  END IF;

  operator_role := kilo_mig_lease.provision_operator_lease_role(
    username, password_verifier, valid_until, access_mode
  );
  EXECUTE format('SET LOCAL ROLE %I', username);
  EXECUTE format('ALTER ROLE %I SET search_path = public', username);
  EXECUTE format('ALTER ROLE %I SET statement_timeout = %L',
    username, statement_timeout_ms::text || 'ms');
  IF access_mode = 'readonly' THEN
    EXECUTE format('ALTER ROLE %I SET default_transaction_read_only = on', username);
  END IF;
  RESET ROLE;
  PERFORM kilo_mig_lease.finalize_lease_role(username);
END
$$;

CREATE OR REPLACE FUNCTION kilo_mig_lease.block_lease(username text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  tracked record;
BEGIN
  IF session_user NOT IN ('kilo_lease_issuer', 'postgres') THEN
    RAISE EXCEPTION 'unauthorized caller for kilo_mig_lease.block_lease';
  END IF;
  PERFORM kilo_mig_lease.check_username(username);
  SELECT l.role, r.rolsuper
  INTO tracked
  FROM kilo_mig_lease.lease_role l
  JOIN pg_catalog.pg_roles r ON r.oid = l.role
  WHERE r.rolname = username
  FOR UPDATE OF l;
  IF tracked IS NULL THEN
    RETURN;
  END IF;
  IF tracked.rolsuper THEN
    RAISE EXCEPTION 'refusing to block superuser role %', username;
  END IF;
  UPDATE kilo_mig_lease.lease_role SET finalized = true WHERE role = tracked.role;
  IF pg_catalog.pg_has_role('kilo_lease_issuer', username, 'MEMBER') THEN
    EXECUTE format('REVOKE %I FROM kilo_lease_issuer', username);
  END IF;
  EXECUTE format('ALTER ROLE %I NOLOGIN VALID UNTIL ''-infinity''', username);
  PERFORM kilo_mig_lease.end_sessions(username);
END
$$;

CREATE OR REPLACE FUNCTION kilo_mig_lease.drop_lease(username text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  pg_ver int := pg_catalog.current_setting('server_version_num')::int;
  tracked record;
  granted_role text;
  reassign_role text;
  granted_inherit boolean := false;
  granted_set boolean := false;
BEGIN
  IF session_user NOT IN ('kilo_lease_issuer', 'postgres') THEN
    RAISE EXCEPTION 'unauthorized caller for kilo_mig_lease.drop_lease';
  END IF;
  PERFORM kilo_mig_lease.check_username(username);
  IF to_regrole(username) IS NULL THEN
    PERFORM kilo_mig_lease.end_sessions(username);
    RETURN 'gone';
  END IF;

  SELECT l.role, l.target, l.migration_role, r.rolcanlogin, r.rolsuper
  INTO tracked
  FROM kilo_mig_lease.lease_role l
  JOIN pg_catalog.pg_roles r ON r.oid = l.role
  WHERE r.rolname = username;
  IF tracked IS NULL THEN
    RAISE EXCEPTION 'role % is not a tracked migration lease', username;
  END IF;
  IF tracked.rolsuper THEN
    RAISE EXCEPTION 'refusing to drop superuser role %', username;
  END IF;
  IF tracked.rolcanlogin THEN
    RAISE EXCEPTION 'lease role % still has LOGIN: commit block_lease first', username;
  END IF;

  -- The granted role is revoked from the lease first. An operator login owns any temporary
  -- table or large object it created, and `DROP OWNED BY` destroys those; only a migration lease
  -- reassigns its objects to the configured database owner.
  granted_role := tracked.migration_role::text;
  PERFORM kilo_mig_lease.end_sessions(username);

  BEGIN
    EXECUTE format('REVOKE %I FROM %I', granted_role, username);
    EXECUTE format('REVOKE %I FROM kilo_lease_issuer', username);
    IF pg_ver >= 160000 THEN
      EXECUTE format('GRANT %I TO postgres WITH INHERIT TRUE, SET FALSE', username);
    ELSE
      EXECUTE format('GRANT %I TO postgres', username);
    END IF;

    IF tracked.target NOT IN ('app-readonly', 'app-dml') THEN
      SELECT migration_role::text INTO STRICT reassign_role
      FROM kilo_mig_lease.config WHERE id = 1;
      IF pg_ver >= 160000 THEN
        IF NOT pg_catalog.pg_has_role('postgres', reassign_role, 'USAGE') THEN
          EXECUTE format('GRANT %I TO postgres WITH INHERIT TRUE', reassign_role);
          granted_inherit := true;
        END IF;
        -- PG 16+ REASSIGN OWNED also requires SET on the target role.
        IF NOT pg_catalog.pg_has_role('postgres', reassign_role, 'SET') THEN
          EXECUTE format('GRANT %I TO postgres WITH SET TRUE', reassign_role);
          granted_set := true;
        END IF;
      END IF;
      EXECUTE format('REASSIGN OWNED BY %I TO %I', username, reassign_role);
      IF granted_set THEN
        EXECUTE format('REVOKE SET OPTION FOR %I FROM postgres', reassign_role);
      END IF;
      IF granted_inherit THEN
        EXECUTE format('REVOKE INHERIT OPTION FOR %I FROM postgres', reassign_role);
      END IF;
    END IF;

    EXECUTE format('DROP OWNED BY %I', username);
    PERFORM kilo_mig_lease.end_sessions(username);
    EXECUTE format('DROP ROLE %I', username);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'lease role % kept without login: %', username, SQLERRM;
    RETURN 'kept';
  END;

  PERFORM kilo_mig_lease.end_sessions(username);
  RETURN 'dropped';
END
$$;

REVOKE ALL ON FUNCTION kilo_mig_lease.check_username(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION kilo_mig_lease.end_sessions(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION kilo_mig_lease.provision_lease_role(text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION kilo_mig_lease.finalize_lease_role(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION kilo_mig_lease.create_lease(text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION kilo_mig_lease.provision_operator_lease_role(text, text, timestamptz, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION kilo_mig_lease.create_operator_lease(text, text, timestamptz, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION kilo_mig_lease.block_lease(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION kilo_mig_lease.drop_lease(text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION kilo_mig_lease.provision_lease_role(text, text, timestamptz) TO kilo_lease_issuer;
GRANT EXECUTE ON FUNCTION kilo_mig_lease.finalize_lease_role(text) TO kilo_lease_issuer;
GRANT EXECUTE ON FUNCTION kilo_mig_lease.create_lease(text, text, timestamptz) TO kilo_lease_issuer;
GRANT EXECUTE ON FUNCTION kilo_mig_lease.provision_operator_lease_role(text, text, timestamptz, text) TO kilo_lease_issuer;
GRANT EXECUTE ON FUNCTION kilo_mig_lease.create_operator_lease(text, text, timestamptz, text, integer) TO kilo_lease_issuer;
GRANT EXECUTE ON FUNCTION kilo_mig_lease.block_lease(text) TO kilo_lease_issuer;
GRANT EXECUTE ON FUNCTION kilo_mig_lease.drop_lease(text) TO kilo_lease_issuer;

COMMIT;

SELECT rolname, rolinherit, rolcreaterole, rolcanlogin, rolconnlimit
FROM pg_catalog.pg_roles
WHERE rolname IN (
  'kilo_lease_issuer',
  'kilo_operator_readonly',
  'kilo_operator_dml',
  (SELECT migration_role::text FROM kilo_mig_lease.config WHERE id = 1)
)
ORDER BY rolname;
