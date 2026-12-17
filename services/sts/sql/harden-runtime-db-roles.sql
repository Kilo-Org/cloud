-- Idempotent, reversible, PostgreSQL 15/16/17 safe (verified on 16) operator script that removes
-- DDL authority from the main application database's runtime roles.
--
-- WHY
-- `kilocode_web` and `kilocode_worker` are LOGIN roles that are members of the NOLOGIN owner role
-- `kilocode_app` and carry `ALTER ROLE ... SET role = 'kilocode_app'`, so every runtime connection
-- becomes the owner of every app object. An injected statement therefore reaches DDL, not just the
-- app's own rows. Migrations must keep that owner role: `drizzle.__drizzle_migrations` and every
-- app object belong to `kilocode_app`, and it keeps `USAGE, CREATE` on schema `public`.
--
-- WHAT THIS SCRIPT DOES
--   Stage 1 (`apply_runtime_strip` unset/false): creates the dedicated read-only reporting login
--   `kilocode_bouncer_readonly` when absent, verifies an existing one, and prints the per-role
--   owner-rights report. It grants SELECT on exactly the reporting columns bouncer-watch reads —
--   column by column, never on `public` as a whole and never on a whole table — so
--   `web_browser_authorities`, `web_browser_continuations`, `uts_guided_subject_reservations`,
--   every non-allowlisted column (`api_token_pepper`, `web_session_pepper`, auth and personal
--   columns) and postgres-owned views stay unreadable to it. It then verifies the role's whole
--   effective ACL against that allowlist, including grants inherited from PUBLIC. It changes no
--   runtime privilege.
--   Stage 2 (`-v apply_runtime_strip=true -v runtime_ddl_relocated=true`): grants each runtime login
--   direct privileges in `public`, `web_uts_import`, `web_uts_authority` and `web_desktop_auth`,
--   including the owner-owned `public.microdollar_usage_view` the admin heuristic-analysis routes
--   read, creates a permissive RLS policy for each runtime login on every table with RLS enabled
--   (a migration may have enabled RLS before Stage 1 created the logins, leaving default-deny),
--   removes `SET role = owner`, revokes its owner membership, and removes any `CREATE` on
--   schema `public` and the database.
--
-- STAGE 2 IS BLOCKED UNTIL EVERY OWNERSHIP-DEPENDENT JOB MOVES OUT OF `apps/web`. These production
-- paths run as the runtime login and need the owner role; each must move to a migration or to an
-- owner-credential operator job before Stage 2:
--   1. apps/web/src/app/api/cron/usage-partition-maintenance/route.ts
--        -> apps/web/src/lib/usage-partitions.ts
--           (CREATE TABLE ... PARTITION OF, CREATE INDEX, DROP INDEX CONCURRENTLY)
--   2. apps/web/src/app/api/cron/cleanup-webhook-events/route.ts
--        -> apps/web/src/lib/integrations/db/webhook-event-partitions.ts
--           (CREATE TABLE ... PARTITION OF, ALTER TABLE ... DETACH PARTITION, DROP TABLE)
--   3. apps/web/src/lib/integrations/db/webhook-events.ts and
--      apps/web/src/lib/integrations/platforms/bitbucket/webhook-events.ts
--        -> `withWebhookEventPartitions`, which provisions the day's partition on the write path
--   4. apps/web/src/app/api/cron/analyze-partitioned-tables/route.ts (vercel.json schedule
--      "analyze-partitioned-tables") -> apps/web/src/lib/analyze-partitioned-tables.ts, which
--      filters on `pg_has_role(c.relowner, 'USAGE')`: after the strip it silently skips every
--      parent instead of analyzing it. PostgreSQL 15 has no MAINTAIN privilege, so this job needs
--      owner credentials or a migration-time ANALYZE.
--   5. No other production caller exists. `packages/db/src/migrations/**` is the migration path,
--      and `apps/web/src/db/empty-database.ts` is the local `db:empty-database` script.
-- Pass `-v runtime_ddl_relocated=true` only after those paths stop running as the runtime login. The
-- script fails closed otherwise and never claims a strip it did not make.
--
-- A certified Stage 2 must say how those already-open sessions die: pass
-- `-v terminate_runtime_sessions=true` for the drain below, or `-v pool_recycle_attested=true`
-- to attest the pools are recycled (or logins quiesced) out of band right after this script.
-- Stage 2 refuses to run with neither, so it never certifies a strip that live pooled owner
-- sessions silently outlive.
--
-- POOLED SESSIONS: `REVOKE` does not change `current_user` in an already-open connection, and a
-- PgBouncer/Supabase pooler keeps server sessions alive across client requests. The strip therefore
-- governs only connections opened after it commits. `-v terminate_runtime_sessions=true` runs a
-- BOUNDED BEST-EFFORT drain: PIDs are captured only after the strip commits, terminated with
-- `pg_terminate_backend(pid, 5000)`, and verified after `pg_stat_clear_snapshot()`. It cannot be
-- complete by construction: `pg_stat_activity` shows a backend only after it publishes its startup
-- data (`process_settings` -> `pgstat_bestart`), so a login still in that window at the scan is
-- invisible and survives it. The window and its consequence are documented in
-- `services/sts/README.md` ("Database roles and UTS `CREATE ROLE` coverage", the revocation-window
-- bullet: "a login stalled for over a second between its role check and its `pg_stat_activity`
-- entry"). To eliminate owner sessions completely, recycle the connection pools (Supavisor, Vercel,
-- or a Worker restart) or use a brief login-quiesce cutover, then re-check after the startup
-- sessions have settled. The drain refuses a Stage 1-only run.
-- Prove the effective role on a fresh connection
-- (expected: `kilocode_web`, not `kilocode_app`), with the URL kept out of argv:
--   PGHOST=<host> PGUSER=kilocode_web PGDATABASE=postgres \
--   PGSSLMODE=verify-full PGSSLROOTCERT=services/uts/scripts/ca-bundle.pem \
--   PGPASSFILE="$web_pgpass" psql -X -Atc 'select current_user, session_user'
-- The same check applies after a rollback.
--
-- PARAMETERS: `owner_role`, `web_role`, `worker_role` and `readonly_role` must be four distinct
-- roles, and none may be `postgres` or `supabase_admin`. The script refuses a collision before it
-- changes anything, and refuses `drop_readonly_role=true` unless `rollback=true` is also set.
--
-- PRIVILEGES: run as the deployment's `postgres`. Object grants run under `SET LOCAL ROLE
-- kilocode_app`, so `postgres` must be able to `SET ROLE` to the owner (production: PG 15.14, where
-- CREATEROLE also permits the membership grant/revoke). On PG 16+ `postgres` needs ADMIN on the
-- owner role to revoke the membership and on each runtime login to ALTER ROLE; this script checks
-- the membership rows' `set_option`, `admin_option` and `grantor`, and fails with the exact remedy.
-- It never alters SUPERUSER/CREATEDB/CREATEROLE/REPLICATION/BYPASSRLS on an existing role: PG 15
-- requires a superuser for those options even when the value is false. It verifies them instead.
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
-- Store its replica URL as `BOUNCER_WATCH_REPLICA_URL` in Infisical `/workloads/bouncer-watch`.
-- services/sts/policy/bouncer-watch.yaml carries no `POSTGRES_REPLICA_EU_URL` alias, so the watcher
-- reads that dedicated secret instead of the Web runtime credential on the EU read replica.
--
-- PROVE the strip from the runtime login's own connection after Stage 2. The expected answer is
-- `permission denied for schema public`; the probe runs in a transaction that always rolls back, so
-- no table survives. Note the closing marker on its own line:
--   PGHOST=<host> PGUSER=kilocode_web PGDATABASE=postgres \
--   PGSSLMODE=verify-full PGSSLROOTCERT=services/uts/scripts/ca-bundle.pem \
--   PGPASSFILE="$web_pgpass" psql -X -v ON_ERROR_STOP=0 <<'SQL'
--   BEGIN;
--   CREATE TABLE public.harden_runtime_probe (id int);
--   ROLLBACK;
--   SQL
--
-- ROLLBACK (`-v rollback=true`): restores `GRANT kilocode_app`, `ALTER ROLE ... SET role =
-- kilocode_app` and `SET search_path = public` on both runtime logins in its own transaction.
-- `-v drop_readonly_role=true` requires the rollback, and runs afterwards in a SEPARATE
-- transaction, so a failure to drop the reporting login can never undo the runtime recovery. It
-- refuses the drop when `pg_shdepend` records any owned object, revokes only its column and table
-- grants, and never runs `DROP OWNED BY`, so it cannot destroy a large object or permanent data.
--
-- Idempotent: re-running creates nothing twice, re-grants the same privileges, verifies an existing
-- reporting login instead of altering dangerous attributes, and re-checks a stripped role instead of
-- skipping it. Never run with `psql -a` or `-e`.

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
\if :{?terminate_runtime_sessions}
\else
  \set terminate_runtime_sessions false
\endif
\if :{?pool_recycle_attested}
\else
  \set pool_recycle_attested false
\endif

BEGIN;

-- Pin name resolution to the system catalog for the whole transaction: this script runs as
-- `postgres`, and `public` is writable by the app roles it hardens, so an unqualified call
-- must never resolve to an app-planted function or operator. App objects are named with an
-- explicit schema; temp tables still resolve through the implicit `pg_temp` relation lookup.
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- The custom settings carry the parameter values into DO blocks unchanged.
SET LOCAL kilo.owner_role = :'owner_role';
SET LOCAL kilo.web_role = :'web_role';
SET LOCAL kilo.worker_role = :'worker_role';
SET LOCAL kilo.readonly_role = :'readonly_role';
SET LOCAL kilo.rollback = :'rollback';
SET LOCAL kilo.drop_readonly_role = :'drop_readonly_role';
SET LOCAL kilo.apply_runtime_strip = :'apply_runtime_strip';
SET LOCAL kilo.runtime_ddl_relocated = :'runtime_ddl_relocated';
SET LOCAL kilo.terminate_runtime_sessions = :'terminate_runtime_sessions';
SET LOCAL kilo.pool_recycle_attested = :'pool_recycle_attested';

-- Refuse a role-name collision or a reserved role before touching anything: a shared name would
-- make one stage revoke the role another stage still needs.
DO $$
DECLARE
  v_names text[] := ARRAY[current_setting('kilo.owner_role'),
                          current_setting('kilo.web_role'),
                          current_setting('kilo.worker_role'),
                          current_setting('kilo.readonly_role')];
  v_name text;
BEGIN
  IF v_names[1] = v_names[2] OR v_names[1] = v_names[3] OR v_names[1] = v_names[4]
     OR v_names[2] = v_names[3] OR v_names[2] = v_names[4] OR v_names[3] = v_names[4] THEN
    RAISE EXCEPTION 'owner_role, web_role, worker_role and readonly_role must be four distinct roles: %',
      v_names;
  END IF;
  FOREACH v_name IN ARRAY v_names
  LOOP
    IF v_name IN ('postgres', 'supabase_admin') THEN
      RAISE EXCEPTION 'refusing to manage reserved role %', v_name;
    END IF;
  END LOOP;
  IF current_setting('kilo.drop_readonly_role')::boolean
     AND NOT current_setting('kilo.rollback')::boolean THEN
    RAISE EXCEPTION 'drop_readonly_role=true requires rollback=true; the reporting login is dropped only after a runtime recovery';
  END IF;
  IF current_setting('kilo.terminate_runtime_sessions')::boolean
     AND NOT (current_setting('kilo.rollback')::boolean
              OR (current_setting('kilo.apply_runtime_strip')::boolean
                  AND current_setting('kilo.runtime_ddl_relocated')::boolean)) THEN
    RAISE EXCEPTION 'terminate_runtime_sessions=true requires a certified Stage 2 (apply_runtime_strip and runtime_ddl_relocated) or rollback=true';
  END IF;
  IF NOT current_setting('kilo.rollback')::boolean
     AND current_setting('kilo.apply_runtime_strip')::boolean
     AND current_setting('kilo.runtime_ddl_relocated')::boolean
     AND NOT current_setting('kilo.terminate_runtime_sessions')::boolean
     AND NOT current_setting('kilo.pool_recycle_attested')::boolean THEN
    RAISE EXCEPTION 'a certified Stage 2 requires terminate_runtime_sessions=true (drain the pooled runtime sessions after the strip commits) or pool_recycle_attested=true (the pools are recycled or logins quiesced out of band right after this script); pooled sessions opened as the owner keep owner rights until they close';
  END IF;
END $$;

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

-- PG 16+ needs a SET-capable membership to `SET LOCAL ROLE` the owner, ADMIN on it to revoke the
-- runtime membership, and a grantor the operator can act as. A superuser needs none of this. The
-- columns `set_option`/`admin_option` exist only on PG 16+, so the checks are dynamic.
DO $$
DECLARE
  v_super boolean;
  v_missing integer;
  v_self_oid oid;
  v_owner_oid oid;
  v_runtime text;
  v_runtime_oid oid;
  v_grantor oid;
BEGIN
  SELECT oid, rolsuper INTO v_self_oid, v_super
  FROM pg_catalog.pg_roles WHERE rolname = current_user;
  SELECT oid INTO v_owner_oid FROM pg_catalog.pg_roles
  WHERE rolname = current_setting('kilo.owner_role');
  IF v_super OR current_setting('server_version_num')::int < 160000 THEN
    RETURN;
  END IF;
  EXECUTE 'SELECT count(*) FROM pg_catalog.pg_auth_members WHERE member = $1 AND roleid = $2'
    INTO v_missing USING v_self_oid, v_owner_oid;
  IF v_missing = 0 THEN
    RAISE EXCEPTION '%', pg_catalog.format(
      'role %I is not a member of %I; run: GRANT %I TO %I WITH SET TRUE, ADMIN TRUE',
      current_user, current_setting('kilo.owner_role'),
      current_setting('kilo.owner_role'), current_user);
  END IF;
  EXECUTE 'SELECT count(*) FROM pg_catalog.pg_auth_members m
           WHERE m.member = $1 AND m.roleid = $2 AND m.set_option IS NOT TRUE'
    INTO v_missing USING v_self_oid, v_owner_oid;
  IF v_missing <> 0 THEN
    RAISE EXCEPTION '%', pg_catalog.format(
      'role %I has no SET option on %I; run: GRANT %I TO %I WITH SET TRUE',
      current_user, current_setting('kilo.owner_role'),
      current_setting('kilo.owner_role'), current_user);
  END IF;
  EXECUTE 'SELECT count(*) FROM pg_catalog.pg_auth_members m
           WHERE m.member = $1 AND m.roleid = $2 AND m.admin_option IS NOT TRUE'
    INTO v_missing USING v_self_oid, v_owner_oid;
  IF v_missing <> 0 THEN
    RAISE EXCEPTION '%', pg_catalog.format(
      'role %I has no ADMIN option on %I; run: GRANT %I TO %I WITH ADMIN TRUE',
      current_user, current_setting('kilo.owner_role'),
      current_setting('kilo.owner_role'), current_user);
  END IF;
  -- A membership granted by another bootstrap role cannot be revoked by this operator on PG 16+.
  -- Only a certified Stage 2 revokes the membership, so only then is the grantor relevant.
  IF current_setting('kilo.apply_runtime_strip')::boolean
     AND current_setting('kilo.runtime_ddl_relocated')::boolean THEN
    FOREACH v_runtime IN ARRAY ARRAY[current_setting('kilo.web_role'), current_setting('kilo.worker_role')]
    LOOP
      SELECT oid INTO v_runtime_oid FROM pg_catalog.pg_roles WHERE rolname = v_runtime;
      CONTINUE WHEN v_runtime_oid IS NULL;
      EXECUTE 'SELECT count(*) FROM pg_catalog.pg_auth_members WHERE member = $1 AND roleid = $2'
        INTO v_missing USING v_runtime_oid, v_owner_oid;
      CONTINUE WHEN v_missing = 0;
      EXECUTE 'SELECT grantor FROM pg_catalog.pg_auth_members WHERE member = $1 AND roleid = $2'
        INTO v_grantor USING v_runtime_oid, v_owner_oid;
      IF v_grantor <> v_self_oid THEN
        RAISE EXCEPTION '%', pg_catalog.format(
          'membership of %I in %I was granted by %I; re-run this full Stage 2 script as the granting role (%I) or a superuser, so the DML grants and the membership revocation happen atomically inside one transaction',
          v_runtime, current_setting('kilo.owner_role'), v_grantor::regrole, v_grantor::regrole);
      END IF;
    END LOOP;
  END IF;
END $$;

-- The four app schemas the runtime writes must exist before Stage 2 grants anything in them.
DO $$
DECLARE
  v_schema text;
BEGIN
  FOREACH v_schema IN ARRAY ARRAY['public', 'web_uts_import', 'web_uts_authority', 'web_desktop_auth']
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = v_schema) THEN
      RAISE EXCEPTION 'app schema % does not exist; run the migrations for this deployment first', v_schema;
    END IF;
  END LOOP;
END $$;

-- The allowlist of reporting columns bouncer-watch reads, from bouncer's
-- watch/container/accounts.mjs. It is a temp table so the grant, the ACL verification and the drop
-- all read one list; `ON COMMIT PRESERVE ROWS` keeps it for the drop transaction.
CREATE TEMP TABLE kilo_watch_columns (table_name text NOT NULL, column_name text NOT NULL)
  ON COMMIT PRESERVE ROWS;
INSERT INTO kilo_watch_columns (table_name, column_name) VALUES
  ('kilocode_users', 'id'),
  ('kilocode_users', 'created_at'),
  ('kilocode_users', 'blocked_reason'),
  ('kilocode_users', 'personal_account_disabled'),
  ('organizations', 'id'),
  ('organizations', 'created_at'),
  ('organizations', 'plan'),
  ('organizations', 'seat_count'),
  ('organizations', 'deleted_at'),
  ('organization_memberships', 'organization_id'),
  ('organization_memberships', 'kilo_user_id'),
  ('credit_transactions', 'id'),
  ('credit_transactions', 'kilo_user_id'),
  ('credit_transactions', 'organization_id'),
  ('credit_transactions', 'amount_microdollars'),
  ('credit_transactions', 'created_at'),
  ('credit_transactions', 'is_free'),
  ('credit_transactions', 'paid_credit_policy'),
  ('credit_transactions', 'credit_source'),
  ('credit_transactions', 'credit_category'),
  ('credit_transactions', 'stripe_payment_id'),
  ('credit_transactions', 'coinbase_credit_block_id'),
  ('payment_methods', 'user_id'),
  ('payment_methods', 'organization_id'),
  ('payment_methods', 'stripe_fingerprint'),
  ('payment_methods', 'deleted_at'),
  ('kilo_pass_issuance_items', 'credit_transaction_id'),
  ('kilo_pass_issuance_items', 'kilo_pass_issuance_id'),
  ('kilo_pass_issuance_items', 'kind'),
  ('kilo_pass_issuances', 'id'),
  ('kilo_pass_issuances', 'kilo_pass_subscription_id'),
  ('kilo_pass_subscriptions', 'id'),
  ('kilo_pass_subscriptions', 'kilo_user_id'),
  ('kilo_pass_subscriptions', 'payment_provider'),
  ('kilo_pass_subscriptions', 'status'),
  ('kilo_pass_subscriptions', 'created_at'),
  ('kilo_pass_org_issuance_snapshots', 'base_credit_transaction_id'),
  ('kilo_pass_org_issuance_snapshots', 'bonus_credit_transaction_id'),
  ('kilo_pass_org_issuance_snapshots', 'allocation_container_organization_id'),
  ('kilo_pass_org_agreements', 'id'),
  ('kilo_pass_org_agreements', 'parent_organization_id'),
  ('kilo_pass_org_agreements', 'state'),
  ('kilo_pass_org_agreements', 'paid_from'),
  ('kilo_pass_org_agreements', 'paid_until'),
  ('kilo_pass_org_agreements', 'created_at'),
  ('kilo_pass_store_purchases', 'id'),
  ('kilo_pass_store_purchases', 'kilo_user_id'),
  ('kilo_pass_store_purchases', 'environment'),
  ('kilo_pass_store_purchases', 'currency'),
  ('kilo_pass_store_purchases', 'purchased_at'),
  ('kilo_pass_store_purchases', 'amount_charged_minor_units'),
  ('stripe_dispute_cases', 'kilo_user_id'),
  ('stripe_dispute_cases', 'organization_id'),
  ('stripe_early_fraud_warning_cases', 'kilo_user_id'),
  ('stripe_early_fraud_warning_cases', 'organization_id');
GRANT SELECT ON kilo_watch_columns TO :"owner_role";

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
      EXECUTE pg_catalog.format('GRANT %I TO %I', v_owner, v_runtime);
      EXECUTE pg_catalog.format('ALTER ROLE %I SET role = %L', v_runtime, v_owner);
      EXECUTE pg_catalog.format('ALTER ROLE %I SET search_path = public', v_runtime);
    END LOOP;
  END $$;

\else

  -- Stage 1: the dedicated read-only reporting login. Only attributes a CREATEROLE role can set at
  -- creation time are set here; an existing login is verified, never altered on the dangerous
  -- attributes (PG 15 requires a superuser for those options even when false).
  DO $$
  DECLARE
    v_readonly text := current_setting('kilo.readonly_role');
    v_oid oid;
    v_fix text[];
  BEGIN
    SELECT oid INTO v_oid FROM pg_catalog.pg_roles WHERE rolname = v_readonly;
    IF v_oid IS NULL THEN
      EXECUTE pg_catalog.format(
        'CREATE ROLE %I LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 4',
        v_readonly);
      SELECT oid INTO v_oid FROM pg_catalog.pg_roles WHERE rolname = v_readonly;
    END IF;
    EXECUTE pg_catalog.format('ALTER ROLE %I SET default_transaction_read_only = on', v_readonly);
    EXECUTE pg_catalog.format('ALTER ROLE %I SET statement_timeout = %L', v_readonly, '30s');
    EXECUTE pg_catalog.format('ALTER ROLE %I SET search_path = public', v_readonly);

    -- The corrective flags, never the offending ones: this message must be safe to run as-is.
    SELECT array_remove(ARRAY[
      CASE WHEN r.rolsuper THEN 'NOSUPERUSER' END,
      CASE WHEN r.rolcreatedb THEN 'NOCREATEDB' END,
      CASE WHEN r.rolcreaterole THEN 'NOCREATEROLE' END,
      CASE WHEN r.rolreplication THEN 'NOREPLICATION' END,
      CASE WHEN r.rolbypassrls THEN 'NOBYPASSRLS' END,
      CASE WHEN r.rolinherit THEN 'NOINHERIT' END,
      CASE WHEN NOT r.rolcanlogin THEN 'LOGIN' END,
      CASE WHEN r.rolconnlimit < 0 OR r.rolconnlimit > 4 THEN 'CONNECTION LIMIT 4' END
    ], NULL) INTO v_fix
    FROM pg_catalog.pg_roles r WHERE r.oid = v_oid;
    IF COALESCE(array_length(v_fix, 1), 0) <> 0 THEN
      RAISE EXCEPTION '%', pg_catalog.format(
        'reporting role %I has unsupported attributes; as a superuser run: ALTER ROLE %I %s',
        v_readonly, v_readonly, array_to_string(v_fix, ' '));
    END IF;
  END $$;

  -- Schema and database privileges for the reporting login: USAGE on public, CONNECT only.
  DO $$
  DECLARE
    v_readonly text := current_setting('kilo.readonly_role');
    v_oid oid;
  BEGIN
    SELECT oid INTO v_oid FROM pg_catalog.pg_roles WHERE rolname = v_readonly;
    IF NOT pg_catalog.has_schema_privilege(v_oid, 'public', 'USAGE') THEN
      BEGIN
        EXECUTE pg_catalog.format('GRANT USAGE ON SCHEMA public TO %I', v_readonly);
      EXCEPTION WHEN insufficient_privilege THEN
        RAISE EXCEPTION 'cannot grant USAGE on schema public to % as %; grant it as the schema owner',
          v_readonly, current_user;
      END;
    END IF;
    -- Revoke every direct database privilege but CONNECT, so no TEMP or CREATE comes from here.
    -- PUBLIC still grants TEMP and CONNECT by default; revoke TEMP from PUBLIC on a deployment that
    -- needs no temporary tables if the reporting login must be unable to create them.
    BEGIN
      EXECUTE pg_catalog.format('REVOKE ALL ON DATABASE %I FROM %I', current_database(), v_readonly);
      EXECUTE pg_catalog.format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), v_readonly);
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'cannot reduce database privileges of % as %', v_readonly, current_user;
    END;
  END $$;

  -- Column grants run as the owner, which owns every relation they name. A missing or foreign
  -- relation fails closed: a renamed column means the watcher's query needs review.
  -- A role switch can apply the new role's own GUC settings, so the pin is restated after
  -- every switch in this script.
  SET LOCAL ROLE :"owner_role";
  SET LOCAL search_path = pg_catalog;

  \if :apply_runtime_strip
    \if :runtime_ddl_relocated
      -- Stage 2 removes PUBLIC access before the reporter's definer verification below.
      DO $$
      DECLARE
        v_routine oid;
      BEGIN
        FOR v_routine IN
          SELECT p.oid
          FROM pg_catalog.pg_proc p
          JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public' AND p.prosecdef AND p.proowner = current_user::regrole::oid
        LOOP
          EXECUTE pg_catalog.format('REVOKE EXECUTE ON ROUTINE %s FROM PUBLIC', v_routine::regprocedure);
        END LOOP;
      END $$;
    \endif
  \endif

  DO $$
  DECLARE
    v_readonly text := current_setting('kilo.readonly_role');
    v_owner_oid oid := current_user::regrole::oid;
    v_table text;
    v_columns text;
    v_oid oid;
    v_owner oid;
  BEGIN
    FOR v_table, v_columns IN
      SELECT table_name, string_agg(pg_catalog.format('%I', column_name), ', ' ORDER BY column_name)
      FROM kilo_watch_columns
      GROUP BY table_name
      ORDER BY table_name
    LOOP
      SELECT c.oid, c.relowner INTO v_oid, v_owner
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = v_table;
      IF v_oid IS NULL THEN
        RAISE EXCEPTION 'reporting relation public.% does not exist; update the list from bouncer''s accounts.mjs', v_table;
      END IF;
      IF v_owner <> v_owner_oid THEN
        RAISE EXCEPTION 'reporting relation public.% is owned by %; grant it as that owner', v_table, v_owner::regrole;
      END IF;
      EXECUTE pg_catalog.format('GRANT SELECT (%s) ON TABLE public.%I TO %I', v_columns, v_table, v_readonly);
    END LOOP;
  END $$;

  RESET ROLE;
  SET LOCAL search_path = pg_catalog;

  -- Verify the reporting login's whole effective ACL against the allowlist, including anything
  -- inherited from PUBLIC: no table-level privilege anywhere, exactly the allowlisted columns, no
  -- sequence privilege, no USAGE outside public, no default-ACL entry.
  DO $$
  DECLARE
    v_readonly text := current_setting('kilo.readonly_role');
    v_oid oid;
    v_count integer;
    v_rel oid;
    v_relname text;
    v_schema text;
    v_kind "char";
    v_col text;
    v_allowed boolean;
    v_has boolean;
    v_priv text;
    v_direct integer;
  BEGIN
    SELECT oid INTO v_oid FROM pg_catalog.pg_roles WHERE rolname = v_readonly;
    SELECT count(*) INTO v_count FROM pg_catalog.pg_auth_members WHERE member = v_oid;
    IF v_count <> 0 THEN
      RAISE EXCEPTION 'reporting role % holds % role membership(s); revoke them first', v_readonly, v_count;
    END IF;
    SELECT (SELECT count(*) FROM pg_catalog.pg_class WHERE relowner = v_oid)
         + (SELECT count(*) FROM pg_catalog.pg_namespace WHERE nspowner = v_oid)
         + (SELECT count(*) FROM pg_catalog.pg_proc WHERE proowner = v_oid)
      INTO v_count;
    IF v_count <> 0 THEN
      RAISE EXCEPTION 'reporting role % owns % object(s); reassign them first', v_readonly, v_count;
    END IF;
    -- Beyond `public`, the reporting login must reach no schema at all: this catches `net`/`pg_net`,
    -- the lease-minting schemas and every extension schema, including access inherited from PUBLIC.
    FOR v_schema IN
      SELECT nspname FROM pg_catalog.pg_namespace
      WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast', 'public')
        AND nspname NOT LIKE 'pg_temp%'
        AND nspname NOT LIKE 'pg_toast_temp%'
    LOOP
      IF pg_catalog.has_schema_privilege(v_oid, v_schema, 'USAGE')
         OR pg_catalog.has_schema_privilege(v_oid, v_schema, 'CREATE') THEN
        v_priv := CASE WHEN pg_catalog.has_schema_privilege(v_oid, v_schema, 'USAGE')
                       THEN 'USAGE' ELSE 'CREATE' END;
        SELECT count(*) INTO v_direct
        FROM pg_catalog.pg_namespace n,
             LATERAL pg_catalog.aclexplode(n.nspacl) a
        WHERE n.nspname = v_schema AND a.grantee = v_oid AND a.privilege_type = v_priv;
        IF v_direct <> 0 THEN
          RAISE EXCEPTION '%', pg_catalog.format(
            'reporting role %I holds %s directly on schema %I; run: REVOKE %s ON SCHEMA %I FROM %I',
            v_readonly, v_priv, v_schema, v_priv, v_schema, v_readonly);
        ELSIF v_schema = 'pgsodium'
          AND v_priv = 'USAGE'
          AND NOT pg_catalog.has_schema_privilege(v_oid, 'pgsodium', 'CREATE') THEN
          -- Match setup-internal-read-proxy.sql: Supabase's managed `pgsodium` grants PUBLIC
          -- USAGE (never CREATE) with zero relation/sequence privileges and only the 3
          -- read-only metadata readers pinned below; write-capable helpers fail closed.
          SELECT count(*) INTO v_count
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'pgsodium'
            AND (
              (c.relkind = 'S' AND (
                pg_catalog.has_sequence_privilege(v_oid, c.oid, 'USAGE')
                OR pg_catalog.has_sequence_privilege(v_oid, c.oid, 'SELECT')
                OR pg_catalog.has_sequence_privilege(v_oid, c.oid, 'UPDATE')
              ))
              OR (c.relkind IN ('r', 'p', 'v', 'm', 'f') AND (
                pg_catalog.has_table_privilege(v_oid, c.oid, 'SELECT')
                OR pg_catalog.has_table_privilege(v_oid, c.oid, 'INSERT')
                OR pg_catalog.has_table_privilege(v_oid, c.oid, 'UPDATE')
                OR pg_catalog.has_table_privilege(v_oid, c.oid, 'DELETE')
                OR pg_catalog.has_table_privilege(v_oid, c.oid, 'TRUNCATE')
                OR pg_catalog.has_table_privilege(v_oid, c.oid, 'REFERENCES')
                OR pg_catalog.has_table_privilege(v_oid, c.oid, 'TRIGGER')
                OR pg_catalog.has_any_column_privilege(v_oid, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
              ))
            );
          IF v_count <> 0 THEN
            RAISE EXCEPTION 'reporting role % holds relation or sequence privileges in schema pgsodium', v_readonly;
          END IF;
        ELSE
          RAISE EXCEPTION '%', pg_catalog.format(
            'reporting role %I has %s on schema %I inherited from PUBLIC (a platform or managed extension such as pg_net). Do not revoke it from PUBLIC: a PUBLIC grant applies to every role, so revoking it affects every consumer, and it may fail on a platform-owned schema. The ACL source is PUBLIC; fail closed here and escalate to the platform owner to remove the PUBLIC grant on this schema (or confirm the extension can be disabled).',
            v_readonly, v_priv, v_schema);
        END IF;
      END IF;
    END LOOP;
    -- A SECURITY DEFINER routine outside the system schemas runs with its owner's authority; the
    -- reporter must not be able to execute one. PUBLIC's default EXECUTE on extension functions
    -- (pg_net included) fails this check and names the exact revoke.
    FOR v_rel, v_relname IN
      SELECT p.oid,
             pg_catalog.format('%I.%I(%s)', n.nspname, p.proname,
                    pg_catalog.pg_get_function_identity_arguments(p.oid))
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE p.prosecdef
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg_temp%'
        AND n.nspname NOT LIKE 'pg_toast_temp%'
    LOOP
      IF pg_catalog.has_function_privilege(v_oid, v_rel, 'EXECUTE') THEN
        SELECT count(*) INTO v_direct
        FROM pg_catalog.pg_proc p,
             LATERAL pg_catalog.aclexplode(p.proacl) a
        WHERE p.oid = v_rel AND a.grantee = v_oid AND a.privilege_type = 'EXECUTE';
        IF v_direct <> 0 THEN
          RAISE EXCEPTION '%', pg_catalog.format(
            'reporting role %I holds EXECUTE directly on SECURITY DEFINER routine %s; run: REVOKE EXECUTE ON ROUTINE %s FROM %I',
            v_readonly, v_relname, v_relname, v_readonly);
        ELSIF v_rel::regprocedure::text IN (
          'pgsodium.get_key_by_id(uuid)',
          'pgsodium.get_key_by_name(text)',
          'pgsodium.get_named_keys(text)'
        ) THEN
          CONTINUE;
        ELSIF v_rel::regprocedure::text = 'repack.repack_trigger()'
          AND NOT pg_catalog.has_schema_privilege(v_oid, 'repack', 'USAGE') THEN
          CONTINUE;
        ELSE
          RAISE EXCEPTION '%', pg_catalog.format(
            'reporting role %I can execute SECURITY DEFINER routine %s through the default PUBLIC EXECUTE (a platform or managed extension). Do not revoke it from PUBLIC: a PUBLIC grant applies to every role, so revoking it affects every consumer, and it may fail on a platform-owned routine. The ACL source is PUBLIC; fail closed here and escalate to the platform owner to remove the PUBLIC grant on this routine (or confirm the extension can be disabled).',
            v_readonly, v_relname);
        END IF;
      END IF;
    END LOOP;
    IF pg_catalog.has_schema_privilege(v_oid, 'public', 'CREATE')
       OR pg_catalog.has_database_privilege(v_oid, current_database(), 'CREATE') THEN
      RAISE EXCEPTION 'reporting role % holds CREATE; revoke it first', v_readonly;
    END IF;
    -- A default ACL would grant the login something no allowlist entry names. PUBLIC
    -- (grantee 0) entries count too: every future object they cover would reach the
    -- reporting login with no direct grant to find.
    SELECT count(*) INTO v_count
    FROM pg_catalog.pg_default_acl d,
         LATERAL pg_catalog.aclexplode(d.defaclacl) a
    WHERE a.grantee IN (v_oid, 0);
    IF v_count <> 0 THEN
      RAISE EXCEPTION 'reporting role % or PUBLIC appears in % default ACL entr(ies); revoke them first', v_readonly, v_count;
    END IF;

    FOR v_rel, v_relname, v_schema, v_kind IN
      SELECT c.oid, c.relname, n.nspname, c.relkind
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public', 'web_uts_import', 'web_uts_authority', 'web_desktop_auth')
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    LOOP
      IF v_kind = 'S' THEN
        IF pg_catalog.has_sequence_privilege(v_oid, v_rel, 'USAGE')
           OR pg_catalog.has_sequence_privilege(v_oid, v_rel, 'SELECT')
           OR pg_catalog.has_sequence_privilege(v_oid, v_rel, 'UPDATE') THEN
          RAISE EXCEPTION 'reporting role % holds a sequence privilege on %; revoke it first',
            v_readonly, v_rel::regclass;
        END IF;
        CONTINUE;
      END IF;
      IF pg_catalog.has_table_privilege(v_oid, v_rel, 'SELECT') THEN
        RAISE EXCEPTION 'reporting role % holds table-level SELECT on %; revoke it first',
          v_readonly, v_rel::regclass;
      END IF;
      IF v_kind IN ('r', 'p', 'v', 'f') THEN
        FOREACH v_priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']
        LOOP
          IF pg_catalog.has_table_privilege(v_oid, v_rel, v_priv) THEN
            RAISE EXCEPTION 'reporting role % holds % on %; revoke it first',
              v_readonly, v_priv, v_rel::regclass;
          END IF;
        END LOOP;
      END IF;
      FOR v_col IN
        SELECT a.attname FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = v_rel AND a.attnum > 0 AND NOT a.attisdropped
      LOOP
        v_allowed := v_schema = 'public' AND EXISTS (
          SELECT 1 FROM kilo_watch_columns w
          WHERE w.table_name = v_relname AND w.column_name = v_col
        );
        v_has := pg_catalog.has_column_privilege(v_oid, v_rel, v_col, 'SELECT');
        IF v_allowed AND NOT v_has THEN
          RAISE EXCEPTION 'reporting role % is missing SELECT on %.%', v_readonly, v_rel::regclass, v_col;
        END IF;
        IF NOT v_allowed AND v_has THEN
          RAISE EXCEPTION 'reporting role % can SELECT non-allowlisted column %.%',
            v_readonly, v_rel::regclass, v_col;
        END IF;
        IF v_kind IN ('r', 'p', 'v', 'f') THEN
          FOREACH v_priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'REFERENCES']
          LOOP
            IF pg_catalog.has_column_privilege(v_oid, v_rel, v_col, v_priv) THEN
              RAISE EXCEPTION 'reporting role % holds % on column %.%', v_readonly, v_priv, v_rel::regclass, v_col;
            END IF;
          END LOOP;
        END IF;
      END LOOP;
    END LOOP;
  END $$;

  \if :apply_runtime_strip
    \if :runtime_ddl_relocated

      -- Direct grants for each schema the app writes, split so a relation the app owner does not
      -- own fails closed here instead of at request time. Views are granted only when named: the
      -- postgres-owned `microdollar_usage_with_metadata` is not app-owned and must stay untouched.
      -- Object grants run as the owner; the watcher ACL verification above reset the role.
      SET LOCAL ROLE :"owner_role";
      SET LOCAL search_path = pg_catalog;

      DO $$
      DECLARE
        v_owner_oid oid := current_user::regrole::oid;
        v_runtime text;
        v_runtime_oid oid;
        v_schema text;
        v_rel oid;
        v_rel_owner oid;
        v_rls boolean;
        v_definer boolean;
      BEGIN
        FOREACH v_runtime IN ARRAY ARRAY[current_setting('kilo.web_role'), current_setting('kilo.worker_role')]
        LOOP
          SELECT oid INTO v_runtime_oid FROM pg_catalog.pg_roles WHERE rolname = v_runtime;
          FOREACH v_schema IN ARRAY ARRAY['public', 'web_uts_import', 'web_uts_authority', 'web_desktop_auth']
          LOOP
            EXECUTE pg_catalog.format('GRANT USAGE ON SCHEMA %I TO %I', v_schema, v_runtime);
            FOR v_rel, v_rel_owner, v_rls IN
              SELECT c.oid, c.relowner, c.relrowsecurity
              FROM pg_catalog.pg_class c
              JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = v_schema AND c.relkind IN ('r', 'p')
            LOOP
              IF v_rel_owner <> v_owner_oid THEN
                RAISE EXCEPTION 'table % is owned by %; the runtime cannot be granted DML on it',
                  v_rel::regclass, v_rel_owner::regrole;
              END IF;
              EXECUTE pg_catalog.format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %s TO %I',
                v_rel::regclass, v_runtime);
              -- DML is the whole runtime contract: the owner-era excess privileges that
              -- empty, constrain or hook a table never carry into the stripped login.
              EXECUTE pg_catalog.format('REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE %s FROM %I',
                v_rel::regclass, v_runtime);
              IF v_rls THEN
                -- The pre-strip owner connection bypasses RLS, so every RLS-enabled table the
                -- runtime can reach needs a permissive policy for the stripped login. A migration
                -- that enabled RLS before this role existed could only skip its policy creation
                -- (e.g. 0501 gates on `to_regrole`), leaving the table default-deny.
                IF NOT EXISTS (
                  SELECT 1
                  FROM pg_catalog.pg_policy p
                  WHERE p.polrelid = v_rel
                    AND p.polpermissive
                    AND (v_runtime_oid = ANY(p.polroles) OR 0::oid = ANY(p.polroles))
                ) THEN
                  EXECUTE pg_catalog.format(
                    'CREATE POLICY %I ON %s FOR ALL TO %I USING (true) WITH CHECK (true)',
                    'kilo_runtime_' || v_runtime, v_rel::regclass, v_runtime);
                END IF;
              END IF;
            END LOOP;
            FOR v_rel IN
              SELECT c.oid
              FROM pg_catalog.pg_class c
              JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = v_schema AND c.relkind = 'S'
            LOOP
              EXECUTE pg_catalog.format('GRANT USAGE, SELECT, UPDATE ON SEQUENCE %s TO %I',
                v_rel::regclass, v_runtime);
            END LOOP;
            EXECUTE pg_catalog.format(
              'ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I',
              v_schema, v_runtime);
            EXECUTE pg_catalog.format(
              'ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLES FROM %I',
              v_schema, v_runtime);
            EXECUTE pg_catalog.format(
              'ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO %I',
              v_schema, v_runtime);
          END LOOP;
          -- The one app-owned view the admin heuristic-analysis routes read.
          SELECT c.oid, c.relowner INTO v_rel, v_rel_owner
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = 'microdollar_usage_view';
          IF v_rel IS NULL THEN
            RAISE EXCEPTION 'public.microdollar_usage_view does not exist; revise the Stage 2 grant list';
          END IF;
          IF v_rel_owner <> v_owner_oid THEN
            RAISE EXCEPTION 'public.microdollar_usage_view is owned by %; grant it as that owner',
              v_rel_owner::regrole;
          END IF;
          EXECUTE pg_catalog.format('GRANT SELECT ON TABLE public.microdollar_usage_view TO %I', v_runtime);
        END LOOP;
        -- Grant invoker routines only and undo direct definer grants from earlier Stage 2 runs.
        FOR v_rel, v_definer IN
          SELECT p.oid, p.prosecdef
          FROM pg_catalog.pg_proc p
          JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public' AND p.proowner = v_owner_oid
        LOOP
          FOREACH v_runtime IN ARRAY ARRAY[current_setting('kilo.web_role'), current_setting('kilo.worker_role')]
          LOOP
            IF v_definer THEN
              EXECUTE pg_catalog.format('REVOKE EXECUTE ON ROUTINE %s FROM %I', v_rel::regprocedure, v_runtime);
            ELSE
              EXECUTE pg_catalog.format('GRANT EXECUTE ON ROUTINE %s TO %I', v_rel::regprocedure, v_runtime);
            END IF;
          END LOOP;
        END LOOP;
        FOREACH v_runtime IN ARRAY ARRAY[current_setting('kilo.web_role'), current_setting('kilo.worker_role')]
        LOOP
          EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM %I', v_runtime);
        END LOOP;
      END $$;

      RESET ROLE;
      SET LOCAL search_path = pg_catalog;

      -- The session drain runs after this transaction commits.
    \else
      \echo 'Refusing Stage 2: pass -v runtime_ddl_relocated=true only after the ownership-dependent jobs named in the header have moved.'
      DO $$ BEGIN
        RAISE EXCEPTION 'runtime_ddl_relocated is not true; Stage 2 would break partition maintenance and the analyze job';
      END $$;
    \endif
  \else
    \echo 'Stage 1 only: the reporting login is ready; runtime privileges are unchanged.'
    \echo 'Stage 2 (DDL strip) needs -v apply_runtime_strip=true -v runtime_ddl_relocated=true.'
  \endif

  RESET ROLE;
  SET LOCAL search_path = pg_catalog;

  \if :apply_runtime_strip
    \if :runtime_ddl_relocated

      -- Remove every path back to the owner, then verify. Runs as the connecting `postgres`, which
      -- holds CREATEROLE (PG 15) or ADMIN on these logins (PG 16+). A role that was already stripped
      -- still runs the reset/revokes and every assertion, so a partial earlier run cannot hide.
      DO $$
      DECLARE
        v_owner text := current_setting('kilo.owner_role');
        v_owner_oid oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_setting('kilo.owner_role'));
        v_runtime text;
        v_runtime_oid oid;
        v_rel_oid oid;
        v_rel_rls boolean;
        v_definer text;
        v_missing integer;
        v_schema text;
        v_priv text;
      BEGIN
        FOREACH v_runtime IN ARRAY ARRAY[current_setting('kilo.web_role'), current_setting('kilo.worker_role')]
        LOOP
          SELECT oid INTO v_runtime_oid FROM pg_catalog.pg_roles WHERE rolname = v_runtime;
          CONTINUE WHEN v_runtime_oid IS NULL;

          EXECUTE pg_catalog.format('ALTER ROLE %I RESET role', v_runtime);
          EXECUTE pg_catalog.format('REVOKE %I FROM %I', v_owner, v_runtime);

          -- A runtime login must still reach every app schema after the membership goes. USAGE
          -- normally comes from PUBLIC; where a deployment revoked it, grant it as the schema owner.
          FOREACH v_schema IN ARRAY ARRAY['public', 'web_uts_import', 'web_uts_authority', 'web_desktop_auth']
          LOOP
            IF NOT pg_catalog.has_schema_privilege(v_runtime_oid, v_schema, 'USAGE') THEN
              BEGIN
                EXECUTE pg_catalog.format('GRANT USAGE ON SCHEMA %I TO %I', v_schema, v_runtime);
              EXCEPTION WHEN insufficient_privilege THEN
                RAISE EXCEPTION 'cannot grant USAGE on schema % to % as %; grant it as the schema owner',
                  v_schema, v_runtime, current_user;
              END;
            END IF;
          END LOOP;

          FOR v_schema IN
            SELECT n.nspname
            FROM pg_catalog.pg_namespace n
            WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema'
          LOOP
            IF pg_catalog.has_schema_privilege(v_runtime_oid, v_schema, 'CREATE') THEN
              BEGIN
                EXECUTE pg_catalog.format('REVOKE CREATE ON SCHEMA %I FROM %I', v_schema, v_runtime);
              EXCEPTION WHEN insufficient_privilege THEN
                RAISE EXCEPTION 'role % holds CREATE on schema % and % cannot revoke it',
                  v_runtime, v_schema, current_user;
              END;
            END IF;
          END LOOP;
          IF pg_catalog.has_database_privilege(v_runtime_oid, current_database(), 'CREATE') THEN
            BEGIN
              EXECUTE pg_catalog.format('REVOKE CREATE ON DATABASE %I FROM %I', current_database(), v_runtime);
            EXCEPTION WHEN insufficient_privilege THEN
              RAISE EXCEPTION 'role % holds CREATE on the database and % cannot revoke it',
                v_runtime, current_user;
            END;
          END IF;

          -- The owner membership is gone; every privilege it implied must now exist on its own.
          -- A grant that did not land fails here instead of surfacing as a request error later.
          FOREACH v_schema IN ARRAY ARRAY['public', 'web_uts_import', 'web_uts_authority', 'web_desktop_auth']
          LOOP
            v_missing := 0;
            FOR v_rel_oid, v_rel_rls IN
              SELECT c.oid, c.relrowsecurity
              FROM pg_catalog.pg_class c
              JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = v_schema AND c.relkind IN ('r', 'p')
            LOOP
              IF NOT (pg_catalog.has_table_privilege(v_runtime_oid, v_rel_oid, 'SELECT')
                      AND pg_catalog.has_table_privilege(v_runtime_oid, v_rel_oid, 'INSERT')
                      AND pg_catalog.has_table_privilege(v_runtime_oid, v_rel_oid, 'UPDATE')
                      AND pg_catalog.has_table_privilege(v_runtime_oid, v_rel_oid, 'DELETE')) THEN
                v_missing := v_missing + 1;
              END IF;
              -- RLS-enabled tables default-deny without a policy for the stripped login; the
              -- grant above is useless to it if the policy is missing.
              IF v_rel_rls AND NOT EXISTS (
                SELECT 1
                FROM pg_catalog.pg_policy p
                WHERE p.polrelid = v_rel_oid
                  AND p.polpermissive
                  AND (v_runtime_oid = ANY(p.polroles) OR 0::oid = ANY(p.polroles))
              ) THEN
                RAISE EXCEPTION 'role % has RLS enabled but no permissive policy on table %; re-run Stage 2 to create it',
                  v_runtime, v_rel_oid::regclass;
              END IF;
            END LOOP;
            IF v_missing <> 0 THEN
              RAISE EXCEPTION 'role % lacks DML on % table(s) in schema %', v_runtime, v_missing, v_schema;
            END IF;
            v_missing := 0;
            FOR v_rel_oid IN
              SELECT c.oid
              FROM pg_catalog.pg_class c
              JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = v_schema AND c.relkind = 'S'
            LOOP
              IF NOT pg_catalog.has_sequence_privilege(v_runtime_oid, v_rel_oid, 'USAGE') THEN
                v_missing := v_missing + 1;
              END IF;
            END LOOP;
            IF v_missing <> 0 THEN
              RAISE EXCEPTION 'role % lacks USAGE on % sequence(s) in schema %', v_runtime, v_missing, v_schema;
            END IF;
            IF NOT pg_catalog.has_schema_privilege(v_runtime_oid, v_schema, 'USAGE') THEN
              RAISE EXCEPTION 'role % lost USAGE on schema %', v_runtime, v_schema;
            END IF;
          END LOOP;

          v_missing := 0;
          FOR v_rel_oid IN
            SELECT p.oid
            FROM pg_catalog.pg_proc p
            JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public' AND NOT p.prosecdef
          LOOP
            IF NOT pg_catalog.has_function_privilege(v_runtime_oid, v_rel_oid, 'EXECUTE') THEN
              v_missing := v_missing + 1;
            END IF;
          END LOOP;
          IF v_missing <> 0 THEN
            RAISE EXCEPTION 'role % lacks EXECUTE on % function(s) in schema public', v_runtime, v_missing;
          END IF;
          IF NOT pg_catalog.has_table_privilege(v_runtime_oid, 'public.microdollar_usage_view', 'SELECT') THEN
            RAISE EXCEPTION 'role % lost SELECT on public.microdollar_usage_view', v_runtime;
          END IF;

          -- The direct revokes above cannot reach a privilege inherited from PUBLIC or a
          -- role membership: verify the effective privilege, so an inherited TRUNCATE,
          -- REFERENCES or TRIGGER fails the strip instead of surviving it.
          FOREACH v_schema IN ARRAY ARRAY['public', 'web_uts_import', 'web_uts_authority', 'web_desktop_auth']
          LOOP
            FOR v_rel_oid IN
              SELECT c.oid
              FROM pg_catalog.pg_class c
              JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = v_schema AND c.relkind IN ('r', 'p')
            LOOP
              FOREACH v_priv IN ARRAY ARRAY['TRUNCATE', 'REFERENCES', 'TRIGGER']
              LOOP
                IF pg_catalog.has_table_privilege(v_runtime_oid, v_rel_oid, v_priv) THEN
                  RAISE EXCEPTION 'role % still holds % on table %; revoke it (including any PUBLIC or inherited grant) first',
                    v_runtime, v_priv, v_rel_oid::regclass;
                END IF;
              END LOOP;
            END LOOP;
          END LOOP;

          -- The strip must be complete or the transaction rolls back.
          SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname,
                        pg_catalog.pg_get_function_identity_arguments(p.oid))
          INTO v_definer
          FROM pg_catalog.pg_proc p
          JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          WHERE p.prosecdef
            AND n.nspname NOT IN ('pg_catalog', 'information_schema')
            AND n.nspname NOT LIKE 'pg_temp%'
            AND n.nspname NOT LIKE 'pg_toast_temp%'
            AND pg_catalog.has_function_privilege(v_runtime_oid, p.oid, 'EXECUTE')
          LIMIT 1;
          IF FOUND THEN
            RAISE EXCEPTION 'runtime role % can execute SECURITY DEFINER routine %; remove its direct or inherited EXECUTE grant',
              v_runtime, v_definer;
          END IF;

          IF EXISTS (
            SELECT 1 FROM pg_catalog.pg_roles
            WHERE oid = v_runtime_oid
              AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolreplication)
          ) THEN
            RAISE EXCEPTION 'runtime role % holds privileged role attributes; as a superuser run: ALTER ROLE % NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS NOREPLICATION',
              v_runtime, pg_catalog.format('%I', v_runtime);
          END IF;
          IF pg_catalog.pg_has_role(v_runtime_oid, v_owner_oid, 'MEMBER') THEN
            RAISE EXCEPTION 'role % still is a member of %', v_runtime, v_owner;
          END IF;
          -- Any other membership is an unverified privilege path (its grants, SET ROLE and
          -- inheritance all bypass the checks above), owner or not.
          SELECT count(*) INTO v_missing
          FROM pg_catalog.pg_auth_members WHERE member = v_runtime_oid;
          IF v_missing <> 0 THEN
            RAISE EXCEPTION 'role % still holds % role membership(s); revoke every membership so the stripped login stands on its direct grants alone',
              v_runtime, v_missing;
          END IF;
          FOR v_schema IN
            SELECT n.nspname
            FROM pg_catalog.pg_namespace n
            WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema'
          LOOP
            IF pg_catalog.has_schema_privilege(v_runtime_oid, v_schema, 'CREATE') THEN
              RAISE EXCEPTION 'role % still holds CREATE on schema %', v_runtime, v_schema;
            END IF;
          END LOOP;
          IF pg_catalog.has_database_privilege(v_runtime_oid, current_database(), 'CREATE') THEN
            RAISE EXCEPTION 'role % still holds CREATE on the database', v_runtime;
          END IF;
          IF EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE relowner = v_runtime_oid)
            OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspowner = v_runtime_oid)
            OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc WHERE proowner = v_runtime_oid) THEN
            RAISE EXCEPTION 'role % still owns database objects', v_runtime;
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

-- Drain after COMMIT: the strip above is durable, and a live pooled session still runs as the
-- owner role it opened with. PIDs are captured only now, so a session that connected while the
-- strip was committing is included. Termination uses the bounded-wait API and the verification
-- clears the stats snapshot first. Every step is its own transaction, so a drain failure can never
-- undo the strip.
\if :terminate_runtime_sessions

  BEGIN;

  SET LOCAL search_path = pg_catalog;
  SET LOCAL lock_timeout = '5s';
  SET LOCAL statement_timeout = '30s';
  SET LOCAL kilo.web_role = :'web_role';
  SET LOCAL kilo.worker_role = :'worker_role';

  SELECT pg_catalog.pg_stat_clear_snapshot();

  CREATE TEMP TABLE kilo_drain_scan ON COMMIT PRESERVE ROWS AS
    SELECT pg_catalog.clock_timestamp() AS captured_at;

  CREATE TEMP TABLE kilo_drain_pids ON COMMIT PRESERVE ROWS AS
    SELECT pid, usename, datname, backend_start FROM pg_catalog.pg_stat_activity
    WHERE usename IN (current_setting('kilo.web_role'), current_setting('kilo.worker_role'))
      AND pid <> pg_backend_pid()
      AND backend_start <= (SELECT captured_at FROM kilo_drain_scan);

  COMMIT;

  BEGIN;

  SET LOCAL search_path = pg_catalog;
  SET LOCAL lock_timeout = '5s';
  SET LOCAL statement_timeout = '60s';

  DO $$
  DECLARE
    v_backend record;
    v_terminated integer := 0;
    v_failed integer := 0;
  BEGIN
    FOR v_backend IN SELECT pid, usename, datname, backend_start FROM kilo_drain_pids
    LOOP
      -- A bare pid can be reused between the scan and now: signal only the backend that
      -- still matches every captured field, never whichever process inherited the pid.
      PERFORM pg_catalog.pg_stat_clear_snapshot();
      IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_stat_activity a
        WHERE a.pid OPERATOR(pg_catalog.=) v_backend.pid
          AND a.usename OPERATOR(pg_catalog.=) v_backend.usename
          AND a.datname IS NOT DISTINCT FROM v_backend.datname
          AND a.backend_start OPERATOR(pg_catalog.=) v_backend.backend_start
      ) THEN
        v_failed := v_failed + 1;
      ELSIF pg_catalog.pg_terminate_backend(v_backend.pid, 5000) THEN
        v_terminated := v_terminated + 1;
      ELSE
        v_failed := v_failed + 1;
      END IF;
    END LOOP;
    PERFORM pg_catalog.pg_stat_clear_snapshot();
    RAISE NOTICE 'bounded best-effort drain: terminated % of % runtime backend(s) visible at the post-commit scan, % already exited. A login still in the process_settings -> pgstat_bestart startup window is invisible here and survives; recycle the pools (Supavisor/Vercel/Worker restart) or quiesce logins, then re-check.',
      v_terminated, (SELECT count(*) FROM kilo_drain_pids), v_failed;
  END $$;

  COMMIT;

  BEGIN;

  SET LOCAL search_path = pg_catalog;
  SET LOCAL statement_timeout = '30s';
  SET LOCAL kilo.web_role = :'web_role';
  SET LOCAL kilo.worker_role = :'worker_role';

  DO $$
  DECLARE
    v_remaining integer;
    v_try integer;
  BEGIN
    FOR v_try IN 1..50
    LOOP
      PERFORM pg_catalog.pg_stat_clear_snapshot();
      -- Re-scan, not only the captured pids: a backend that was still in its startup
      -- window at the scan publishes afterwards with a `backend_start` at or before the
      -- scan instant, so the settle loop keeps looking for exactly those. A backend that
      -- connected after the scan opened under the stripped login and does not count.
      SELECT count(*) INTO v_remaining
      FROM pg_catalog.pg_stat_activity a
      WHERE a.usename IN (current_setting('kilo.web_role'), current_setting('kilo.worker_role'))
        AND a.pid OPERATOR(pg_catalog.<>) pg_catalog.pg_backend_pid()
        AND a.backend_start OPERATOR(pg_catalog.<=) (SELECT captured_at FROM kilo_drain_scan);
      EXIT WHEN v_remaining = 0;
      PERFORM pg_catalog.pg_sleep(0.1);
    END LOOP;
    IF v_remaining <> 0 THEN
      RAISE EXCEPTION 'runtime drain incomplete: % backend(s) started at or before the post-commit scan still alive', v_remaining;
    END IF;
    RAISE NOTICE 'every backend visible at the post-commit scan has exited; this is not proof that no owner session remains (see the startup-window note). Recycle the pools or quiesce logins, then re-check.';
  END $$;

  DROP TABLE IF EXISTS kilo_drain_pids;
  DROP TABLE IF EXISTS kilo_drain_scan;

  COMMIT;

\endif

-- The reporting login is dropped in its own transaction, after the runtime recovery above has
-- committed, so a failure here can never undo that recovery. `drop_readonly_role` requires
-- `rollback=true` (enforced at the top).
\if :drop_readonly_role

  BEGIN;

  SET LOCAL search_path = pg_catalog;
  SET LOCAL lock_timeout = '5s';
  SET LOCAL statement_timeout = '30s';
  SET LOCAL kilo.readonly_role = :'readonly_role';

  DO $$
  DECLARE
    v_readonly text := current_setting('kilo.readonly_role');
    v_oid oid;
    v_count integer;
    v_table text;
    v_columns text;
  BEGIN
    SELECT oid INTO v_oid FROM pg_catalog.pg_roles WHERE rolname = v_readonly;
    IF v_oid IS NULL THEN
      RETURN;
    END IF;
    -- `pg_shdepend` (`deptype = 'o'`) covers every owned object: tables, schemas, routines, types,
    -- extensions and large objects. A single owned object refuses the drop, and this script never
    -- runs DROP OWNED BY, so it can never destroy data or a large object.
    SELECT count(*) INTO v_count
    FROM pg_catalog.pg_shdepend s
    WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass
      AND s.refobjid = v_oid
      AND s.deptype = 'o';
    IF v_count <> 0 THEN
      RAISE EXCEPTION 'reporting role % owns % object(s) recorded in pg_shdepend; reassign them before dropping', v_readonly, v_count;
    END IF;

    -- Column grants are not covered by a table-level REVOKE; revoke them from the allowlist.
    FOR v_table, v_columns IN
      SELECT table_name, string_agg(pg_catalog.format('%I', column_name), ', ' ORDER BY column_name)
      FROM kilo_watch_columns
      GROUP BY table_name
    LOOP
      IF to_regclass(pg_catalog.format('public.%I', v_table)) IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE SELECT (%s) ON TABLE public.%I FROM %I', v_columns, v_table, v_readonly);
        EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM %I', v_table, v_readonly);
      END IF;
    END LOOP;
    EXECUTE pg_catalog.format('REVOKE ALL ON SCHEMA public FROM %I', v_readonly);
    BEGIN
      EXECUTE pg_catalog.format('REVOKE ALL ON DATABASE %I FROM %I', current_database(), v_readonly);
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;
    -- No DROP OWNED BY: it can destroy any object the role owns, including a large object. Only
    -- the allowlisted grants were revoked, so DROP ROLE fails closed on anything unexpected.
    EXECUTE pg_catalog.format('DROP ROLE %I', v_readonly);
  END $$;

  DROP TABLE IF EXISTS kilo_watch_columns;

  COMMIT;

\endif
