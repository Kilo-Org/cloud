import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import 'tsconfig-paths/register';

import {
  cleanupDbForTest,
  closeAllDrizzleConnections,
  Pool,
  Client,
  resetDbTouched,
  wasDbTouched,
} from '@kilocode/web-shared/lib/drizzle';
import { LEGACY_KILOCLAW_PRICE_VERSION } from '@kilocode/db';
import { kiloclaw_subscriptions } from '@kilocode/db/schema';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import {
  provisionComputeUsageChargePartitions,
  provisionEnkryptUsagePartitions,
  provisionExaUsageLogPartitions,
  provisionManualRequestLabelPartitions,
  provisionUsageDailyPartitions,
  provisionUsageHourlyPartitions,
} from '@/lib/usage-partitions';
import { provisionWebhookEventPartitions } from '@/lib/integrations/db/webhook-event-partitions';
import { existsSync, writeFileSync, mkdirSync } from 'fs';
import { join, resolve, sep } from 'path';
import { shutdownPosthog } from '@kilocode/web-shared/lib/posthog';

// Use a file-system flag to ensure this setup runs only once per worker across all test files
const getSetupFlagPath = (workerId: string) =>
  join(process.cwd(), '.tmp', `jest-worker-${workerId}-setup.flag`);

const isSetupCompleted = (workerId: string) => existsSync(getSetupFlagPath(workerId));
const markSetupCompleted = (workerId: string) => {
  const flagPath = getSetupFlagPath(workerId);
  mkdirSync(join(process.cwd(), '.tmp'), { recursive: true });
  writeFileSync(flagPath, 'completed');
};

// Existing tests use direct Drizzle inserts as fixtures. Default those fixtures to
// legacy pricing while keeping the database column default-free, so raw SQL and
// production writers still fail unless they set the price version explicitly.
(kiloclaw_subscriptions.kiloclaw_price_version as { defaultFn: () => string }).defaultFn = () =>
  LEGACY_KILOCLAW_PRICE_VERSION;

// apps/ai-gateway inlines this at build time (its next.config.mjs `env`), and
// its tests run in this suite, so they get the gateway's value.
if (expect.getState().testPath?.startsWith(resolve(__dirname, '../../../../ai-gateway') + sep)) {
  process.env.KILO_BROWSER_SESSIONS = 'disabled';
}

beforeAll(async () => {
  const workerId = getEnvVariable('JEST_WORKER_ID');
  if (!workerId) throw new Error('JEST_WORKER_ID environment variable is not set.');
  if (isSetupCompleted(workerId)) return;
  const originalUrl = getEnvVariable('POSTGRES_URL') ?? '';
  const url = new URL(originalUrl);
  const targetDbName = url.pathname.slice(1); // Remove leading slash
  const dbName = `${targetDbName}-${workerId}`;
  const testDbUrl = originalUrl.replace(/\/[^/]+$/, `/${dbName}`);

  const client = new Client({
    connectionString: originalUrl.replace('sslmode=require&', ''),
  });
  await client.connect();
  await client.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await client.query(`CREATE DATABASE "${dbName}"`);
  await client.end();

  const testPool = new Pool({
    connectionString: testDbUrl.replace('sslmode=require&', ''),
  });
  try {
    const testDb = drizzle(testPool);
    await migrate(testDb, { migrationsFolder: '../../packages/db/src/migrations' });

    // Production keeps this rolling window current via cron. Each Jest worker
    // starts from the static migration snapshot, so it needs the same window
    // before tests insert rows whose created_at defaults to now().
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

    const { errors: manualLabelErrors } = await provisionManualRequestLabelPartitions(testDb);
    if (manualLabelErrors.length > 0) {
      const [{ name, error }] = manualLabelErrors;
      throw new Error(`Failed to create manual request label partition ${name}`, { cause: error });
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
  } finally {
    await testPool.end();
  }
  // The setup pool migrated this worker's database before any test ran; that work does not
  // count as a test touching the database.
  resetDbTouched();

  // IMPORTANT: Update the environment variable for the current worker process.
  // We set it to the base URL (without worker ID) so that drizzle.ts can add the worker ID suffix
  process.env.POSTGRES_URL = originalUrl;

  markSetupCompleted(workerId);
}, 60000);

// Clear process-wide STS and WIF singleton caches between tests so files that rely on
// `jest.resetModules()` for per-test isolation do not inherit clients from earlier tests
// (without importing those modules eagerly before test-level `jest.mock(...)` calls).
afterEach(() => {
  globalThis.__kilocodeStsServiceTokenClients?.clear();
  globalThis.__kilocodeStsSecretBundleClients?.clear();
  globalThis.__kilocodeStsDeploymentIdentities?.clear();
  globalThis.__kiloVercelWifCaches?.accessTokenCache.clear();
  globalThis.__kiloVercelWifCaches?.inflightExchanges.clear();
});

afterAll(async () => {
  const posthogPromise = shutdownPosthog();
  // Pure unit tests never query Postgres, so their worker database is already clean. Skipping
  // cleanup saves hundreds of table locks, recursive scans, and VACUUM passes per shard.
  if (wasDbTouched()) {
    try {
      await cleanupDbForTest();
    } finally {
      resetDbTouched();
    }
  }
  await closeAllDrizzleConnections();
  await posthogPromise;
}, 10000);
