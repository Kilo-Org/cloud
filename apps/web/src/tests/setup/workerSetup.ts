import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import 'tsconfig-paths/register';

import {
  cleanupDbForTest,
  closeAllDrizzleConnections,
  Client,
  registerLazyDbSetup,
  resetDbTouched,
  runAsInternalPgSetup,
  wasDbTouched,
} from '@kilocode/web-shared/lib/drizzle';
import { LEGACY_KILOCLAW_PRICE_VERSION } from '@kilocode/db';
import { kiloclaw_subscriptions } from '@kilocode/db/schema';
import { existsSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve, sep } from 'path';
import { shutdownPosthog } from '@kilocode/web-shared/lib/posthog';
import {
  cloneWorkerDatabase,
  ensureTemplateDatabase,
  shouldUseLazyTemplateDb,
  templateDbNameFor,
} from './template-db';

const getSetupFlagDir = () =>
  process.env.KILO_JEST_SETUP_TMP_DIR || join(tmpdir(), `kilo-web-jest-${process.ppid}`);

// Use a file-system flag outside the repo tree so setup runs once per worker
// without mutating apps/web (which invalidates @useblacksmith/jest caches).
const getSetupFlagPath = (workerId: string) =>
  join(getSetupFlagDir(), `jest-worker-${workerId}-setup.flag`);

const isSetupCompleted = (workerId: string) => existsSync(getSetupFlagPath(workerId));
const markSetupCompleted = (workerId: string) => {
  const flagDir = getSetupFlagDir();
  mkdirSync(flagDir, { recursive: true });
  writeFileSync(join(flagDir, `jest-worker-${workerId}-setup.flag`), 'completed');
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

const WORKER_DB_PROMISE = Symbol.for('kilocode.test.workerDbPromise');

function ensureWorkerDatabaseLazy(workerId: string, originalUrl: string): () => Promise<void> {
  return () => {
    if (isSetupCompleted(workerId)) {
      registerLazyDbSetup(undefined);
      return Promise.resolve();
    }
    const store = globalThis as Record<symbol, Promise<void> | undefined>;
    if (!store[WORKER_DB_PROMISE]) {
      store[WORKER_DB_PROMISE] = runAsInternalPgSetup(async () => {
        const flagDir = getSetupFlagDir();
        if (shouldUseLazyTemplateDb()) {
          await ensureTemplateDatabase(originalUrl, flagDir);
        }
        const url = new URL(originalUrl);
        const targetDbName = url.pathname.slice(1); // Remove leading slash
        const templateName = templateDbNameFor(targetDbName);
        const dbName = `${targetDbName}-${workerId}`;

        const client = new Client({
          connectionString: originalUrl.replace('sslmode=require&', ''),
        });
        await client.connect();
        try {
          await cloneWorkerDatabase({ adminClient: client, dbName, templateName });
        } finally {
          await client.end();
        }
        resetDbTouched();
        markSetupCompleted(workerId);
        registerLazyDbSetup(undefined);
      }).catch(error => {
        store[WORKER_DB_PROMISE] = undefined;
        throw error;
      });
    }
    return store[WORKER_DB_PROMISE];
  };
}

// Register lazy worker DB setup before any test file runs: pure unit test files (~92% of
// apps/web) never query Postgres and skip both template migration and worker DB cloning.
{
  const workerId = getEnvVariable('JEST_WORKER_ID');
  if (!workerId) throw new Error('JEST_WORKER_ID environment variable is not set.');
  const originalUrl = getEnvVariable('POSTGRES_URL') ?? '';
  // Keep POSTGRES_URL as the base URL (without worker ID) so drizzle.ts appends `-${workerId}`.
  process.env.POSTGRES_URL = originalUrl;
  if (isSetupCompleted(workerId) || !originalUrl) {
    registerLazyDbSetup(undefined);
  } else {
    registerLazyDbSetup(ensureWorkerDatabaseLazy(workerId, originalUrl));
  }
}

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
