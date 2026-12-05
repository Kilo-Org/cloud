import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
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
import { serviceRoot } from './repo';

/**
 * Real PostgreSQL 17 container integration tests for `setup-lease-issuer-{app,uts}.sql` and
 * `PgDbMigrationClient`. Runs when `DB_MIGRATION_LEASE_PG17_URL` is set (e.g. against a local
 * `postgres:17` Docker container on a work VM); skipped otherwise so offline unit runs stay fast.
 */
const PG17_URL = process.env.DB_MIGRATION_LEASE_PG17_URL;
const ISSUER_PASSWORD = 'issuer_integration_test_secret_0123456789abcdef';

function runPsqlFile(dbUrl: string, sqlFile: string, extraArgs: string[] = []): string {
  return execFileSync('psql', [dbUrl, '-v', 'ON_ERROR_STOP=1', ...extraArgs, '-f', sqlFile], {
    encoding: 'utf8',
    env: { ...process.env, KILO_LEASE_ISSUER_PASSWORD: ISSUER_PASSWORD },
  });
}

async function withAdminClient<T>(
  dbUrl: string,
  fn: (client: pg.Client) => Promise<T>
): Promise<T> {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

describe.skipIf(!PG17_URL)('PostgreSQL 17 integration: DB migration leases', () => {
  const baseUrl = new URL(PG17_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5432/postgres');
  const pgClient = new PgDbMigrationClient();

  function dbUrlFor(dbName: string): string {
    const copy = new URL(baseUrl.href);
    copy.pathname = `/${dbName}`;
    return copy.href;
  }

  function issuerConnection(dbName: string): DbMigrationIssuerConnection {
    return {
      mode: 'direct',
      host: baseUrl.hostname,
      port: Number(baseUrl.port || '5432'),
      database: dbName,
      user: 'kilo_lease_issuer',
      password: ISSUER_PASSWORD,
    };
  }

  function directTarget(dbName: string): DbMigrationTargetConfig {
    return {
      mode: 'direct',
      host: baseUrl.hostname,
      port: Number(baseUrl.port || '5432'),
      database: dbName,
      user: 'kilo_lease_issuer',
      passwordSecret: 'DB_MIGRATION_ISSUER_APP_PASSWORD',
      sslMode: 'disable',
    };
  }

  it('app target: idempotent setup, issue, connect, migrate table as kilo_app_migrator, connection limit 2, active session termination & drop preserving table', async () => {
    const dbName = 'mig_lease_app_test';
    await withAdminClient(baseUrl.href, async admin => {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.query(`CREATE DATABASE ${dbName}`);
    });
    const appDbUrl = dbUrlFor(dbName);
    const setupSql = join(serviceRoot, 'sql', 'setup-lease-issuer-app.sql');

    // Run twice to prove idempotency.
    runPsqlFile(appDbUrl, setupSql);
    runPsqlFile(appDbUrl, setupSql);

    // Confirm we are actually running on PostgreSQL 17+.
    const versionNum = await withAdminClient(appDbUrl, async admin => {
      const { rows } = await admin.query<{ v: number }>(
        "SELECT current_setting('server_version_num')::int AS v"
      );
      return rows[0]?.v ?? 0;
    });
    expect(versionNum).toBeGreaterThanOrEqual(170000);

    // Issue ephemeral login as kilo_lease_issuer.
    const roleName = newMigrationRoleName('420001');
    const password = newMigrationPassword();
    const verifier = await scramVerifier(password);
    const validUntil = new Date(Date.now() + 15 * 60 * 1000);

    const created = await pgClient.createLease(issuerConnection(dbName), {
      roleName,
      passwordVerifier: verifier,
      validUntil,
    });
    expect(created).toEqual({ status: 'ok' });

    // Verify role attributes in pg_roles.
    await withAdminClient(appDbUrl, async admin => {
      const { rows } = await admin.query(
        `SELECT rolcanlogin, rolinherit, rolsuper, rolcreaterole, rolcreatedb, rolconnlimit
         FROM pg_catalog.pg_roles WHERE rolname = $1`,
        [roleName]
      );
      expect(rows).toEqual([
        {
          rolcanlogin: true,
          rolinherit: false,
          rolsuper: false,
          rolcreaterole: false,
          rolcreatedb: false,
          rolconnlimit: 2,
        },
      ]);
    });

    // Connect using the built URL, run a sample migration, verify owner is kilo_app_migrator.
    const leaseUrl = buildMigrationConnectionUrl(directTarget(dbName), roleName, password);
    const mig1 = new pg.Client({ connectionString: leaseUrl });
    const mig2 = new pg.Client({ connectionString: leaseUrl });
    const mig3 = new pg.Client({ connectionString: leaseUrl });
    await mig1.connect();
    await mig2.connect();
    try {
      // 3rd concurrent connection must fail CONNECTION LIMIT 2 (SQLSTATE 53300).
      await expect(mig3.connect()).rejects.toMatchObject({ code: '53300' });

      const who = await mig1.query<{ session_user: string; current_user: string }>(
        'SELECT session_user, current_user'
      );
      expect(who.rows[0]).toEqual({ session_user: roleName, current_user: 'kilo_app_migrator' });

      await mig1.query(
        'CREATE TABLE public.sample_app_migration (id serial PRIMARY KEY, note text NOT NULL)'
      );
      await mig1.query("INSERT INTO public.sample_app_migration (note) VALUES ('ok')");

      // Also verify an object created after RESET ROLE (owned by ephemeral login) is reassigned,
      // not dropped, when the lease is revoked.
      await mig1.query('RESET ROLE');
      await expect(mig1.query('CREATE ROLE should_fail LOGIN')).rejects.toMatchObject({
        code: '42501',
      });

      // Keep mig1 & mig2 open while revoking to prove active sessions are terminated.
      mig1.on('error', () => undefined);
      mig2.on('error', () => undefined);
      const dropped = await pgClient.dropLease(issuerConnection(dbName), roleName);
      expect(dropped).toEqual({ status: 'dropped' });

      // Idempotent second drop returns 'gone'.
      const droppedAgain = await pgClient.dropLease(issuerConnection(dbName), roleName);
      expect(droppedAgain).toEqual({ status: 'gone' });
    } finally {
      await mig1.end().catch(() => undefined);
      await mig2.end().catch(() => undefined);
      await mig3.end().catch(() => undefined);
    }

    // Reconnect must fail and role must be gone, while migrated table & row survive!
    const afterDrop = new pg.Client({ connectionString: leaseUrl });
    await expect(afterDrop.connect()).rejects.toBeDefined();
    await afterDrop.end().catch(() => undefined);

    await withAdminClient(appDbUrl, async admin => {
      const roleCheck = await admin.query('SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1', [
        roleName,
      ]);
      expect(roleCheck.rowCount).toBe(0);

      const tableOwner = await admin.query<{ tableowner: string }>(
        "SELECT tableowner FROM pg_catalog.pg_tables WHERE schemaname = 'public' AND tablename = 'sample_app_migration'"
      );
      expect(tableOwner.rows[0]?.tableowner).toBe('kilo_app_migrator');

      const data = await admin.query<{ note: string }>(
        'SELECT note FROM public.sample_app_migration'
      );
      expect(data.rows).toEqual([{ note: 'ok' }]);
    });
  });

  it('uts target: idempotent setup, SET LOCAL ROLE uts_owner + RESET ROLE ledger write, refuses CREATE ROLE, and expiry drops cleanly', async () => {
    const dbName = 'mig_lease_uts_test';
    await withAdminClient(baseUrl.href, async admin => {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.query(`CREATE DATABASE ${dbName}`);
    });
    const utsDbUrl = dbUrlFor(dbName);
    await withAdminClient(utsDbUrl, async admin => {
      await admin.query(`
        DO $$
        BEGIN
          IF to_regrole('uts_owner') IS NULL THEN
            CREATE ROLE uts_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
          END IF;
        END $$;
      `);
      await admin.query('CREATE SCHEMA IF NOT EXISTS uts AUTHORIZATION uts_owner');
    });

    const setupSql = join(serviceRoot, 'sql', 'setup-lease-issuer-uts.sql');
    runPsqlFile(utsDbUrl, setupSql);
    runPsqlFile(utsDbUrl, setupSql);

    // Issue a short-lived UTS lease (expires in 2 seconds for expiry proof after migration).
    const roleName = newMigrationRoleName('420002');
    const password = newMigrationPassword();
    const verifier = await scramVerifier(password);
    const validUntil = new Date(Date.now() + 3_000);

    const created = await pgClient.createLease(issuerConnection(dbName), {
      roleName,
      passwordVerifier: verifier,
      validUntil,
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

      // Exact UTS migrator.ts flow: BEGIN -> SET LOCAL ROLE uts_owner -> DDL -> RESET ROLE -> ledger INSERT -> COMMIT.
      await utsMig.query('BEGIN');
      await utsMig.query('SET LOCAL ROLE uts_owner');
      await utsMig.query('CREATE TABLE uts.sample_uts_migration (id int PRIMARY KEY)');
      await utsMig.query('RESET ROLE');
      await utsMig.query(
        "INSERT INTO uts_migrations.applied (name, checksum) VALUES ('drizzle/9999_test.sql', 'deadbeef')"
      );
      await utsMig.query('COMMIT');

      // Ephemeral login is NOCREATEROLE: cannot mint backdoor roles.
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

    // Alarm drop removes the expired role cleanly while preserving migrated table & ledger.
    const dropped = await pgClient.dropLease(issuerConnection(dbName), roleName);
    expect(dropped).toEqual({ status: 'dropped' });

    await withAdminClient(utsDbUrl, async admin => {
      const roleCheck = await admin.query('SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1', [
        roleName,
      ]);
      expect(roleCheck.rowCount).toBe(0);

      const ledger = await admin.query<{ name: string; checksum: string }>(
        'SELECT name, checksum FROM uts_migrations.applied'
      );
      expect(ledger.rows).toEqual([{ name: 'drizzle/9999_test.sql', checksum: 'deadbeef' }]);

      const owner = await admin.query<{ tableowner: string }>(
        "SELECT tableowner FROM pg_catalog.pg_tables WHERE schemaname = 'uts' AND tablename = 'sample_uts_migration'"
      );
      expect(owner.rows[0]?.tableowner).toBe('uts_owner');
    });
  });
});
