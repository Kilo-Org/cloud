import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { register } from 'tsx/esm/api';
import {
  ALIAS_READINESS_LEASE_ID,
  DEPLOY_INTENT_LEASE_ID,
  DEPLOY_INTENT_TOKEN_PREFIX,
  DISPATCH_LEASE_ID,
  INITIALIZATION_LEASE_ID,
  OPERATOR_PAUSE_PREFIX,
} from '../src/scheduler-dispatch-lock.js';

// Register tsx so this file also runs under `node --test`, whose built-in type stripping does not
// resolve the extensionless imports used by the TypeScript workspace modules it loads.
const unregister = register();
const {
  claimScheduledChunks,
  scheduleRunChunks,
  schedulerConfig,
  SCHEDULER_DISPATCH_LEASE_MS,
  SCHEDULER_LIVE_SQL,
} = await import('../src/scheduler.ts');
const { sqliteD1 } = await import('../test/sqlite-d1.ts');
unregister();

const deployScript = fileURLToPath(new URL('./deploy.mjs', import.meta.url));
const fixtureUrl = new URL('../test/fixtures/deploy-wrangler.mjs', import.meta.url).href;

function runningFixtureProcesses(directory) {
  return readdirSync(directory)
    .filter(name => name.endsWith('.running'))
    .map(name => Number(name.split('.').at(-2)))
    .filter(pid => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
}

function packageCopy(t) {
  const root = mkdtempSync(join(tmpdir(), 'benchmark-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  mkdirSync(join(root, 'scripts'));
  cpSync(deployScript, join(root, 'scripts', 'deploy.mjs'));
  mkdirSync(join(root, 'src'));
  cpSync(
    fileURLToPath(new URL('../src/scheduler-dispatch-lock.js', import.meta.url)),
    join(root, 'src', 'scheduler-dispatch-lock.js')
  );
  cpSync(
    fileURLToPath(new URL('../wrangler.jsonc', import.meta.url)),
    join(root, 'wrangler.jsonc')
  );
  cpSync(fileURLToPath(new URL('../container/', import.meta.url)), join(root, 'container'), {
    recursive: true,
  });
  cpSync(fileURLToPath(new URL('../migrations/', import.meta.url)), join(root, 'migrations'), {
    recursive: true,
  });
  symlinkSync(
    fileURLToPath(new URL('../node_modules/', import.meta.url)),
    join(root, 'node_modules')
  );
  return {
    script: join(root, 'scripts', 'deploy.mjs'),
    edit(file, change) {
      const path = join(root, file);
      const before = readFileSync(path, 'utf8');
      const after = change(before);
      assert.notEqual(after, before);
      writeFileSync(path, after);
    },
    move(from, to) {
      mkdirSync(dirname(join(root, to)), { recursive: true });
      renameSync(join(root, from), join(root, to));
    },
    write(file, content) {
      const path = join(root, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    },
  };
}

// Replaying the 4.7 MB of migrations takes ~390ms and every fixture used to do it again.
// One migrated template copied per test removes ~20s of CPU from this file alone, which
// otherwise starves the CLI processes the tests spawn when the CI runner is contended.
let migratedTemplate;
function migratedFixtureDatabase() {
  if (migratedTemplate !== undefined) return migratedTemplate;
  const directory = mkdtempSync(join(tmpdir(), 'benchmark-template-'));
  const path = join(directory, 'template.sqlite');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000');
  const migrations = new URL('../migrations/', import.meta.url);
  const migrationNames = readdirSync(migrations)
    .filter(name => name.endsWith('.sql'))
    .sort();
  for (const name of migrationNames) {
    db.exec(readFileSync(new URL(name, migrations), 'utf8'));
  }
  db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL)');
  const recordMigration = db.prepare('INSERT INTO d1_migrations (name) VALUES (?)');
  for (const name of migrationNames) recordMigration.run(name);
  db.exec(`CREATE TABLE fixture_events (kind TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE fixture_deployments (version_id TEXT PRIMARY KEY, message TEXT, created_on INTEGER NOT NULL);
    CREATE TABLE fixture_app (updated_at INTEGER NOT NULL);
    INSERT INTO fixture_app VALUES (1);
    INSERT INTO benchmark_runs (id, router, kind, purpose, status, started_at,
      min_accuracy, switch_cost_factor, max_concurrency, repetitions, engine_identity,
      admission_marker)
    VALUES ('fixture-run', 'efficient', 'decider', 'platform', 'running', '2026-01-01T00:00:00.000Z',
      0.7, 3, 4, 1, 'deployment-smoke', 'deployment-smoke');
    INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, '1970-01-01T00:00:00.000Z');`);
  db.close();
  process.once('exit', () => rmSync(directory, { recursive: true, force: true }));
  migratedTemplate = path;
  return path;
}

function fixture(t, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'benchmark-deploy-'));
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  const wrangler = join(bin, 'wrangler');
  writeFileSync(wrangler, `#!${process.execPath}\nimport ${JSON.stringify(fixtureUrl)};\n`);
  chmodSync(wrangler, 0o755);
  const path = join(directory, 'fixture.sqlite');
  copyFileSync(migratedFixtureDatabase(), path);
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000');
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    BENCHMARK_DEPLOY_FIXTURE_DB: path,
    // Every wrangler invocation is a fresh Node process. A loaded CI runner can stretch
    // one from ~50ms to seconds, so the lease, command and deploy budgets keep several
    // times the idle latency instead of colliding with it.
    BENCHMARK_DEPLOY_LOCK_TIMEOUT_MS: '30000',
    BENCHMARK_DEPLOY_DRAIN_TIMEOUT_MS: '30000',
    BENCHMARK_DEPLOY_LEASE_MS: '12000',
    BENCHMARK_DEPLOY_POLL_INTERVAL_MS: '50',
    BENCHMARK_DEPLOY_COMMAND_TIMEOUT_MS: '5000',
    BENCHMARK_DEPLOY_DEPLOY_TIMEOUT_MS: '15000',
    BENCHMARK_DEPLOY_ROLLOUT_TIMEOUT_MS: '60000',
    ...overrides,
  };
  let child;
  let result;
  const start = (args = [], runEnv = {}, script = deployScript) => {
    assert.ok(child === undefined || child.exitCode !== null || child.signalCode !== null);
    child = spawn(process.execPath, [script, ...args], {
      env: { ...env, ...runEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
    });
    child.stderr.on('data', chunk => {
      stderr += chunk;
    });
    result = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    });
    return result;
  };
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await result;
    const deadline = Date.now() + 2_000;
    while (runningFixtureProcesses(directory).length > 0 && Date.now() < deadline) await sleep(20);
    db.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const addChunk = (id, status, slot, leaseUntil) => {
    db.prepare(`INSERT INTO scheduler_chunks (id, run_id, model, variant, providers, rep, chunk,
      case_ids, status, token, slot, lease_until) VALUES (?, 'fixture-run', 'fixture-model', 'default',
      '[]', 0, 0, '[]', ?, 'existing-claim', ?, ?)`).run(id, status, slot, leaseUntil);
  };
  return {
    db,
    start,
    kill(signal) {
      child.kill(signal);
    },
    mark(kind) {
      db.prepare('INSERT INTO fixture_events (kind, at) VALUES (?, ?)').run(kind, Date.now());
    },
    count(kind) {
      return Number(
        db.prepare('SELECT COUNT(*) AS n FROM fixture_events WHERE kind = ?').get(kind).n
      );
    },
    events() {
      return db
        .prepare('SELECT kind FROM fixture_events ORDER BY rowid')
        .all()
        .map(row => row.kind);
    },
    lock() {
      return db
        .prepare('SELECT token, lease_until FROM scheduler_dispatch_lock WHERE id = 1')
        .get();
    },
    deployedMessages() {
      return db
        .prepare('SELECT message FROM fixture_deployments ORDER BY rowid')
        .all()
        .map(row => row.message);
    },
    rollOut(message) {
      const createdOn =
        Math.max(
          Date.now(),
          db.prepare('SELECT COALESCE(MAX(created_on), 0) AS latest FROM fixture_deployments').get()
            .latest
        ) + 10;
      db.prepare(
        'INSERT INTO fixture_deployments (version_id, message, created_on) VALUES (?, ?, ?)'
      ).run(`seeded-${createdOn}`, message, createdOn);
      db.prepare('UPDATE fixture_app SET updated_at = ?').run(createdOn + 1);
    },
    addChunk,
    addLive() {
      addChunk('queued-chunk', 'queued', 0, Date.now() + 60_000);
      addChunk('active-chunk', 'active', 1, Date.now() + 60_000);
    },
  };
}

