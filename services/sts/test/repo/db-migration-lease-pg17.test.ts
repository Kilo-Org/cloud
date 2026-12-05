import { execFileSync } from 'node:child_process';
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

    it('app target (non-superuser postgres + existing SERIAL/IDENTITY/enum/function): idempotent setup + transfer, issue, migrate existing & new objects, limit 2, revoke preserving all objects', async () => {
      await ensureNonSuperPostgres();
      const dbName = 'mig_lease_app_supa_test';
      await withClient(superUrl.href, async superAdmin => {
        await superAdmin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
        await superAdmin.query(`CREATE DATABASE ${dbName} OWNER postgres`);
      });
      const appPgUrl = nonSuperPostgresUrl(dbName);

      // Seed realistic pre-existing app state owned by non-superuser `postgres`.
      await withClient(appPgUrl, async admin => {
        const ver = await admin.query<{ v: number; is_super: boolean }>(
          "SELECT current_setting('server_version_num')::int AS v, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS is_super"
        );
        expect(ver.rows[0]?.v).toBeGreaterThanOrEqual(170000);
        expect(ver.rows[0]?.is_super).toBe(false);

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
        await admin.query('CREATE SEQUENCE public.existing_standalone_seq');
        await admin.query(
          'CREATE FUNCTION public.existing_fn(x int) RETURNS int LANGUAGE sql IMMUTABLE AS $$ SELECT x + 1 $$'
        );
        await admin.query("INSERT INTO public.existing_serial (status) VALUES ('active')");
        await admin.query("INSERT INTO public.existing_identity (label) VALUES ('seed')");
      });

      // Run setup + per-object public ownership transfer TWICE to prove idempotence on existing state.
      const setupSql = join(serviceRoot, 'sql', 'setup-lease-issuer-app.sql');
      const transferSql = join(serviceRoot, 'sql', 'transfer-app-public-owner.sql');
      runPsqlFile(nonSuperPsqlConn(dbName), setupSql);
      runPsqlFile(nonSuperPsqlConn(dbName), setupSql);
      runPsqlFile(nonSuperPsqlConn(dbName), transferSql);
      runPsqlFile(nonSuperPsqlConn(dbName), transferSql);

      // Verify all existing relations (including SERIAL/IDENTITY sequences), enum, and function now
      // belong to `kilo_app_migrator`, and `kilo_lease_issuer` has CONNECTION LIMIT 6.
      await withClient(appPgUrl, async admin => {
        const owners = await admin.query<{ name: string; owner: string }>(`
        SELECT n.nspname || '.' || c.relname AS name, c.relowner::regrole::text AS owner
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE (n.nspname = 'drizzle' AND c.relname IN ('__drizzle_migrations', '__drizzle_migrations_id_seq'))
           OR (n.nspname = 'public' AND c.relname IN (
                'existing_serial', 'existing_serial_id_seq',
                'existing_identity', 'existing_identity_id_seq',
                'existing_standalone_seq'
              ))
        ORDER BY name
      `);
        expect(owners.rows.every(r => r.owner === 'kilo_app_migrator')).toBe(true);
        expect(owners.rows).toHaveLength(7);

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

        // Migrate existing SERIAL table, IDENTITY table, enum, function, Drizzle ledger, and new table.
        await mig1.query('ALTER TABLE public.existing_serial ADD COLUMN note text');
        await mig1.query('ALTER TABLE public.existing_identity ADD COLUMN extra int DEFAULT 0');
        await mig1.query("ALTER TYPE public.existing_status ADD VALUE 'pending'");
        await mig1.query(
          'CREATE OR REPLACE FUNCTION public.existing_fn(x int) RETURNS int LANGUAGE sql IMMUTABLE AS $$ SELECT x + 2 $$'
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

      // Non-superuser `postgres` still reads/writes migrated objects and ephemeral role is gone.
      await withClient(appPgUrl, async admin => {
        const roleCheck = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [
          roleName,
        ]);
        expect(roleCheck.rowCount).toBe(0);

        const fnVal = await admin.query<{ v: number }>('SELECT public.existing_fn(10) AS v');
        expect(fnVal.rows[0]?.v).toBe(12);

        const migRows = await admin.query<{ hash: string }>(
          'SELECT hash FROM drizzle.__drizzle_migrations ORDER BY id'
        );
        expect(migRows.rows).toEqual([{ hash: 'baseline_hash' }, { hash: 'mig2_hash' }]);

        const data = await admin.query<{ note: string }>(
          'SELECT note FROM public.sample_app_migration'
        );
        expect(data.rows).toEqual([{ note: 'ok' }]);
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
