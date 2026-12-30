import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import 'tsconfig-paths/register';

import { resetDbTouched, wasDbTouched } from '@kilocode/web-shared/lib/db-touch';
import type * as DrizzleModule from '@kilocode/web-shared/lib/drizzle';
import type * as DbModule from '@kilocode/db';
import type * as DbSchema from '@kilocode/db/schema';
import type * as TemplateDbModule from './template-db';
import { existsSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve, sep } from 'path';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- shared CJS helper also loaded by timing-sequencer.cjs
const { isDbTestFile } = require('./db-test-detection.cjs') as {
  isDbTestFile: (testPath: string | undefined) => boolean;
};

const currentTestPath = expect.getState().testPath;
const needsDb = isDbTestFile(currentTestPath);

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

// Pure unit suites never load drizzle, the schema, template-db, or posthog-node: lazy-loading
// them only for DB suites keeps the shared setup lightweight for the thousands of suites that
// never touch Postgres.
const dbSetup = needsDb
  ? (() => {
      const drizzle = jest.requireActual<typeof DrizzleModule>('@kilocode/web-shared/lib/drizzle');
      const templateDb = jest.requireActual<typeof TemplateDbModule>('./template-db');
      const { LEGACY_KILOCLAW_PRICE_VERSION } = jest.requireActual<typeof DbModule>('@kilocode/db');
      const { kiloclaw_subscriptions } = jest.requireActual<typeof DbSchema>('@kilocode/db/schema');

      // Existing tests use direct Drizzle inserts as fixtures. Default those fixtures to
      // legacy pricing while keeping the database column default-free, so raw SQL and
      // production writers still fail unless they set the price version explicitly.
      // The schema column type does not surface its default factory.
      const priceVersionColumn = kiloclaw_subscriptions.kiloclaw_price_version as unknown as {
        defaultFn: () => string;
      };
      priceVersionColumn.defaultFn = () => LEGACY_KILOCLAW_PRICE_VERSION;

      return { drizzle, templateDb };
    })()
  : null;

// apps/ai-gateway inlines this at build time (its next.config.mjs `env`), and
// its tests run in this suite, so they get the gateway's value.
if (expect.getState().testPath?.startsWith(resolve(__dirname, '../../../../ai-gateway') + sep)) {
  process.env.KILO_BROWSER_SESSIONS = 'disabled';
}

if (dbSetup) {
  const { drizzle, templateDb } = dbSetup;
  beforeAll(async () => {
    const workerId = getEnvVariable('JEST_WORKER_ID');
    if (!workerId) throw new Error('JEST_WORKER_ID environment variable is not set.');
    if (isSetupCompleted(workerId)) return;
    const originalUrl = getEnvVariable('POSTGRES_URL') ?? '';
    await templateDb.ensureTemplateDatabase(originalUrl, getSetupFlagDir());

    const url = new URL(originalUrl);
    const targetDbName = url.pathname.slice(1); // Remove leading slash
    const templateName = templateDb.templateDbNameFor(targetDbName);
    const dbName = `${targetDbName}-${workerId}`;

    const client = new drizzle.Client({
      connectionString: originalUrl.replace('sslmode=require&', ''),
    });
    await client.connect();
    try {
      await templateDb.cloneWorkerDatabase({ adminClient: client, dbName, templateName });
    } finally {
      await client.end();
    }
    // The setup pool migrated this worker's database before any test ran; that work does not
    // count as a test touching the database.
    resetDbTouched();

    // IMPORTANT: Update the environment variable for the current worker process.
    // We set it to the base URL (without worker ID) so that drizzle.ts can add the worker ID suffix
    process.env.POSTGRES_URL = originalUrl;

    markSetupCompleted(workerId);
  }, 120000);
} else {
  // Pure unit suites skip template migration and worker DB cloning entirely. Reset touch state
  // before the file runs so afterAll can fail loud if an unannotated suite hits real Postgres.
  resetDbTouched();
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
  const posthogPromise = globalThis.__kilocodePosthogShutdown?.() ?? Promise.resolve();
  if (!dbSetup) {
    const touched = wasDbTouched();
    resetDbTouched();
    if (touched) {
      const closers = globalThis.__kilocodeDrizzleClosers;
      if (closers && closers.size > 0) {
        const snapshot = [...closers];
        closers.clear();
        await Promise.all(snapshot.map(close => close()));
      }
      await posthogPromise;
      throw new Error(
        `Pure Jest suite "${currentTestPath ?? 'unknown'}" attempted a real Postgres query without DB setup. ` +
          'Mock @kilocode/web-shared/lib/drizzle or add "// @jest-needs-db" at the top of the file.'
      );
    }
    await posthogPromise;
    return;
  }
  // DB-classified suites that never actually queried Postgres leave their worker database clean.
  if (wasDbTouched()) {
    try {
      await dbSetup.drizzle.cleanupDbForTest();
    } finally {
      resetDbTouched();
    }
  }
  await dbSetup.drizzle.closeAllDrizzleConnections();
  const remainingClosers = globalThis.__kilocodeDrizzleClosers;
  if (remainingClosers && remainingClosers.size > 0) {
    const snapshot = [...remainingClosers];
    remainingClosers.clear();
    await Promise.all(snapshot.map(close => close()));
  }
  await posthogPromise;
}, 10000);
