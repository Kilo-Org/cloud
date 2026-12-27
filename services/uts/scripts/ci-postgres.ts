// Runs one UTS database suite against a job-private PostgreSQL 17.12 server.
//
// This is the warm-runner path for `uts-postgres`: it starts the private server from
// `scripts/ci/private-postgres.mjs`, bootstraps the non-superuser admin login and `uts` database with
// the `pg` client (as `scripts/local-db.sh up` does on the service-container path), runs the suite,
// and owns the postmaster lifecycle: it stops the postmaster it started and deletes the private
// directory on success, failure and cancellation.

import { spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  startPrivatePostgres,
  type PrivatePostgresSession,
} from '../../../scripts/ci/private-postgres.mjs';
import {
  DEFAULT_UTS_PG_PORT,
  LOCAL_ADMIN_DATABASE,
  LOCAL_ADMIN_HOST,
  LOCAL_ADMIN_PASSWORD,
  LOCAL_ADMIN_USER,
} from './local-postgres.ts';

const PACKAGE_FILTER = 'cloudflare-uts';
const ISSUANCE_SUITE = 'issuance-receipts';
const SUITES = [
  'identity-store-1',
  'identity-store-2',
  'identity-store-3',
  'identity-store-4',
  ISSUANCE_SUITE,
] as const;
type Suite = (typeof SUITES)[number];

const ISSUANCE_ROLE_PASSWORDS = [
  ['uts_app_a', 'uts-fixture-app'],
  ['uts_pat_a', 'uts-fixture-pat'],
  ['uts_reader_a', 'uts-fixture-reader'],
  ['uts_import', 'uts-fixture-import'],
] as const;

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url).href);
const suiteArg = process.argv[2];
if (!SUITES.includes(suiteArg as Suite)) {
  console.error(`usage: ci-postgres.ts <${SUITES.join(' | ')}>`);
  process.exit(2);
}
const suite = suiteArg as Suite;

function log(message: string): void {
  console.log(`[ci-postgres] ${message}`);
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(2)}s`;
}

function postgresUrl(user: string, password: string, port: number): string {
  return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${LOCAL_ADMIN_HOST}:${port}/${encodeURIComponent(LOCAL_ADMIN_DATABASE)}`;
}

let session: PrivatePostgresSession | undefined;
let starting: Promise<PrivatePostgresSession> | undefined;
let stopping: Promise<void> | undefined;
let activeChild: ChildProcess | undefined;
let activeChildExited: Promise<void> | undefined;
let terminationCode: number | undefined;

async function stopActiveChild(): Promise<void> {
  const child = activeChild;
  const exited = activeChildExited;
  if (child?.pid === undefined || exited === undefined) return;
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    // The child group already exited.
  }
  const finished = await Promise.race([exited.then(() => true), delay(10_000).then(() => false)]);
  if (!finished && child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // The child group exited between the check and the signal.
    }
    await Promise.race([exited, delay(2_000)]);
  }
}

async function stopSession(): Promise<void> {
  if (session === undefined) {
    if (stopping !== undefined) await stopping;
    return;
  }
  if (stopping === undefined) {
    const active = session;
    stopping = active.stop().finally(() => {
      if (session === active) session = undefined;
    });
  }
  await stopping;
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  if (terminationCode !== undefined) return Promise.resolve(terminationCode);
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const child = spawn(command, args, {
    cwd: repoRoot,
    env,
    stdio: 'inherit',
    detached: true,
  });
  activeChild = child;
  const exited = new Promise<void>(resolveExit => {
    child.once('exit', () => resolveExit());
    child.once('error', () => resolveExit());
  });
  activeChildExited = exited;
  child.once('error', error => {
    if (activeChild === child) {
      activeChild = undefined;
      activeChildExited = undefined;
    }
    reject(error);
  });
  child.once('exit', (code, signal) => {
    if (activeChild === child) {
      activeChild = undefined;
      activeChildExited = undefined;
    }
    if (terminationCode !== undefined) {
      resolve(terminationCode);
      return;
    }
    if (signal !== null) {
      resolve(128 + (os.constants.signals[signal] ?? 0));
      return;
    }
    resolve(code ?? 1);
  });
  return promise;
}

async function bootstrapAdmin(active: PrivatePostgresSession): Promise<void> {
  const client = new pg.Client({
    host: LOCAL_ADMIN_HOST,
    port: active.port,
    database: 'postgres',
    user: 'postgres',
    password: active.password,
    ssl: false,
    connectionTimeoutMillis: 10_000,
  });
  await client.connect();
  try {
    const role = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [
      LOCAL_ADMIN_USER,
    ]);
    if (role.rowCount === 0) {
      await client.query(
        `CREATE ROLE ${pg.escapeIdentifier(LOCAL_ADMIN_USER)} LOGIN CREATEROLE CREATEDB PASSWORD ${pg.escapeLiteral(LOCAL_ADMIN_PASSWORD)}`
      );
    }
    const database = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [
      LOCAL_ADMIN_DATABASE,
    ]);
    if (database.rowCount === 0) {
      await client.query(
        `CREATE DATABASE ${pg.escapeIdentifier(LOCAL_ADMIN_DATABASE)} OWNER ${pg.escapeIdentifier(LOCAL_ADMIN_USER)}`
      );
    }
  } finally {
    await client.end();
  }
}

