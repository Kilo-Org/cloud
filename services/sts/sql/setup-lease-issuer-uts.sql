-- Idempotent, PostgreSQL 15 and 17 safe setup for the STS DB migration lease issuer on the UTS
-- identity-store database (`target: uts`, Supabase PostgreSQL 17).
--
-- Prerequisites: `0000_roles.sql` has already created `uts_owner`, and `uts_migrations.applied`
-- exists (or is created here if running against a fresh test database).
--
-- Run as `postgres` against the primary UTS database using PG* environment variables and a 0600
-- PGPASSFILE (never pass passwords on command-line argv):
--
--   PGHOST=db.ngggrkxdmuyzmfcuopql.supabase.co PGPORT=5432 PGDATABASE=postgres \
--   PGUSER=postgres \
--   PGSSLMODE=verify-full PGSSLROOTCERT=services/uts/scripts/ca-bundle.pem \
--   PGPASSFILE="$pgpass" KILO_LEASE_ISSUER_PASSWORD="<43+ char random secret>" \
--     psql -X -v ON_ERROR_STOP=1 -f services/sts/sql/setup-lease-issuer-uts.sql
-- Re-running rotates `kilo_lease_issuer`'s password and refreshes all `kilo_mig_lease` helpers.
-- When upgrading from the invoker-rights issuer, pause new UTS migration leases and let
-- STS drop the outstanding leases first. PostgreSQL 17 gives the creator ADMIN on those
-- roles, so the new postgres-owned helpers cannot administer roles the old issuer created.
-- Inspect the cluster's role grants separately for roles that STS did not track.
-- Never run with `psql -a` or `-e` (which echo statements).

\set ON_ERROR_STOP 1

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
-- transaction-local table, then handed to the role-creation DO as a column value. Statement,
-- duration, sample and audit logging therefore cannot capture it. Before it is read, every
-- logging path that could still record a statement is disabled when it is unsafe and then
-- verified, failing closed: an unsafe setting this session cannot change (including for lack
-- of privilege) aborts setup before the password is read. Run only through `psql -X -f`; the
-- Supabase SQL editor cannot carry these transaction-local protections between sessions.
BEGIN;

-- Pin name resolution to the system catalog: this script runs as `postgres` on a database
-- whose schemas migration leases can write, so no call may resolve through them. App
-- objects are named with an explicit schema; temp tables resolve through `pg_temp`.
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Disable logging only when unsafe, so a non-superuser `postgres` (CI, managed platforms)
-- still works when the server already logs nothing.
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

-- The password stays only in the transaction-local temp table: no GUC and no parameterized
-- query carries it, so plan/explain logging cannot substitute it as a bound constant.

-- 1. Validate caller, owner delegation, and password strength.
DO $$
DECLARE
  pw text;
  pg_ver int := pg_catalog.current_setting('server_version_num')::int;
  admin record;
BEGIN
  IF session_user <> 'postgres' OR current_user <> 'postgres' THEN
    RAISE EXCEPTION 'setup-lease-issuer-uts.sql must be run as postgres, not %', session_user;
  END IF;
  IF pg_catalog.to_regrole('uts_owner') IS NULL THEN
    RAISE EXCEPTION 'uts_owner role does not exist; apply services/uts/migrations/0000_roles.sql first';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname = 'uts_owner'
      AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolreplication OR rolcreaterole OR rolcreatedb)
  ) THEN
    RAISE EXCEPTION 'uts_owner must be NOLOGIN, NOSUPERUSER, NOBYPASSRLS, NOREPLICATION, NOCREATEROLE, NOCREATEDB';
  END IF;
  SELECT rolsuper, rolcreaterole INTO STRICT admin
  FROM pg_catalog.pg_roles WHERE rolname = current_user;
  IF NOT (admin.rolsuper OR admin.rolcreaterole) THEN
    RAISE EXCEPTION 'postgres must have CREATEROLE to own the UTS lease helpers';
  END IF;
  IF pg_ver >= 160000 THEN
    IF NOT admin.rolsuper AND (
        NOT pg_catalog.pg_has_role('postgres', 'uts_owner', 'SET') OR NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_auth_members
          WHERE roleid = 'uts_owner'::regrole AND member = 'postgres'::regrole AND admin_option
        )
      ) THEN
      RAISE EXCEPTION 'postgres must hold SET and ADMIN on uts_owner';
    END IF;
  ELSIF NOT pg_catalog.pg_has_role('postgres', 'uts_owner', 'USAGE') THEN
    RAISE EXCEPTION 'on PostgreSQL 15, postgres must hold USAGE on uts_owner for REASSIGN OWNED';
  END IF;
  SELECT password INTO STRICT pw FROM kilo_mig_lease_secret;
  IF pw !~ '^[A-Za-z0-9._~+/=-]{32,}$' THEN
    RAISE EXCEPTION 'KILO_LEASE_ISSUER_PASSWORD must be 32+ characters from [A-Za-z0-9._~+/=-]';
  END IF;
