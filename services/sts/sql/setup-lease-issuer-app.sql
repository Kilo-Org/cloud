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
-- PGPASSFILE (never pass passwords on command-line argv). Use `psql -X -f`:
--
--   PGHOST=<host> PGPORT=5432 PGDATABASE=postgres PGUSER=postgres \
--   PGSSLMODE=verify-full PGSSLROOTCERT=services/uts/scripts/ca-bundle.pem \
--   PGPASSFILE="$pgpass" KILO_LEASE_ISSUER_PASSWORD="<43+ char base64url secret>" \
--     psql -X -v ON_ERROR_STOP=1 -v migration_role=kilocode_app \
--       -f services/sts/sql/setup-lease-issuer-app.sql
--
-- `psql -X -f` is the only supported workflow. Do NOT paste this file, or any later statement
-- that follows it, into the Supabase Dashboard SQL editor: the dashboard wraps each request in its
-- own transaction and backend session, so the script's `SET LOCAL` protections do not carry to the
-- statement that receives the password. The password never appears in SQL text: it is read with
-- the client-side `\copy ... FROM PROGRAM` below, and the transaction-local logging overrides are
-- verified before it is read.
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
-- Operator leases (`app-readonly` / `app-dml`) never use a shared operator role. One atomic
-- `create_operator_lease` (SECURITY DEFINER) creates the concrete `kilo_ro_*` / `kilo_op_*` login,
-- configures it, records it as finalized, grants its own schema, table, and sequence privileges
-- directly, and enables `LOGIN`, so every operator login holds ZERO role memberships, is NEVER
-- granted to `kilo_lease_issuer`, `CURRENT_USER` is the login itself, and `drop_lease` can destroy
-- its temporary objects and large objects with `DROP OWNED BY`.
--
-- Setup fails closed unless PUBLIC holds no privilege on any table, partitioned table, view,
-- matview, or sequence, or on any column in `public`, no CREATE on `public`, no USAGE/CREATE on
-- `drizzle` or `kilo_mig_lease`, no EXECUTE on a SECURITY DEFINER function in `public`, and no
-- CONNECT on any other connectable database.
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

-- The password is never interpolated into SQL: it is read with client-side `\copy` into a
-- transaction-local table, then handed to `set_config` as a column value. Statement, sample and
-- parameter logging therefore cannot capture it. Before it is read, every logging path that could
-- still record a statement is disabled when it is unsafe and then verified. Run only through
-- `psql -X -f` (header); the Supabase SQL editor cannot carry these transaction-local protections
-- between its per-request sessions.
BEGIN;

-- Pin name resolution to the system catalog with `pg_temp` explicitly last: this script runs as
-- `postgres` on a database whose `public` schema migration leases can write, so no call may
-- resolve through it. App objects are named with an explicit schema; temp tables resolve through
-- `pg_temp` only after every catalog object.
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Disable logging only when unsafe, so a non-superuser `postgres` (CI, managed platforms) still
-- works when the server already logs nothing. An unsafe setting the session cannot change fails
-- closed before the password is read.
DO $$
DECLARE
  v text;
BEGIN
  IF pg_catalog.current_setting('log_statement') <> 'none' THEN
    BEGIN
      EXECUTE 'SET LOCAL log_statement = ''none''';
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'log_statement=% cannot be disabled by %',
        pg_catalog.current_setting('log_statement'), session_user;
    END;
  END IF;
  v := pg_catalog.current_setting('log_min_duration_statement');
  IF v <> '-1' THEN
    BEGIN
      EXECUTE 'SET LOCAL log_min_duration_statement = -1';
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'log_min_duration_statement=% cannot be disabled', v;
    END;
  END IF;
  v := pg_catalog.current_setting('log_min_duration_sample');
  -- The sample rate only applies to statements eligible for duration sampling. Either setting
  -- being fully disabling is enough, so a non-superuser with rate 0 never needs a SET.
  IF v <> '-1' AND pg_catalog.current_setting('log_statement_sample_rate') <> '0' THEN
    BEGIN
      EXECUTE 'SET LOCAL log_min_duration_sample = -1';
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'log_min_duration_sample=% cannot be disabled', v;
    END;
  END IF;
  v := pg_catalog.current_setting('log_parameter_max_length_on_error');
  IF v <> '0' THEN
    BEGIN
      EXECUTE 'SET LOCAL log_parameter_max_length_on_error = 0';
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'log_parameter_max_length_on_error=% cannot be disabled', v;
    END;
  END IF;
  -- pg_stat_statements can record utility statement text, including the password-bearing
  -- CREATE/ALTER ROLE below. Nothing is tracked while `track = none`.
  -- `top` (the stock default) records only top-level statements, so the nested CREATE ROLE /
  -- ALTER ROLE inside the DO block below is not tracked. Only `all` with utility tracking on
  -- captures it.
  IF pg_catalog.current_setting('pg_stat_statements.track', true) = 'all'
    AND COALESCE(pg_catalog.current_setting('pg_stat_statements.track_utility', true), 'off') = 'on'
  THEN
    BEGIN
      EXECUTE 'SET LOCAL pg_stat_statements.track = none';
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'pg_stat_statements.track=all cannot be disabled';
    END;
  END IF;
  IF pg_catalog.current_setting('debug_print_parse') <> 'off' THEN
    BEGIN
      EXECUTE 'SET LOCAL debug_print_parse = off';
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'debug_print_parse=% cannot be disabled',
        pg_catalog.current_setting('debug_print_parse');
    END;
  END IF;
  IF pg_catalog.current_setting('debug_print_rewritten') <> 'off' THEN
    BEGIN
      EXECUTE 'SET LOCAL debug_print_rewritten = off';
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'debug_print_rewritten=% cannot be disabled',
        pg_catalog.current_setting('debug_print_rewritten');
    END;
  END IF;
  IF pg_catalog.current_setting('debug_print_plan') <> 'off' THEN
    BEGIN
      EXECUTE 'SET LOCAL debug_print_plan = off';
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'debug_print_plan=% cannot be disabled',
        pg_catalog.current_setting('debug_print_plan');
    END;
  END IF;
  -- auto_explain only logs when its threshold permits it and its sample rate is non-zero;
  -- verbosity does not matter at log_min_duration = -1, so leave it untouched.
  IF pg_catalog.current_setting('auto_explain.log_min_duration', true) IS NOT NULL
    AND pg_catalog.current_setting('auto_explain.log_min_duration') <> '-1'
    AND COALESCE(pg_catalog.current_setting('auto_explain.sample_rate', true), '1')::numeric > 0
  THEN
    BEGIN
      EXECUTE 'SET LOCAL auto_explain.log_min_duration = -1';
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'auto_explain.log_min_duration=% cannot be disabled',
        pg_catalog.current_setting('auto_explain.log_min_duration');
    END;
  END IF;
  IF pg_catalog.current_setting('pgaudit.log', true) IS NOT NULL
    AND pg_catalog.current_setting('pgaudit.log') <> 'none' THEN
    BEGIN
      -- Supautils' utility-command hook permits this form; set_config is refused there.
      EXECUTE 'SET LOCAL pgaudit.log = ''none''';
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'pgaudit.log=% cannot be disabled',
        pg_catalog.current_setting('pgaudit.log');
    END;
  END IF;
