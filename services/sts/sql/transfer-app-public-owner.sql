-- Per-object autocommit ownership transfer for existing `public` schema objects on the main
-- application database (`postgres` -> `kilo_app_migrator`).
--
-- Prerequisites: `services/sts/sql/setup-lease-issuer-app.sql` has already created
-- `kilo_app_migrator` and granted it to `postgres`.
--
-- Run as `postgres` against the primary database using PG* environment variables and a 0600
-- PGPASSFILE (no outer transaction; each ALTER statement commits independently with a 2-second
-- lock_timeout so contended tables fail fast without holding locks across other tables):
--
--   PGHOST=<host> PGPORT=5432 PGDATABASE=postgres PGUSER=postgres \
--   PGSSLMODE=verify-full PGSSLROOTCERT=services/migration-proxy/container/ca-bundle.pem \
--   PGPASSFILE="$pgpass" \
--     psql -v ON_ERROR_STOP=1 -f services/sts/sql/transfer-app-public-owner.sql
--
-- Idempotent: re-running transfers only objects still owned by `postgres`. If a single busy table
-- hits `lock_timeout`, re-run the script during a quieter window to pick up the remainder.

\set ON_ERROR_STOP 1
SET lock_timeout = '2s';

DO $$
BEGIN
  IF session_user <> 'postgres' OR current_user <> 'postgres' THEN
    RAISE EXCEPTION 'transfer-app-public-owner.sql must be run as postgres, not %', session_user;
  END IF;
  IF to_regrole('kilo_app_migrator') IS NULL THEN
    RAISE EXCEPTION 'kilo_app_migrator does not exist; run setup-lease-issuer-app.sql first';
  END IF;
END
$$;

-- 1. Non-extension `postgres`-owned tables, partitioned tables, views, materialized views, and
--    standalone sequences in `public` (excluding column-owned SERIAL/IDENTITY sequences with
--    deptype 'a'/'i', which PostgreSQL transfers automatically with their owning table).
SELECT
  CASE c.relkind
    WHEN 'S' THEN format('ALTER SEQUENCE %I.%I OWNER TO kilo_app_migrator;', n.nspname, c.relname)
    WHEN 'v' THEN format('ALTER VIEW %I.%I OWNER TO kilo_app_migrator;', n.nspname, c.relname)
    WHEN 'm' THEN format('ALTER MATERIALIZED VIEW %I.%I OWNER TO kilo_app_migrator;', n.nspname, c.relname)
    ELSE format('ALTER TABLE %I.%I OWNER TO kilo_app_migrator;', n.nspname, c.relname)
  END
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relowner = 'postgres'::regrole
  AND c.relkind IN ('r', 'p', 'S', 'v', 'm')
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_depend d
    WHERE d.classid = 'pg_catalog.pg_class'::regclass
      AND d.objid = c.oid
      AND d.deptype IN ('a', 'i', 'e')
  )
ORDER BY c.oid
\gexec

-- 2. Non-extension `postgres`-owned user types in `public` (enums, domains, ranges, multiranges,
--    and standalone composite types; excludes table row types and auto-generated array types).
SELECT format('ALTER TYPE %I.%I OWNER TO kilo_app_migrator;', n.nspname, t.typname)
FROM pg_catalog.pg_type t
JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
LEFT JOIN pg_catalog.pg_class c ON c.oid = t.typrelid
WHERE n.nspname = 'public'
  AND t.typowner = 'postgres'::regrole
  AND (
    t.typtype IN ('e', 'd', 'r', 'm')
    OR (t.typtype = 'c' AND c.relkind = 'c')
  )
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_depend d
    WHERE d.classid = 'pg_catalog.pg_type'::regclass
      AND d.objid = t.oid
      AND d.deptype IN ('a', 'i', 'e')
  )
ORDER BY t.oid
\gexec

-- 3. Non-extension `postgres`-owned functions, procedures, and aggregates in `public`.
SELECT format('ALTER ROUTINE %s OWNER TO kilo_app_migrator;', p.oid::regprocedure)
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proowner = 'postgres'::regrole
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_depend d
    WHERE d.classid = 'pg_catalog.pg_proc'::regclass
      AND d.objid = p.oid
      AND d.deptype = 'e'
  )
ORDER BY p.oid
\gexec

-- Ensure objects created by `kilo_app_migrator` in `public` remain accessible to `postgres`
-- (already inherited via `GRANT kilo_app_migrator TO postgres WITH INHERIT TRUE`).
ALTER DEFAULT PRIVILEGES FOR ROLE kilo_app_migrator IN SCHEMA public
  GRANT ALL ON TABLES TO postgres;
ALTER DEFAULT PRIVILEGES FOR ROLE kilo_app_migrator IN SCHEMA public
  GRANT ALL ON SEQUENCES TO postgres;
ALTER DEFAULT PRIVILEGES FOR ROLE kilo_app_migrator IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO postgres;