async function until(predicate) {
  const deadline = Date.now() + 30_000;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail('Fixture event did not arrive');
    await sleep(20);
  }
}

function diagnostics(result, { commandOutput = false } = {}) {
  if (commandOutput) {
    assert.match(result.stderr, /--- wrangler stderr \(last \d+ lines\) ---/);
    assert.match(result.stderr, /\u2718 \[ERROR\] A request to the Cloudflare API/);
    assert.doesNotMatch(
      result.stdout + result.stderr,
      /fixture-secret-value-9f3c|fixture-api-token-value|BEARERTOKEN|existing-claim|replacement-owner|operator-pause-/
    );
  } else {
    assert.doesNotMatch(
      result.stdout + result.stderr,
      /untrusted-(?:stdout|stderr|response)-canary|existing-claim|replacement-owner|operator-pause-/
    );
  }
  const rows = result.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
  for (const row of rows) {
    assert.match(row.event, /^benchmark_deploy_/);
    assert.equal(typeof row.phase, 'string');
    assert.equal(typeof row.elapsedMs, 'number');
  }
  return rows;
}

function released(state) {
  assert.deepEqual({ ...state.lock() }, { token: null, lease_until: 0 });
}

function failed(result, reason, options) {
  assert.equal(result.code, 1);
  assert.equal(diagnostics(result, options).at(-1).reason, reason);
}

migratedFixtureDatabase();

// Each test runs `deploy.mjs`, which spawns one `wrangler` Node process per command, so
// every concurrent test keeps two more processes busy. Capping the fan-out at four avoids
// the 8-slot oversubscription that starved spawned commands on a 4-vCPU CI runner.
const DEPLOY_CONCURRENCY = Math.min(4, Math.max(2, availableParallelism()));

export {
  assert,
  spawn,
  chmodSync,
  copyFileSync,
  cpSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  availableParallelism,
  tmpdir,
  dirname,
  join,
  DatabaseSync,
  sleep,
  fileURLToPath,
  load,
  register,
  ALIAS_READINESS_LEASE_ID,
  DEPLOY_INTENT_LEASE_ID,
  DEPLOY_INTENT_TOKEN_PREFIX,
  DISPATCH_LEASE_ID,
  INITIALIZATION_LEASE_ID,
  OPERATOR_PAUSE_PREFIX,
  claimScheduledChunks,
  scheduleRunChunks,
  schedulerConfig,
  SCHEDULER_DISPATCH_LEASE_MS,
  SCHEDULER_LIVE_SQL,
  sqliteD1,
  deployScript,
  fixtureUrl,
  runningFixtureProcesses,
  packageCopy,
  migratedTemplate,
  migratedFixtureDatabase,
  fixture,
  until,
  diagnostics,
  released,
  failed,
  DEPLOY_CONCURRENCY,
};