END
$$;

-- Ensure the UTS migration ledger schema and table exist (owned by `postgres`) so leased logins
-- never need database-wide CREATE privileges to record applied migrations after `RESET ROLE`.
CREATE SCHEMA IF NOT EXISTS uts_migrations;
CREATE TABLE IF NOT EXISTS uts_migrations.applied (
  name text PRIMARY KEY,
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);

-- 2. Create or update the unprivileged issuer login. Only the definer helpers manage roles.
DO $$
DECLARE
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

  IF pg_catalog.pg_has_role('kilo_lease_issuer', 'uts_owner', 'MEMBER') THEN
    REVOKE uts_owner FROM kilo_lease_issuer CASCADE;
    IF pg_catalog.pg_has_role('kilo_lease_issuer', 'uts_owner', 'MEMBER') THEN
      RAISE EXCEPTION 'kilo_lease_issuer still has membership in uts_owner';
    END IF;
  END IF;
  IF pg_catalog.has_database_privilege('kilo_lease_issuer', pg_catalog.current_database(), 'TEMP')
  THEN
    RAISE EXCEPTION 'kilo_lease_issuer must not hold TEMP on the UTS database';
  END IF;
  IF pg_catalog.current_setting('max_prepared_transactions')::int <> 0 THEN
    RAISE EXCEPTION 'max_prepared_transactions must be 0 so revocation cannot be bypassed by prepared transactions';
  END IF;
  IF pg_catalog.has_database_privilege('public', pg_catalog.current_database(), 'CREATE') THEN
    RAISE EXCEPTION 'PUBLIC holds CREATE on UTS database %', pg_catalog.current_database();
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_default_acl d
    CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) acl
    WHERE acl.grantee = 0
  ) THEN
    RAISE EXCEPTION 'PUBLIC appears in pg_default_acl on UTS database';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_namespace n
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      coalesce(n.nspacl, pg_catalog.acldefault('n', n.nspowner))
    ) acl
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg_toast%'
      AND n.nspname NOT LIKE 'pg_temp%'
      AND acl.grantee = 0
      AND NOT (n.nspname IN ('public', 'pgsodium') AND acl.privilege_type = 'USAGE')
  ) THEN
    RAISE EXCEPTION 'PUBLIC holds unexpected schema privilege on UTS database';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))
    ) acl
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg_toast%'
      AND n.nspname NOT LIKE 'pg_temp%'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND acl.grantee = 0
  ) THEN
    RAISE EXCEPTION 'PUBLIC holds relation privilege on UTS database';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) acl
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND acl.grantee = 0
  ) THEN
    RAISE EXCEPTION 'PUBLIC holds column privilege on UTS database';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) acl
    WHERE n.nspname = 'public'
      AND c.relkind = 'S'
      AND acl.grantee = 0
      AND acl.privilege_type IN ('USAGE', 'SELECT', 'UPDATE')
  ) THEN
    RAISE EXCEPTION 'PUBLIC holds sequence privilege on UTS database';
  END IF;
  IF EXISTS (
    SELECT 1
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
      AND NOT (
        n.nspname = 'pgsodium'
        AND p.oid::regprocedure::text IN (
          'pgsodium.get_key_by_id(uuid)',
          'pgsodium.get_key_by_name(text)',
          'pgsodium.get_named_keys(text)'
        )
      )
  ) THEN
    RAISE EXCEPTION 'PUBLIC can execute SECURITY DEFINER function on UTS database';
  END IF;
