import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  PgDbMigrationClient,
  buildMigrationConnectionUrl,
  type DbMigrationIssuerConnection,
  type DbMigrationTargetConfig,
} from '../../src/db-migration-leases/postgres';
import {
  newMigrationPassword,
  newMigrationRoleName,
  scramVerifier,
} from '../../src/db-migration-leases/scram';
import { repoRoot, serviceRoot } from './repo';

/**
 * Extracts every `CREATE SCHEMA [IF NOT EXISTS] <name>` from `packages/db/src/migrations/*.sql`
 * (ignoring comments and built-in/Drizzle-internal schemas handled separately).
 */
function migrationCreatedSchemas(): string[] {
  const migrationsDir = join(repoRoot, 'packages', 'db', 'src', 'migrations');
  const schemas = new Set<string>();
  for (const entry of readdirSync(migrationsDir)) {
    if (!entry.endsWith('.sql')) continue;
    const raw = readFileSync(join(migrationsDir, entry), 'utf8');
    // Strip block comments and line comments before scanning DDL.
    const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');
    const re =
      /\bCREATE\s+SCHEMA\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|([a-zA-Z_][a-zA-Z0-9_$]*))/gi;
    for (const match of stripped.matchAll(re)) {
      const name = (match[1] ?? match[2] ?? '').trim();
      if (name && name !== 'public' && name !== 'drizzle') {
        schemas.add(name);
      }
    }
  }
  return [...schemas].sort();
}

/**
 * Extracts every `n.nspname IN (...)` schema list in `transfer-app-public-owner.sql`.
 */
function transferScriptSchemaLists(sql: string): string[][] {
  const stripped = sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');
  const lists: string[][] = [];
  for (const match of stripped.matchAll(/\bn\.nspname\s+IN\s*\(([^)]+)\)/gi)) {
    const names = [...(match[1] ?? '').matchAll(/'([^']+)'/g)]
      .map(m => m[1] ?? '')
      .filter(Boolean)
      .sort();
    lists.push(names);
  }
  return lists;
}

describe('transfer-app-public-owner.sql Drizzle schema coverage (drift guard)', () => {
  it('covers every CREATE SCHEMA in packages/db/src/migrations across schema, relation, type, and routine transfers', () => {
    const expectedNonPublic = migrationCreatedSchemas();
    expect(expectedNonPublic.length).toBeGreaterThan(0);

    const transferSql = readFileSync(
      join(serviceRoot, 'sql', 'transfer-app-public-owner.sql'),
      'utf8'
    );
    const lists = transferScriptSchemaLists(transferSql);
    // 0: ALTER SCHEMA (non-public schemas only)
    // 1: relations, 2: user types, 3: routines (public + all Drizzle-managed non-public schemas)
    expect(lists).toHaveLength(4);
    expect(lists[0]).toEqual(expectedNonPublic);
    const expectedWithPublic = ['public', ...expectedNonPublic].sort();
    expect(lists[1]).toEqual(expectedWithPublic);
    expect(lists[2]).toEqual(expectedWithPublic);
    expect(lists[3]).toEqual(expectedWithPublic);
  });
});

/**
 * Supabase-shaped PostgreSQL 17 integration tests for `setup-lease-issuer-{app,uts}.sql`,
 * `transfer-app-public-owner.sql`, and `PgDbMigrationClient`.
 *
 * Runs when `DB_MIGRATION_LEASE_PG17_URL` is set to a **superuser** bootstrap URL on a PostgreSQL
 * 17 container whose superuser is NOT `postgres` (e.g. `POSTGRES_USER=supabase_admin`), so the
 * test creates a Supabase-shaped **non-superuser** `postgres` login (`CREATEROLE`, `CREATEDB`,
 * `pg_signal_backend`) and runs every setup and migration step against realistic existing state.
 */
const PG17_SUPER_URL = process.env.DB_MIGRATION_LEASE_PG17_URL;
const NONSUPER_POSTGRES_PASSWORD = 'nonsuper_postgres_test_pw_0123456789';
const ISSUER_PASSWORD = 'issuer_integration_test_secret_0123456789abcdef';

function runPsqlFile(
  conn: { host: string; port: number; database: string; user: string; password: string },
  sqlFile: string
): string {
  return execFileSync('psql', ['-v', 'ON_ERROR_STOP=1', '-f', sqlFile], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PGHOST: conn.host,
      PGPORT: String(conn.port),
      PGDATABASE: conn.database,
      PGUSER: conn.user,
      PGPASSWORD: conn.password,
      KILO_LEASE_ISSUER_PASSWORD: ISSUER_PASSWORD,
    },
  });
}

