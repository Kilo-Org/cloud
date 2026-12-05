-- Idempotent, PostgreSQL 15 and 17 safe setup for the STS DB migration lease issuer on the UTS
-- identity-store database (`target: uts`, Supabase PostgreSQL 17).
--
-- Prerequisites: `0000_roles.sql` has already created `uts_owner`, and `uts_migrations.applied`
-- exists (or is created here if running against a fresh test database).
--
-- Run as `postgres` against the primary UTS database using PG* environment variables and a 0600
-- PGPASSFILE (never pass passwords on command-line argv):
--
--   PGHOST=aws-0-eu-central-1.pooler.supabase.com PGPORT=5432 PGDATABASE=postgres \
--   PGUSER=postgres.ngggrkxdmuyzmfcuopql \
--   PGSSLMODE=verify-full PGSSLROOTCERT=services/uts/scripts/ca-bundle.pem \
--   PGPASSFILE="$pgpass" KILO_LEASE_ISSUER_PASSWORD="<43+ char random secret>" \
--     psql -v ON_ERROR_STOP=1 -f services/sts/sql/setup-lease-issuer-uts.sql
-- Re-running rotates `kilo_lease_issuer`'s password and refreshes all `kilo_mig_lease` helpers.
-- Never run with `psql -a` or `-e` (which echo statements).

\set ON_ERROR_STOP 1

\if :{?issuer_password}
\else
  \getenv issuer_password KILO_LEASE_ISSUER_PASSWORD
\endif

\if :{?issuer_password}
\else
  \echo 'Set KILO_LEASE_ISSUER_PASSWORD in the environment (or -v issuer_password=...)'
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

SELECT FROM pg_catalog.set_config('kilo_mig_lease.issuer_password', :'issuer_password', true);

-- 1. Validate caller, prerequisite `uts_owner`, and password strength.
DO $$
DECLARE
  pw text := pg_catalog.current_setting('kilo_mig_lease.issuer_password');
BEGIN
  IF session_user <> 'postgres' OR current_user <> 'postgres' THEN
    RAISE EXCEPTION 'setup-lease-issuer-uts.sql must be run as postgres, not %', session_user;
  END IF;
  IF to_regrole('uts_owner') IS NULL THEN
    RAISE EXCEPTION 'uts_owner role does not exist; apply services/uts/migrations/0000_roles.sql first';
  END IF;
  IF length(pw) < 32 THEN
    RAISE EXCEPTION 'KILO_LEASE_ISSUER_PASSWORD must be at least 32 characters';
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

-- 2. Create or update the dedicated non-superuser `kilo_lease_issuer` login.
DO $$
DECLARE
  pw text := pg_catalog.current_setting('kilo_mig_lease.issuer_password');
  pg_ver int := pg_catalog.current_setting('server_version_num')::int;