END
$$;
-- Keep issuer statements out of server logs when permitted.
DO $$
BEGIN
  ALTER ROLE kilo_lease_issuer SET log_statement = 'none';
  ALTER ROLE kilo_lease_issuer SET log_min_duration_statement = -1;
  ALTER ROLE kilo_lease_issuer SET log_min_error_statement = 'panic';
  IF pg_catalog.current_setting('pgaudit.log', true) IS NOT NULL THEN
    ALTER ROLE kilo_lease_issuer SET pgaudit.log = 'none';
  END IF;
  IF pg_catalog.current_setting('auto_explain.log_min_duration', true) IS NOT NULL THEN
    ALTER ROLE kilo_lease_issuer SET auto_explain.log_min_duration = -1;
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  NULL;
END
$$;

-- 3. Schema, config, tracked lease table, and helpers owned by `postgres`.
CREATE SCHEMA IF NOT EXISTS kilo_mig_lease AUTHORIZATION postgres;
REVOKE ALL ON SCHEMA kilo_mig_lease FROM PUBLIC;

CREATE TABLE IF NOT EXISTS kilo_mig_lease.config (
  id integer PRIMARY KEY CHECK (id = 1),
  target text NOT NULL CHECK (target IN ('app', 'uts')),
  migration_role regrole NOT NULL
);

INSERT INTO kilo_mig_lease.config (id, target, migration_role)
VALUES (1, 'uts', 'uts_owner'::regrole)
ON CONFLICT (id) DO UPDATE SET target = EXCLUDED.target, migration_role = EXCLUDED.migration_role;

CREATE TABLE IF NOT EXISTS kilo_mig_lease.lease_role (
  role oid PRIMARY KEY,
  target text NOT NULL,
  migration_role regrole NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF pg_catalog.to_regprocedure('kilo_mig_lease.track_and_grant_uts_ledger(text)') IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM kilo_mig_lease.lease_role l
      JOIN pg_catalog.pg_roles r ON r.oid = l.role
      WHERE l.target = 'uts'
    ) THEN
    RAISE EXCEPTION 'pause issuance and drop outstanding UTS migration leases before upgrading';
  END IF;
END
$$;

DROP FUNCTION IF EXISTS kilo_mig_lease.track_and_grant_uts_ledger(text);
DROP FUNCTION IF EXISTS kilo_mig_lease.cleanup_owned(text);

CREATE OR REPLACE FUNCTION kilo_mig_lease.check_username(username text) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF session_user NOT IN ('kilo_lease_issuer', 'postgres') THEN
    RAISE EXCEPTION 'unauthorized caller for UTS migration lease helpers';
  END IF;
  IF username IS NULL OR username !~ '^kilo_mig_[0-9]{1,20}_[a-z0-9]{12}$' THEN
    RAISE EXCEPTION 'invalid migration lease username: %', coalesce(username, '<null>');
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION kilo_mig_lease.end_sessions(username text) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  ended int := 0;
  pid int;
BEGIN
  PERFORM kilo_mig_lease.check_username(username);
  PERFORM pg_catalog.pg_stat_clear_snapshot();
  FOR pid IN
    SELECT a.pid
    FROM kilo_mig_lease.lease_role l
    LEFT JOIN pg_catalog.pg_roles r ON r.oid = l.role
    JOIN pg_catalog.pg_stat_activity a ON a.usesysid = l.role
    WHERE l.target = 'uts'
      AND (r.oid IS NULL OR (NOT r.rolsuper
        AND (r.rolname = username OR NOT r.rolcanlogin OR r.rolvaliduntil < pg_catalog.now())))
      AND a.pid <> pg_catalog.pg_backend_pid()
  LOOP
    IF pg_catalog.pg_terminate_backend(pid, 5000) THEN
      ended := ended + 1;
    END IF;
  END LOOP;
  PERFORM pg_catalog.pg_stat_clear_snapshot();
  DELETE FROM kilo_mig_lease.lease_role l
  WHERE l.target = 'uts'
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.oid = l.role)
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity a WHERE a.usesysid = l.role);
  RETURN ended;
END
$$;

-- UTS migrations explicitly SET LOCAL ROLE uts_owner, so setup needs no invoker phase.
-- The new login, SET-only owner grant and direct ledger access commit with its tracked OID.
-- Migrations that create roles still require the break-glass operator.
CREATE OR REPLACE FUNCTION kilo_mig_lease.create_lease(
  username text,
  password_verifier text,
  valid_until timestamptz
) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  pg_ver int := pg_catalog.current_setting('server_version_num')::int;
  lease_oid oid;
  state text;
