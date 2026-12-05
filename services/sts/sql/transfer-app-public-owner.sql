-- Per-object autocommit ownership transfer for existing `public` and Drizzle-managed non-public
-- application schemas/objects on the main application database (`postgres` -> `kilo_app_migrator`).
--
-- Prerequisites: `services/sts/sql/setup-lease-issuer-app.sql` has already created
-- `kilo_app_migrator` and granted it to `postgres`.
--
-- Run as `postgres` against the primary database using PG* environment variables and a 0600
-- PGPASSFILE (no outer transaction; each ALTER statement commits independently with a 2-second
-- lock_timeout so contended tables fail fast without holding locks across other tables):
--
--   PGHOST=<host> PGPORT=5432 PGDATABASE=postgres PGUSER=postgres \
--   PGSSLMODE=verify-full PGSSLROOTCERT=services/uts/scripts/ca-bundle.pem \
--   PGPASSFILE="$pgpass" \
--     psql -v ON_ERROR_STOP=1 -f services/sts/sql/transfer-app-public-owner.sql
--
-- Idempotent: re-running transfers only schemas and objects still owned by `postgres`. If a single
-- busy table hits `lock_timeout`, re-run the script during a quieter window to pick up the remainder.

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

-- 0. Drizzle-managed non-public application schemas (`packages/db/src/migrations`).
--    Keep this list in sync with `packages/db/src/migrations` (enforced by repo test).
SELECT format('ALTER SCHEMA %I OWNER TO kilo_app_migrator;', n.nspname)
FROM pg_catalog.pg_namespace n
WHERE n.nspname IN ('web_desktop_auth', 'web_uts_authority', 'web_uts_import')
  AND n.nspowner = 'postgres'::regrole
ORDER BY n.oid
\gexec

-- 1. Non-extension `postgres`-owned tables, partitioned tables, child partitions, views,
--    materialized views, and standalone sequences across `public` and Drizzle-managed schemas.
--    `deptype IN ('a', 'i')` is scoped strictly to sequences (`relkind = 'S'`) so column-owned
--    SERIAL/IDENTITY sequences stay linked to their owning table (and transfer with it) while
--    partitioned parents (`deptype = 'i'`) and child partitions (`deptype = 'a'`) transfer.
SELECT
  CASE c.relkind
    WHEN 'S' THEN format('ALTER SEQUENCE %I.%I OWNER TO kilo_app_migrator;', n.nspname, c.relname)
    WHEN 'v' THEN format('ALTER VIEW %I.%I OWNER TO kilo_app_migrator;', n.nspname, c.relname)
    WHEN 'm' THEN format('ALTER MATERIALIZED VIEW %I.%I OWNER TO kilo_app_migrator;', n.nspname, c.relname)
    ELSE format('ALTER TABLE %I.%I OWNER TO kilo_app_migrator;', n.nspname, c.relname)
  END
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname IN ('public', 'web_desktop_auth', 'web_uts_authority', 'web_uts_import')
  AND c.relowner = 'postgres'::regrole
  AND c.relkind IN ('r', 'p', 'S', 'v', 'm')
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_depend d
    WHERE d.classid = 'pg_catalog.pg_class'::regclass
      AND d.objid = c.oid
      AND (d.deptype = 'e' OR (c.relkind = 'S' AND d.deptype IN ('a', 'i')))
  )
ORDER BY c.oid
\gexec

-- 2. Non-extension `postgres`-owned user types across `public` and Drizzle-managed schemas (enums,
--    domains, ranges, multiranges, and standalone composite types; excludes table row types,
--    auto-generated array types, and range-linked multiranges).
SELECT format('ALTER TYPE %I.%I OWNER TO kilo_app_migrator;', n.nspname, t.typname)
FROM pg_catalog.pg_type t
JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
LEFT JOIN pg_catalog.pg_class c ON c.oid = t.typrelid
WHERE n.nspname IN ('public', 'web_desktop_auth', 'web_uts_authority', 'web_uts_import')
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

-- 3. Non-extension `postgres`-owned functions, procedures, and aggregates across `public` and
--    Drizzle-managed schemas.
SELECT format('ALTER ROUTINE %s OWNER TO kilo_app_migrator;', p.oid::regprocedure)
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname IN ('public', 'web_desktop_auth', 'web_uts_authority', 'web_uts_import')
  AND p.proowner = 'postgres'::regrole
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_depend d
    WHERE d.classid = 'pg_catalog.pg_proc'::regclass
      AND d.objid = p.oid
      AND d.deptype = 'e'
  )
ORDER BY p.oid
\gexec

-- 4. Functions `kilo_app_migrator` creates in any schema (`public`, Drizzle-managed schemas, or
--    future schemas) must not be executable by PUBLIC (matching `services/sts/sql/leases/setup.sql`).
--    Per-schema `GRANT ... TO postgres` default privileges are omitted: `postgres` already inherits
--    full owner privileges via `GRANT kilo_app_migrator TO postgres WITH INHERIT TRUE`.
ALTER DEFAULT PRIVILEGES FOR ROLE kilo_app_migrator REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