async function withClient<T>(dbUrl: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

describe.skipIf(!PG17_SUPER_URL)(
  'PostgreSQL 17 Supabase-shaped integration: DB migration leases',
  () => {
    const superUrl = new URL(
      PG17_SUPER_URL ?? 'postgresql://supabase_admin:supa_admin_pw@127.0.0.1:5440/postgres'
    );
    const pgClient = new PgDbMigrationClient();
    const host = superUrl.hostname;
    const port = Number(superUrl.port || '5432');

    function superDbUrl(dbName: string): string {
      const copy = new URL(superUrl.href);
      copy.pathname = `/${dbName}`;
      return copy.href;
    }

    function nonSuperPostgresUrl(dbName: string): string {
      return `postgresql://postgres:${encodeURIComponent(NONSUPER_POSTGRES_PASSWORD)}@${host}:${port}/${dbName}`;
    }

    function nonSuperPsqlConn(dbName: string) {
      return {
        host,
        port,
        database: dbName,
        user: 'postgres',
        password: NONSUPER_POSTGRES_PASSWORD,
      };
    }

    function issuerConnection(dbName: string): DbMigrationIssuerConnection {
      return {
        mode: 'direct',
        host,
        port,
        database: dbName,
        user: 'kilo_lease_issuer',
        password: ISSUER_PASSWORD,
      };
    }

    function directTarget(dbName: string): DbMigrationTargetConfig {
      return {
        mode: 'direct',
        host,
        port,
        database: dbName,
        user: 'kilo_lease_issuer',
        passwordSecret: 'DB_MIGRATION_ISSUER_APP_PASSWORD',
        sslMode: 'disable',
      };
    }

    async function ensureNonSuperPostgres(): Promise<void> {
      await withClient(superUrl.href, async superAdmin => {
        const { rows } = await superAdmin.query<{ superuser: boolean; exists: boolean }>(`
          SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') AS exists,
                 COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = 'postgres'), false) AS superuser
        `);
        if (rows[0]?.superuser) {
          throw new Error(
            'DB_MIGRATION_LEASE_PG17_URL must use a separate superuser (e.g. supabase_admin) so `postgres` is a non-superuser'
          );
        }
        if (!rows[0]?.exists) {
          await superAdmin.query(
            `CREATE ROLE postgres LOGIN NOSUPERUSER CREATEDB CREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${NONSUPER_POSTGRES_PASSWORD}'`
          );
        } else {
          await superAdmin.query(
            `ALTER ROLE postgres LOGIN NOSUPERUSER CREATEDB CREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${NONSUPER_POSTGRES_PASSWORD}'`
          );
        }
        await superAdmin.query('GRANT pg_signal_backend TO postgres');
      });
    }

    it('app target (non-superuser postgres + partitions + Drizzle non-public schema + SERIAL/IDENTITY/enum/function + pre-existing over-privileged migrator): idempotent setup + transfer, issue, migrate, revoke, PUBLIC EXECUTE denied', async () => {
      await ensureNonSuperPostgres();
      const dbName = 'mig_lease_app_supa_test';
      const freshRole = 'fresh_unprivileged_reader';
      await withClient(superUrl.href, async superAdmin => {
        await superAdmin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
        await superAdmin.query(`DROP ROLE IF EXISTS ${freshRole}`);
        await superAdmin.query(`CREATE ROLE ${freshRole} LOGIN PASSWORD 'fresh_reader_pw'`);
        await superAdmin.query(`CREATE DATABASE ${dbName} OWNER postgres`);
      });
      const appPgUrl = nonSuperPostgresUrl(dbName);

      // Seed realistic pre-existing app state owned by non-superuser `postgres`, including:
      // - pre-existing `kilo_app_migrator` with CREATEDB + CREATEROLE (R5 hardening check)
      // - `drizzle.__drizzle_migrations` with SERIAL sequence
      // - partitioned table + child partition in `public` (R1)
      // - Drizzle-managed non-public schema `web_uts_import` + table (R2)
      // - SERIAL table, IDENTITY table, standalone sequence, enum, and function in `public`
      await withClient(appPgUrl, async admin => {
        const ver = await admin.query<{ v: number; is_super: boolean }>(
          "SELECT current_setting('server_version_num')::int AS v, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS is_super"
        );
        expect(ver.rows[0]?.v).toBeGreaterThanOrEqual(170000);
        expect(ver.rows[0]?.is_super).toBe(false);

        await admin.query(`
          DO $$
          BEGIN
            IF to_regrole('kilo_app_migrator') IS NULL THEN
              CREATE ROLE kilo_app_migrator LOGIN CREATEDB CREATEROLE;
            ELSE
              ALTER ROLE kilo_app_migrator LOGIN CREATEDB CREATEROLE;
            END IF;
          END $$;
        `);

        await admin.query('CREATE SCHEMA drizzle');
        await admin.query(`
          CREATE TABLE drizzle.__drizzle_migrations (
            id SERIAL PRIMARY KEY,
            hash text NOT NULL,
            created_at bigint
          )
        `);
        await admin.query(
          "INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('baseline_hash', 1)"
        );
        await admin.query("CREATE TYPE public.existing_status AS ENUM ('active', 'archived')");
        await admin.query(`
          CREATE TABLE public.existing_serial (
            id SERIAL PRIMARY KEY,
            status public.existing_status NOT NULL DEFAULT 'active'
          )
        `);
        await admin.query(`
          CREATE TABLE public.existing_identity (
            id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            label text NOT NULL
          )
        `);
        await admin.query(`
          CREATE TABLE public.existing_partitioned (
            id bigint NOT NULL,
            ts date NOT NULL
          ) PARTITION BY RANGE (ts)
        `);
        await admin.query(`
          CREATE TABLE public.existing_partitioned_2026
            PARTITION OF public.existing_partitioned
            FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')
        `);
        await admin.query('CREATE SEQUENCE public.existing_standalone_seq');
        await admin.query(
          'CREATE FUNCTION public.existing_fn(x int) RETURNS int LANGUAGE sql IMMUTABLE AS $$ SELECT x + 1 $$'
        );
        await admin.query('CREATE SCHEMA web_uts_import');
        await admin.query(
          'CREATE TABLE web_uts_import.uts_account_import_outbox (subject_key text PRIMARY KEY)'
        );
        await admin.query("INSERT INTO public.existing_serial (status) VALUES ('active')");
        await admin.query("INSERT INTO public.existing_identity (label) VALUES ('seed')");
        await admin.query(
          "INSERT INTO public.existing_partitioned (id, ts) VALUES (1, '2026-06-01')"
        );
        await admin.query(
          "INSERT INTO web_uts_import.uts_account_import_outbox (subject_key) VALUES ('subj-1')"
        );
      });

      // Run setup + per-object ownership transfer TWICE to prove idempotence on existing state.
      const setupSql = join(serviceRoot, 'sql', 'setup-lease-issuer-app.sql');
      const transferSql = join(serviceRoot, 'sql', 'transfer-app-public-owner.sql');
      runPsqlFile(nonSuperPsqlConn(dbName), setupSql);
      runPsqlFile(nonSuperPsqlConn(dbName), setupSql);
      runPsqlFile(nonSuperPsqlConn(dbName), transferSql);
      runPsqlFile(nonSuperPsqlConn(dbName), transferSql);

      // Verify:
      // - pre-existing `kilo_app_migrator` stripped back to NOLOGIN NOCREATEDB NOCREATEROLE (R5)
      // - all existing relations (including partitioned parent + child partition, SERIAL/IDENTITY
      //   sequences, and `web_uts_import` schema + table), enum, and function belong to `kilo_app_migrator`
      // - `kilo_lease_issuer` has CONNECTION LIMIT 6
      await withClient(appPgUrl, async admin => {
        const migratorAttrs = await admin.query<{
          rolcanlogin: boolean;
          rolcreatedb: boolean;
          rolcreaterole: boolean;
          rolsuper: boolean;
          rolreplication: boolean;
          rolbypassrls: boolean;
        }>(`
          SELECT rolcanlogin, rolcreatedb, rolcreaterole, rolsuper, rolreplication, rolbypassrls
          FROM pg_roles WHERE rolname = 'kilo_app_migrator'
        `);
        expect(migratorAttrs.rows[0]).toEqual({
          rolcanlogin: false,
          rolcreatedb: false,
          rolcreaterole: false,
          rolsuper: false,
          rolreplication: false,
          rolbypassrls: false,
        });

        const schemaOwner = await admin.query<{ owner: string }>(
          "SELECT nspowner::regrole::text AS owner FROM pg_namespace WHERE nspname = 'web_uts_import'"
        );
        expect(schemaOwner.rows[0]?.owner).toBe('kilo_app_migrator');

        const owners = await admin.query<{ name: string; owner: string }>(`
          SELECT n.nspname || '.' || c.relname AS name, c.relowner::regrole::text AS owner
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE (n.nspname = 'drizzle' AND c.relname IN ('__drizzle_migrations', '__drizzle_migrations_id_seq'))
             OR (n.nspname = 'public' AND c.relname IN (
                  'existing_serial', 'existing_serial_id_seq',
                  'existing_identity', 'existing_identity_id_seq',
                  'existing_partitioned', 'existing_partitioned_2026',
                  'existing_standalone_seq'
                ))
             OR (n.nspname = 'web_uts_import' AND c.relname = 'uts_account_import_outbox')
          ORDER BY name
        `);
        expect(owners.rows).toHaveLength(10);
        expect(owners.rows.every(r => r.owner === 'kilo_app_migrator')).toBe(true);

        const typeOwner = await admin.query<{ owner: string }>(
          "SELECT typowner::regrole::text AS owner FROM pg_type WHERE typname = 'existing_status'"
        );
        expect(typeOwner.rows[0]?.owner).toBe('kilo_app_migrator');

        const fnOwner = await admin.query<{ owner: string }>(
          "SELECT proowner::regrole::text AS owner FROM pg_proc WHERE proname = 'existing_fn'"
        );
        expect(fnOwner.rows[0]?.owner).toBe('kilo_app_migrator');

        const issuer = await admin.query<{ rolconnlimit: number }>(
          "SELECT rolconnlimit FROM pg_roles WHERE rolname = 'kilo_lease_issuer'"
        );
        expect(issuer.rows[0]?.rolconnlimit).toBe(6);
      });

      // Issue ephemeral login as kilo_lease_issuer.
      const roleName = newMigrationRoleName('420001');
      const password = newMigrationPassword();
      const verifier = await scramVerifier(password);
      const created = await pgClient.createLease(issuerConnection(dbName), {
        roleName,
        passwordVerifier: verifier,
        validUntil: new Date(Date.now() + 15 * 60 * 1000),
      });
      expect(created).toEqual({ status: 'ok' });

      const leaseUrl = buildMigrationConnectionUrl(directTarget(dbName), roleName, password);
      const mig1 = new pg.Client({ connectionString: leaseUrl });
      const mig2 = new pg.Client({ connectionString: leaseUrl });
      const mig3 = new pg.Client({ connectionString: leaseUrl });
      await mig1.connect();
      await mig2.connect();
      try {
        await expect(mig3.connect()).rejects.toMatchObject({ code: '53300' });

        const who = await mig1.query<{ session_user: string; current_user: string }>(
          'SELECT session_user, current_user'
        );
        expect(who.rows[0]).toEqual({ session_user: roleName, current_user: 'kilo_app_migrator' });

        // Migrate existing SERIAL/IDENTITY/partitioned tables, Drizzle non-public schema table,
        // enum, function, Drizzle ledger, and create new table + function.
        await mig1.query('ALTER TABLE public.existing_serial ADD COLUMN note text');
        await mig1.query('ALTER TABLE public.existing_identity ADD COLUMN extra int DEFAULT 0');
        await mig1.query('ALTER TABLE public.existing_partitioned ADD COLUMN migrated_col text');
        await mig1.query(
          'ALTER TABLE web_uts_import.uts_account_import_outbox ADD COLUMN note text'
        );
        await mig1.query("ALTER TYPE public.existing_status ADD VALUE 'pending'");
        await mig1.query(
          'CREATE OR REPLACE FUNCTION public.existing_fn(x int) RETURNS int LANGUAGE sql IMMUTABLE AS $$ SELECT x + 2 $$'
        );
        await mig1.query(
          'CREATE FUNCTION public.lease_created_fn() RETURNS int LANGUAGE sql IMMUTABLE AS $$ SELECT 99 $$'
        );
        await mig1.query(
          'CREATE FUNCTION web_uts_import.lease_private_fn() RETURNS int LANGUAGE sql IMMUTABLE AS $$ SELECT 100 $$'
        );
        await mig1.query(
          "INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('mig2_hash', 2)"
        );
        await mig1.query(
          'CREATE TABLE public.sample_app_migration (id serial PRIMARY KEY, note text NOT NULL)'
        );
        await mig1.query("INSERT INTO public.sample_app_migration (note) VALUES ('ok')");

        // Ephemeral login cannot create persistent roles even after RESET ROLE.
        await mig1.query('RESET ROLE');
        await expect(mig1.query('CREATE ROLE should_fail LOGIN')).rejects.toMatchObject({
          code: '42501',
        });

        // Keep mig1 & mig2 open while revoking to prove active sessions are terminated.
        mig1.on('error', () => undefined);
        mig2.on('error', () => undefined);
        expect(await pgClient.dropLease(issuerConnection(dbName), roleName)).toEqual({
          status: 'dropped',
        });
        expect(await pgClient.dropLease(issuerConnection(dbName), roleName)).toEqual({
          status: 'gone',
        });
      } finally {
        await mig1.end().catch(() => undefined);
        await mig2.end().catch(() => undefined);
        await mig3.end().catch(() => undefined);
      }

      const afterDrop = new pg.Client({ connectionString: leaseUrl });
      await expect(afterDrop.connect()).rejects.toBeDefined();
      await afterDrop.end().catch(() => undefined);

      // Verify:
      // - ephemeral role is gone
      // - functions created by lease session are NOT executable by a fresh role (R3)
      // - non-superuser `postgres` inherits full access to all migrated tables & functions in
      //   `public` and `web_uts_import` without redundant per-schema default grants (R3)
      await withClient(appPgUrl, async admin => {
        const roleCheck = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [
          roleName,
        ]);
        expect(roleCheck.rowCount).toBe(0);

        const fnPrivs = await admin.query<{
          fresh_public: boolean;
          fresh_private: boolean;
          pg_public: boolean;
          pg_private: boolean;
        }>(
          `SELECT
             has_function_privilege($1, 'public.lease_created_fn()', 'EXECUTE') AS fresh_public,
             has_function_privilege($1, 'web_uts_import.lease_private_fn()', 'EXECUTE') AS fresh_private,
             has_function_privilege('postgres', 'public.lease_created_fn()', 'EXECUTE') AS pg_public,
             has_function_privilege('postgres', 'web_uts_import.lease_private_fn()', 'EXECUTE') AS pg_private`,
          [freshRole]
        );
        expect(fnPrivs.rows[0]).toEqual({
          fresh_public: false,
          fresh_private: false,
          pg_public: true,
          pg_private: true,
        });

        const fnVal = await admin.query<{ v1: number; v2: number; v3: number }>(
          'SELECT public.existing_fn(10) AS v1, public.lease_created_fn() AS v2, web_uts_import.lease_private_fn() AS v3'
        );
        expect(fnVal.rows[0]).toEqual({ v1: 12, v2: 99, v3: 100 });

        const migRows = await admin.query<{ hash: string }>(
          'SELECT hash FROM drizzle.__drizzle_migrations ORDER BY id'
        );
        expect(migRows.rows).toEqual([{ hash: 'baseline_hash' }, { hash: 'mig2_hash' }]);

        const data = await admin.query<{ note: string }>(
          'SELECT note FROM public.sample_app_migration'
        );
        expect(data.rows).toEqual([{ note: 'ok' }]);
      });

      await withClient(superDbUrl('postgres'), async superAdmin => {
        await superAdmin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
        await superAdmin.query(`DROP ROLE IF EXISTS ${freshRole}`);
      });
    });

    it('uts target (non-superuser postgres + 0000_roles.sql INHERIT FALSE): idempotent setup, SET LOCAL ROLE uts_owner + RESET ROLE ledger write, refuses CREATE ROLE, expiry & drop preserve INHERIT FALSE on postgres', async () => {
      await ensureNonSuperPostgres();
      const dbName = 'mig_lease_uts_supa_test';
      await withClient(superUrl.href, async superAdmin => {
        await superAdmin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
        await superAdmin.query(`CREATE DATABASE ${dbName} OWNER postgres`);
      });
      const utsPgUrl = nonSuperPostgresUrl(dbName);

      // Apply the real UTS 0000_roles.sql as non-superuser `postgres` (sets INHERIT FALSE, SET TRUE
      // on uts_owner for postgres), then create schema `uts` owned by `uts_owner`.
      const rolesSql = join(repoRoot, 'services', 'uts', 'migrations', '0000_roles.sql');
      runPsqlFile(nonSuperPsqlConn(dbName), rolesSql);
      await withClient(utsPgUrl, async admin => {
        await admin.query('CREATE SCHEMA IF NOT EXISTS uts AUTHORIZATION uts_owner');
      });

      // Run setup-lease-issuer-uts.sql TWICE to prove idempotence.
      const setupSql = join(serviceRoot, 'sql', 'setup-lease-issuer-uts.sql');
      runPsqlFile(nonSuperPsqlConn(dbName), setupSql);
      runPsqlFile(nonSuperPsqlConn(dbName), setupSql);

      // Confirm postgres holds uts_owner with INHERIT FALSE (has_usage = false) before lease.
      await withClient(utsPgUrl, async admin => {
        const check = await admin.query<{ has_usage: boolean; has_set: boolean }>(
          "SELECT pg_has_role('postgres', 'uts_owner', 'USAGE') AS has_usage, pg_has_role('postgres', 'uts_owner', 'SET') AS has_set"
        );
        expect(check.rows[0]).toEqual({ has_usage: false, has_set: true });
      });

      const roleName = newMigrationRoleName('420002');
      const password = newMigrationPassword();
      const verifier = await scramVerifier(password);
      const created = await pgClient.createLease(issuerConnection(dbName), {
        roleName,
        passwordVerifier: verifier,
        validUntil: new Date(Date.now() + 3_000),
      });
      expect(created).toEqual({ status: 'ok' });

      const leaseUrl = buildMigrationConnectionUrl(directTarget(dbName), roleName, password);
      const utsMig = new pg.Client({ connectionString: leaseUrl });
      await utsMig.connect();
      try {
        // NOINHERIT: cannot create in `uts` before SET LOCAL ROLE uts_owner.
        await expect(utsMig.query('CREATE TABLE uts.should_fail (id int)')).rejects.toMatchObject({
          code: '42501',
        });

        // Exact UTS migrator.ts flow.
        await utsMig.query('BEGIN');
        await utsMig.query('SET LOCAL ROLE uts_owner');
        await utsMig.query('CREATE TABLE uts.sample_uts_migration (id int PRIMARY KEY)');
        await utsMig.query('RESET ROLE');
        await utsMig.query(
          "INSERT INTO uts_migrations.applied (name, checksum) VALUES ('drizzle/9999_test.sql', 'deadbeef')"
        );
        await utsMig.query('COMMIT');

        // Ephemeral login is NOCREATEROLE.
        await expect(utsMig.query('CREATE ROLE backdoor_login LOGIN')).rejects.toMatchObject({
          code: '42501',
        });
      } finally {
        await utsMig.end().catch(() => undefined);
      }

      // Wait past PostgreSQL's own wall-clock VALID UNTIL (server-side expiry cannot be faked).
      await sleep(3_500);
      const expiredClient = new pg.Client({ connectionString: leaseUrl });
      await expect(expiredClient.connect()).rejects.toMatchObject({ code: '28P01' });
      await expiredClient.end().catch(() => undefined);

      expect(await pgClient.dropLease(issuerConnection(dbName), roleName)).toEqual({
        status: 'dropped',
      });

      // Verify role dropped, migrated table & ledger preserved, AND postgres still has INHERIT FALSE on uts_owner.
      await withClient(utsPgUrl, async admin => {
        const roleCheck = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [
          roleName,
        ]);
        expect(roleCheck.rowCount).toBe(0);

        const usageAfter = await admin.query<{ has_usage: boolean; has_set: boolean }>(
          "SELECT pg_has_role('postgres', 'uts_owner', 'USAGE') AS has_usage, pg_has_role('postgres', 'uts_owner', 'SET') AS has_set"
        );
        expect(usageAfter.rows[0]).toEqual({ has_usage: false, has_set: true });

        const ledger = await admin.query<{ name: string; checksum: string }>(
          'SELECT name, checksum FROM uts_migrations.applied'
        );
        expect(ledger.rows).toEqual([{ name: 'drizzle/9999_test.sql', checksum: 'deadbeef' }]);

        const owner = await admin.query<{ tableowner: string }>(
          "SELECT tableowner FROM pg_tables WHERE schemaname = 'uts' AND tablename = 'sample_uts_migration'"
        );
        expect(owner.rows[0]?.tableowner).toBe('uts_owner');
      });

      // Clean up test DBs using superuser.
      await withClient(superDbUrl('postgres'), async superAdmin => {
        await superAdmin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      });
    });
  }
);
