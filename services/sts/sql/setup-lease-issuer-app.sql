-- Idempotent, PostgreSQL 15 and 17 safe setup for the STS DB migration lease issuer on the main
-- application database (`target: app`).
--
-- Run as `postgres` against the primary database using PG* environment variables and a 0600
-- PGPASSFILE (never pass passwords on command-line argv):
--
--   PGHOST=<host> PGPORT=5432 PGDATABASE=postgres PGUSER=postgres \
--   PGSSLMODE=verify-full PGSSLROOTCERT=services/uts/scripts/ca-bundle.pem \
--   PGPASSFILE="$pgpass" KILO_LEASE_ISSUER_PASSWORD="<43+ char random secret>" \
--     psql -v ON_ERROR_STOP=1 -f services/sts/sql/setup-lease-issuer-app.sql
--
-- This script creates `kilo_app_migrator` (the NOLOGIN owner role for app migrations, safe on both
-- PG 15 and PG 17 without delegating `postgres`'s CREATEROLE rights), transfers `drizzle` schema
-- ownership to it, and creates/rotates `kilo_lease_issuer` and the `kilo_mig_lease` helpers.
-- To transfer existing `public` and Drizzle-managed app schemas/objects owned by `postgres` to
-- `kilo_app_migrator` safely without holding multi-table locks, run
-- `services/sts/sql/transfer-app-public-owner.sql` afterward.
--
-- Re-running rotates `kilo_lease_issuer`'s password and refreshes all `kilo_mig_lease` helpers.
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

-- 1. Validate caller and password strength.
DO $$
DECLARE
  pw text := pg_catalog.current_setting('kilo_mig_lease.issuer_password');
BEGIN
  IF session_user <> 'postgres' OR current_user <> 'postgres' THEN
    RAISE EXCEPTION 'setup-lease-issuer-app.sql must be run as postgres, not %', session_user;
  END IF;
  IF length(pw) < 32 THEN
    RAISE EXCEPTION 'KILO_LEASE_ISSUER_PASSWORD must be at least 32 characters';
  END IF;
END
$$;

-- 2. Ensure `kilo_app_migrator` exists and owns `drizzle` (PG 15 and PG 17 safe).
DO $$
DECLARE
  pg_ver int := pg_catalog.current_setting('server_version_num')::int;
  obj record;
BEGIN
  IF to_regrole('kilo_app_migrator') IS NULL THEN
    CREATE ROLE kilo_app_migrator NOLOGIN NOCREATEDB NOCREATEROLE;
  ELSE
    ALTER ROLE kilo_app_migrator NOLOGIN NOCREATEDB NOCREATEROLE;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname = 'kilo_app_migrator'
      AND (rolsuper OR rolreplication OR rolbypassrls OR rolcanlogin OR rolcreaterole OR rolcreatedb)
  ) THEN
    RAISE EXCEPTION 'kilo_app_migrator has unexpected privilege attributes';
  END IF;

  -- On PG 16+, creating a role already gives `postgres` ADMIN TRUE; passing ADMIN TRUE again to
  -- oneself fails with "ADMIN option cannot be granted back to your own grantor". Grant only
  -- INHERIT TRUE, SET TRUE so `postgres` retains full access to objects `kilo_app_migrator` owns.
  IF pg_ver >= 160000 THEN
    GRANT kilo_app_migrator TO postgres WITH INHERIT TRUE, SET TRUE;
  ELSE
    GRANT kilo_app_migrator TO postgres;
  END IF;

  -- Functions `kilo_app_migrator` creates from now on are not executable by PUBLIC (matching
  -- `services/sts/sql/leases/setup.sql`). Database-wide, covering every schema.
  ALTER DEFAULT PRIVILEGES FOR ROLE kilo_app_migrator REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

  GRANT USAGE, CREATE ON SCHEMA public TO kilo_app_migrator;
  CREATE SCHEMA IF NOT EXISTS drizzle;
  ALTER SCHEMA drizzle OWNER TO kilo_app_migrator;
  GRANT USAGE, CREATE ON SCHEMA drizzle TO kilo_app_migrator;

  -- Reassign existing postgres-owned relations in `drizzle` so Drizzle can update its ledger.
  -- Exclude column-owned sequences (`SERIAL`/`IDENTITY`, deptype 'a'/'i'): PostgreSQL rejects
  -- `ALTER SEQUENCE ... OWNER TO` on them and transfers them automatically with their owning table.
  FOR obj IN
    SELECT c.relkind, n.nspname, c.relname
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'drizzle'
      AND c.relowner = 'postgres'::regrole
      AND c.relkind IN ('r', 'p', 'S', 'v', 'm')
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_class'::regclass
          AND d.objid = c.oid
          AND (d.deptype = 'e' OR (c.relkind = 'S' AND d.deptype IN ('a', 'i')))
      )
    ORDER BY c.oid
  LOOP
    IF obj.relkind = 'S' THEN
      EXECUTE format('ALTER SEQUENCE %I.%I OWNER TO kilo_app_migrator', obj.nspname, obj.relname);
    ELSIF obj.relkind = 'v' THEN
      EXECUTE format('ALTER VIEW %I.%I OWNER TO kilo_app_migrator', obj.nspname, obj.relname);
    ELSIF obj.relkind = 'm' THEN
      EXECUTE format(
        'ALTER MATERIALIZED VIEW %I.%I OWNER TO kilo_app_migrator',
        obj.nspname,
        obj.relname
      );
    ELSE
      EXECUTE format('ALTER TABLE %I.%I OWNER TO kilo_app_migrator', obj.nspname, obj.relname);
    END IF;
  END LOOP;
