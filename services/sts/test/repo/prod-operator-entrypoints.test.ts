import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  PgDbMigrationClient,
  buildMigrationConnectionUrl,
  newMigrationRoleName,
  type DbMigrationIssuerConnection,
  type DbMigrationTargetConfig,
} from '../../src/db-migration-leases/postgres';
import { randomPostgresPassword, scramVerifier } from '@kilocode/worker-utils';
import { repoRoot, serviceRoot } from './repo';

/**
 * End-to-end proof that `scripts/prod-operator/run.mjs` drives the four real entrypoints against
 * real PostgreSQL 15.14 with a real STS-shaped lease issued through `setup-lease-issuer-app.sql`.
 *
 * Every run is the production command: the runner spawns `pnpm`, which spawns the real script.
 * A `kilo_ro_*` / `kilo_op_*` login holds only its own direct grants and zero role memberships.
 */
const PG15_SUPER_URL = process.env.DB_MIGRATION_LEASE_PG15_URL;
const NONSUPER_POSTGRES_PASSWORD = randomBytes(24).toString('base64url');
const WEB_RUNTIME_PASSWORD = randomBytes(24).toString('base64url');
const ISSUER_PASSWORD = randomBytes(32).toString('base64url');
const DB_NAME = 'prod_operator_entrypoints_test';
const CUTOFF = '2026-06-01T00:00:00.000Z';
const PRE_CUTOFF = '2026-01-01T00:00:00.000Z';
const POST_CUTOFF = '2026-07-01T00:00:00.000Z';

const bulkRevokeMocks = vi.hoisted(() => ({
  execute: vi.fn(),
  transaction: vi.fn(),
  invalidateDeviceSession: vi.fn(),
  enqueueCloses: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    execute: bulkRevokeMocks.execute,
    transaction: bulkRevokeMocks.transaction,
  },
}));
vi.mock('@kilocode/web-shared/lib/auth/device-session-cache', () => ({
  invalidateDeviceSession: bulkRevokeMocks.invalidateDeviceSession,
}));
vi.mock('@kilocode/db/device-session-realtime-outbox', () => ({
  DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS: ['session-ingest', 'event-service'],
  enqueueDeviceSessionRealtimeCloses: bulkRevokeMocks.enqueueCloses,
}));
vi.mock('../../../../apps/web/src/lib/auth/device-session-realtime', () => ({
  accumulateUnconfirmedDeviceClosures: vi.fn(),
  closeDeviceSessionRealtimeConnections: vi.fn(),
  emptyUnconfirmedDeviceClosures: vi.fn(() => ({ 'session-ingest': 0, 'event-service': 0 })),
}));

type BulkRevokeModule = {
  revokeAllLiveDeviceSessions(params: {
    createdBefore: Date;
    batchSize?: number;
    realtimeClose?: 'send' | 'enqueue' | 'skip';
  }): Promise<{ revoked: number; batches: number; realtimeClosesEnqueued: number }>;
};

describe('bulk device session revocation delivery cleanup', () => {
  it('clears legacy delivery rows for revoked accounts and keeps UTS-owned and retired rows', async () => {
    bulkRevokeMocks.execute.mockReset();
    bulkRevokeMocks.invalidateDeviceSession.mockReset();
    const modulePath = fileURLToPath(
      new URL('../../../../apps/web/src/lib/auth/revoke-all-device-sessions.ts', import.meta.url)
        .href
    );
    const { revokeAllLiveDeviceSessions } = (await import(
      /* @vite-ignore */ modulePath
    )) as BulkRevokeModule;
    bulkRevokeMocks.execute
      .mockResolvedValueOnce({ rows: [{ id: 'session-1', kilo_user_id: 'user-1' }] })
      .mockResolvedValue({ rows: [] });

    const result = await revokeAllLiveDeviceSessions({
      createdBefore: new Date('2026-06-01T00:00:00.000Z'),
      batchSize: 500,
      realtimeClose: 'skip',
    });

    expect(result).toMatchObject({ revoked: 1, batches: 1, realtimeClosesEnqueued: 0 });
    expect(bulkRevokeMocks.invalidateDeviceSession).toHaveBeenCalledWith('session-1');
    expect(bulkRevokeMocks.execute).toHaveBeenCalledTimes(2);
    const statement = new PgDialect()
      .sqlToQuery(bulkRevokeMocks.execute.mock.calls[0]?.[0] as SQL)
      .sql.replace(/\s+/g, ' ');
    expect(statement).toContain('UPDATE device_sessions');
    expect(statement).toContain(
      'DELETE FROM user_push_tokens WHERE user_id IN (SELECT kilo_user_id FROM revoked_rows) AND uts_sid IS NULL'
    );
    expect(statement).toContain(
      'DELETE FROM user_activity_tokens WHERE user_id IN (SELECT kilo_user_id FROM revoked_rows) AND uts_sid IS NULL AND grant_id IS NULL AND retired_at IS NULL'
    );
  });
});