BEGIN
  IF to_regrole('kilo_lease_issuer') IS NULL THEN
    EXECUTE format(
      'CREATE ROLE kilo_lease_issuer LOGIN NOINHERIT NOCREATEDB CREATEROLE CONNECTION LIMIT 6 PASSWORD %L',
      pw
    );
  ELSE
    EXECUTE format(
      'ALTER ROLE kilo_lease_issuer LOGIN NOINHERIT NOCREATEDB CREATEROLE CONNECTION LIMIT 6 PASSWORD %L',
      pw
    );
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname = 'kilo_lease_issuer' AND (rolsuper OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'kilo_lease_issuer has unexpected superuser/replication/bypassrls attribute';
  END IF;
  PERFORM pg_catalog.set_config('kilo_mig_lease.issuer_password', '', true);

  -- Grant ADMIN on `uts_owner` without INHERIT or SET (PG 16+) so the issuer can delegate
  -- `uts_owner` to ephemeral migration logins without holding `uts_owner` privileges itself.
  IF pg_ver >= 160000 THEN
    GRANT uts_owner TO kilo_lease_issuer WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
  ELSE
    GRANT uts_owner TO kilo_lease_issuer WITH ADMIN OPTION;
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
CREATE SCHEMA IF NOT EXISTS kilo_mig_lease;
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

CREATE OR REPLACE FUNCTION kilo_mig_lease.check_username(username text) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF session_user <> 'kilo_lease_issuer' THEN
    RAISE EXCEPTION 'kilo_mig_lease helpers serve kilo_lease_issuer only, not %', session_user;
  END IF;
  IF username IS NULL OR username !~ '^kilo_mig_[0-9]{1,20}_[a-z0-9]{12}$' THEN
    RAISE EXCEPTION 'invalid migration lease username: %', coalesce(username, '<null>');
  END IF;
END
$$;

-- Tracks the newly created role and grants it direct `uts_migrations.applied` ledger access
-- (required because `services/uts/scripts/migrator.ts` runs `RESET ROLE` before inserting into
-- `uts_migrations.applied` while the ephemeral login is `NOINHERIT`).
CREATE OR REPLACE FUNCTION kilo_mig_lease.track_and_grant_uts_ledger(username text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  lease_oid oid;
BEGIN
  PERFORM kilo_mig_lease.check_username(username);
  SELECT r.oid INTO lease_oid
  FROM pg_catalog.pg_roles r
  JOIN pg_catalog.pg_auth_members m
    ON m.member = r.oid AND m.roleid = 'uts_owner'::regrole AND NOT m.admin_option
  WHERE r.rolname = username
    AND NOT r.rolsuper
    AND NOT r.rolcreaterole
    AND NOT r.rolcreatedb
    AND NOT r.rolinherit
    AND r.rolconnlimit = 2;
  IF lease_oid IS NULL THEN
    RAISE EXCEPTION 'lease role % does not satisfy UTS migration lease invariants', username;
  END IF;

  INSERT INTO kilo_mig_lease.lease_role (role, target, migration_role)
  VALUES (lease_oid, 'uts', 'uts_owner'::regrole)
  ON CONFLICT (role) DO UPDATE
    SET target = EXCLUDED.target, migration_role = EXCLUDED.migration_role;

  EXECUTE format('GRANT USAGE ON SCHEMA uts_migrations TO %I', username);
  EXECUTE format('GRANT SELECT, INSERT ON TABLE uts_migrations.applied TO %I', username);
END
$$;

CREATE OR REPLACE FUNCTION kilo_mig_lease.end_sessions(username text) RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT pg_catalog.pg_stat_clear_snapshot();
  WITH checked AS (
    SELECT kilo_mig_lease.check_username(username)
  ),
  leases AS (
    SELECT l.role
    FROM kilo_mig_lease.lease_role l
    CROSS JOIN checked
    LEFT JOIN pg_catalog.pg_roles r ON r.oid = l.role
    WHERE r.oid IS NULL
      OR (NOT r.rolsuper
        AND (r.rolname = username OR NOT r.rolcanlogin OR r.rolvaliduntil < pg_catalog.now()))
  ),
  targets AS MATERIALIZED (
    SELECT a.pid
    FROM pg_catalog.pg_stat_activity a
    WHERE a.pid <> pg_catalog.pg_backend_pid()
      AND a.usesysid IN (SELECT role FROM leases)
  ),
  forgotten AS (
    DELETE FROM kilo_mig_lease.lease_role l
    WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.oid = l.role)
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity a WHERE a.usesysid = l.role)
  )
  SELECT (count(*) FILTER (WHERE pg_catalog.pg_terminate_backend(pid)))::integer FROM targets
$$;

