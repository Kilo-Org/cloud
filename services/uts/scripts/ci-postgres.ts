// Runs one UTS database suite against a job-private PostgreSQL 17.12 server.
//
// This is the warm-runner path for `uts-postgres`: it starts the private server from
// `scripts/ci/private-postgres.mjs`, checks the running server through `pg`, bootstraps the
// non-superuser admin login and `uts` database (as `scripts/local-db.sh up` does on the
// service-container path), runs the suite, and owns the postmaster lifecycle: it stops the
// postmaster it started and deletes the private directory on success, failure and cancellation.

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  POSTGRES_SERVER_VERSION_NUM,
  PRIVATE_POSTGRES_MAX_CONNECTIONS,
  startPrivatePostgres,
  type PrivatePostgresSession,
} from '../../../scripts/ci/private-postgres.mjs';
import {
  DEFAULT_UTS_PG_PORT,
  LOCAL_ADMIN_DATABASE,
  LOCAL_ADMIN_HOST,
  LOCAL_ADMIN_USER,
} from './local-postgres.ts';
import { processGroupAlive, stopProcessGroup } from './process-group.ts';

const PACKAGE_FILTER = 'cloudflare-uts';
const ISSUANCE_SUITE = 'issuance-receipts';
export const PG_HBA_FILE_RULES_QUERY =
  'SELECT rule_number, auth_method FROM pg_hba_file_rules ORDER BY rule_number';
export const SUITES = [
  'identity-store-1',
  'identity-store-2',
  'identity-store-3',
  'identity-store-4',
  ISSUANCE_SUITE,
] as const;
export type Suite = (typeof SUITES)[number];

const ISSUANCE_LOGINS = ['uts_app_a', 'uts_pat_a', 'uts_reader_a', 'uts_import'] as const;
type IssuanceLogin = (typeof ISSUANCE_LOGINS)[number];

export type RunSecrets = {
  adminPassword: string;
  fixturePasswords: Record<IssuanceLogin, string>;
};

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url).href);

function log(message: string): void {
  console.log(`[ci-postgres] ${message}`);
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(2)}s`;
}

function randomPassword(): string {
  return randomBytes(24).toString('base64url');
}

export function createRunSecrets(): RunSecrets {
  return {
    adminPassword: randomPassword(),
    fixturePasswords: {
      uts_app_a: randomPassword(),
      uts_pat_a: randomPassword(),
      uts_reader_a: randomPassword(),
      uts_import: randomPassword(),
    },
  };
}

function postgresUrl(user: string, password: string, port: number): string {
  return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${LOCAL_ADMIN_HOST}:${port}/${encodeURIComponent(LOCAL_ADMIN_DATABASE)}`;
}

export type PreflightConnect = (config: pg.ClientConfig) => pg.Client;

function defaultConnect(config: pg.ClientConfig): pg.Client {
  return new pg.Client(config);
}

function preflightError(message: string): Error {
  return new Error(`private postgres preflight failed: ${message}`);
}

function errorCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