function suiteEnv(
  active: PrivatePostgresSession,
  extra: NodeJS.ProcessEnv = {}
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    UTS_PG_PORT: String(active.port),
    UTS_TEST_ADMIN_URL: postgresUrl(LOCAL_ADMIN_USER, LOCAL_ADMIN_PASSWORD, active.port),
    ...extra,
  };
}

async function setIssuanceFixturePasswords(active: PrivatePostgresSession): Promise<void> {
  const client = new pg.Client({
    host: LOCAL_ADMIN_HOST,
    port: active.port,
    database: LOCAL_ADMIN_DATABASE,
    user: LOCAL_ADMIN_USER,
    password: LOCAL_ADMIN_PASSWORD,
    ssl: false,
    connectionTimeoutMillis: 10_000,
  });
  await client.connect();
  try {
    for (const [role, password] of ISSUANCE_ROLE_PASSWORDS) {
      await client.query(
        `ALTER ROLE ${pg.escapeIdentifier(role)} PASSWORD ${pg.escapeLiteral(password)}`
      );
    }
  } finally {
    await client.end();
  }
}

async function runIssuance(active: PrivatePostgresSession): Promise<number> {
  const env = suiteEnv(active);
  const migrated = await run(
    'pnpm',
    ['--filter', PACKAGE_FILTER, 'db:migrate:local', '--apply'],
    env
  );
  if (migrated !== 0) return migrated;
  await setIssuanceFixturePasswords(active);
  return run(
    'pnpm',
    ['--filter', PACKAGE_FILTER, 'test:issuance-receipts'],
    suiteEnv(active, {
      UTS_E2E_ADMIN_URL: postgresUrl(LOCAL_ADMIN_USER, LOCAL_ADMIN_PASSWORD, active.port),
      UTS_E2E_BASE_URL: process.env.UTS_E2E_BASE_URL ?? 'http://127.0.0.1:9291/',
      UTS_E2E_INSPECTOR_PORT: process.env.UTS_E2E_INSPECTOR_PORT ?? '9292',
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE: postgresUrl(
        'uts_app_a',
        'uts-fixture-app',
        active.port
      ),
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_PAT: postgresUrl(
        'uts_pat_a',
        'uts-fixture-pat',
        active.port
      ),
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_REPLICA: postgresUrl(
        'uts_reader_a',
        'uts-fixture-reader',
        active.port
      ),
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_IMPORT: postgresUrl(
        'uts_import',
        'uts-fixture-import',
        active.port
      ),
    })
  );
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  process.on(signal, () => {
    if (terminationCode !== undefined) return;
    terminationCode = 128 + (os.constants.signals[signal] ?? 0);
    console.error(`[ci-postgres] received ${signal}; stopping the private postgres and test child`);
    void (async () => {
      await stopActiveChild();
      if (session === undefined && starting !== undefined) {
        try {
          session = await starting;
        } catch {
          // Startup failed and cleaned itself up.
        }
      }
      try {
        await stopSession();
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
      }
      process.exit(terminationCode);
    })();
  });
}

const port = DEFAULT_UTS_PG_PORT;

async function main(): Promise<number> {
  let exitCode = 1;
  try {
    log(`starting private PostgreSQL 17.12 on 127.0.0.1:${port} for ${suite}`);
    starting = startPrivatePostgres({ port });
    session = await starting;
    starting = undefined;
    if (terminationCode !== undefined) return terminationCode;
    const { timings } = session;
    log(
      `setup fetch=${seconds(timings.fetchMs)} extract=${seconds(timings.extractMs)} initdb_readiness=${seconds(timings.initdbMs + timings.startMs + timings.readinessMs)} preflight=${seconds(timings.preflightMs)}`
    );

    const bootstrapStart = Date.now();
    await bootstrapAdmin(session);
    log(`bootstrap ${seconds(Date.now() - bootstrapStart)}`);

    const testsStart = Date.now();
    exitCode =
      suite === ISSUANCE_SUITE
        ? await runIssuance(session)
        : await run(
            'pnpm',
            [
              '--filter',
              PACKAGE_FILTER,
              'run',
              'test:postgres',
              `--shard=${suite.slice('identity-store-'.length)}/4`,
            ],
            suiteEnv(session)
          );
    log(`tests ${seconds(Date.now() - testsStart)} exit=${exitCode}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    exitCode = 1;
  } finally {
    const teardownStart = Date.now();
    await stopActiveChild();
    try {
      await stopSession();
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      if (exitCode === 0) exitCode = 1;
    }
    log(`teardown ${seconds(Date.now() - teardownStart)}`);
  }
  return terminationCode ?? exitCode;
}

main().then(
  code => process.exit(code),
  error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
);