BEGIN
  PERFORM kilo_mig_lease.check_username(username);
  IF password_verifier IS NULL
    OR password_verifier !~ '^SCRAM-SHA-256\$[0-9]+:[A-Za-z0-9+/]+=*\$[A-Za-z0-9+/]+=*:[A-Za-z0-9+/]+=*$' THEN
    RAISE EXCEPTION 'create_lease requires a SCRAM-SHA-256 password verifier';
  END IF;
  IF valid_until IS NULL OR valid_until <= pg_catalog.now()
    OR valid_until > pg_catalog.now() + interval '35 minutes' THEN
    RAISE EXCEPTION 'valid_until is outside allowed migration lease bounds';
  END IF;

  BEGIN
    EXECUTE pg_catalog.format(
      'CREATE ROLE %I LOGIN NOINHERIT NOCREATEDB NOCREATEROLE CONNECTION LIMIT 2 PASSWORD %L VALID UNTIL %L',
      username, password_verifier, valid_until
    );
  EXCEPTION
    WHEN query_canceled THEN
      RAISE EXCEPTION 'UTS migration lease role % creation was canceled', username
        USING ERRCODE = '57014';
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
      RAISE EXCEPTION 'UTS migration lease role % could not be created', username
        USING ERRCODE = state;
  END;

  IF pg_ver >= 160000 THEN
    EXECUTE pg_catalog.format('GRANT uts_owner TO %I WITH SET TRUE, INHERIT FALSE', username);
  ELSE
    EXECUTE pg_catalog.format('GRANT uts_owner TO %I', username);
  END IF;

  SELECT oid INTO STRICT lease_oid FROM pg_catalog.pg_roles WHERE rolname = username;
  INSERT INTO kilo_mig_lease.lease_role (role, target, migration_role)
  VALUES (lease_oid, 'uts', 'uts_owner'::regrole);

  -- The UTS migrator resets to the lease login before recording an applied migration.
  EXECUTE pg_catalog.format('GRANT USAGE ON SCHEMA uts_migrations TO %I', username);
  EXECUTE pg_catalog.format(
    'GRANT SELECT, INSERT ON TABLE uts_migrations.applied TO %I', username
  );
END
$$;

