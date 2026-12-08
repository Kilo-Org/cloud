-- Idempotent, reversible, PostgreSQL 15 and 17 safe (verified on 16) operator script that removes
-- DDL authority from the main application database's runtime roles.
--
-- WHY
-- `kilocode_web` and `kilocode_worker` are LOGIN roles that are members of the NOLOGIN owner role
-- `kilocode_app` and carry `ALTER ROLE ... SET role = 'kilocode_app'`, so every runtime connection
-- becomes the owner of every app object. An injected statement therefore reaches DDL, not just the
-- app's own rows. Migrations must keep that owner role: `drizzle.__drizzle_migrations` and every
-- `public` object belong to `kilocode_app`, and it keeps `USAGE, CREATE` on schema `public`.
--
-- WHAT THIS SCRIPT DOES
--   Stage 1 (`apply_runtime_strip` unset/false): creates or refreshes the dedicated read-only
--   reporting login `kilocode_bouncer_readonly` (SELECT only, read-only transactions, 30 s statement
--   timeout) and prints the per-role owner-rights report. It changes NO runtime privilege.
--   Stage 2 (`-v apply_runtime_strip=true`): grants each runtime login its own DML, sequence and
--   function privileges, removes `SET role = owner`, revokes its owner membership, and removes any
--   `CREATE` on schema `public` and the database.
--
-- STAGE 2 IS BLOCKED UNTIL RUNTIME DDL MOVES OUT OF `apps/web`. These production paths issue DDL as
-- the runtime login today; each must move to a migration or to an owner-credential operator job
-- before Stage 2, or partition maintenance fails with `permission denied for schema public`:
--   1. apps/web/src/app/api/cron/usage-partition-maintenance/route.ts
--        -> apps/web/src/lib/usage-partitions.ts
--           (CREATE TABLE ... PARTITION OF, CREATE INDEX, DROP INDEX CONCURRENTLY)
--   2. apps/web/src/app/api/cron/cleanup-webhook-events/route.ts
--        -> apps/web/src/lib/integrations/db/webhook-event-partitions.ts
--           (CREATE TABLE ... PARTITION OF, ALTER TABLE ... DETACH PARTITION, DROP TABLE)
--   3. apps/web/src/lib/integrations/db/webhook-events.ts:98 and
--      apps/web/src/lib/integrations/platforms/bitbucket/webhook-events.ts:121
--        -> `withWebhookEventPartitions`, which provisions the day's partition on the write path
--   4. No other production caller exists. `packages/db/src/migrations/**` is the migration path,
--      and `apps/web/src/db/empty-database.ts` is the local `db:empty-database` script.
-- Pass `-v runtime_ddl_relocated=true` only after those paths stop running as the runtime login. The
-- script fails closed otherwise and never claims a strip it did not make.
--
-- PRIVILEGES: run as the deployment's `postgres`. Object grants run under `SET LOCAL ROLE
-- kilocode_app`, so `postgres` must be a member of the owner role (production: PG 15.14, where
-- CREATEROLE also permits the membership grant/revoke). On PG 16+ `postgres` needs ADMIN on the
-- owner role to revoke the membership and on each runtime login to ALTER ROLE;
-- `sql/setup-lease-issuer-app.sql` already establishes ADMIN on the owner role. A missing
-- privilege fails the transaction and changes nothing.
--
-- RUN (as `postgres`, PG* env vars and a 0600 PGPASSFILE; never a URL or password on argv):
--   PGHOST=<host> PGPORT=5432 PGDATABASE=postgres PGUSER=postgres \
--   PGSSLMODE=verify-full PGSSLROOTCERT=services/uts/scripts/ca-bundle.pem \
--   PGPASSFILE="$pgpass" \
--     psql -X -v ON_ERROR_STOP=1 -v owner_role=kilocode_app \
--       -v web_role=kilocode_web -v worker_role=kilocode_worker \
--       -v readonly_role=kilocode_bouncer_readonly \
--       -f services/sts/sql/harden-runtime-db-roles.sql
--
-- Set the reporting login's password interactively, never in this file or on argv: open `psql` as
-- `postgres` and run `\password kilocode_bouncer_readonly`.
-- Store its replica URL as `BOUNCER_WATCH_REPLICA_URL` in Infisical `/workloads/bouncer-watch`, then
-- drop the `POSTGRES_REPLICA_EU_URL` alias from services/sts/policy/bouncer-watch.yaml. That alias
-- currently hands bouncer-watch the Web runtime credential on the EU read replica.
--
-- PROVE the strip from the runtime login's own connection after Stage 2 (expected: `permission
-- denied for schema public`):
--   psql "$RUNTIME_URL" -c 'CREATE TABLE public.harden_runtime_probe (id int)'
--
-- ROLLBACK (`-v rollback=true`): restores `GRANT kilocode_app`, `ALTER ROLE ... SET role =
-- kilocode_app` and `SET search_path = public` on both runtime logins, which is the exact pre-Stage-2
-- default. The DML grants Stage 2 added stay; they are redundant while the membership is restored.
-- `-v drop_readonly_role=true` also drops the reporting login, which owns nothing.
--
-- Idempotent: re-running creates nothing twice, re-grants the same privileges, and skips a role that
-- is already stripped. Reversible: see ROLLBACK. Never run with `psql -a` or `-e`.

\set ON_ERROR_STOP 1

\if :{?owner_role}
\else
  \echo 'Pass -v owner_role=<NOLOGIN owner role> (production: kilocode_app)'
  DO $$ BEGIN RAISE EXCEPTION 'owner_role variable is required'; END $$;
\endif
\if :{?web_role}
\else
  \set web_role kilocode_web
\endif
\if :{?worker_role}
\else
  \set worker_role kilocode_worker
\endif
\if :{?readonly_role}
\else
  \set readonly_role kilocode_bouncer_readonly
\endif
\if :{?apply_runtime_strip}
\else
  \set apply_runtime_strip false
\endif
\if :{?runtime_ddl_relocated}
\else
  \set runtime_ddl_relocated false
\endif
\if :{?rollback}
\else
  \set rollback false
\endif
\if :{?drop_readonly_role}
\else
  \set drop_readonly_role false
\endif

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- The custom settings carry the role names into DO blocks unchanged.
SET LOCAL kilo.owner_role = :'owner_role';
SET LOCAL kilo.web_role = :'web_role';
SET LOCAL kilo.worker_role = :'worker_role';
SET LOCAL kilo.readonly_role = :'readonly_role';

-- Fail closed unless this is the production-shaped app database: the owner is NOLOGIN and owns the
-- Drizzle ledger.
DO $$
DECLARE
  v_owner text := current_setting('kilo.owner_role');
  v_owner_oid oid;
  v_ledger_owner oid;
BEGIN
  SELECT oid INTO v_owner_oid FROM pg_catalog.pg_roles WHERE rolname = v_owner;
  IF v_owner_oid IS NULL THEN
    RAISE EXCEPTION 'owner role % does not exist', v_owner;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE oid = v_owner_oid AND rolcanlogin) THEN
    RAISE EXCEPTION 'owner role % must be NOLOGIN', v_owner;
  END IF;
  SELECT c.relowner INTO v_ledger_owner
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'drizzle' AND c.relname = '__drizzle_migrations';
  IF v_ledger_owner IS NULL THEN
    RAISE EXCEPTION 'drizzle.__drizzle_migrations does not exist; run this on the app database';
  END IF;
  IF v_ledger_owner <> v_owner_oid THEN
    RAISE EXCEPTION 'drizzle.__drizzle_migrations is owned by %, not %',
      v_ledger_owner::regrole, v_owner;
  END IF;
END $$;

-- The report the operator records before and after. Read-only.
SELECT r.rolname,
       r.rolcanlogin AS login,
       pg_catalog.pg_has_role(r.oid, current_setting('kilo.owner_role'), 'MEMBER') AS member_of_owner,
       pg_catalog.has_schema_privilege(r.oid, 'public', 'CREATE') AS create_on_public,
       pg_catalog.has_database_privilege(r.oid, current_database(), 'CREATE') AS create_on_database
FROM pg_catalog.pg_roles r
WHERE r.rolname IN (current_setting('kilo.web_role'),
                    current_setting('kilo.worker_role'),
                    current_setting('kilo.readonly_role'))
ORDER BY r.rolname;

\if :rollback

  -- Restore the pre-Stage-2 shape: membership plus the role defaults that made the login the owner.
  DO $$
  DECLARE
    v_owner text := current_setting('kilo.owner_role');
    v_runtime text;
  BEGIN
    FOREACH v_runtime IN ARRAY ARRAY[current_setting('kilo.web_role'), current_setting('kilo.worker_role')]
    LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_runtime);
      EXECUTE format('GRANT %I TO %I', v_owner, v_runtime);
      EXECUTE format('ALTER ROLE %I SET role = %L', v_runtime, v_owner);
      EXECUTE format('ALTER ROLE %I SET search_path = public', v_runtime);
    END LOOP;
  END $$;

  \if :drop_readonly_role
    DO $$
    DECLARE
      v_readonly text := current_setting('kilo.readonly_role');
      v_owner text := current_setting('kilo.owner_role');
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_readonly) THEN
        EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', v_readonly);
        EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', v_readonly);
        EXECUTE format('REVOKE ALL ON SCHEMA public FROM %I', v_readonly);
        EXECUTE format('REVOKE ALL ON DATABASE %I FROM %I', current_database(), v_readonly);
        EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON TABLES FROM %I',
                       v_owner, v_readonly);
        EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I',
                       v_owner, v_readonly);
        EXECUTE format('DROP ROLE %I', v_readonly);
      END IF;
    END $$;
  \endif

\else

  -- Stage 1: the dedicated read-only reporting login. No DDL, no writes, read-only transactions.
  DO $$
  DECLARE
    v_readonly text := current_setting('kilo.readonly_role');
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_readonly) THEN
      EXECUTE format(
        'CREATE ROLE %I LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
        v_readonly);
    ELSE
      EXECUTE format(
        'ALTER ROLE %I LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
        v_readonly);
    END IF;
    EXECUTE format('ALTER ROLE %I SET default_transaction_read_only = on', v_readonly);
    EXECUTE format('ALTER ROLE %I SET statement_timeout = %L', v_readonly, '30s');
    EXECUTE format('ALTER ROLE %I SET search_path = public', v_readonly);
  END $$;

  -- Schema USAGE is granted by the schema owner (production: `postgres`; the app owner role only
  -- holds USAGE/CREATE without grant option). PostgreSQL grants USAGE on `public` to PUBLIC by
  -- default, so a deployment that still holds it needs no grant; both cases end verified.
  DO $$
  DECLARE
    v_readonly text := current_setting('kilo.readonly_role');
    v_oid oid;
  BEGIN
    SELECT oid INTO v_oid FROM pg_catalog.pg_roles WHERE rolname = v_readonly;
    IF NOT pg_catalog.has_schema_privilege(v_oid, 'public', 'USAGE') THEN
      BEGIN
        EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', v_readonly);
      EXCEPTION WHEN insufficient_privilege THEN
        RAISE EXCEPTION 'cannot grant USAGE on schema public to % as %; grant it as the schema owner',
          v_readonly, current_user;
      END;
      IF NOT pg_catalog.has_schema_privilege(v_oid, 'public', 'USAGE') THEN
        RAISE EXCEPTION 'schema USAGE grant to % did not take', v_readonly;
      END IF;
    END IF;
  END $$;

  -- Object grants run as the owner, which owns every object they name.
  SET LOCAL ROLE :"owner_role";
  GRANT SELECT ON ALL TABLES IN SCHEMA public TO :"readonly_role";
  GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO :"readonly_role";
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO :"readonly_role";
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON SEQUENCES TO :"readonly_role";

  \if :apply_runtime_strip
    \if :runtime_ddl_relocated

      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO :"web_role", :"worker_role";
      GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO :"web_role", :"worker_role";
      GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO :"web_role", :"worker_role";
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"web_role", :"worker_role";
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO :"web_role", :"worker_role";
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO :"web_role", :"worker_role";

    \else
      \echo 'Refusing Stage 2: pass -v runtime_ddl_relocated=true only after the runtime DDL paths named in the header have moved.'
      DO $$ BEGIN
        RAISE EXCEPTION 'runtime_ddl_relocated is not true; Stage 2 would break partition maintenance';
      END $$;
    \endif
  \else
    \echo 'Stage 1 only: the reporting login is ready; runtime privileges are unchanged.'
    \echo 'Stage 2 (DDL strip) needs -v apply_runtime_strip=true -v runtime_ddl_relocated=true.'
  \endif

  RESET ROLE;

  \if :apply_runtime_strip
    \if :runtime_ddl_relocated

      -- Remove every path back to the owner, then verify. Runs as the connecting `postgres`, which
      -- holds CREATEROLE (PG 15) or ADMIN on these logins (PG 16+).
      DO $$
      DECLARE
        v_owner text := current_setting('kilo.owner_role');
        v_runtime text;
        v_runtime_oid oid;
        v_rel_oid oid;
        v_missing_privilege integer;
      BEGIN
        FOREACH v_runtime IN ARRAY ARRAY[current_setting('kilo.web_role'), current_setting('kilo.worker_role')]
        LOOP
          SELECT oid INTO v_runtime_oid FROM pg_catalog.pg_roles WHERE rolname = v_runtime;
          CONTINUE WHEN v_runtime_oid IS NULL;
          CONTINUE WHEN NOT pg_catalog.pg_has_role(v_runtime_oid, v_owner, 'MEMBER');

          EXECUTE format('ALTER ROLE %I RESET role', v_runtime);
          EXECUTE format('REVOKE %I FROM %I', v_owner, v_runtime);

          -- The owner membership is gone; every privilege it implied must now exist on its own.
          -- A grant that did not land (for example a table the owner does not own) fails here
          -- instead of surfacing as a production permission error after the cutover. A PL/pgSQL
          -- loop keeps the privilege functions off every other relation kind.
          v_missing_privilege := 0;
          FOR v_rel_oid IN
            SELECT c.oid
            FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
          LOOP
            IF NOT (pg_catalog.has_table_privilege(v_runtime_oid, v_rel_oid, 'SELECT')
                    AND pg_catalog.has_table_privilege(v_runtime_oid, v_rel_oid, 'INSERT')
                    AND pg_catalog.has_table_privilege(v_runtime_oid, v_rel_oid, 'UPDATE')
                    AND pg_catalog.has_table_privilege(v_runtime_oid, v_rel_oid, 'DELETE')) THEN
              v_missing_privilege := v_missing_privilege + 1;
            END IF;
          END LOOP;
          IF v_missing_privilege <> 0 THEN
            RAISE EXCEPTION 'role % lacks DML on % public tables; fix the grants above before the strip',
              v_runtime, v_missing_privilege;
          END IF;
          v_missing_privilege := 0;
          FOR v_rel_oid IN
            SELECT c.oid
            FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind = 'S'
          LOOP
            IF NOT pg_catalog.has_sequence_privilege(v_runtime_oid, v_rel_oid, 'USAGE') THEN
              v_missing_privilege := v_missing_privilege + 1;
            END IF;
          END LOOP;
          IF v_missing_privilege <> 0 THEN
            RAISE EXCEPTION 'role % lacks USAGE on % public sequences; fix the grants above before the strip',
              v_runtime, v_missing_privilege;
          END IF;

          -- A runtime login must still reach schema `public` after the membership goes. USAGE
          -- normally comes from PUBLIC; where a deployment revoked it, grant it as the schema owner
          -- now that the inherited privilege is gone.
          IF NOT pg_catalog.has_schema_privilege(v_runtime_oid, 'public', 'USAGE') THEN
            BEGIN
              EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', v_runtime);
            EXCEPTION WHEN insufficient_privilege THEN
              RAISE EXCEPTION 'cannot grant USAGE on schema public to % as %; grant it as the schema owner',
                v_runtime, current_user;
            END;
          END IF;

          IF pg_catalog.has_schema_privilege(v_runtime_oid, 'public', 'CREATE') THEN
            BEGIN
              EXECUTE format('REVOKE CREATE ON SCHEMA public FROM %I', v_runtime);
            EXCEPTION WHEN insufficient_privilege THEN
              RAISE EXCEPTION 'role % holds CREATE on schema public and % cannot revoke it',
                v_runtime, current_user;
            END;
          END IF;
          IF pg_catalog.has_database_privilege(v_runtime_oid, current_database(), 'CREATE') THEN
            BEGIN
              EXECUTE format('REVOKE CREATE ON DATABASE %I FROM %I', current_database(), v_runtime);
            EXCEPTION WHEN insufficient_privilege THEN
              RAISE EXCEPTION 'role % holds CREATE on the database and % cannot revoke it',
                v_runtime, current_user;
            END;
          END IF;

          -- The strip must be complete or the transaction rolls back.
          IF pg_catalog.pg_has_role(v_runtime_oid, v_owner, 'MEMBER') THEN
            RAISE EXCEPTION 'role % still is a member of %', v_runtime, v_owner;
          END IF;
          IF pg_catalog.has_schema_privilege(v_runtime_oid, 'public', 'CREATE') THEN
            RAISE EXCEPTION 'role % still holds CREATE on schema public', v_runtime;
          END IF;
          IF pg_catalog.has_database_privilege(v_runtime_oid, current_database(), 'CREATE') THEN
            RAISE EXCEPTION 'role % still holds CREATE on the database', v_runtime;
          END IF;
          IF NOT pg_catalog.has_schema_privilege(v_runtime_oid, 'public', 'USAGE') THEN
            RAISE EXCEPTION 'role % lost USAGE on schema public', v_runtime;
          END IF;
        END LOOP;
      END $$;

      -- Final report: both runtime logins show member_of_owner = false and no CREATE. The owner role
      -- still owns the Drizzle ledger and keeps `USAGE, CREATE` on `public`, so migrations are
      -- untouched.
      SELECT r.rolname,
             pg_catalog.pg_has_role(r.oid, current_setting('kilo.owner_role'), 'MEMBER') AS member_of_owner,
             pg_catalog.has_schema_privilege(r.oid, 'public', 'CREATE') AS create_on_public,
             pg_catalog.has_database_privilege(r.oid, current_database(), 'CREATE') AS create_on_database
      FROM pg_catalog.pg_roles r
      WHERE r.rolname IN (current_setting('kilo.web_role'), current_setting('kilo.worker_role'))
      ORDER BY r.rolname;

    \endif
  \endif

\endif

COMMIT;
