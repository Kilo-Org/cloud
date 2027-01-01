import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { Client, Pool } from 'pg';
import { getPostgresErrorCode } from '../../lib/db-errors';
import {
  provisionComputeUsageChargePartitions,
  provisionEnkryptUsagePartitions,
  provisionExaUsageLogPartitions,
  provisionManualRequestLabelPartitions,
  provisionUsageDailyPartitions,
  provisionUsageHourlyPartitions,
} from '../../lib/usage-partitions';
import { provisionWebhookEventPartitions } from '../../lib/integrations/db/webhook-event-partitions';

export type TemplateAdminClient = Pick<Client, 'query'>;

type CloneWorkerDatabaseOptions = {
  adminClient: TemplateAdminClient;
  dbName: string;
  templateName: string;
  maxAttempts?: number;
};

type TestPartitionDb = Parameters<typeof provisionWebhookEventPartitions>[0];

const RETRY_BACKOFF_MS = [50, 150, 350, 700] as const;
const TEMPLATE_LOCKED_SQLSTATE = '55006';
const MISSING_DATABASE_SQLSTATE = '3D000';
const TEMPLATE_ADVISORY_LOCK_KEY = 734_209_181;
const TEMPLATE_READY_FLAG = 'jest-template-db-ready.flag';

export function templateDbNameFor(targetDbName: string): string {
  return `${targetDbName}-template`;
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function replaceDatabaseName(connectionString: string, dbName: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${dbName}`;
  return url.toString();
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const CI_POSTGRES_TURBO_SETTINGS = [
  'ALTER SYSTEM SET fsync = off',
  'ALTER SYSTEM SET synchronous_commit = off',
  'ALTER SYSTEM SET full_page_writes = off',
  'ALTER SYSTEM SET autovacuum = off',
  "ALTER SYSTEM SET checkpoint_timeout = '30min'",
  'SELECT pg_reload_conf()',
] as const;

export function isLoopbackPostgresUrl(connectionString: string): boolean {
  try {
    const hostname = new URL(connectionString).hostname.toLowerCase();
    return LOOPBACK_HOSTS.has(hostname);
  } catch {
    return false;
  }
}

/**
 * Ephemeral CI Postgres containers run on tmpfs and are discarded at job end.
 * Disabling durable WAL flushes and background autovacuum eliminates the
 * autovacuum snapshot contention and synchronous commit stalls that caused
 * 5s hook/test timeouts in `cleanupDbForTest` under 4-worker CI load.
 */
export async function tuneEphemeralCiPostgres(
  adminClient: TemplateAdminClient,
  connectionString: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<boolean> {
  // Strictly require GitHub Actions ephemeral service containers so a developer
  // running `CI=true` locally never mutates their persistent docker-compose Postgres.
  if (
    env.GITHUB_ACTIONS !== 'true' ||
    env.CI !== 'true' ||
    !isLoopbackPostgresUrl(connectionString)
  ) {
    return false;
  }
  for (const statement of CI_POSTGRES_TURBO_SETTINGS) {
    await adminClient.query(statement);
  }
  return true;
}

export async function migrateLocalDatabase(client: Client | Pool): Promise<void> {
  const db = drizzle(client);
  await migrate(db, { migrationsFolder: '../../packages/db/src/migrations' });
  // Isolated databases and test templates lack the production partition crons.
  await provisionTestPartitions(db);
}

async function provisionTestPartitions(testDb: TestPartitionDb): Promise<void> {
  const { errors: partitionErrors } = await provisionExaUsageLogPartitions(testDb);
  if (partitionErrors.length > 0) {
    const [{ name, error }] = partitionErrors;
    throw new Error(
      `Failed to create Exa usage log partition ${name}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const { errors: chargePartitionErrors } = await provisionComputeUsageChargePartitions(testDb);
  if (chargePartitionErrors.length > 0) {
    const [{ name, error }] = chargePartitionErrors;
    throw new Error(
      `Failed to create compute usage charge partition ${name}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const { errors: enkryptPartitionErrors } = await provisionEnkryptUsagePartitions(testDb);
  if (enkryptPartitionErrors.length > 0) {
    const [{ name, error }] = enkryptPartitionErrors;
    throw new Error(
      `Failed to create Enkrypt usage partition ${name}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  // Auto-routing turn fixtures use fixed December 2026 timestamps in addition to the current
  // month; provision both windows so label partitions exist regardless of when the template runs.
  for (const now of [new Date(), new Date('2026-12-01T00:00:00.000Z')]) {
    const { errors: manualLabelErrors } = await provisionManualRequestLabelPartitions(testDb, now);
    if (manualLabelErrors.length > 0) {
      const [{ name, error }] = manualLabelErrors;
      throw new Error(`Failed to create manual request label partition ${name}`, { cause: error });
    }
  }

  const { errors: usageHourlyPartitionErrors } = await provisionUsageHourlyPartitions(testDb);
  if (usageHourlyPartitionErrors.length > 0) {
    const [{ name, error }] = usageHourlyPartitionErrors;
    throw new Error(
      `Failed to create hourly usage partition ${name}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const { errors: usageDailyPartitionErrors } = await provisionUsageDailyPartitions(testDb);
  if (usageDailyPartitionErrors.length > 0) {
    const [{ name, error }] = usageDailyPartitionErrors;
    throw new Error(
      `Failed to create daily usage partition ${name}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const { errors: webhookPartitionErrors } = await provisionWebhookEventPartitions(testDb);
  if (webhookPartitionErrors.length > 0) {
    const [{ name, error }] = webhookPartitionErrors;
    throw new Error(
      `Failed to create webhook event partition ${name}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

export async function prepareTemplateDatabase(originalUrl: string): Promise<void> {
  const targetDbName = new URL(originalUrl).pathname.slice(1);
  const templateName = templateDbNameFor(targetDbName);
  const adminClient = new Client({
    connectionString: originalUrl.replace('sslmode=require&', ''),
  });
  await adminClient.connect();
  try {
    await tuneEphemeralCiPostgres(adminClient, originalUrl);
    await adminClient.query(
      `DROP DATABASE IF EXISTS ${quoteIdentifier(templateName)} WITH (FORCE)`
    );
    await adminClient.query(`CREATE DATABASE ${quoteIdentifier(templateName)}`);

    const templateUrl = replaceDatabaseName(originalUrl, templateName).replace(
      'sslmode=require&',
      ''
    );
    const testPool = new Pool({ connectionString: templateUrl });
    try {
      await migrateLocalDatabase(testPool);
    } finally {
      await testPool.end();
    }

    await adminClient.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
      [templateName]
    );
  } finally {
    await adminClient.end();
  }
}

/**
 * Prepare the template database at most once per Jest run across concurrent workers.
 * Uses a filesystem flag inside the run-scoped tmp dir plus a Postgres session advisory lock
 * so parallel DB workers serialize cleanly before running migrations and provisioning partitions.
 */
export async function ensureTemplateDatabase(originalUrl: string, flagDir: string): Promise<void> {
  const flagPath = join(flagDir, TEMPLATE_READY_FLAG);
  if (existsSync(flagPath)) return;

  const lockClient = new Client({
    connectionString: originalUrl.replace('sslmode=require&', ''),
  });
  await lockClient.connect();
  try {
    await lockClient.query('SELECT pg_advisory_lock($1)', [TEMPLATE_ADVISORY_LOCK_KEY]);
    try {
      if (existsSync(flagPath)) return;
      await prepareTemplateDatabase(originalUrl);
      mkdirSync(flagDir, { recursive: true });
      writeFileSync(flagPath, 'ready');
    } finally {
      // Never mask a prepareTemplateDatabase error or fail a completed setup on unlock;
      // closing lockClient also releases the session advisory lock automatically.
      await lockClient
        .query('SELECT pg_advisory_unlock($1)', [TEMPLATE_ADVISORY_LOCK_KEY])
        .catch(() => undefined);
    }
  } finally {
    await lockClient.end().catch(() => undefined);
  }
}

export async function cloneWorkerDatabase({
  adminClient,
  dbName,
  templateName,
  maxAttempts = 5,
}: CloneWorkerDatabaseOptions): Promise<void> {
  const quotedDbName = quoteIdentifier(dbName);
  const quotedTemplateName = quoteIdentifier(templateName);
  await adminClient.query(`DROP DATABASE IF EXISTS ${quotedDbName} WITH (FORCE)`);

  for (let attempt = 1; ; attempt++) {
    try {
      await adminClient.query(`CREATE DATABASE ${quotedDbName} TEMPLATE ${quotedTemplateName}`);
      return;
    } catch (error) {
      const code = getPostgresErrorCode(error);
      if (code === MISSING_DATABASE_SQLSTATE) {
        throw new Error(
          `Template database ${quotedTemplateName} does not exist; ensureTemplateDatabase must prepare it before cloning worker databases.`,
          { cause: error }
        );
      }
      if (code !== TEMPLATE_LOCKED_SQLSTATE) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Failed to clone database ${quotedDbName} from template ${quotedTemplateName} (SQLSTATE ${code ?? 'unknown'}): ${message}`,
          { cause: error }
        );
      }
      if (attempt >= maxAttempts) {
        throw new Error(
          `Failed to clone database ${quotedDbName} from template ${quotedTemplateName} after ${maxAttempts} attempts: template database is in use (SQLSTATE ${TEMPLATE_LOCKED_SQLSTATE}).`,
          { cause: error }
        );
      }
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, RETRY_BACKOFF_MS[Math.min(attempt - 1, RETRY_BACKOFF_MS.length - 1)]);
      await promise;
    }
  }
}