END
$$;

-- 3. Create or update the dedicated non-superuser `kilo_lease_issuer` login.
-- CONNECTION LIMIT 6 accommodates Hyperdrive's `origin_connection_limit: 5` plus 1 spare slot.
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

  -- Grant ADMIN on `kilo_app_migrator` without INHERIT or SET (PG 16+) so the issuer can delegate
  -- it to ephemeral logins without holding schema privileges itself.
  IF pg_ver >= 160000 THEN
    GRANT kilo_app_migrator TO kilo_lease_issuer WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
  ELSE
    GRANT kilo_app_migrator TO kilo_lease_issuer WITH ADMIN OPTION;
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

-- 4. Schema, configuration table, tracked lease table, and helpers owned by `postgres`.
CREATE SCHEMA IF NOT EXISTS kilo_mig_lease;
REVOKE ALL ON SCHEMA kilo_mig_lease FROM PUBLIC;

CREATE TABLE IF NOT EXISTS kilo_mig_lease.config (
  id integer PRIMARY KEY CHECK (id = 1),
  target text NOT NULL CHECK (target IN ('app', 'uts')),
  migration_role regrole NOT NULL
);

INSERT INTO kilo_mig_lease.config (id, target, migration_role)
VALUES (1, 'app', 'kilo_app_migrator'::regrole)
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