CREATE OR REPLACE FUNCTION kilo_mig_lease.cleanup_owned(username text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  tracked record;
  pg_ver int := pg_catalog.current_setting('server_version_num')::int;
  granted_inherit boolean := false;
BEGIN
  PERFORM kilo_mig_lease.check_username(username);
  SELECT l.role, l.migration_role, r.rolcanlogin, r.rolsuper
  INTO tracked
  FROM kilo_mig_lease.lease_role l
  JOIN pg_catalog.pg_roles r ON r.oid = l.role
  WHERE r.rolname = username;
  IF tracked IS NULL THEN
    RAISE EXCEPTION 'role % is not a tracked migration lease', username;
  END IF;
  IF tracked.rolsuper OR tracked.rolcanlogin THEN
    RAISE EXCEPTION 'role % must be non-superuser and NOLOGIN before cleanup', username;
  END IF;
  -- On PG 16.0-16.15 and 17.0-17.11, non-superuser REASSIGN OWNED requires USAGE (INHERIT TRUE)
  -- on the destination role. `0000_roles.sql` grants `uts_owner TO postgres WITH INHERIT FALSE`,
  -- so grant INHERIT temporarily inside this transaction and revoke it immediately after.
  IF pg_ver >= 160000 AND NOT pg_catalog.pg_has_role('postgres', tracked.migration_role, 'USAGE') THEN
    EXECUTE format('GRANT %I TO postgres WITH INHERIT TRUE', tracked.migration_role::text);
    granted_inherit := true;
  END IF;
  EXECUTE format('REASSIGN OWNED BY %I TO %I', username, tracked.migration_role::text);
  IF granted_inherit THEN
    EXECUTE format('REVOKE INHERIT OPTION FOR %I FROM postgres', tracked.migration_role::text);
  END IF;
  EXECUTE format('DROP OWNED BY %I', username);
END
$$;

-- Invoker-rights creation helper: runs as `kilo_lease_issuer`, creates a NOINHERIT NOCREATEROLE
-- ephemeral login with `uts_owner WITH SET TRUE, INHERIT FALSE`, plus direct UTS ledger grants.
-- Note: ephemeral logins are intentionally `NOCREATEROLE` so a CI run cannot mint a persistent
-- backdoor role; rare role-creating migrations (such as 0032_web_account_mirror.sql) run via the
-- break-glass operator launcher as `postgres`.
CREATE OR REPLACE FUNCTION kilo_mig_lease.create_lease(
  username text,
  password_verifier text,
  valid_until timestamptz
) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  pg_ver int := pg_catalog.current_setting('server_version_num')::int;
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
    EXECUTE format(
      'CREATE ROLE %I LOGIN NOINHERIT NOCREATEDB NOCREATEROLE CONNECTION LIMIT 2 PASSWORD %L VALID UNTIL %L',
      username, password_verifier, valid_until
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'UTS migration lease role % could not be created: %', username, SQLERRM
      USING ERRCODE = SQLSTATE;
  END;

  IF pg_ver >= 160000 THEN
    EXECUTE format('GRANT uts_owner TO %I WITH SET TRUE, INHERIT FALSE', username);
  ELSE
    EXECUTE format('GRANT uts_owner TO %I', username);
  END IF;

  PERFORM kilo_mig_lease.track_and_grant_uts_ledger(username);
END
$$;

CREATE OR REPLACE FUNCTION kilo_mig_lease.block_lease(username text) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM kilo_mig_lease.check_username(username);
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = username AND rolcanlogin) THEN
    EXECUTE format('ALTER ROLE %I NOLOGIN VALID UNTIL %L', username, '-infinity');
  END IF;
  PERFORM kilo_mig_lease.end_sessions(username);
END
$$;

CREATE OR REPLACE FUNCTION kilo_mig_lease.drop_lease(username text) RETURNS text
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  pg_ver int := pg_catalog.current_setting('server_version_num')::int;
BEGIN
  PERFORM kilo_mig_lease.check_username(username);
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = username) THEN
    PERFORM kilo_mig_lease.end_sessions(username);
    RETURN 'gone';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = username AND rolcanlogin) THEN
    RAISE EXCEPTION 'lease role % still has LOGIN: commit block_lease first', username;
  END IF;
  PERFORM kilo_mig_lease.end_sessions(username);
  BEGIN
    EXECUTE format('REVOKE uts_owner FROM %I', username);
    IF pg_ver >= 160000 THEN
      EXECUTE format('GRANT %I TO postgres WITH INHERIT TRUE, SET FALSE', username);
    ELSE
      EXECUTE format('GRANT %I TO postgres', username);
    END IF;
    PERFORM kilo_mig_lease.cleanup_owned(username);
    PERFORM kilo_mig_lease.end_sessions(username);
    EXECUTE format('DROP ROLE %I', username);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'UTS migration lease role % kept without login: %', username, SQLERRM;
    RETURN 'kept';
  END;
  PERFORM kilo_mig_lease.end_sessions(username);
  RETURN 'dropped';
END
$$;

REVOKE ALL ON ALL TABLES IN SCHEMA kilo_mig_lease FROM PUBLIC;
REVOKE ALL ON ALL ROUTINES IN SCHEMA kilo_mig_lease FROM PUBLIC;
GRANT USAGE ON SCHEMA kilo_mig_lease TO kilo_lease_issuer;
GRANT SELECT ON TABLE kilo_mig_lease.config TO kilo_lease_issuer;
GRANT EXECUTE ON FUNCTION
  kilo_mig_lease.check_username(text),
  kilo_mig_lease.track_and_grant_uts_ledger(text),
  kilo_mig_lease.end_sessions(text),
  kilo_mig_lease.cleanup_owned(text),
  kilo_mig_lease.create_lease(text, text, timestamptz),
  kilo_mig_lease.block_lease(text),
  kilo_mig_lease.drop_lease(text)
TO kilo_lease_issuer;

COMMIT;

SELECT rolname, rolinherit, rolcreaterole, rolcanlogin, rolconnlimit
FROM pg_catalog.pg_roles
WHERE rolname IN ('kilo_lease_issuer', 'uts_owner')
ORDER BY rolname;