type PsqlConnection = {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
};

type IssuedLease = {
  roleName: string;
  password: string;
  target: 'app-readonly' | 'app-dml';
  statementTimeoutMs: number;
  url: string;
};

type OperatorSummary = {
  parseStatus?: string;
  result?: Record<string, unknown> | null;
  [key: string]: unknown;
};

type OperatorRun = {
  status: number | null;
  stdout: string;
  stderr: string;
  summary: OperatorSummary | null;
};

function runPsqlFile(
  conn: PsqlConnection,
  sqlFile: string,
  extraVars: Record<string, string> = {}
) {
  const args = ['-v', 'ON_ERROR_STOP=1'];
  for (const [key, value] of Object.entries(extraVars)) args.push('-v', `${key}=${value}`);
  args.push('-f', sqlFile);
  return execFileSync('psql', args, {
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

describe.skipIf(!PG15_SUPER_URL)(
  'Production operator entrypoints on PostgreSQL 15.14 with real STS-leased logins',
  () => {
    it('runs all four scripts through the real runner and leased logins', async () => {
      const superHref = PG15_SUPER_URL!;
      const superUrl = new URL(superHref);
      const host = superUrl.hostname;
      const port = Number(superUrl.port || '5432');
      const pgClient = new PgDbMigrationClient();

      const dbUrl = (user: string, password: string, database: string) =>
        `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${database}`;
      const psqlConn = (database: string): PsqlConnection => ({
        host,
        port,
        database,
        user: 'postgres',
        password: NONSUPER_POSTGRES_PASSWORD,
      });
      const issuerConn = (database: string): DbMigrationIssuerConnection => ({
        mode: 'direct',
        host,
        port,
        database,
        user: 'kilo_lease_issuer',
        password: ISSUER_PASSWORD,
      });
      const directTarget = (database: string): DbMigrationTargetConfig => ({
        mode: 'direct',
        host,
        port,
        database,
        user: 'kilo_lease_issuer',
        passwordSecret: 'DB_MIGRATION_ISSUER_APP_PASSWORD',
        sslMode: 'disable',
      });

      // --- Fixture: a production-shaped app database with the four scripts' tables. ---
      await withClient(superHref, async superAdmin => {
        const version = await superAdmin.query<{ v: number }>(
          "SELECT current_setting('server_version_num')::int AS v"
        );
        expect(Math.floor((version.rows[0]?.v ?? 0) / 10000)).toBe(15);

        await superAdmin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
        for (const leftover of [
          'mig_lease_app_pg15_test',
          'mig_lease_app_pg17_test',
          'mig_lease_uts_supa_test',
        ]) {
          await superAdmin.query(`DROP DATABASE IF EXISTS ${leftover} WITH (FORCE)`);
        }
        await superAdmin.query('DROP ROLE IF EXISTS kilocode_web');
        await superAdmin.query('DROP ROLE IF EXISTS kilocode_app');
        await superAdmin.query('DROP ROLE IF EXISTS kilo_operator_readonly');
        await superAdmin.query('DROP ROLE IF EXISTS kilo_operator_dml');

        const { rows } = await superAdmin.query<{ superuser: boolean; exists: boolean }>(`
            SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') AS exists,
                   COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = 'postgres'), false) AS superuser
          `);
        if (rows[0]?.superuser) {
          throw new Error(
            'Bootstrap URL must use a separate superuser so `postgres` is a non-superuser'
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

        await superAdmin.query('CREATE ROLE kilocode_app NOLOGIN');
        await superAdmin.query('GRANT kilocode_app TO postgres');
        await superAdmin.query(`CREATE ROLE kilocode_web LOGIN PASSWORD '${WEB_RUNTIME_PASSWORD}'`);
        await superAdmin.query('GRANT kilocode_app TO kilocode_web');
        await superAdmin.query("ALTER ROLE kilocode_web SET role = 'kilocode_app'");
        await superAdmin.query('ALTER ROLE kilocode_web SET search_path = public');
        await superAdmin.query(`CREATE DATABASE ${DB_NAME} OWNER postgres`);
      });

      const appPgUrl = dbUrl('postgres', NONSUPER_POSTGRES_PASSWORD, DB_NAME);

      await withClient(appPgUrl, async admin => {
        await admin.query(`GRANT CREATE ON DATABASE ${DB_NAME} TO kilocode_app`);
        await admin.query('GRANT USAGE, CREATE ON SCHEMA public TO kilocode_app');
        await admin.query('SET ROLE kilocode_app');
        await admin.query('CREATE SCHEMA drizzle');
        await admin.query(`
            CREATE TABLE drizzle.__drizzle_migrations (
              id SERIAL PRIMARY KEY,
              hash text NOT NULL,
              created_at bigint
            )
          `);
        await admin.query(
          "INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('baseline', 1)"
        );
        await admin.query(`
            CREATE TABLE public.kilocode_users (
              id text PRIMARY KEY,
              google_user_email text NOT NULL,
              blocked_reason text,
              is_bot boolean NOT NULL DEFAULT false
            )
          `);
        await admin.query(`
            CREATE TABLE public.organizations (
              id uuid PRIMARY KEY,
              name text NOT NULL,
              created_at timestamptz NOT NULL,
              updated_at timestamptz NOT NULL DEFAULT now(),
              free_trial_end_at timestamptz,
              deleted_at timestamptz,
              parent_organization_id uuid
            )
          `);
        await admin.query(`
            CREATE TABLE public.organization_memberships (
              organization_id uuid NOT NULL,
              kilo_user_id text NOT NULL,
              role text NOT NULL
            )
          `);
        await admin.query(`
            CREATE TABLE public.auto_routing_custom_routers (
              id uuid PRIMARY KEY,
              owned_by_organization_id uuid,
              owned_by_user_id text,
              slug text NOT NULL,
              legacy_pool boolean NOT NULL DEFAULT false
            )
          `);
        await admin.query(`
            CREATE TABLE public.device_sessions (
              id uuid PRIMARY KEY,
              kilo_user_id text NOT NULL,
              device_auth_request_id uuid,
              created_at timestamptz NOT NULL,
              revoked_at timestamptz,
              revoked_reason text
            )
          `);
        await admin.query(`
            CREATE TABLE public.device_refresh_tokens (
              token_hash text PRIMARY KEY,
              device_session_id uuid NOT NULL,
              expires_at timestamptz NOT NULL,
              created_at timestamptz NOT NULL
            )
          `);
        await admin.query(`
            CREATE TABLE public.user_push_tokens (
              id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
              user_id text NOT NULL REFERENCES public.kilocode_users(id) ON DELETE CASCADE,
              token text NOT NULL,
              platform text NOT NULL,
              app_version text,
              locale text,
              uts_sid text,
              created_at timestamptz NOT NULL DEFAULT now(),
              updated_at timestamptz NOT NULL DEFAULT now()
            )
          `);
        await admin.query(`
            CREATE TABLE public.user_activity_tokens (
              id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
              user_id text NOT NULL REFERENCES public.kilocode_users(id) ON DELETE CASCADE,
              token text NOT NULL,
              kind text NOT NULL,
              platform text NOT NULL,
              organization_id text,
              session_id text,
              grant_id text,
              grant_revision bigint,
              grant_expires_at timestamptz,
              retired_at timestamptz,
              operation_sequence bigint NOT NULL DEFAULT 0,
              uts_sid text,
              created_at timestamptz NOT NULL DEFAULT now(),
              updated_at timestamptz NOT NULL DEFAULT now(),
              superseded_at timestamptz
            )
          `);
        await admin.query(`
            CREATE TABLE public.device_session_realtime_closes (
              id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
              kilo_user_id text NOT NULL,
              device_session_id uuid,
              receiver text NOT NULL CHECK (receiver IN ('session-ingest', 'event-service')),
              status text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'sending', 'delivered', 'failed')),
              attempts integer NOT NULL DEFAULT 0,
              next_attempt_at timestamptz,
              claimed_at timestamptz,
              last_error text,
              created_at timestamptz NOT NULL DEFAULT now(),
              delivered_at timestamptz
            )
          `);
        await admin.query(`
            CREATE UNIQUE INDEX uq_device_session_realtime_closes_active_close
              ON public.device_session_realtime_closes
                (receiver, kilo_user_id, coalesce(device_session_id, '00000000-0000-0000-0000-000000000000'::uuid))
              WHERE status IN ('pending', 'sending')
          `);
        await admin.query(`
            CREATE TABLE public.organization_membership_removals (
              id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
              organization_id uuid NOT NULL,
              kilo_user_id text NOT NULL,
              removed_at timestamptz NOT NULL,
              previous_role text NOT NULL DEFAULT 'member'
            )
          `);

        await admin.query(
          `INSERT INTO public.kilocode_users (id, google_user_email)
             VALUES ('user-legacy', 'ops@example.test'),
                    ('user-removed', 'removed@example.test')`
        );
        const organizationId = randomUUID();
        const backfillOrganizationId = randomUUID();
        await admin.query(
          `INSERT INTO public.organizations (id, name, created_at, free_trial_end_at)
             VALUES ($1, 'Legacy Pool Org', '2026-01-01T00:00:00Z', NULL),
                    ($2, 'Backfill Already Set', '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')`,
          [organizationId, backfillOrganizationId]
        );
        await admin.query(
          `INSERT INTO public.organization_memberships (organization_id, kilo_user_id, role)
             VALUES ($1, 'user-legacy', 'owner')`,
          [organizationId]
        );
        await admin.query(
          `INSERT INTO public.organization_membership_removals
               (organization_id, kilo_user_id, removed_at, previous_role)
             VALUES ($1, 'user-legacy', $3, 'member'),
                    ($1, 'user-removed', $3, 'member'),
                    ($2, 'user-legacy', $4, 'member')`,
          [organizationId, backfillOrganizationId, PRE_CUTOFF, POST_CUTOFF]
        );
        await admin.query(
          `INSERT INTO public.organization_memberships (organization_id, kilo_user_id, role)
             VALUES ($1, 'user-legacy', 'member')`,
          [backfillOrganizationId]
        );
        await admin.query(
          `INSERT INTO public.auto_routing_custom_routers
               (id, owned_by_organization_id, owned_by_user_id, slug, legacy_pool)
             VALUES (gen_random_uuid(), $1, NULL, 'legacy-pool', true)`,
          [organizationId]
        );
        const preSession = randomUUID();
        const postSession = randomUUID();
        await admin.query(
          `INSERT INTO public.device_sessions (id, kilo_user_id, created_at)
             VALUES ($1, 'user-legacy', $3), ($2, 'user-legacy', $4)`,
          [preSession, postSession, PRE_CUTOFF, POST_CUTOFF]
        );
        await admin.query(
          `INSERT INTO public.device_refresh_tokens (token_hash, device_session_id, expires_at, created_at)
             VALUES ('hash-pre', $1, '2027-01-01T00:00:00Z', $2)`,
          [preSession, PRE_CUTOFF]
        );
        await admin.query(`
          INSERT INTO public.user_push_tokens (user_id, token, platform, uts_sid) VALUES
            ('user-legacy', 'legacy-push', 'ios', NULL),
            ('user-legacy', 'grant-push', 'ios', 'sid-grant'),
            ('user-removed', 'bystander-push', 'ios', NULL)
        `);
        await admin.query(`
          INSERT INTO public.user_activity_tokens
            (user_id, token, kind, platform, grant_id, retired_at, operation_sequence, uts_sid)
             VALUES
            ('user-legacy', 'legacy-activity', 'ios_activity', 'ios', NULL, NULL, 0, NULL),
            ('user-legacy', 'retired-widget', 'ios_widget', 'ios', NULL, '2026-11-01T00:00:00Z', 2, NULL),
            ('user-legacy', 'grant-widget', 'ios_widget', 'ios', 'grant-1', NULL, 0, NULL),
            ('user-legacy', 'grant-activity', 'ios_activity', 'ios', NULL, NULL, 0, 'sid-grant')
        `);
        await admin.query('RESET ROLE');
      });

      // Cluster shape: the only connectable database is this one and the templates.
      await withClient(superHref, async superAdmin => {
        const { rows } = await superAdmin.query<{ datname: string }>(
          `SELECT datname FROM pg_catalog.pg_database
             WHERE NOT datistemplate AND datallowconn AND datname <> $1`,
          [DB_NAME]
        );
        for (const row of rows) {
          await superAdmin.query(`REVOKE CONNECT ON DATABASE "${row.datname}" FROM PUBLIC`);
        }
      });

      runPsqlFile(psqlConn(DB_NAME), join(serviceRoot, 'sql', 'setup-lease-issuer-app.sql'), {
        migration_role: 'kilocode_app',
      });

      const issued: Array<{ roleName: string }> = [];
      const issueLease = async (
        target: 'app-readonly' | 'app-dml',
        statementTimeoutMs: number,
        validUntil: Date
      ): Promise<IssuedLease> => {
        const roleName = newMigrationRoleName(String(Date.now()).slice(-8), target);
        const password = randomPostgresPassword();
        const created = await pgClient.createLease(issuerConn(DB_NAME), {
          roleName,
          passwordVerifier: await scramVerifier(password),
          validUntil,
          target,
          statementTimeoutMs,
        });
        expect(created).toEqual({ status: 'ok' });
        issued.push({ roleName });
        return {
          roleName,
          password,
          target,
          statementTimeoutMs,
          url: buildMigrationConnectionUrl(directTarget(DB_NAME), roleName, password),
        };
      };

      const expiresAt = new Date(Date.now() + 20 * 60 * 1000);
      const checkLease = await issueLease('app-readonly', 5_000, expiresAt);
      const readLease = await issueLease('app-readonly', 120_000, expiresAt);
      const writeLease = await issueLease('app-dml', 120_000, expiresAt);

      const runnerTemp = mkdtempSync(join(tmpdir(), 'prod-operator-e2e-'));
      const stepSummary = join(runnerTemp, 'step-summary.md');
      writeFileSync(stepSummary, '');
      const summaryPath = join(runnerTemp, 'operator-run-summary.json');

      const leaseEnv = (lease: IssuedLease, ttlSeconds: number): Record<string, string> => ({
        DATABASE_URL: lease.url,
        DB_LEASE_ID: randomUUID(),
        DB_LEASE_TARGET: lease.target,
        DB_LEASE_ROLE_NAME: lease.roleName,
        DB_LEASE_EXPIRES_AT: expiresAt.toISOString(),
        DB_LEASE_TTL_SECONDS: String(ttlSeconds),
        DB_LEASE_STATEMENT_TIMEOUT_MS: String(lease.statementTimeoutMs),
        RUNNER_TEMP: runnerTemp,
        GITHUB_STEP_SUMMARY: stepSummary,
      });

      const operatorArgs = (
        scriptId: string,
        mode: 'dry-run' | 'apply',
        lane: 'read' | 'write',
        argsJson: string,
        statementTimeoutMs: number,
        ttlSeconds: number
      ) => [
        '--script-id',
        scriptId,
        '--mode',
        mode,
        '--lane',
        lane,
        '--args-json',
        argsJson,
        '--statement-timeout-ms',
        String(statementTimeoutMs),
        '--lease-ttl-seconds',
        String(ttlSeconds),
        '--reason',
        'operator entrypoint integration test',
        '--job-deadline-ms',
        String(Date.now() + 20 * 60 * 1000),
        '--summary-file',
        summaryPath,
      ];

      const runOperator = (args: string[], env: Record<string, string>): OperatorRun => {
        rmSync(summaryPath, { force: true });
        try {
          execFileSync(
            process.execPath,
            [join(repoRoot, 'scripts', 'prod-operator', 'run.mjs'), ...args],
            {
              cwd: repoRoot,
              encoding: 'utf8',
              env: { ...process.env, ...env },
              timeout: 5 * 60 * 1000,
            }
          );
        } catch (error) {
          const failed = error as { status?: number; stdout?: string; stderr?: string };
          const summary = existsSync(summaryPath)
            ? (JSON.parse(readFileSync(summaryPath, 'utf8')) as OperatorSummary)
            : null;
          return {
            status: failed.status ?? 1,
            stdout: failed.stdout ?? '',
            stderr: failed.stderr ?? '',
            summary,
          };
        }
        const summary = existsSync(summaryPath)
          ? (JSON.parse(readFileSync(summaryPath, 'utf8')) as OperatorSummary)
          : null;
        return { status: 0, stdout: '', stderr: '', summary };
      };

      try {
        // 1. Read-only startup probe in the read lane with a 5s statement timeout.
        const check = runOperator(
          operatorArgs('check-production-db-startup', 'dry-run', 'read', '[]', 5_000, 900),
          leaseEnv(checkLease, 900)
        );
        expect(check.status, check.stderr).toBe(0);
        expect(check.summary?.parseStatus).toBe('parsed');
        expect(check.summary?.result).toEqual({ checkPassed: true });

        // 2. Notification dry run in the read lane; the runner allocates and deletes its state dir.
        const cutoverAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
        const notify = runOperator(
          operatorArgs(
            'notify-auto-routing-pool-users-dry-run',
            'dry-run',
            'read',
            JSON.stringify(['--cutover-at', cutoverAt]),
            120_000,
            900
          ),
          leaseEnv(readLease, 900)
        );
        expect(notify.status, notify.stderr).toBe(0);
        expect(notify.summary?.parseStatus).toBe('parsed');
        expect(notify.summary?.result).toMatchObject({
          mode: 'dry-run',
          cutoverAt,
          recipients: 1,
          routers: 1,
          unreachable: 0,
          sent: 0,
          skipped: 0,
          notSent: 0,
          ambiguous: 0,
          remaining: 1,
          failed: 0,
          followupRequired: 0,
        });
        expect(
          readdirSync(runnerTemp).filter(name => name.startsWith('prod-operator-state-'))
        ).toEqual([]);

        // 3. Device-session revocation: dry run changes nothing, apply reaches only pre-cutoff rows.
        const revokeArgs = (mode: 'dry-run' | 'apply', lane: 'read' | 'write') =>
          operatorArgs(
            'revoke-device-sessions-for-secret-rotation',
            mode,
            lane,
            JSON.stringify([`--created-before=${CUTOFF}`]),
            120_000,
            900
          );
        const revokeDry = runOperator(revokeArgs('dry-run', 'read'), leaseEnv(readLease, 900));
        expect(revokeDry.status, revokeDry.stderr).toBe(0);
        expect(revokeDry.summary?.result).toMatchObject({
          mode: 'dry-run',
          createdBefore: CUTOFF,
          liveSessionsBefore: 1,
          appSessionsBefore: 1,
          deviceAuthSessionsBefore: 0,
        });

        await withClient(appPgUrl, async admin => {
          const sessions = await admin.query<{ revoked: string }>(
            `SELECT count(*)::text AS revoked FROM public.device_sessions WHERE revoked_at IS NOT NULL`
          );
          expect(sessions.rows[0]?.revoked).toBe('0');
          // The read-lane dry run must leave every legacy delivery row in place.
          const pushes = await admin.query<{ token: string }>(
            'SELECT token FROM public.user_push_tokens ORDER BY token'
          );
          expect(pushes.rows.map(row => row.token)).toEqual([
            'bystander-push',
            'grant-push',
            'legacy-push',
          ]);
          const activities = await admin.query<{ token: string }>(
            'SELECT token FROM public.user_activity_tokens ORDER BY token'
          );
          expect(activities.rows.map(row => row.token)).toEqual([
            'grant-activity',
            'grant-widget',
            'legacy-activity',
            'retired-widget',
          ]);
        });

        const revokeApply = runOperator(revokeArgs('apply', 'write'), leaseEnv(writeLease, 900));
        expect(revokeApply.status, revokeApply.stderr).toBe(0);
        expect(revokeApply.summary?.result).toMatchObject({
          mode: 'apply',
          createdBefore: CUTOFF,
          liveSessionsBefore: 1,
          revokedTotal: 1,
          batches: 1,
          liveSessionsRemaining: 0,
          totalSecretRotationRevoked: 1,
          realtimeClosesEnqueued: 2,
          realtimeClosesPending: 2,
          realtimeClosesSending: 0,
          realtimeClosesFailed: 0,
        });

        await withClient(appPgUrl, async admin => {
          const sessions = await admin.query<{
            created_at: Date;
            revoked_at: Date | null;
            revoked_reason: string | null;
          }>(
            'SELECT created_at, revoked_at, revoked_reason FROM public.device_sessions ORDER BY created_at'
          );
          expect(sessions.rows.map(row => row.revoked_reason)).toEqual(['secret_rotation', null]);
          expect(sessions.rows[0]?.revoked_at).not.toBeNull();
          expect(sessions.rows[1]?.revoked_at).toBeNull();
          // Apply enqueues one durable realtime close per receiver for the
          // revoked session under the app-dml lease (the lease-issuer setup
          // grants every public table dynamically, so no allowlist change).
          const closes = await admin.query<{ receiver: string; status: string }>(
            'SELECT receiver, status FROM public.device_session_realtime_closes ORDER BY receiver'
          );
          expect(closes.rows).toEqual([
            { receiver: 'event-service', status: 'pending' },
            { receiver: 'session-ingest', status: 'pending' },
          ]);
          const pushes = await admin.query<{ token: string }>(
            'SELECT token FROM public.user_push_tokens ORDER BY token'
          );
          expect(pushes.rows.map(row => row.token)).toEqual(['bystander-push', 'grant-push']);
          const activities = await admin.query<{ token: string }>(
            'SELECT token FROM public.user_activity_tokens ORDER BY token'
          );
          expect(activities.rows.map(row => row.token)).toEqual([
            'grant-activity',
            'grant-widget',
            'retired-widget',
          ]);
        });

        // 4. Free-trial backfill in the write lane; exactly one null row is filled.
        const backfill = runOperator(
          operatorArgs('backfill-free-trial-end-at', 'apply', 'write', '[]', 120_000, 900),
          leaseEnv(writeLease, 900)
        );
        expect(backfill.status, `${backfill.stderr} ${JSON.stringify(backfill.summary)}`).toBe(0);
        expect(backfill.summary?.result).toEqual({
          alreadyComplete: false,
          backfilledOrganizations: 1,
        });
        await withClient(appPgUrl, async admin => {
          const rows = await admin.query<{
            name: string;
            free_trial_end_at: Date | null;
            created_at: Date;
          }>('SELECT name, free_trial_end_at, created_at FROM public.organizations ORDER BY name');
          expect(rows.rows).toHaveLength(2);
          const backfilled = rows.rows.find(row => row.name === 'Legacy Pool Org');
          const untouched = rows.rows.find(row => row.name === 'Backfill Already Set');
          expect(backfilled?.free_trial_end_at?.toISOString()).toBe('2026-01-15T00:00:00.000Z');
          expect(untouched?.free_trial_end_at?.toISOString()).toBe('2026-02-01T00:00:00.000Z');
        });

        // 5. Stale membership-removal tombstone cleanup: dry-run counts only, apply deletes only
        // pre-cutoff rows that have an active membership, keeping genuine removals and post-cutoff rows.
        const cleanupArgs = (mode: 'dry-run' | 'apply', lane: 'read' | 'write') =>
          operatorArgs(
            'cleanup-stale-membership-removals',
            mode,
            lane,
            JSON.stringify([`--removed-before=${CUTOFF}`]),
            120_000,
            900
          );
        const cleanupDry = runOperator(cleanupArgs('dry-run', 'read'), leaseEnv(readLease, 900));
        expect(cleanupDry.status, cleanupDry.stderr).toBe(0);
        expect(cleanupDry.summary?.result).toEqual({
          mode: 'dry-run',
          removedBefore: CUTOFF,
          staleRemovalsBefore: 1,
          affectedOrganizationsBefore: 1,
          deletedTotal: null,
          staleRemovalsRemaining: null,
        });

        const cleanupApply = runOperator(cleanupArgs('apply', 'write'), leaseEnv(writeLease, 900));
        expect(cleanupApply.status, cleanupApply.stderr).toBe(0);
        expect(cleanupApply.summary?.result).toEqual({
          mode: 'apply',
          removedBefore: CUTOFF,
          staleRemovalsBefore: 1,
          affectedOrganizationsBefore: 1,
          deletedTotal: 1,
          staleRemovalsRemaining: 0,
        });

        await withClient(appPgUrl, async admin => {
          const remaining = await admin.query<{ kilo_user_id: string; removed_at: Date }>(
            'SELECT kilo_user_id, removed_at FROM public.organization_membership_removals ORDER BY removed_at'
          );
          expect(remaining.rows.map(row => row.kilo_user_id)).toEqual([
            'user-removed',
            'user-legacy',
          ]);
          expect(remaining.rows[1]?.removed_at.toISOString()).toBe(POST_CUTOFF);
        });

        expect(stepSummary.length).toBeGreaterThan(0);
      } finally {
        rmSync(summaryPath, { force: true });
        for (const lease of issued) {
          await pgClient.dropLease(issuerConn(DB_NAME), lease.roleName).catch(() => undefined);
        }
        rmSync(runnerTemp, { recursive: true, force: true });
        await withClient(superHref, async superAdmin => {
          await superAdmin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
        });
      }
    }, 300_000);
  }
);