CREATE OR REPLACE FUNCTION kilo_mig_lease.track_lease(username text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  cfg record;
  lease_oid oid;
BEGIN
  PERFORM kilo_mig_lease.check_username(username);
  SELECT target, migration_role INTO STRICT cfg FROM kilo_mig_lease.config WHERE id = 1;
  SELECT r.oid INTO lease_oid
  FROM pg_catalog.pg_roles r
  JOIN pg_catalog.pg_auth_members m
    ON m.member = r.oid AND m.roleid = cfg.migration_role AND NOT m.admin_option
  WHERE r.rolname = username
    AND NOT r.rolsuper
    AND NOT r.rolcreaterole
    AND NOT r.rolcreatedb
    AND NOT r.rolinherit
    AND r.rolconnlimit = 2;
  IF lease_oid IS NULL THEN
    RAISE EXCEPTION 'lease role % does not satisfy migration lease invariants', username;
  END IF;
  INSERT INTO kilo_mig_lease.lease_role (role, target, migration_role)
  VALUES (lease_oid, cfg.target, cfg.migration_role)
  ON CONFLICT (role) DO UPDATE
    SET target = EXCLUDED.target, migration_role = EXCLUDED.migration_role;
END
$$;

-- Terminates only sessions belonging to tracked `kilo_mig_*` leases matching `username`, blocked
-- (`NOT rolcanlogin`), expired (`rolvaliduntil < now()`), or already dropped.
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

-- Reassigns any objects accidentally owned by a blocked lease role to `kilo_app_migrator` (never
-- dropping migrated tables!), then revokes direct grants so `DROP ROLE` succeeds cleanly.
CREATE OR REPLACE FUNCTION kilo_mig_lease.cleanup_owned(username text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  tracked record;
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
  EXECUTE format('REASSIGN OWNED BY %I TO %I', username, tracked.migration_role::text);
  EXECUTE format('DROP OWNED BY %I', username);
END
$$;

-- Invoker-rights creation helper: runs as `kilo_lease_issuer`, accepts only a SCRAM-SHA-256
-- verifier so plaintext passwords never cross the wire to PostgreSQL.
CREATE OR REPLACE FUNCTION kilo_mig_lease.create_lease(
  username text,
  password_verifier text,
  valid_until timestamptz
) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  mig_role text;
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
  SELECT migration_role::text INTO STRICT mig_role FROM kilo_mig_lease.config WHERE id = 1;

  BEGIN
    EXECUTE format(
      'CREATE ROLE %I LOGIN NOINHERIT NOCREATEDB NOCREATEROLE CONNECTION LIMIT 2 PASSWORD %L VALID UNTIL %L',
      username, password_verifier, valid_until
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'migration lease role % could not be created: %', username, SQLERRM
      USING ERRCODE = SQLSTATE;
  END;

  IF pg_ver >= 160000 THEN
    EXECUTE format('GRANT %I TO %I WITH SET TRUE, INHERIT FALSE', mig_role, username);
  ELSE
    EXECUTE format('GRANT %I TO %I', mig_role, username);
  END IF;

  -- Drizzle migrations execute DDL without `SET LOCAL ROLE`, so switch into `kilo_app_migrator`
  -- on session start so every created object is owned by `kilo_app_migrator`, never the login.
  EXECUTE format('ALTER ROLE %I SET role = %L', username, mig_role);
  PERFORM kilo_mig_lease.track_lease(username);
END
$$;

-- Transaction 1 of revocation: lock out new logins and terminate current sessions.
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

-- Transaction 2 of revocation: verify NOLOGIN, clean up owned objects/grants, and drop the role.
CREATE OR REPLACE FUNCTION kilo_mig_lease.drop_lease(username text) RETURNS text
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  mig_role text;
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
  SELECT migration_role::text INTO STRICT mig_role FROM kilo_mig_lease.config WHERE id = 1;
  PERFORM kilo_mig_lease.end_sessions(username);
  BEGIN
    -- Revoke `migration_role` first so membership cannot form a cycle before granting `username`
    -- temporarily to `postgres` for REASSIGN/DROP OWNED.
    EXECUTE format('REVOKE %I FROM %I', mig_role, username);
    IF pg_ver >= 160000 THEN
      EXECUTE format('GRANT %I TO postgres WITH INHERIT TRUE, SET FALSE', username);
    ELSE
      EXECUTE format('GRANT %I TO postgres', username);
    END IF;
    PERFORM kilo_mig_lease.cleanup_owned(username);
    PERFORM kilo_mig_lease.end_sessions(username);
    EXECUTE format('DROP ROLE %I', username);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'migration lease role % kept without login: %', username, SQLERRM;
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
  kilo_mig_lease.track_lease(text),
  kilo_mig_lease.end_sessions(text),
  kilo_mig_lease.cleanup_owned(text),
  kilo_mig_lease.create_lease(text, text, timestamptz),
  kilo_mig_lease.block_lease(text),
  kilo_mig_lease.drop_lease(text)
TO kilo_lease_issuer;

COMMIT;

SELECT rolname, rolinherit, rolcreaterole, rolcanlogin, rolconnlimit
FROM pg_catalog.pg_roles
WHERE rolname IN ('kilo_lease_issuer', 'kilo_app_migrator')
ORDER BY rolname;
