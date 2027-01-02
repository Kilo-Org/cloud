import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import 'tsconfig-paths/register';

import { getTouchedDbNames, resetDbTouched, wasDbTouched } from '@kilocode/web-shared/lib/db-touch';
import type * as DrizzleModule from '@kilocode/web-shared/lib/drizzle';
import type * as DbModule from '@kilocode/db';
import type * as DbSchema from '@kilocode/db/schema';
import type * as TemplateDbModule from './template-db';
import { prepareWorkerDatabase, releaseWorkerDatabase } from './worker-db-handoff';
import { tmpdir } from 'os';
import { join, resolve, sep } from 'path';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- shared CJS helper also loaded by timing-sequencer.cjs
const { isDbTestFile, usesOwnPostgres } = require('./db-test-detection.cjs') as {
  isDbTestFile: (testPath: string | undefined) => boolean;
  usesOwnPostgres: (testPath: string | undefined) => boolean;
};

const currentTestPath = expect.getState().testPath;
const needsDb = isDbTestFile(currentTestPath);
const ownPostgres = !needsDb && usesOwnPostgres(currentTestPath);

// Worker handoff flags live outside the repo tree so setup never mutates apps/web
// (which invalidates @useblacksmith/jest caches).
const getSetupFlagDir = () =>
  process.env.KILO_JEST_SETUP_TMP_DIR || join(tmpdir(), `kilo-web-jest-${process.ppid}`);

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

let handoffContext:
  | { workerId: string; flagDir: string; cleanupConnectionString: string }
  | undefined;

if (dbSetup) {
  const { drizzle, templateDb } = dbSetup;
  beforeAll(async () => {
    const workerId = getEnvVariable('JEST_WORKER_ID');
    if (!workerId) throw new Error('JEST_WORKER_ID environment variable is not set.');
    const originalUrl = getEnvVariable('POSTGRES_URL') ?? '';
    const url = new URL(originalUrl);
    const targetDbName = url.pathname.slice(1);
    const workerDbName = `${targetDbName}-${workerId}`;
    const cleanupUrl = new URL(originalUrl);
    cleanupUrl.pathname = `/${workerDbName}`;
    const flagDir = getSetupFlagDir();

    // Drizzle reads the base URL and appends the worker suffix itself.
    process.env.POSTGRES_URL = originalUrl;

    await prepareWorkerDatabase({
      flagDir,
      workerId,
      ensureTemplateDatabase: () => templateDb.ensureTemplateDatabase(originalUrl, flagDir),
      cloneWorkerDatabase: async () => {
        const client = new drizzle.Client({
          connectionString: originalUrl.replace('sslmode=require&', ''),
        });
        await client.connect();
        try {
          await templateDb.cloneWorkerDatabase({
            adminClient: client,
            dbName: workerDbName,
            templateName: templateDb.templateDbNameFor(targetDbName),
          });
        } finally {
          await client.end();
        }
      },
    });
    handoffContext = {
      workerId,
      flagDir,
      cleanupConnectionString: cleanupUrl.toString(),
    };
    // Cloning or replacing the worker database before any test ran does not count as a test
    // touching the database.
    resetDbTouched();
  }, 120000);
} else {
  // Pure unit and @jest-own-postgres suites skip template migration and worker DB cloning
  // entirely. Reset touch state before the file runs so afterAll can fail loud if an unannotated
  // suite hits real Postgres or an own-Postgres suite touches the cloud database.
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

const OWN_POSTGRES_ALLOWED_DB_RE = /^(?:factory|kfactory)_/;

/**
 * Databases an own-Postgres suite may touch: the `postgres` maintenance database used to
 * create and drop its test databases, and its own `factory_*`/`kfactory_*` test databases.
 * Anything else (including the worker's cloud database, bare `factory`, or unknown targets)
 * fails the suite.
 */
function disallowedOwnPostgresDatabases(touchedNames: readonly string[]): string[] {
  const workerId = process.env.JEST_WORKER_ID;
  let workerCloudDatabase: string | undefined;
  try {
    const targetDbName = new URL(process.env.POSTGRES_URL ?? '').pathname.slice(1);
    if (workerId && targetDbName) workerCloudDatabase = `${targetDbName}-${workerId}`;
  } catch {
    workerCloudDatabase = undefined;
  }
  return touchedNames.filter(
    name =>
      name === '<unknown>' ||
      name === workerCloudDatabase ||
      (name !== 'postgres' && !OWN_POSTGRES_ALLOWED_DB_RE.test(name))
  );
}

afterAll(async () => {
  const posthogPromise = globalThis.__kilocodePosthogShutdown?.() ?? Promise.resolve();
  if (!dbSetup) {
    if (ownPostgres) {
      const touchedNames = [...getTouchedDbNames()];
      resetDbTouched();
      const disallowed = disallowedOwnPostgresDatabases(touchedNames);
      if (disallowed.length > 0) {
        const closers = globalThis.__kilocodeDrizzleClosers;
        if (closers && closers.size > 0) {
          const snapshot = [...closers];
          closers.clear();
          await Promise.all(snapshot.map(close => close()));
        }
        const names = disallowed.map(name => JSON.stringify(name)).join(', ');
        await posthogPromise;
        throw new Error(
          `Own-Postgres Jest suite "${currentTestPath ?? 'unknown'}" touched database(s) ${names}. ` +
            'Own-Postgres suites may only use the "postgres" maintenance database and ' +
            '"factory_*"/"kfactory_*" test databases.'
        );
      }
      await posthogPromise;
      return;
    }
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
  const context = handoffContext;
  if (!context) {
    await posthogPromise;
    return;
  }
  let hasReleaseError = false;
  let releaseError: unknown;
  try {
    await releaseWorkerDatabase({
      flagDir: context.flagDir,
      workerId: context.workerId,
      wasTouched: wasDbTouched,
      resetTouched: resetDbTouched,
      closeConnections: async () => {
        await dbSetup.drizzle.closeAllDrizzleConnections();
        const remainingClosers = globalThis.__kilocodeDrizzleClosers;
        if (remainingClosers && remainingClosers.size > 0) {
          const snapshot = [...remainingClosers];
          remainingClosers.clear();
          await Promise.all(snapshot.map(close => close()));
        }
      },
      cleanup: () =>
        dbSetup.drizzle.cleanupDbForTestWithFreshConnection(context.cleanupConnectionString),
    });
  } catch (error) {
    hasReleaseError = true;
    releaseError = error;
  }
  if (hasReleaseError) {
    await posthogPromise.catch(() => undefined);
    throw releaseError;
  }
  await posthogPromise;
}, 10000);
