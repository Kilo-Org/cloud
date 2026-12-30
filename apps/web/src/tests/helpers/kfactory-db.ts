import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { kfactoryPgConfig, type KFactoryDatabase } from '@/lib/kfactory/database';
import { applyKFactoryMigrations } from '@/lib/kfactory/migrate';

export type KFactoryTestDatabase = {
  databaseName: string;
  pool: pg.Pool;
  db: KFactoryDatabase & { $client: pg.Pool };
  cleanup: () => Promise<void>;
};

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const TEMPLATE_LOCKED_SQLSTATE = '55006';
const CLONE_MAX_ATTEMPTS = 5;
const CLONE_RETRY_BACKOFF_MS = [50, 150, 350, 700] as const;

const templatePromises = new Map<string, Promise<void>>();

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function postgresErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

function loopbackPostgresUrl(databaseName: string): URL {
  const url = new URL(process.env.POSTGRES_URL ?? '');
  if (!LOOPBACK_HOSTS.includes(url.hostname)) {
    throw new Error('KFactory test databases require loopback PostgreSQL');
  }
  url.pathname = `/${databaseName}`;
  return url;
}

function loopbackAdminConfig(): pg.ClientConfig {
  const url = loopbackPostgresUrl('postgres');
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: url.port ? Number(url.port) : 5432,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: 'postgres',
    query_timeout: 0,
  };
}

function requireWorkerId(): string {
  const workerId = process.env.JEST_WORKER_ID;
  if (!workerId) throw new Error('JEST_WORKER_ID environment variable is not set.');
  return workerId;
}

function templateDatabaseNameFor(workerId: string): string {
  return `kfactory_tpl_w${workerId}`;
}

function templateReadyFlagPath(workerId: string): string {
  // Always use a run-scoped flag directory (matching workerSetup.ts) so a persistent local
  // Postgres instance never reuses a stale template after migrations change across Jest runs.
  const flagDir =
    process.env.KILO_JEST_SETUP_TMP_DIR || join(tmpdir(), `kilo-web-jest-${process.ppid}`);
  return join(flagDir, `kfactory-template-${workerId}.flag`);
}

async function prepareTemplateDatabase(
  adminConfig: pg.ClientConfig,
  workerId: string
): Promise<void> {
  const templateName = templateDatabaseNameFor(workerId);
  const flagPath = templateReadyFlagPath(workerId);
  const admin = new pg.Client(adminConfig);
  await admin.connect();
  try {
    await admin.query("SELECT pg_advisory_lock(hashtext('kfactory_test_template_' || $1))", [
      workerId,
    ]);
    try {
      const existing = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [
        templateName,
      ]);
      const exists = (existing.rowCount ?? 0) > 0;
      const reusable = exists && existsSync(flagPath);
      if (reusable) return;
      if (exists) {
        await admin.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(templateName)} WITH (FORCE)`);
      }
      await admin.query(`CREATE DATABASE ${quoteIdentifier(templateName)}`);
      const migrationClient = new pg.Client({
        ...adminConfig,
        database: templateName,
        query_timeout: 0,
      });
      await migrationClient.connect();
      try {
        await applyKFactoryMigrations(migrationClient);
      } finally {
        await migrationClient.end();
      }
      mkdirSync(dirname(flagPath), { recursive: true });
      writeFileSync(flagPath, 'ready');
    } finally {
      try {
        await admin.query("SELECT pg_advisory_unlock(hashtext('kfactory_test_template_' || $1))", [
          workerId,
        ]);
      } catch {
        // Closing the admin client also releases the session advisory lock.
      }
    }
  } finally {
    await admin.end();
  }
}

function ensureTemplateDatabase(adminConfig: pg.ClientConfig, workerId: string): Promise<void> {
  const key = `${workerId}|${adminConfig.host}|${adminConfig.port}`;
  let pending = templatePromises.get(key);
  if (!pending) {
    pending = prepareTemplateDatabase(adminConfig, workerId);
    pending.catch(() => templatePromises.delete(key));
    templatePromises.set(key, pending);
  }
  return pending;
}

async function cloneTemplateDatabase(
  admin: pg.Client,
  databaseName: string,
  templateName: string
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await admin.query(
        `CREATE DATABASE ${quoteIdentifier(databaseName)} TEMPLATE ${quoteIdentifier(templateName)}`
      );
      return;
    } catch (error) {
      const code = postgresErrorCode(error);
      if (code !== TEMPLATE_LOCKED_SQLSTATE || attempt >= CLONE_MAX_ATTEMPTS) {
        throw new Error(
          `Failed to clone KFactory test database ${databaseName} from template ${templateName}`,
          { cause: error }
        );
      }
      const { promise, resolve } = Promise.withResolvers<void>();
      const backoffIndex = Math.min(attempt - 1, CLONE_RETRY_BACKOFF_MS.length - 1);
      setTimeout(resolve, CLONE_RETRY_BACKOFF_MS[backoffIndex]);
      await promise;
    }
  }
}

export async function createKFactoryTestDatabase(prefix: string): Promise<KFactoryTestDatabase> {
  const adminConfig = loopbackAdminConfig();
  const workerId = requireWorkerId();
  const templateName = templateDatabaseNameFor(workerId);
  await ensureTemplateDatabase(adminConfig, workerId);

  const databaseName = `${prefix}_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client(adminConfig);
  await admin.connect();
  try {
    await cloneTemplateDatabase(admin, databaseName, templateName);
  } finally {
    await admin.end();
  }

  // Keep production pool limits (max, query_timeout, idleTimeoutMillis, connectionTimeoutMillis)
  // via kfactoryPgConfig so concurrent-apply and racing-transition tests exercise real pool bounds.
  const pool = new pg.Pool({
    ...kfactoryPgConfig(loopbackPostgresUrl('factory').toString()),
    database: databaseName,
  });
  pool.on('error', () => console.error('Idle KFactory test connection failed'));
  const db = drizzle(pool);
  const cleanup = async () => {
    await pool.end();
    const dropAdmin = new pg.Client(adminConfig);
    await dropAdmin.connect();
    try {
      await dropAdmin.query(
        `DROP DATABASE IF EXISTS ${quoteIdentifier(databaseName)} WITH (FORCE)`
      );
    } finally {
      await dropAdmin.end();
    }
  };
  return { databaseName, pool, db, cleanup };
}