CREATE OR REPLACE FUNCTION kilo_mig_lease.block_lease(username text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  can_login boolean;
BEGIN
  PERFORM kilo_mig_lease.check_username(username);
  SELECT r.rolcanlogin INTO can_login
  FROM kilo_mig_lease.lease_role l
  JOIN pg_catalog.pg_roles r ON r.oid = l.role
  WHERE l.target = 'uts' AND r.rolname = username AND NOT r.rolsuper;
  IF NOT FOUND AND pg_catalog.to_regrole(username) IS NOT NULL THEN
    RAISE EXCEPTION 'role % is not a tracked UTS migration lease', username;
  END IF;
  PERFORM kilo_mig_lease.end_sessions(username);
  IF can_login THEN
    EXECUTE pg_catalog.format('ALTER ROLE %I NOLOGIN VALID UNTIL %L', username, '-infinity');
  END IF;
  PERFORM kilo_mig_lease.end_sessions(username);
END
$$;

CREATE OR REPLACE FUNCTION kilo_mig_lease.drop_lease(username text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  pg_ver int := pg_catalog.current_setting('server_version_num')::int;
  can_login boolean;
  lease_oid oid;
  had_self_grant boolean;
BEGIN
  PERFORM kilo_mig_lease.check_username(username);
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = username) THEN
    PERFORM kilo_mig_lease.end_sessions(username);
    RETURN 'gone';
  END IF;
  SELECT r.rolcanlogin, l.role INTO can_login, lease_oid
  FROM kilo_mig_lease.lease_role l
  JOIN pg_catalog.pg_roles r ON r.oid = l.role
  WHERE l.target = 'uts' AND r.rolname = username AND NOT r.rolsuper;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'role % is not a tracked UTS migration lease', username;
  END IF;
  IF can_login THEN
    RAISE EXCEPTION 'lease role % still has LOGIN: commit block_lease first', username;
  END IF;
  -- Defense-in-depth for the UTS `REASSIGN OWNED`: reject roles owning temporary schemas or
  -- objects before transferring ownership to `uts_owner`.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_namespace n
    WHERE n.nspowner = lease_oid
      AND (n.nspname LIKE 'pg_temp%' OR n.nspname LIKE 'pg_toast_temp%')
  ) OR EXISTS (
    SELECT 1
    FROM pg_catalog.pg_shdepend sd
    JOIN pg_catalog.pg_depend d
      ON d.classid = sd.classid
     AND d.objid = sd.objid
     AND d.objsubid = sd.objsubid
     AND d.refclassid = 'pg_catalog.pg_namespace'::regclass
    JOIN pg_catalog.pg_namespace n ON n.oid = d.refobjid
    WHERE sd.refclassid = 'pg_catalog.pg_authid'::regclass
      AND sd.refobjid = lease_oid
      AND sd.deptype = 'o'
      AND (n.nspname LIKE 'pg_temp%' OR n.nspname LIKE 'pg_toast_temp%')
  ) THEN
    RAISE EXCEPTION 'lease role % owns temporary objects and cannot be dropped', username;
  END IF;
  BEGIN
    PERFORM kilo_mig_lease.end_sessions(username);
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity a WHERE a.usesysid = lease_oid) THEN
      RETURN 'kept';
    END IF;
    EXECUTE pg_catalog.format('REVOKE uts_owner FROM %I', username);
    IF pg_ver >= 160000 THEN
      EXECUTE pg_catalog.format('GRANT %I TO postgres WITH INHERIT TRUE, SET FALSE', username);
    ELSE
      EXECUTE pg_catalog.format('GRANT %I TO postgres', username);
    END IF;
    -- Older PostgreSQL 17 minor versions also require USAGE on the REASSIGN OWNED
    -- destination. Preserve the bootstrap's SET-only grant once cleanup is complete.
    IF pg_ver >= 160000 AND NOT pg_catalog.pg_has_role('postgres', 'uts_owner', 'USAGE') THEN
      SELECT EXISTS (
        SELECT 1 FROM pg_catalog.pg_auth_members
        WHERE roleid = 'uts_owner'::regrole AND member = 'postgres'::regrole
          AND grantor = 'postgres'::regrole
      ) INTO had_self_grant;
      IF had_self_grant THEN
        GRANT uts_owner TO postgres WITH INHERIT TRUE;
      ELSE
        GRANT uts_owner TO postgres WITH INHERIT TRUE, SET FALSE;
      END IF;
    END IF;
    EXECUTE pg_catalog.format('REASSIGN OWNED BY %I TO uts_owner', username);
    IF had_self_grant THEN
      REVOKE INHERIT OPTION FOR uts_owner FROM postgres GRANTED BY postgres;
    ELSIF had_self_grant = false THEN
      REVOKE uts_owner FROM postgres GRANTED BY postgres;
    END IF;
    EXECUTE pg_catalog.format('DROP OWNED BY %I', username);
    EXECUTE pg_catalog.format('DROP ROLE %I', username);
    PERFORM kilo_mig_lease.end_sessions(username);
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity a WHERE a.usesysid = lease_oid) THEN
      RAISE EXCEPTION 'UTS migration lease role % still has a backend', username;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'UTS migration lease role % kept without login: %', username, SQLERRM;
    RETURN 'kept';
  END;
  RETURN 'dropped';
END
$$;

REVOKE ALL ON ALL TABLES IN SCHEMA kilo_mig_lease FROM PUBLIC;
REVOKE ALL ON ALL ROUTINES IN SCHEMA kilo_mig_lease FROM PUBLIC, kilo_lease_issuer;
GRANT USAGE ON SCHEMA kilo_mig_lease TO kilo_lease_issuer;
GRANT SELECT ON TABLE kilo_mig_lease.config TO kilo_lease_issuer;
GRANT EXECUTE ON FUNCTION
  kilo_mig_lease.create_lease(text, text, timestamptz),
  kilo_mig_lease.block_lease(text),
  kilo_mig_lease.drop_lease(text)
TO kilo_lease_issuer;

COMMIT;

SELECT rolname, rolinherit, rolcreaterole, rolcanlogin, rolconnlimit
FROM pg_catalog.pg_roles
WHERE rolname IN ('kilo_lease_issuer', 'uts_owner')
ORDER BY rolname;