END
$$;

-- Fail closed: verify the session state before the password is read.
DO $$
BEGIN
  IF pg_catalog.current_setting('log_statement') <> 'none' THEN
    RAISE EXCEPTION 'statement logging is enabled (log_statement=%)',
      pg_catalog.current_setting('log_statement');
  END IF;
  IF pg_catalog.current_setting('log_min_duration_statement') <> '-1' THEN
    RAISE EXCEPTION 'duration logging is enabled (log_min_duration_statement=%)',
      pg_catalog.current_setting('log_min_duration_statement');
  END IF;
  IF pg_catalog.current_setting('log_min_duration_sample') <> '-1'
    AND pg_catalog.current_setting('log_statement_sample_rate') <> '0' THEN
    RAISE EXCEPTION 'sampled duration logging is enabled (log_min_duration_sample=%)',
      pg_catalog.current_setting('log_min_duration_sample');
  END IF;
  IF pg_catalog.current_setting('log_parameter_max_length_on_error') <> '0' THEN
    RAISE EXCEPTION 'error parameter logging is enabled (log_parameter_max_length_on_error=%)',
      pg_catalog.current_setting('log_parameter_max_length_on_error');
  END IF;
  IF pg_catalog.current_setting('pg_stat_statements.track', true) = 'all'
    AND COALESCE(pg_catalog.current_setting('pg_stat_statements.track_utility', true), 'off') = 'on'
  THEN
    RAISE EXCEPTION 'pg_stat_statements tracks nested utility statements (track=all, track_utility=on)';
  END IF;
  IF pg_catalog.current_setting('debug_print_parse') <> 'off' THEN
    RAISE EXCEPTION 'utility parse trees are logged (debug_print_parse=%)',
      pg_catalog.current_setting('debug_print_parse');
  END IF;
  IF pg_catalog.current_setting('debug_print_rewritten') <> 'off' THEN
    RAISE EXCEPTION 'rewritten parse trees are logged (debug_print_rewritten=%)',
      pg_catalog.current_setting('debug_print_rewritten');
  END IF;
  IF pg_catalog.current_setting('debug_print_plan') <> 'off' THEN
    RAISE EXCEPTION 'execution plans are logged (debug_print_plan=%)',
      pg_catalog.current_setting('debug_print_plan');
  END IF;
  IF pg_catalog.current_setting('auto_explain.log_min_duration', true) IS NOT NULL
    AND pg_catalog.current_setting('auto_explain.log_min_duration') <> '-1'
    AND COALESCE(pg_catalog.current_setting('auto_explain.sample_rate', true), '1')::numeric > 0
  THEN
    RAISE EXCEPTION 'auto_explain is enabled (log_min_duration=%)',
      pg_catalog.current_setting('auto_explain.log_min_duration');
  END IF;
  IF COALESCE(pg_catalog.current_setting('pgaudit.log', true), 'none') <> 'none' THEN
    RAISE EXCEPTION 'pgaudit logging is enabled (pgaudit.log=%)',
      pg_catalog.current_setting('pgaudit.log');
  END IF;
END
$$;

CREATE TEMP TABLE kilo_mig_lease_secret (password text NOT NULL) ON COMMIT DROP;
\copy kilo_mig_lease_secret (password) FROM PROGRAM 'P="$KILO_LEASE_ISSUER_PASSWORD"; case "$P" in ""|*[!A-Za-z0-9._~+/=-]*) exit 22;; esac; L=${#P}; [ "$L" -ge 32 ] || exit 22; printf "PGCOPY\n\377\r\n\0"; printf "\0\0\0\0\0\0\0\0"; printf "\0\1"; printf "\\$(printf "%03o" $(( (L>>24)&255 )))\\$(printf "%03o" $(( (L>>16)&255 )))\\$(printf "%03o" $(( (L>>8)&255 )))\\$(printf "%03o" $(( L&255 )))"; printf "%s" "$P"; printf "\377\377"' WITH (FORMAT binary)

SELECT FROM pg_catalog.set_config('kilo_mig_lease.migration_role', :'migration_role', true);
-- The password stays only in the transaction-local temp table: no GUC and no parameterized
-- query carries it, so plan/explain logging cannot substitute it as a bound constant.


-- 1. Validate caller, password strength, and the existing migration role (fail closed).
DO $$
DECLARE
  mig_role text := pg_catalog.current_setting('kilo_mig_lease.migration_role');
  pw text;
  pg_ver int := pg_catalog.current_setting('server_version_num')::int;
  mig_oid oid;
  mig_attrs record;
  ledger_owner oid;
  pg_has_createrole boolean;
  pg_has_admin boolean;
  granted_inherit boolean := false;
  granted_standalone boolean := false;
  had_self_grant boolean;
