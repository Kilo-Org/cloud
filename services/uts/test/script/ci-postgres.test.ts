import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Client, ClientConfig } from 'pg';
import { describe, expect, it } from 'vitest';
import type { PrivatePostgresSession } from '../../../../scripts/ci/private-postgres.mjs';
import {
  createRunSecrets,
  issuanceEnv,
  PG_HBA_FILE_RULES_QUERY,
  run,
  runSuite,
  startPreflightedPostgres,
  stopActiveChild,
  suiteEnv,
  type PreflightConnect,
  type RunSecrets,
} from '../../scripts/ci-postgres';

function fakeSession(overrides: { stopError?: Error } = {}): {
  session: PrivatePostgresSession;
  state: { stops: number };
  root: string;
} {
  const root = mkdtempSync(join(tmpdir(), 'private-postgres-wrapper-'));
  chmodSync(root, 0o700);
  const data = join(root, 'data');
  mkdirSync(data, { mode: 0o700 });
  chmodSync(data, 0o700);
  const state = { stops: 0 };
  const session: PrivatePostgresSession = {
    dir: root,
    dataDir: data,
    port: 55432,
    user: 'postgres',
    password: 'correct-password',
    binDir: join(root, 'native', 'bin'),
    libDir: join(root, 'native', 'lib'),
    logPath: join(root, 'postgres.log'),
    binaryEnv: process.env,
    timings: { fetchMs: 1, extractMs: 2, initdbMs: 3, startMs: 4 },
    async stop() {
      state.stops += 1;
      if (overrides.stopError !== undefined) throw overrides.stopError;
    },
  };
  return { session, state, root };
}

type FakePgOptions = {
  versionNum?: number;
  maxConnections?: number;
  dataDirectory?: string;
  listenAddresses?: string;
  passwordEncryption?: string;
  hba?: { rule_number: number; auth_method: string }[];
  wrongPasswordAccepted?: boolean;
  wrongPasswordCode?: string | null;
  adminPassword?: string;
};

function assertExportedHbaQuery(sql: string): void {
  if (sql === PG_HBA_FILE_RULES_QUERY) return;
  const error = new Error(
    `preflight query does not match PG_HBA_FILE_RULES_QUERY: ${JSON.stringify(sql)}`
  ) as Error & { code?: string };
  error.code = '42703';
  throw error;
}

function fakePgConnect(session: PrivatePostgresSession, options: FakePgOptions = {}) {
  const {
    versionNum = 170012,
    maxConnections = 200,
    dataDirectory = realpathSync(session.dataDir),
    listenAddresses = '127.0.0.1',
    passwordEncryption = 'scram-sha-256',
    hba = [{ rule_number: 1, auth_method: 'scram-sha-256' }],
    wrongPasswordAccepted = false,
    wrongPasswordCode = '28P01',
    adminPassword,
  } = options;
  const passwords: (string | undefined)[] = [];
  const queries: string[] = [];
  const configs: ClientConfig[] = [];
  const connect: PreflightConnect = config => {
    configs.push(config);
    const password = typeof config.password === 'string' ? config.password : undefined;
    passwords.push(password);
    const isAdminLogin = config.user === 'uts_admin';
    const isWrongPreflight =
      !isAdminLogin && config.database === 'postgres' && password !== session.password;
    if (isAdminLogin && adminPassword !== undefined && password !== adminPassword) {
      throw new Error('unexpected admin password');
    }
    const client = {
      async connect() {
        if (isWrongPreflight && !wrongPasswordAccepted) {
          const error = new Error('password authentication failed');
          if (wrongPasswordCode !== null)
            (error as Error & { code?: string }).code = wrongPasswordCode;
          throw error;
        }
      },
      async query(sql: string) {
        queries.push(sql);
        if (sql.includes('pg_hba_file_rules')) {
          assertExportedHbaQuery(sql);
          return { rows: hba, rowCount: hba.length };
        }
        if (sql.includes('pg_roles') || sql.includes('pg_database')) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.startsWith('ALTER ROLE')) {
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('password_encryption')) {
          return {
            rows: [
              {
                server_version_num: versionNum,
                max_connections: maxConnections,
                data_directory: dataDirectory,
                listen_addresses: listenAddresses,
                password_encryption: passwordEncryption,
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
      async end() {},
    };
    return client as unknown as Client;
  };
  return { connect, passwords, queries, configs };
}

function waitForOutput(
  child: ChildProcess,
  output: () => string,
  condition: (text: string) => boolean,
  label: string,
  timeoutMs: number
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (condition(output())) {
      resolve();
      return;
    }
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.stderr?.off('data', onData);
      child.off('close', onClose);
    };
    const onData = () => {
      if (condition(output())) {
        cleanup();
        resolve();
      }
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `child closed (code=${code}, signal=${signal}) before ${label}; output=${JSON.stringify(output())}`
        )
      );
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `child did not reach ${label} within ${timeoutMs}ms; output=${JSON.stringify(output())}`
        )
      );
    }, timeoutMs);
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('close', onClose);
  });
}