function assertPrivateDirectory(target: string, label: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    throw new Error(
      `${label} ${target} is unavailable: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (!stat.isDirectory()) throw new Error(`${label} ${target} is not a directory`);
  const mode = stat.mode & 0o777;
  if (mode !== 0o700) {
    throw new Error(
      `${label} ${target} has mode ${mode.toString(8).padStart(4, '0')}, expected 0700`
    );
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`${label} ${target} is owned by uid ${stat.uid}, expected ${process.getuid()}`);
  }
}

function assertSameRealPath(reported: string, expected: string): void {
  let reportedReal: string;
  try {
    reportedReal = fs.realpathSync(reported);
  } catch {
    throw preflightError(
      `server data_directory ${reported} is not the private directory ${expected}`
    );
  }
  const expectedReal = fs.realpathSync(expected);
  if (reportedReal !== expectedReal) {
    throw preflightError(
      `server data_directory ${reportedReal} is not the private directory ${expectedReal}`
    );
  }
}

export async function preflightPrivatePostgres(
  active: PrivatePostgresSession,
  connect: PreflightConnect = defaultConnect
): Promise<void> {
  try {
    assertPrivateDirectory(active.dir, 'private directory');
    assertPrivateDirectory(active.dataDir, 'data directory');
    const dirReal = fs.realpathSync(active.dir);
    const dataReal = fs.realpathSync(active.dataDir);
    if (dataReal !== dirReal && !dataReal.startsWith(dirReal + path.sep)) {
      throw new Error(
        `data directory ${active.dataDir} is outside the private directory ${active.dir}`
      );
    }
  } catch (error) {
    throw preflightError(error instanceof Error ? error.message : String(error));
  }

  const config: pg.ClientConfig = {
    host: LOCAL_ADMIN_HOST,
    port: active.port,
    user: active.user,
    password: active.password,
    database: 'postgres',
    ssl: false,
    connectionTimeoutMillis: 10_000,
  };
  const client = connect(config);
  try {
    try {
      await client.connect();
      const result = await client.query<{
        server_version_num: number;
        max_connections: number;
        data_directory: string;
        listen_addresses: string;
        password_encryption: string;
      }>(
        `SELECT current_setting('server_version_num')::int AS server_version_num,
                current_setting('max_connections')::int AS max_connections,
                current_setting('data_directory') AS data_directory,
                current_setting('listen_addresses') AS listen_addresses,
                current_setting('password_encryption') AS password_encryption`
      );
      const row = result.rows[0];
      if (row === undefined) throw preflightError('authenticated query returned no row');
      if (Number(row.server_version_num) !== POSTGRES_SERVER_VERSION_NUM) {
        throw preflightError(
          `expected PostgreSQL 17.12 (server_version_num ${POSTGRES_SERVER_VERSION_NUM}), server reported ${row.server_version_num}`
        );
      }
      if (Number(row.max_connections) !== PRIVATE_POSTGRES_MAX_CONNECTIONS) {
        throw preflightError(
          `expected max_connections ${PRIVATE_POSTGRES_MAX_CONNECTIONS}, server reported ${row.max_connections}`
        );
      }
      assertSameRealPath(row.data_directory, active.dataDir);
      if (row.listen_addresses !== LOCAL_ADMIN_HOST) {
        throw preflightError(
          `listen_addresses is ${row.listen_addresses}, expected ${LOCAL_ADMIN_HOST}`
        );
      }
      if (row.password_encryption !== 'scram-sha-256') {
        throw preflightError(
          `password_encryption is ${row.password_encryption}, expected scram-sha-256`
        );
      }

      const wrong = connect({ ...config, password: `${active.password}-wrong-password` });
      let wrongConnected = false;
      try {
        await wrong.connect();
        wrongConnected = true;
      } catch (error) {
        const code = errorCode(error);
        if (code !== '28P01') {
          throw preflightError(
            `wrong-password probe failed unexpectedly${code ? ` [${code}]` : ''}: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      } finally {
        if (wrongConnected) {
          try {
            await wrong.end();
          } catch {
            // The probe connection failed or already closed; the probe outcome is recorded above.
          }
        }
      }
      if (wrongConnected) throw preflightError('wrong password was accepted by the server');

      const hba = await client.query<{ rule_number: number; auth_method: string }>(
        PG_HBA_FILE_RULES_QUERY
      );
      if (hba.rows.length === 0) throw preflightError('pg_hba_file_rules reported no rules');
      for (const rule of hba.rows) {
        if (rule.auth_method !== 'scram-sha-256') {
          throw preflightError(
            `pg_hba_file_rules rule ${rule.rule_number} uses ${rule.auth_method}, expected scram-sha-256`
          );
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('private postgres preflight failed')) {
        throw error;
      }
      const code = errorCode(error);
      throw preflightError(
        `authenticated query failed${code ? ` [${code}]` : ''}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  } finally {
    try {
      await client.end();
    } catch {
      // The connection failed before it was established.
    }
  }
}

export type StartPreflightedOptions = {
  start?: (options: { port: number }) => Promise<PrivatePostgresSession>;
  connect?: PreflightConnect;
  log?: (message: string) => void;
  port?: number;
};

export async function startPreflightedPostgres(
  options: StartPreflightedOptions = {}
): Promise<PrivatePostgresSession> {
  const start = options.start ?? startPrivatePostgres;
  const logMessage = options.log ?? log;
  const port = options.port ?? DEFAULT_UTS_PG_PORT;
  const active = await start({ port });
  try {
    const { timings } = active;
    logMessage(
      `setup fetch=${seconds(timings.fetchMs)} extract=${seconds(timings.extractMs)} initdb=${seconds(timings.initdbMs)} pg_ctl_start=${seconds(timings.startMs)}`
    );
    const preflightStart = Date.now();
    await preflightPrivatePostgres(active, options.connect);
    logMessage(`preflight ${seconds(Date.now() - preflightStart)}`);
    return active;
  } catch (error) {
    try {
      await active.stop();
    } catch (cleanupError) {
      logMessage(cleanupError instanceof Error ? cleanupError.message : String(cleanupError));
    }
    throw error;
  }
}

let session: PrivatePostgresSession | undefined;
let starting: Promise<PrivatePostgresSession> | undefined;
let stopping: Promise<void> | undefined;
let activeChild: ChildProcess | undefined;
let activeChildExited: Promise<void> | undefined;
let terminationCode: number | undefined;

function forgetChildIfGroupGone(child: ChildProcess): void {
  if (activeChild !== child) return;
  if (child.pid === undefined || !processGroupAlive(child.pid)) {
    activeChild = undefined;
    activeChildExited = undefined;
  }
}

export async function stopActiveChild(): Promise<void> {
  const child = activeChild;
  const exited = activeChildExited;
  if (child?.pid === undefined || exited === undefined) return;
  try {
    await stopProcessGroup(child.pid, exited, {
      termTimeoutMs: 10_000,
      killTimeoutMs: 2_000,
    });
  } finally {
    if (activeChild === child) {
      activeChild = undefined;
      activeChildExited = undefined;
    }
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
      stopping = undefined;
    });
  }
  await stopping;
}

export function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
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
    forgetChildIfGroupGone(child);
    reject(error);
  });
  child.once('exit', (code, signal) => {
    forgetChildIfGroupGone(child);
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

async function bootstrapAdmin(
  active: PrivatePostgresSession,
  secrets: RunSecrets,
  connect: PreflightConnect = defaultConnect
): Promise<void> {
  const client = connect({
    host: LOCAL_ADMIN_HOST,
    port: active.port,
    database: 'postgres',
    user: active.user,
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
        `CREATE ROLE ${pg.escapeIdentifier(LOCAL_ADMIN_USER)} LOGIN CREATEROLE CREATEDB PASSWORD ${pg.escapeLiteral(secrets.adminPassword)}`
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

export function suiteEnv(
  active: PrivatePostgresSession,
  secrets: RunSecrets,
  extra: NodeJS.ProcessEnv = {}
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    UTS_PG_PORT: String(active.port),
    UTS_ADMIN_PASSWORD: secrets.adminPassword,
    UTS_TEST_ADMIN_URL: postgresUrl(LOCAL_ADMIN_USER, secrets.adminPassword, active.port),
    ...extra,
  };
}

export function issuanceEnv(
  active: PrivatePostgresSession,
  secrets: RunSecrets,
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  return suiteEnv(active, secrets, {
    UTS_E2E_ADMIN_URL: postgresUrl(LOCAL_ADMIN_USER, secrets.adminPassword, active.port),
    UTS_E2E_BASE_URL: baseEnv.UTS_E2E_BASE_URL ?? 'http://127.0.0.1:9291/',
    UTS_E2E_INSPECTOR_PORT: baseEnv.UTS_E2E_INSPECTOR_PORT ?? '9292',
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE: postgresUrl(
      'uts_app_a',
      secrets.fixturePasswords.uts_app_a,
      active.port
    ),
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_PAT: postgresUrl(
      'uts_pat_a',
      secrets.fixturePasswords.uts_pat_a,
      active.port
    ),
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_REPLICA: postgresUrl(
      'uts_reader_a',
      secrets.fixturePasswords.uts_reader_a,
      active.port
    ),
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_IMPORT: postgresUrl(
      'uts_import',
      secrets.fixturePasswords.uts_import,
      active.port
    ),
  });
}

async function setIssuanceFixturePasswords(
  active: PrivatePostgresSession,
  secrets: RunSecrets,
  connect: PreflightConnect = defaultConnect
): Promise<void> {
  const client = connect({
    host: LOCAL_ADMIN_HOST,
    port: active.port,
    database: LOCAL_ADMIN_DATABASE,
    user: LOCAL_ADMIN_USER,
    password: secrets.adminPassword,
    ssl: false,
    connectionTimeoutMillis: 10_000,
  });
  await client.connect();
  try {
    for (const role of ISSUANCE_LOGINS) {
      await client.query(
        `ALTER ROLE ${pg.escapeIdentifier(role)} PASSWORD ${pg.escapeLiteral(secrets.fixturePasswords[role])}`
      );
    }
  } finally {
    await client.end();
  }
}

type RunCommand = (command: string, args: string[], env: NodeJS.ProcessEnv) => Promise<number>;

async function runIssuance(
  active: PrivatePostgresSession,
  secrets: RunSecrets,
  runCommand: RunCommand,
  connect: PreflightConnect
): Promise<number> {
  const migrated = await runCommand(
    'pnpm',
    ['--filter', PACKAGE_FILTER, 'db:migrate:local', '--apply'],
    suiteEnv(active, secrets)
  );
  if (migrated !== 0) return migrated;
  await setIssuanceFixturePasswords(active, secrets, connect);
  return runCommand(
    'pnpm',
    ['--filter', PACKAGE_FILTER, 'test:issuance-receipts'],
    issuanceEnv(active, secrets)
  );
}

export function registerSignalHandlers(): void {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(signal, () => {
      if (terminationCode !== undefined) return;
      terminationCode = 128 + (os.constants.signals[signal] ?? 0);
      console.error(
        `[ci-postgres] received ${signal}; stopping the private postgres and test child`
      );
      void (async () => {
        try {
          await stopActiveChild();
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error));
        }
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
}

export type RunSuiteOptions = {
  start?: (options: { port: number }) => Promise<PrivatePostgresSession>;
  connect?: PreflightConnect;
  run?: RunCommand;
  createSecrets?: () => RunSecrets;
  log?: (message: string) => void;
  port?: number;
};

export async function runSuite(suite: Suite, options: RunSuiteOptions = {}): Promise<number> {
  let exitCode = 1;
  const secrets = (options.createSecrets ?? createRunSecrets)();
  const logMessage = options.log ?? log;
  const connect = options.connect ?? defaultConnect;
  const runCommand = options.run ?? run;
  try {
    logMessage(
      `starting private PostgreSQL 17.12 on ${LOCAL_ADMIN_HOST}:${DEFAULT_UTS_PG_PORT} for ${suite}`
    );
    starting = startPreflightedPostgres({
      start: options.start,
      connect: options.connect,
      log: logMessage,
      port: options.port,
    });
    session = await starting;
    starting = undefined;
    if (terminationCode !== undefined) return terminationCode;

    const bootstrapStart = Date.now();
    await bootstrapAdmin(session, secrets, connect);
    logMessage(`bootstrap ${seconds(Date.now() - bootstrapStart)}`);

    const testsStart = Date.now();
    exitCode =
      suite === ISSUANCE_SUITE
        ? await runIssuance(session, secrets, runCommand, connect)
        : await runCommand(
            'pnpm',
            [
              '--filter',
              PACKAGE_FILTER,
              'run',
              'test:postgres',
              `--shard=${suite.slice('identity-store-'.length)}/4`,
            ],
            suiteEnv(session, secrets)
          );
    logMessage(`tests ${seconds(Date.now() - testsStart)} exit=${exitCode}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    exitCode = 1;
  } finally {
    const teardownStart = Date.now();
    try {
      await stopActiveChild();
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      if (exitCode === 0) exitCode = 1;
    }
    try {
      await stopSession();
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      if (exitCode === 0) exitCode = 1;
    }
    logMessage(`teardown ${seconds(Date.now() - teardownStart)}`);
  }
  return terminationCode ?? exitCode;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  const suiteArg = process.argv[2];
  if (!SUITES.includes(suiteArg as Suite)) {
    console.error(`usage: ci-postgres.ts <${SUITES.join(' | ')}>`);
    process.exit(2);
  }
  registerSignalHandlers();
  runSuite(suiteArg as Suite).then(
    code => process.exit(code),
    error => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  );
}