BEGIN
  IF session_user <> 'postgres' OR current_user <> 'postgres' THEN
    RAISE EXCEPTION 'setup-lease-issuer-app.sql must be run as postgres, not %', session_user;
  END IF;
  SELECT password INTO STRICT pw FROM kilo_mig_lease_secret;
  IF pw !~ '^[A-Za-z0-9._~+/=-]{32,}$' THEN
    RAISE EXCEPTION 'KILO_LEASE_ISSUER_PASSWORD must be 32+ characters from [A-Za-z0-9._~+/=-]';
  END IF;
  IF mig_role IS NULL OR length(trim(mig_role)) = 0 THEN
    RAISE EXCEPTION 'migration_role must be non-empty';
  END IF;

  SELECT rolcreaterole INTO pg_has_createrole
  FROM pg_catalog.pg_roles WHERE rolname = 'postgres';
  IF NOT COALESCE(pg_has_createrole, false) THEN
    RAISE EXCEPTION 'postgres must have CREATEROLE to own kilo_mig_lease SECURITY DEFINER helpers';
  END IF;

  mig_oid := pg_catalog.to_regrole(mig_role)::oid;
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
      WHERE roleid = mig_oid AND member = 'postgres'::pg_catalog.regrole::pg_catalog.oid AND admin_option
    ) INTO pg_has_admin;
    IF NOT pg_has_admin THEN
      RAISE EXCEPTION 'on PostgreSQL 16+, postgres must hold ADMIN option on % so SECURITY DEFINER finalize_lease_role can grant it',
        mig_role;
    END IF;
  END IF;

  -- Future functions created by `migration_role` are not executable by PUBLIC. Touches zero
  -- existing objects or privileges.
  -- A self-granted row (`grantor = postgres`) must be fully removed, not just stripped of
  -- INHERIT: `GRANT ... WITH INHERIT TRUE` creates such a row with `set_option = true` by default.
  IF pg_ver >= 160000 AND NOT pg_catalog.pg_has_role('postgres', mig_oid, 'USAGE') THEN
    SELECT EXISTS (
      SELECT 1 FROM pg_catalog.pg_auth_members
      WHERE roleid = mig_oid
        AND member = 'postgres'::pg_catalog.regrole::pg_catalog.oid
        AND grantor = 'postgres'::pg_catalog.regrole::pg_catalog.oid
    ) INTO had_self_grant;
    IF had_self_grant THEN
      EXECUTE pg_catalog.format('GRANT %I TO postgres WITH INHERIT TRUE', mig_role);
      granted_inherit := true;
    ELSE
      EXECUTE pg_catalog.format('GRANT %I TO postgres WITH INHERIT TRUE, SET FALSE', mig_role);
      granted_standalone := true;
    END IF;
  END IF;
  EXECUTE pg_catalog.format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC',
    mig_role
  );
  IF granted_standalone THEN
    EXECUTE pg_catalog.format('REVOKE %I FROM postgres GRANTED BY postgres', mig_role);
  ELSIF granted_inherit THEN
    EXECUTE pg_catalog.format('REVOKE INHERIT OPTION FOR %I FROM postgres GRANTED BY postgres', mig_role);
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
  pw text;
  state text;
BEGIN
  SELECT password INTO STRICT pw FROM kilo_mig_lease_secret;
  BEGIN
    IF pg_catalog.to_regrole('kilo_lease_issuer') IS NULL THEN
      EXECUTE pg_catalog.format(
        'CREATE ROLE kilo_lease_issuer LOGIN NOINHERIT NOCREATEDB NOCREATEROLE CONNECTION LIMIT 6 PASSWORD %L',
        pw
      );
    ELSE
      EXECUTE pg_catalog.format(
        'ALTER ROLE kilo_lease_issuer LOGIN NOINHERIT NOCREATEDB NOCREATEROLE CONNECTION LIMIT 6 PASSWORD %L',
        pw
      );
    END IF;
  EXCEPTION
    WHEN query_canceled THEN
      -- `WHEN OTHERS` does not catch query_canceled. Catch it here so a timeout or operator
      -- cancel cannot surface the password-bearing statement in the client error context.
      RAISE EXCEPTION 'kilo_lease_issuer role setup was canceled' USING ERRCODE = '57014';
    WHEN OTHERS THEN
      -- A caught error is not reported to the client, so Postgres never logs the failing
      -- password-bearing statement under log_min_error_statement. Re-raise without SQLERRM.
      GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
      RAISE EXCEPTION 'kilo_lease_issuer role setup failed (SQLSTATE %)', btrim(state)
        USING ERRCODE = btrim(state);
  END;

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
    EXECUTE pg_catalog.format('REVOKE %I FROM kilo_lease_issuer', mig_role);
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

