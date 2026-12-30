import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { KFactoryDatabase } from './database';
import { applyKFactoryMigrations } from './migrate';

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

function loopbackPostgresConfig(): pg.ClientConfig {
  const url = new URL(process.env.POSTGRES_URL ?? '');
  if (!LOOPBACK_HOSTS.includes(url.hostname)) {
    throw new Error('KFactory test databases require loopback PostgreSQL');
  }
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: url.port ? Number(url.port) : 5432,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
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

function templateReadyFlagPath(workerId: string): string | undefined {
  const flagDir = process.env.KILO_JEST_SETUP_TMP_DIR;
  return flagDir ? join(flagDir, `kfactory-template-${workerId}.flag`) : undefined;
}

async function prepareTemplateDatabase(config: pg.ClientConfig, workerId: string): Promise<void> {
  const templateName = templateDatabaseNameFor(workerId);
  const flagPath = templateReadyFlagPath(workerId);
  const admin = new pg.Client({ ...config, database: 'postgres', query_timeout: 0 });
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
      // Reuse an existing template only when no run-scoped flag proves it was prepared in an
      // earlier run; persistent local Postgres must not serve a template with stale migrations.
      const reusable = exists && (flagPath === undefined || existsSync(flagPath));
      if (reusable) return;
      if (exists) {
        await admin.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(templateName)} WITH (FORCE)`);
      }
      await admin.query(`CREATE DATABASE ${quoteIdentifier(templateName)}`);
      const migrationClient = new pg.Client({
        ...config,
        database: templateName,
        query_timeout: 0,
      });
      await migrationClient.connect();
      try {
        await applyKFactoryMigrations(migrationClient);
      } finally {
        await migrationClient.end();
      }
      if (flagPath) {
        mkdirSync(dirname(flagPath), { recursive: true });
        writeFileSync(flagPath, 'ready');
      }
    } finally {
      try {
        await admin.query(
          "SELECT pg_advisory_unlock(hashtext('kfactory_test_template_' || $1))",
          [workerId]
        );
      } catch {
        // Closing the admin client also releases the session advisory lock.
      }
    }
  } finally {
    await admin.end();
  }
}

function ensureTemplateDatabase(config: pg.ClientConfig, workerId: string): Promise<void> {
  const key = `${workerId}|${config.host}|${config.port}`;
  let pending = templatePromises.get(key);
  if (!pending) {
    pending = prepareTemplateDatabase(config, workerId);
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
  const config = loopbackPostgresConfig();
  const workerId = requireWorkerId();
  const templateName = templateDatabaseNameFor(workerId);
  await ensureTemplateDatabase(config, workerId);

  const databaseName = `${prefix}_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ ...config, database: 'postgres', query_timeout: 0 });
  await admin.connect();
  try {
    await cloneTemplateDatabase(admin, databaseName, templateName);
  } finally {
    await admin.end();
  }

  const pool = new pg.Pool({ ...config, database: databaseName });
  pool.on('error', () => console.error('Idle KFactory test connection failed'));
  const db = drizzle(pool);
  const cleanup = async () => {
    await pool.end();
    const dropAdmin = new pg.Client({ ...config, database: 'postgres', query_timeout: 0 });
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