function waitForClose(
  child: ChildProcess,
  timeoutMs: number
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      resolve({ code, signal });
    };
    child.once('close', onClose);
    const timer = setTimeout(() => {
      child.off('close', onClose);
      reject(new Error(`child did not close within ${timeoutMs}ms`));
    }, timeoutMs);
  });
}

function killChild(child: ChildProcess | undefined): void {
  if (child !== undefined && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
  }
  child?.stdout?.destroy();
  child?.stderr?.destroy();
}

function pidGoneOrZombie(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    const state = close === -1 ? '' : stat.slice(close + 2, close + 3);
    return state === 'Z' || state === 'X' || state === 'x';
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
  }
}

const deadlineMs = 10_000;

const fixedSecrets: RunSecrets = {
  adminPassword: 'generated-admin-password',
  fixturePasswords: {
    uts_app_a: 'generated-app-password',
    uts_pat_a: 'generated-pat-password',
    uts_reader_a: 'generated-reader-password',
    uts_import: 'generated-import-password',
  },
};

describe('preflightPrivatePostgres', () => {
  it('rejects every failed preflight and stops the server', async () => {
    const cases: [FakePgOptions, RegExp][] = [
      [
        { versionNum: 160000 },
        /expected PostgreSQL 17\.12 \(server_version_num 170012\), server reported 160000/,
      ],
      [{ maxConnections: 100 }, /expected max_connections 200, server reported 100/],
      [{ listenAddresses: '0.0.0.0' }, /listen_addresses is 0\.0\.0\.0, expected 127\.0\.0\.1/],
      [{ passwordEncryption: 'md5' }, /password_encryption is md5, expected scram-sha-256/],
      [
        {
          hba: [
            { rule_number: 1, auth_method: 'scram-sha-256' },
            { rule_number: 2, auth_method: 'trust' },
          ],
        },
        /pg_hba_file_rules rule 2 uses trust, expected scram-sha-256/,
      ],
      [{ wrongPasswordAccepted: true }, /wrong password was accepted by the server/],
      [{ wrongPasswordCode: '28000' }, /wrong-password probe failed unexpectedly \[28000\]/],
      [{ wrongPasswordCode: null }, /wrong-password probe failed unexpectedly/],
    ];
    for (const [option, expected] of cases) {
      const { session, state, root } = fakeSession();
      try {
        const { connect, passwords } = fakePgConnect(session, option);
        await assert.rejects(
          startPreflightedPostgres({ start: async () => session, connect, log: () => {} }),
          expected
        );
        assert.equal(state.stops, 1, `stops the server for ${expected}`);
        assert.equal(passwords[0], session.password);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it('rejects a server whose data directory is not the private directory', async () => {
    const wrong = fakeSession();
    const other = mkdtempSync(join(tmpdir(), 'private-postgres-other-'));
    chmodSync(other, 0o700);
    try {
      const { connect } = fakePgConnect(wrong.session, {
        dataDirectory: realpathSync(other),
      });
      await assert.rejects(
        startPreflightedPostgres({
          start: async () => wrong.session,
          connect,
          log: () => {},
        }),
        /is not the private directory/
      );
      assert.equal(wrong.state.stops, 1);
    } finally {
      rmSync(other, { recursive: true, force: true });
      rmSync(wrong.root, { recursive: true, force: true });
    }
  });

  it('accepts a matching server and probes both the right and a wrong password', async () => {
    const good = fakeSession();
    try {
      const { connect, passwords } = fakePgConnect(good.session);
      const started = await startPreflightedPostgres({
        start: async () => good.session,
        connect,
        log: () => {},
      });
      assert.equal(started, good.session);
      assert.equal(good.state.stops, 0);
      assert.equal(passwords.length, 2);
      assert.equal(passwords[0], good.session.password);
      assert.notEqual(passwords[1], good.session.password);
    } finally {
      rmSync(good.root, { recursive: true, force: true });
    }
  });

  it('rejects a preflight query that selects a column outside the real pg_hba_file_rules view', async () => {
    const good = fakeSession();
    try {
      const { connect } = fakePgConnect(good.session);
      const client = connect({
        host: '127.0.0.1',
        port: 55432,
        user: 'postgres',
        password: good.session.password,
        database: 'postgres',
      });
      await client.connect();
      await assert.rejects(
        client.query(
          'SELECT rule_number, not_a_real_column FROM pg_hba_file_rules ORDER BY rule_number'
        ),
        error => {
          assert.equal((error as Error & { code?: string }).code, '42703');
          assert.match(
            (error as Error).message,
            /preflight query does not match PG_HBA_FILE_RULES_QUERY/
          );
          return true;
        }
      );
    } finally {
      rmSync(good.root, { recursive: true, force: true });
    }
  });
});

describe('runSuite', () => {
  it('keeps a failing suite exit code and turns a teardown failure after green into 1', async () => {
    for (const [suiteCode, stopError, expected] of [
      [5, undefined, 5],
      [0, new Error('teardown boom'), 1],
      [5, new Error('teardown boom'), 5],
    ] as const) {
      const { session, state, root } = fakeSession(stopError === undefined ? {} : { stopError });
      try {
        const { connect } = fakePgConnect(session);
        const exitCode = await runSuite('identity-store-1', {
          start: async () => session,
          connect,
          run: async () => suiteCode,
          createSecrets: () => fixedSecrets,
          log: () => {},
        });
        assert.equal(exitCode, expected);
        assert.equal(state.stops, 1);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it('passes the generated passwords to the identity suite and migration', async () => {
    const { session, root } = fakeSession();
    try {
      const { connect } = fakePgConnect(session);
      const calls: { command: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
      await runSuite('identity-store-2', {
        start: async () => session,
        connect,
        run: async (command, args, env) => {
          calls.push({ command, args, env });
          return 0;
        },
        createSecrets: () => fixedSecrets,
        log: () => {},
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].command, 'pnpm');
      assert.deepEqual(calls[0].args, [
        '--filter',
        'cloudflare-uts',
        'run',
        'test:postgres',
        '--shard=2/4',
      ]);
      const env = calls[0].env;
      assert.equal(env.UTS_PG_PORT, '55432');
      assert.equal(env.UTS_ADMIN_PASSWORD, fixedSecrets.adminPassword);
      assert.equal(
        env.UTS_TEST_ADMIN_URL,
        `postgres://uts_admin:${fixedSecrets.adminPassword}@127.0.0.1:55432/uts`
      );
      assert.ok(!JSON.stringify(env).includes('uts-local-admin'));
      const exported = suiteEnv(session, fixedSecrets);
      assert.equal(exported.UTS_ADMIN_PASSWORD, fixedSecrets.adminPassword);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes generated admin and fixture passwords to the issuance migration and four connection strings', async () => {
    const { session, root } = fakeSession();
    try {
      const { connect, queries } = fakePgConnect(session, {
        adminPassword: fixedSecrets.adminPassword,
      });
      const calls: { command: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
      await runSuite('issuance-receipts', {
        start: async () => session,
        connect,
        run: async (command, args, env) => {
          calls.push({ command, args, env });
          return 0;
        },
        createSecrets: () => fixedSecrets,
        log: () => {},
      });
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[0].args, [
        '--filter',
        'cloudflare-uts',
        'db:migrate:local',
        '--apply',
      ]);
      assert.equal(calls[0].env.UTS_ADMIN_PASSWORD, fixedSecrets.adminPassword);
      const issuerEnv = calls[1].env;
      assert.deepEqual(calls[1].args, ['--filter', 'cloudflare-uts', 'test:issuance-receipts']);
      assert.equal(
        issuerEnv.UTS_E2E_ADMIN_URL,
        `postgres://uts_admin:${fixedSecrets.adminPassword}@127.0.0.1:55432/uts`
      );
      const expected: Record<string, string> = {
        CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE: `postgres://uts_app_a:${fixedSecrets.fixturePasswords.uts_app_a}@127.0.0.1:55432/uts`,
        CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_PAT: `postgres://uts_pat_a:${fixedSecrets.fixturePasswords.uts_pat_a}@127.0.0.1:55432/uts`,
        CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_REPLICA: `postgres://uts_reader_a:${fixedSecrets.fixturePasswords.uts_reader_a}@127.0.0.1:55432/uts`,
        CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_IMPORT: `postgres://uts_import:${fixedSecrets.fixturePasswords.uts_import}@127.0.0.1:55432/uts`,
      };
      for (const [key, value] of Object.entries(expected)) {
        assert.equal(issuerEnv[key], value);
      }
      assert.ok(!JSON.stringify(issuerEnv).includes('uts-local-admin'));
      assert.ok(!JSON.stringify(issuerEnv).includes('uts-fixture-'));
      const alters = queries.filter(sql => sql.startsWith('ALTER ROLE'));
      assert.equal(alters.length, 4);
      for (const password of Object.values(fixedSecrets.fixturePasswords)) {
        assert.ok(alters.some(sql => sql.includes(password)));
      }
      assert.equal(
        issuanceEnv(session, fixedSecrets).UTS_E2E_ADMIN_URL,
        `postgres://uts_admin:${fixedSecrets.adminPassword}@127.0.0.1:55432/uts`
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it('generates distinct per-run database passwords', () => {
  const first = createRunSecrets();
  const second = createRunSecrets();
  const values = [
    first.adminPassword,
    ...Object.values(first.fixturePasswords),
    second.adminPassword,
    ...Object.values(second.fixturePasswords),
  ];
  expect(new Set(values).size).toBe(values.length);
  expect(values).not.toContain('uts-local-admin');
  expect(values.every(value => value.length >= 32)).toBe(true);
});

it('exits 143 and stops the server when the wrapper receives SIGTERM', async () => {
  const { session, root } = fakeSession();
  const marker = join(root, 'stopped');
  const script = `
import fs from 'node:fs';
import { PG_HBA_FILE_RULES_QUERY, registerSignalHandlers, runSuite } from ${JSON.stringify(
    pathToFileURL(fileURLToPath(new URL('../../scripts/ci-postgres.ts', import.meta.url).href)).href
  )};
const root = ${JSON.stringify(root)};
const data = ${JSON.stringify(session.dataDir)};
const session = {
  dir: root,
  dataDir: data,
  port: 55432,
  user: 'postgres',
  password: 'correct-password',
  binDir: root + '/native/bin',
  libDir: root + '/native/lib',
  logPath: root + '/postgres.log',
  binaryEnv: process.env,
  timings: { fetchMs: 1, extractMs: 2, initdbMs: 3, startMs: 4 },
  async stop() {
    fs.writeFileSync(${JSON.stringify(marker)}, 'stopped');
  },
};
const connect = config => {
  const client = {
    async connect() {
      if (config.database === 'postgres' && config.password !== session.password) {
        const error = new Error('password authentication failed');
        error.code = '28P01';
        throw error;
      }
    },
    async query(sql) {
      if (sql === PG_HBA_FILE_RULES_QUERY) {
        return { rows: [{ rule_number: 1, auth_method: 'scram-sha-256' }], rowCount: 1 };
      }
      if (sql.includes('pg_hba_file_rules')) {
        const error = new Error('unexpected pg_hba_file_rules query');
        error.code = '42703';
        throw error;
      }
      if (sql.includes('pg_roles') || sql.includes('pg_database')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('password_encryption')) {
        return {
          rows: [{
            server_version_num: 170012,
            max_connections: 200,
            data_directory: data,
            listen_addresses: '127.0.0.1',
            password_encryption: 'scram-sha-256',
          }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
    async end() {},
  };
  return client;
};
registerSignalHandlers();
setInterval(() => {}, 1000);
runSuite('identity-store-1', {
  start: async () => session,
  connect,
  run: async () => {
    process.stdout.write('ready-to-stop\\n');
    return await new Promise(() => {});
  },
  log: message => {
    if (message.startsWith('bootstrap')) process.stdout.write('bootstrap-done\\n');
  },
}).then(code => process.exit(code));
`;
  let child: ChildProcess | undefined;
  try {
    child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: fileURLToPath(new URL('../..', import.meta.url).href),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const deadline = Date.now() + deadlineMs;
    const remaining = () => Math.max(1, deadline - Date.now());
    let output = '';
    let errors = '';
    child.stdout?.on('data', chunk => (output += String(chunk)));
    child.stderr?.on('data', chunk => (errors += String(chunk)));
    await waitForOutput(
      child,
      () => `${output}\n${errors}`,
      text => text.includes('ready-to-stop'),
      'ready-to-stop',
      remaining()
    );
    child.kill('SIGTERM');
    const { code } = await waitForClose(child, remaining());
    assert.equal(code, 143, `stdout=${JSON.stringify(output)} stderr=${JSON.stringify(errors)}`);
    assert.ok(existsSync(marker), 'the wrapper stop wrote its marker before exiting');
    expect(readFileSync(marker, 'utf8')).toBe('stopped');
    expect(errors).toContain('received SIGTERM');
  } finally {
    killChild(child);
    rmSync(root, { recursive: true, force: true });
  }
});

it('waits for startup to resolve and stops the server when signalled during startup', async () => {
  const { session, root } = fakeSession();
  const marker = join(root, 'stopped');
  const release = join(root, 'release');
  const script = `
import fs from 'node:fs';
import { PG_HBA_FILE_RULES_QUERY, registerSignalHandlers, runSuite } from ${JSON.stringify(
    pathToFileURL(fileURLToPath(new URL('../../scripts/ci-postgres.ts', import.meta.url).href)).href
  )};
const root = ${JSON.stringify(root)};
const data = ${JSON.stringify(session.dataDir)};
const marker = ${JSON.stringify(marker)};
const release = ${JSON.stringify(release)};
const session = {
  dir: root,
  dataDir: data,
  port: 55432,
  user: 'postgres',
  password: 'correct-password',
  binDir: root + '/native/bin',
  libDir: root + '/native/lib',
  logPath: root + '/postgres.log',
  binaryEnv: process.env,
  timings: { fetchMs: 1, extractMs: 2, initdbMs: 3, startMs: 4 },
  async stop() {
    fs.writeFileSync(marker, 'stopped');
  },
};
const connect = config => {
  const client = {
    async connect() {
      if (config.database === 'postgres' && config.password !== session.password) {
        const error = new Error('password authentication failed');
        error.code = '28P01';
        throw error;
      }
    },
    async query(sql) {
      if (sql === PG_HBA_FILE_RULES_QUERY) {
        return { rows: [{ rule_number: 1, auth_method: 'scram-sha-256' }], rowCount: 1 };
      }
      if (sql.includes('pg_hba_file_rules')) {
        const error = new Error('unexpected pg_hba_file_rules query');
        error.code = '42703';
        throw error;
      }
      if (sql.includes('pg_roles') || sql.includes('pg_database')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('password_encryption')) {
        return {
          rows: [{
            server_version_num: 170012,
            max_connections: 200,
            data_directory: data,
            listen_addresses: '127.0.0.1',
            password_encryption: 'scram-sha-256',
          }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
    async end() {},
  };
  return client;
};
registerSignalHandlers();
setInterval(() => {}, 1000);
runSuite('identity-store-1', {
  start: async () => {
    process.stdout.write('startup-started\\n');
    while (!fs.existsSync(release)) await new Promise(resolve => setTimeout(resolve, 10));
    return session;
  },
  connect,
  run: async () => {
    throw new Error('the suite must not start when signalled during startup');
  },
  log: () => {},
}).then(code => process.exit(code));
`;
  let child: ChildProcess | undefined;
  try {
    child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: fileURLToPath(new URL('../..', import.meta.url).href),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const deadline = Date.now() + deadlineMs;
    const remaining = () => Math.max(1, deadline - Date.now());
    let output = '';
    let errors = '';
    child.stdout?.on('data', chunk => (output += String(chunk)));
    child.stderr?.on('data', chunk => (errors += String(chunk)));
    await waitForOutput(
      child,
      () => `${output}\n${errors}`,
      text => text.includes('startup-started'),
      'startup-started',
      remaining()
    );
    child.kill('SIGTERM');
    await waitForOutput(
      child,
      () => `${output}\n${errors}`,
      text => text.includes('received SIGTERM'),
      'the wrapper to receive SIGTERM during startup',
      remaining()
    );
    writeFileSync(release, 'release');
    const { code } = await waitForClose(child, remaining());
    assert.equal(code, 143, `stdout=${JSON.stringify(output)} stderr=${JSON.stringify(errors)}`);
    assert.ok(existsSync(marker), 'the startup server was stopped before exit');
    expect(readFileSync(marker, 'utf8')).toBe('stopped');
  } finally {
    killChild(child);
    rmSync(root, { recursive: true, force: true });
  }
});

it('kills the remaining real child group when the wrapper tears down', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'private-postgres-real-group-'));
  const pidFile = join(dir, 'grandchild.pid');
  let grandchild: number | undefined;
  try {
    const code = await run(
      'bash',
      ['-c', 'sleep 60 & printf "%s\\n" "$!" > "$UTS_TEST_GRANDCHILD_FILE"; exit 0'],
      { ...process.env, UTS_TEST_GRANDCHILD_FILE: pidFile }
    );
    assert.equal(code, 0);
    const raw = readFileSync(pidFile, 'utf8').trim();
    assert.match(raw, /^[1-9]\d*$/, 'the real child recorded its descendant pid');
    grandchild = Number.parseInt(raw, 10);
    assert.equal(pidGoneOrZombie(grandchild), false, 'the descendant is alive in the child group');
    await stopActiveChild();
    const deadline = Date.now() + 5_000;
    while (!pidGoneOrZombie(grandchild) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(pidGoneOrZombie(grandchild), true, 'the real child group was killed');
  } finally {
    if (grandchild !== undefined) {
      try {
        process.kill(grandchild, 'SIGKILL');
      } catch {
        // The descendant already exited.
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