-- Retired two-phase operator helper: a rerun on a database that ran an earlier setup must remove
-- it (and the issuer's EXECUTE grant with it) so no caller can create an operator login that is
-- also a member of `kilo_lease_issuer`.
DROP FUNCTION IF EXISTS kilo_mig_lease.provision_operator_lease_role(text, text, timestamptz, text);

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

-- 3b. Relation and schema ACL hygiene. PUBLIC keeps no path to an object an operator login will
-- reach: the reserved schemas are revoked and every SECURITY DEFINER function in `public` loses
-- the default PUBLIC EXECUTE grant (a function may be created after the last setup run). TEMP is
-- revoked from PUBLIC and `kilo_lease_issuer` so lease helpers cannot create temp objects that
-- shadow catalog names or be reassigned to `migration_role`; the owner role and operator logins
-- receive explicit TEMP grants instead. Tracked operator logins are granted again on setup rerun
-- so leases issued before this grant keep their temporary-object access.
DO $$
DECLARE
  fn record;
  lease record;
  mig_role text := pg_catalog.current_setting('kilo_mig_lease.migration_role');
BEGIN
  EXECUTE 'REVOKE ALL ON SCHEMA drizzle FROM PUBLIC';
  EXECUTE 'REVOKE ALL ON SCHEMA kilo_mig_lease FROM PUBLIC';
  EXECUTE pg_catalog.format('REVOKE TEMP ON DATABASE %I FROM PUBLIC',
    pg_catalog.current_database());
  EXECUTE pg_catalog.format('REVOKE TEMP ON DATABASE %I FROM kilo_lease_issuer',
    pg_catalog.current_database());
  EXECUTE pg_catalog.format('GRANT TEMP ON DATABASE %I TO %I',
    pg_catalog.current_database(), mig_role);

  FOR lease IN
    SELECT r.rolname
    FROM kilo_mig_lease.lease_role l
    JOIN pg_catalog.pg_roles r ON r.oid = l.role
    WHERE l.target IN ('app-readonly', 'app-dml')
    ORDER BY r.rolname
  LOOP
    EXECUTE pg_catalog.format('GRANT TEMP ON DATABASE %I TO %I',
      pg_catalog.current_database(), lease.rolname);
  END LOOP;

  FOR fn IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prosecdef
  LOOP
    EXECUTE pg_catalog.format('REVOKE EXECUTE ON ROUTINE %s FROM PUBLIC', fn.sig);
  END LOOP;
END
$$;

-- 3c. Fail-closed verification: PUBLIC holds no privilege that could reach an operator login
-- through a table, partitioned table, view, matview, column, the `public` schema, a reserved
-- schema, or a SECURITY DEFINER function in `public`.
DO $$
DECLARE
  rel record;
  att record;
  fn record;
  schema_priv record;
  def_acl_count int;
BEGIN
  IF pg_catalog.current_setting('max_prepared_transactions')::int <> 0 THEN
    RAISE EXCEPTION 'max_prepared_transactions must be 0 so revocation cannot be bypassed by prepared transactions';
  END IF;

  IF pg_catalog.has_database_privilege('public', pg_catalog.current_database(), 'CREATE') THEN
    RAISE EXCEPTION 'PUBLIC holds CREATE on database %', pg_catalog.current_database();
  END IF;

  IF pg_catalog.has_database_privilege('kilo_lease_issuer', pg_catalog.current_database(), 'TEMP') THEN
    RAISE EXCEPTION 'kilo_lease_issuer must not hold TEMP on the app database';
  END IF;

  SELECT count(*) INTO def_acl_count
  FROM pg_catalog.pg_default_acl d
  CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) acl
  WHERE acl.grantee = 0;
  IF def_acl_count > 0 THEN
    RAISE EXCEPTION 'PUBLIC appears in % pg_default_acl entr(ies)', def_acl_count;
  END IF;

  FOR rel IN
    SELECT c.oid::regclass AS name, acl.privilege_type
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))
    ) acl
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND acl.grantee = 0
  LOOP
    RAISE EXCEPTION 'PUBLIC holds % on %', rel.privilege_type, rel.name;
  END LOOP;

  FOR att IN
    SELECT c.oid::regclass AS name, a.attname, acl.privilege_type
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) acl
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND acl.grantee = 0
  LOOP
    RAISE EXCEPTION 'PUBLIC holds column % on %.%', att.privilege_type, att.name, att.attname;
  END LOOP;

  -- A sequence grant reaches every login too: `GRANT USAGE ON SEQUENCE` lets an operator login
  -- call nextval/currval and burn an application sequence. Production holds no such grant.
  FOR rel IN
    SELECT c.oid::regclass AS name, acl.privilege_type
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))
    ) acl
    WHERE n.nspname = 'public'
      AND c.relkind = 'S'
      AND acl.grantee = 0
      AND acl.privilege_type IN ('USAGE', 'SELECT', 'UPDATE')
  LOOP
    RAISE EXCEPTION 'PUBLIC holds % on sequence %', rel.privilege_type, rel.name;
  END LOOP;

  -- Check every non-system schema: only stock PUBLIC USAGE on `public` and Supabase's `pgsodium`
  -- is permitted; PUBLIC CREATE anywhere or USAGE on any other schema fails closed.
  FOR schema_priv IN
    SELECT n.nspname AS name, acl.privilege_type
    FROM pg_catalog.pg_namespace n
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      coalesce(n.nspacl, pg_catalog.acldefault('n', n.nspowner))
    ) acl
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg_toast%'
      AND n.nspname NOT LIKE 'pg_temp%'
      AND acl.grantee = 0
  LOOP
    IF schema_priv.name IN ('public', 'pgsodium') AND schema_priv.privilege_type = 'USAGE' THEN
      CONTINUE;
    END IF;
    RAISE EXCEPTION 'PUBLIC holds % on schema %', schema_priv.privilege_type, schema_priv.name;
  END LOOP;

  -- Check SECURITY DEFINER functions across every non-system schema, pinning only Supabase's
  -- 3 read-only pgsodium metadata readers; write-capable pgsodium helpers fail closed because
  -- `default_transaction_read_only` is USERSET and `kilo_lease_issuer` has no read-only defaults.
  FOR fn IN
    SELECT p.oid::regprocedure AS sig, n.nspname
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))
    ) acl
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg_toast%'
      AND n.nspname NOT LIKE 'pg_temp%'
      AND p.prosecdef
      AND acl.grantee = 0
  LOOP
    IF fn.nspname = 'pgsodium' AND fn.sig::text IN (
      'pgsodium.get_key_by_id(uuid)',
      'pgsodium.get_key_by_name(text)',
      'pgsodium.get_named_keys(text)'
    ) THEN
      CONTINUE;
    END IF;
    -- Supabase's `pg_repack` ships `repack.repack_trigger()` owned by `supabase_admin` (`RETURNS
    -- trigger`) with default PUBLIC EXECUTE, while schema `repack` grants PUBLIC no USAGE — so
    -- it is neither schema-reachable nor directly callable.
    IF fn.nspname = 'repack'
       AND fn.sig::text = 'repack.repack_trigger()'
       AND NOT pg_catalog.has_schema_privilege('public', 'repack', 'USAGE') THEN
      CONTINUE;
    END IF;
    RAISE EXCEPTION 'PUBLIC can execute SECURITY DEFINER function %', fn.sig;
  END LOOP;
END
$$;
-- 3d. Fail-closed platform boundary: this database and the templates are the only connectable
-- databases. `template1` is owned by `supabase_admin` on Supabase, so non-superuser `postgres`
-- cannot alter its ACL; a second application database would let a hostile operator script leave
-- objects that `DROP OWNED BY` in this database can never destroy.
DO $$
DECLARE
  other record;
BEGIN
  FOR other IN
    SELECT d.datname
    FROM pg_catalog.pg_database d
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      coalesce(d.datacl, pg_catalog.acldefault('d', d.datdba))
    ) acl
    WHERE NOT d.datistemplate
      AND d.datallowconn
      AND d.datname <> pg_catalog.current_database()
      AND acl.grantee = 0
      AND acl.privilege_type = 'CONNECT'
  LOOP
    RAISE EXCEPTION 'database % grants CONNECT to PUBLIC', other.datname;
  END LOOP;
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
    IF pg_catalog.pg_terminate_backend(pid, 5000) THEN
      ended := ended + 1;
    END IF;
  END LOOP;
  PERFORM pg_catalog.pg_stat_clear_snapshot();
  DELETE FROM kilo_mig_lease.lease_role l
  WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.oid = l.role)
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity a WHERE a.usesysid = l.role);
  RETURN ended;
END
$$;

-- 5. App migration lease lifecycle functions (operator leases use the atomic
--    `create_operator_lease` below).
--    Phase 1 (`provision_lease_role`, SECURITY DEFINER): creates an empty NOLOGIN role with NO
--    `migration_role` membership, records `finalized = false`, and grants only that empty role to
--    `kilo_lease_issuer`.
--    Phase 2 (`create_lease`, SECURITY INVOKER): runs `SET LOCAL ROLE`, `ALTER ROLE ... SET role`
--    (which PostgreSQL accepts under PGC_S_TEST before membership exists) and `SET search_path`,
--    then `RESET ROLE`.
--    Phase 3 (`finalize_lease_role`, SECURITY DEFINER, guarded by `NOT finalized`,
--    `rolvaliduntil > now()`, and `target = 'app'`): revokes the lease role from
--    `kilo_lease_issuer` FIRST, then grants `migration_role`, then enables `LOGIN` and sets
--    `finalized = true`.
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
  IF pg_catalog.to_regrole(username) IS NOT NULL THEN
    RAISE EXCEPTION 'migration lease role % already exists', username
      USING ERRCODE = '42710';
  END IF;

  SELECT target, migration_role INTO STRICT cfg FROM kilo_mig_lease.config WHERE id = 1;
  mig_role := cfg.migration_role::text;

  -- Empty NOLOGIN role with zero `migration_role` membership until `finalize_lease_role`.
  BEGIN
    EXECUTE pg_catalog.format(
      'CREATE ROLE %I NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE CONNECTION LIMIT 2 PASSWORD %L VALID UNTIL %L',
      username, password_verifier, valid_until
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'migration lease role % could not be created: %', username, SQLERRM
      USING ERRCODE = SQLSTATE;
  END;

  IF pg_ver >= 160000 THEN
    EXECUTE pg_catalog.format('GRANT %I TO kilo_lease_issuer WITH SET TRUE, INHERIT FALSE', username);
  ELSE
    EXECUTE pg_catalog.format('GRANT %I TO kilo_lease_issuer', username);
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
  -- Operator leases are created atomically by `create_operator_lease`; this two-phase path is
  -- reserved for the app migration target.
  IF tracked.target <> 'app' THEN
    RAISE EXCEPTION 'role % is not an app migration lease', username;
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

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_shdepend
    WHERE refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass::pg_catalog.oid
      AND refobjid = tracked.role
      AND deptype = 'o'
  ) THEN
    RAISE EXCEPTION 'migration lease role % owns database objects before finalization', username;
  END IF;

  mig_role := tracked.migration_role::text;

  -- 1. Sever issuer membership BEFORE granting `migration_role` or enabling `LOGIN`.
  IF pg_catalog.pg_has_role('kilo_lease_issuer', username, 'MEMBER') THEN
    EXECUTE pg_catalog.format('REVOKE %I FROM kilo_lease_issuer', username);
  END IF;

  -- 2. The migration login is granted the owner role with SET only; its session role was set by
  --    `create_lease`.
  IF pg_ver >= 160000 THEN
    EXECUTE pg_catalog.format('GRANT %I TO %I WITH SET TRUE, INHERIT FALSE', mig_role, username);
  ELSE
    EXECUTE pg_catalog.format('GRANT %I TO %I', mig_role, username);
  END IF;
  EXECUTE pg_catalog.format('ALTER ROLE %I LOGIN', username);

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
  EXECUTE pg_catalog.format('SET LOCAL ROLE %I', username);
  EXECUTE pg_catalog.format('ALTER ROLE %I SET role = %L', username, mig_role);
  EXECUTE pg_catalog.format('ALTER ROLE %I SET search_path = public', username);
  RESET ROLE;
  PERFORM kilo_mig_lease.finalize_lease_role(username);
END
$$;

-- Operator-script leases never take a shared role and never become a member of
-- `kilo_lease_issuer`. One atomic SECURITY DEFINER call creates the concrete `kilo_ro_*` /
-- `kilo_op_*` login (NOLOGIN), sets its search path, statement timeout and read-only mode, records
-- it as finalized, grants its own schema, table, and sequence privileges directly from the table
-- owner, and only then enables `LOGIN`. A failure at any step rolls the whole statement back: no
-- half-configured login, no tracked row. Every operator login therefore holds ZERO role
-- memberships.
CREATE OR REPLACE FUNCTION kilo_mig_lease.create_operator_lease(
  username text,
  password_verifier text,
  valid_until timestamptz,
  access_mode text,
  statement_timeout_ms integer
) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  pg_ver int := pg_catalog.current_setting('server_version_num')::int;
  cfg record;
  mig_role text;
  expected_prefix text;
  lease_oid oid;
  rel_name regclass;
  granted_inherit boolean := false;
  granted_standalone boolean := false;
  had_self_grant boolean;
  excluded_tables constant text[] := ARRAY[
    'web_browser_authorities',
    'web_browser_continuations',
    'play_integrity_decode_budget',
    'web_session_revoked_sessions',
    'web_session_signout_attempts',
    'uts_guided_subject_reservations'
  ];
  protected_prefixes constant text[] := ARRAY[
    'web_browser_',
    'web_session_',
    'play_integrity_'
  ];
  grant_tables oid[];
  unclassified text;
  table_oid oid;
  table_schema text;
  table_name text;
  table_kind text;
BEGIN
  IF session_user NOT IN ('kilo_lease_issuer', 'postgres') THEN
    RAISE EXCEPTION 'unauthorized caller for kilo_mig_lease.create_operator_lease';
  END IF;
  PERFORM kilo_mig_lease.check_username(username);
  IF access_mode NOT IN ('readonly', 'dml') THEN
    RAISE EXCEPTION 'access_mode must be readonly or dml, not %', coalesce(access_mode, '<null>');
  END IF;
  expected_prefix := CASE access_mode WHEN 'readonly' THEN 'kilo_ro_' ELSE 'kilo_op_' END;
  IF pg_catalog.left(username, pg_catalog.length(expected_prefix)) <> expected_prefix THEN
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
  IF statement_timeout_ms IS NULL
    OR statement_timeout_ms < 5000
    OR statement_timeout_ms > 1800000 THEN
    RAISE EXCEPTION 'statement_timeout_ms must be between 5000 and 1800000';
  END IF;
  IF pg_catalog.to_regrole(username) IS NOT NULL THEN
    RAISE EXCEPTION 'operator lease role % already exists', username
      USING ERRCODE = '42710';
  END IF;

  SELECT target, migration_role INTO STRICT cfg FROM kilo_mig_lease.config WHERE id = 1;
  mig_role := cfg.migration_role::text;

  -- Snapshot `public` base tables once for the fail-closed classification check and the grants
  -- below. Relations created concurrently after this statement are not in `grant_tables`, so
  -- they are never granted by this lease, and a protected table omitted from `excluded_tables`
  -- fails closed before any operator login is created. Each snapshotted relation is locked and
  -- re-validated by its current catalog name inside the grant loop so a concurrent rename into
  -- a protected prefix cannot receive grants.
  SELECT
    COALESCE(
      pg_catalog.array_agg(t.oid ORDER BY t.oid)
        FILTER (WHERE t.relname::text <> ALL (excluded_tables)),
      ARRAY[]::oid[]
    ),
    pg_catalog.string_agg(t.relname::text, ', ' ORDER BY t.relname)
      FILTER (WHERE t.relname::text <> ALL (excluded_tables) AND t.protected_family)
  INTO grant_tables, unclassified
  FROM (
    SELECT
      c.oid,
      c.relname,
      EXISTS (
        SELECT 1
        FROM pg_catalog.unnest(protected_prefixes) AS p(prefix)
        WHERE pg_catalog.starts_with(c.relname::text, p.prefix)
      ) AS protected_family
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
  ) t;
  IF unclassified IS NOT NULL THEN
    RAISE EXCEPTION 'unclassified protected table(s) in public: %', unclassified;
  END IF;

  -- The login stays NOLOGIN until the last statement, so an error anywhere below leaves nothing
  -- that can connect. It is NEVER granted to `kilo_lease_issuer`.
  EXECUTE pg_catalog.format(
    'CREATE ROLE %I NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE CONNECTION LIMIT 4 PASSWORD %L VALID UNTIL %L',
    username, password_verifier, valid_until
  );
  EXECUTE pg_catalog.format('ALTER ROLE %I SET search_path = public', username);
  EXECUTE pg_catalog.format('ALTER ROLE %I SET statement_timeout = %L',
    username, statement_timeout_ms::text || 'ms');
  IF access_mode = 'readonly' THEN
    EXECUTE pg_catalog.format('ALTER ROLE %I SET default_transaction_read_only = on', username);
  END IF;

  SELECT oid INTO STRICT lease_oid FROM pg_catalog.pg_roles WHERE rolname = username;
  INSERT INTO kilo_mig_lease.lease_role (role, target, migration_role, finalized)
  VALUES (lease_oid, 'app-' || access_mode, cfg.migration_role, true);

  -- The grantor is `postgres`, which owns the privileges through `migration_role`. On PostgreSQL
  -- 16+ the membership may carry INHERIT FALSE (the state setup leaves); inherit the owner role
  -- for this statement only, then restore the option exactly as setup had it. A temporary
  -- self-granted row is removed whole: creating it would otherwise leave `set_option = true`.
  IF pg_ver >= 160000 AND NOT pg_catalog.pg_has_role('postgres', mig_role, 'USAGE') THEN
    SELECT EXISTS (
      SELECT 1 FROM pg_catalog.pg_auth_members
      WHERE roleid = mig_role::pg_catalog.regrole::pg_catalog.oid
        AND member = 'postgres'::pg_catalog.regrole::pg_catalog.oid
        AND grantor = 'postgres'::pg_catalog.regrole::pg_catalog.oid
    ) INTO had_self_grant;
    IF had_self_grant THEN
      EXECUTE pg_catalog.format('GRANT %I TO postgres WITH INHERIT TRUE', mig_role);
      granted_inherit := true;
    ELSE
      EXECUTE pg_catalog.format('GRANT %I TO postgres WITH INHERIT TRUE, SET FALSE', mig_role);
      granted_standalone := true;
    END IF;
  END IF;

  EXECUTE pg_catalog.format('GRANT USAGE ON SCHEMA public TO %I', username);
  FOREACH table_oid IN ARRAY grant_tables LOOP
    SELECT n.nspname::text, c.relname::text
    INTO table_schema, table_name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.oid = table_oid
      AND c.relkind IN ('r', 'p');
    IF NOT FOUND THEN
      CONTINUE;
    END IF;
    -- Lock the relation before re-reading its name so a concurrent RENAME cannot change it
    -- between this classification check and the GRANT below.
    EXECUTE pg_catalog.format('LOCK TABLE %I.%I IN ACCESS SHARE MODE',
      table_schema, table_name);
    SELECT n.nspname::text, c.relname::text, c.relkind::text
    INTO table_schema, table_name, table_kind
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.oid = table_oid;
    IF NOT FOUND OR table_kind NOT IN ('r', 'p') OR table_schema <> 'public' THEN
      CONTINUE;
    END IF;
    IF table_name = ANY (excluded_tables) THEN
      CONTINUE;
    END IF;
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.unnest(protected_prefixes) AS p(prefix)
      WHERE pg_catalog.starts_with(table_name, p.prefix)
    ) THEN
      RAISE EXCEPTION 'unclassified protected table in public: %', table_name;
    END IF;
    IF access_mode = 'readonly' THEN
      EXECUTE pg_catalog.format('GRANT SELECT ON TABLE %I.%I TO %I',
        table_schema, table_name, username);
    ELSE
      EXECUTE pg_catalog.format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I.%I TO %I',
        table_schema, table_name, username);
    END IF;
  END LOOP;

  IF access_mode = 'dml' THEN
    FOR rel_name IN
      SELECT c.oid::regclass
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'S'
      ORDER BY c.oid
    LOOP
      EXECUTE pg_catalog.format('GRANT USAGE, SELECT ON SEQUENCE %s TO %I', rel_name, username);
    END LOOP;
  END IF;

  IF granted_standalone THEN
    EXECUTE pg_catalog.format('REVOKE %I FROM postgres GRANTED BY postgres', mig_role);
  ELSIF granted_inherit THEN
    EXECUTE pg_catalog.format('REVOKE INHERIT OPTION FOR %I FROM postgres GRANTED BY postgres', mig_role);
  END IF;

  EXECUTE pg_catalog.format('GRANT TEMP ON DATABASE %I TO %I',
    pg_catalog.current_database(), username);
  EXECUTE pg_catalog.format('ALTER ROLE %I LOGIN', username);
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
    EXECUTE pg_catalog.format('REVOKE %I FROM kilo_lease_issuer', username);
  END IF;
  PERFORM kilo_mig_lease.end_sessions(username);
  EXECUTE pg_catalog.format('ALTER ROLE %I NOLOGIN VALID UNTIL ''-infinity''', username);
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
  granted_standalone boolean := false;
  had_self_grant boolean;
  need_inherit boolean;
  need_set boolean;
  had_migration_role boolean;
BEGIN
  IF session_user NOT IN ('kilo_lease_issuer', 'postgres') THEN
    RAISE EXCEPTION 'unauthorized caller for kilo_mig_lease.drop_lease';
  END IF;
  PERFORM kilo_mig_lease.check_username(username);
  IF pg_catalog.to_regrole(username) IS NULL THEN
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

  -- An operator login owns any temporary table or large object it created, and `DROP OWNED BY`
  -- destroys those along with every direct grant; only a migration lease reassigns its objects to
  -- the configured database owner.
  BEGIN
    PERFORM kilo_mig_lease.end_sessions(username);
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity a WHERE a.usesysid = tracked.role) THEN
      RETURN 'kept';
    END IF;
    IF tracked.target IN ('app-readonly', 'app-dml') THEN
      IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_auth_members
        WHERE roleid = tracked.role
          AND member = 'kilo_lease_issuer'::pg_catalog.regrole::pg_catalog.oid
      ) THEN
        EXECUTE pg_catalog.format('REVOKE %I FROM kilo_lease_issuer', username);
      END IF;
      IF pg_ver >= 160000 THEN
        EXECUTE pg_catalog.format('GRANT %I TO postgres WITH INHERIT TRUE, SET FALSE', username);
      ELSE
        EXECUTE pg_catalog.format('GRANT %I TO postgres', username);
      END IF;
      -- The login's ACL entries were granted by the owner role, so revoking them needs that
      -- role's privileges active. Setup may leave the membership INHERIT FALSE; inherit the
      -- owner role for this statement only. A temporary self-granted row is removed whole
      -- because creating it would otherwise leave `set_option = true` behind.
      IF pg_ver >= 160000
        AND NOT pg_catalog.pg_has_role('postgres', tracked.migration_role, 'USAGE') THEN
        SELECT EXISTS (
          SELECT 1 FROM pg_catalog.pg_auth_members
          WHERE roleid = tracked.migration_role::pg_catalog.oid
            AND member = 'postgres'::pg_catalog.regrole::pg_catalog.oid
            AND grantor = 'postgres'::pg_catalog.regrole::pg_catalog.oid
        ) INTO had_self_grant;
        IF had_self_grant THEN
          EXECUTE pg_catalog.format('GRANT %I TO postgres WITH INHERIT TRUE', tracked.migration_role::text);
          granted_inherit := true;
        ELSE
          EXECUTE pg_catalog.format('GRANT %I TO postgres WITH INHERIT TRUE, SET FALSE',
            tracked.migration_role::text);
          granted_standalone := true;
        END IF;
      END IF;
      EXECUTE pg_catalog.format('DROP OWNED BY %I', username);
      IF granted_standalone THEN
        EXECUTE pg_catalog.format('REVOKE %I FROM postgres GRANTED BY postgres',
          tracked.migration_role::text);
      ELSIF granted_inherit THEN
        EXECUTE pg_catalog.format('REVOKE INHERIT OPTION FOR %I FROM postgres GRANTED BY postgres',
          tracked.migration_role::text);
      END IF;
    ELSE
      granted_role := tracked.migration_role::text;
      SELECT EXISTS (
        SELECT 1 FROM pg_catalog.pg_auth_members
        WHERE roleid = tracked.migration_role::pg_catalog.oid
          AND member = tracked.role
      ) INTO had_migration_role;
      IF had_migration_role THEN
        EXECUTE pg_catalog.format('REVOKE %I FROM %I', granted_role, username);
      END IF;
      IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_auth_members
        WHERE roleid = tracked.role
          AND member = 'kilo_lease_issuer'::pg_catalog.regrole::pg_catalog.oid
      ) THEN
        EXECUTE pg_catalog.format('REVOKE %I FROM kilo_lease_issuer', username);
      END IF;
      IF pg_ver >= 160000 THEN
        EXECUTE pg_catalog.format('GRANT %I TO postgres WITH INHERIT TRUE, SET FALSE', username);
      ELSE
        EXECUTE pg_catalog.format('GRANT %I TO postgres', username);
      END IF;

      IF NOT had_migration_role THEN
        -- An unfinalized role never held the owner role: destroy anything it staged instead of
        -- reassigning ownership to `migration_role`.
        EXECUTE pg_catalog.format('DROP OWNED BY %I', username);
      ELSE
        IF EXISTS (
          SELECT 1
          FROM (
            SELECT c.relowner AS objowner, n.nspname AS nspname
            FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            UNION ALL
            SELECT p.proowner, n.nspname
            FROM pg_catalog.pg_proc p
            JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
            UNION ALL
            SELECT t.typowner, n.nspname
            FROM pg_catalog.pg_type t
            JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
            UNION ALL
            SELECT st.stxowner, n.nspname
            FROM pg_catalog.pg_statistic_ext st
            JOIN pg_catalog.pg_namespace n ON n.oid = st.stxnamespace
            UNION ALL
            SELECT o.oprowner, n.nspname
            FROM pg_catalog.pg_operator o
            JOIN pg_catalog.pg_namespace n ON n.oid = o.oprnamespace
            UNION ALL
            SELECT oc.opcowner, n.nspname
            FROM pg_catalog.pg_opclass oc
            JOIN pg_catalog.pg_namespace n ON n.oid = oc.opcnamespace
            UNION ALL
            SELECT opf.opfowner, n.nspname
            FROM pg_catalog.pg_opfamily opf
            JOIN pg_catalog.pg_namespace n ON n.oid = opf.opfnamespace
            UNION ALL
            SELECT cv.conowner, n.nspname
            FROM pg_catalog.pg_conversion cv
            JOIN pg_catalog.pg_namespace n ON n.oid = cv.connamespace
            UNION ALL
            SELECT co.collowner, n.nspname
            FROM pg_catalog.pg_collation co
            JOIN pg_catalog.pg_namespace n ON n.oid = co.collnamespace
            UNION ALL
            SELECT tc.cfgowner, n.nspname
            FROM pg_catalog.pg_ts_config tc
            JOIN pg_catalog.pg_namespace n ON n.oid = tc.cfgnamespace
            UNION ALL
            SELECT td.dictowner, n.nspname
            FROM pg_catalog.pg_ts_dict td
            JOIN pg_catalog.pg_namespace n ON n.oid = td.dictnamespace
          ) owned
          WHERE owned.objowner = tracked.role
            AND (pg_catalog.starts_with(owned.nspname::pg_catalog.text, 'pg_temp')
              OR pg_catalog.starts_with(owned.nspname::pg_catalog.text, 'pg_toast_temp'))
        ) THEN
          RAISE EXCEPTION 'migration lease role % owns temporary objects; refusing REASSIGN OWNED',
            username;
        END IF;

        SELECT migration_role::text INTO STRICT reassign_role
        FROM kilo_mig_lease.config WHERE id = 1;
        -- PG 16+ REASSIGN OWNED needs USAGE (inheritance) and SET on the target role. Grant only the
        -- missing options; a temporary self-granted row is removed whole because creating it would
        -- leave `set_option = true` behind after a plain option revoke.
        IF pg_ver >= 160000 THEN
          need_inherit := NOT pg_catalog.pg_has_role('postgres', reassign_role, 'USAGE');
          need_set := NOT pg_catalog.pg_has_role('postgres', reassign_role, 'SET');
          IF need_inherit OR need_set THEN
            SELECT EXISTS (
              SELECT 1 FROM pg_catalog.pg_auth_members
              WHERE roleid = reassign_role::pg_catalog.regrole::pg_catalog.oid
                AND member = 'postgres'::pg_catalog.regrole::pg_catalog.oid
                AND grantor = 'postgres'::pg_catalog.regrole::pg_catalog.oid
            ) INTO had_self_grant;
            IF had_self_grant THEN
              IF need_inherit THEN
                EXECUTE pg_catalog.format('GRANT %I TO postgres WITH INHERIT TRUE', reassign_role);
                granted_inherit := true;
              END IF;
              IF need_set THEN
                EXECUTE pg_catalog.format('GRANT %I TO postgres WITH SET TRUE', reassign_role);
                granted_set := true;
              END IF;
            ELSE
              EXECUTE pg_catalog.format('GRANT %I TO postgres WITH INHERIT %s, SET %s',
                reassign_role,
                CASE WHEN need_inherit THEN 'TRUE' ELSE 'FALSE' END,
                CASE WHEN need_set THEN 'TRUE' ELSE 'FALSE' END);
              granted_standalone := true;
            END IF;
          END IF;
        END IF;
        EXECUTE pg_catalog.format('REASSIGN OWNED BY %I TO %I', username, reassign_role);
        IF granted_standalone THEN
          EXECUTE pg_catalog.format('REVOKE %I FROM postgres GRANTED BY postgres', reassign_role);
        ELSE
          IF granted_set THEN
            EXECUTE pg_catalog.format('REVOKE SET OPTION FOR %I FROM postgres GRANTED BY postgres',
              reassign_role);
          END IF;
          IF granted_inherit THEN
            EXECUTE pg_catalog.format('REVOKE INHERIT OPTION FOR %I FROM postgres GRANTED BY postgres',
              reassign_role);
          END IF;
        END IF;

        EXECUTE pg_catalog.format('DROP OWNED BY %I', username);
      END IF;
    END IF;
    EXECUTE pg_catalog.format('DROP ROLE %I', username);
    PERFORM kilo_mig_lease.end_sessions(username);
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity a WHERE a.usesysid = tracked.role) THEN
      RAISE EXCEPTION 'lease role % still has a backend', username;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'lease role % kept without login: %', username, SQLERRM;
    RETURN 'kept';
  END;

  RETURN 'dropped';
END
$$;

REVOKE ALL ON FUNCTION kilo_mig_lease.check_username(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION kilo_mig_lease.end_sessions(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION kilo_mig_lease.provision_lease_role(text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION kilo_mig_lease.finalize_lease_role(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION kilo_mig_lease.create_lease(text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION kilo_mig_lease.create_operator_lease(text, text, timestamptz, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION kilo_mig_lease.block_lease(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION kilo_mig_lease.drop_lease(text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION kilo_mig_lease.provision_lease_role(text, text, timestamptz) TO kilo_lease_issuer;
GRANT EXECUTE ON FUNCTION kilo_mig_lease.finalize_lease_role(text) TO kilo_lease_issuer;
GRANT EXECUTE ON FUNCTION kilo_mig_lease.create_lease(text, text, timestamptz) TO kilo_lease_issuer;
GRANT EXECUTE ON FUNCTION kilo_mig_lease.create_operator_lease(text, text, timestamptz, text, integer) TO kilo_lease_issuer;
GRANT EXECUTE ON FUNCTION kilo_mig_lease.block_lease(text) TO kilo_lease_issuer;
GRANT EXECUTE ON FUNCTION kilo_mig_lease.drop_lease(text) TO kilo_lease_issuer;

COMMIT;

-- All logging overrides were SET LOCAL, so COMMIT has already restored the session defaults.

SELECT rolname, rolinherit, rolcreaterole, rolcanlogin, rolconnlimit
FROM pg_catalog.pg_roles
WHERE rolname IN (
  'kilo_lease_issuer',
  (SELECT migration_role::text FROM kilo_mig_lease.config WHERE id = 1)
)
ORDER BY rolname;
