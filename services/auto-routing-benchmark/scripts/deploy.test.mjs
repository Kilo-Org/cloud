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
import { describe, test } from 'node:test';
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

describe('deploy', { concurrency: DEPLOY_CONCURRENCY }, () => {
  test('scheduler lock identifiers match the persisted database contract', () => {
    assert.deepEqual(
      [
        DISPATCH_LEASE_ID,
        INITIALIZATION_LEASE_ID,
        DEPLOY_INTENT_LEASE_ID,
        ALIAS_READINESS_LEASE_ID,
      ],
      [1, 2, 3, 4]
    );
    assert.equal(OPERATOR_PAUSE_PREFIX, 'operator-pause-');
    assert.equal(DEPLOY_INTENT_TOKEN_PREFIX, 'deploy-intent-');
  });

  test(
    'drains queued and active chunks under the dispatch lease before migrations and deployment',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, { BENCHMARK_DEPLOY_FIXTURE_DRAIN_AFTER: '3' });
      state.addLive();
      const result = await state.start();
      assert.equal(result.code, 0, result.stdout);
      const events = state.events();
      assert.equal(state.count('drain'), 3);
      assert.ok(events.indexOf('migrations') > events.lastIndexOf('drain'));
      assert.ok(events.indexOf('deploy_started') > events.indexOf('migrations'));
      assert.equal(state.count('unguarded_migrations'), 0);
      assert.equal(state.count('unguarded_deploy'), 0);
      assert.equal(state.count('drain_without_lease'), 0);
      const rows = diagnostics(result);
      assert.ok(
        rows.some(
          row =>
            row.event === 'benchmark_deploy_drain_progress' && row.queued === 1 && row.active === 1
        )
      );
      released(state);
    }
  );

  test(
    'does not steal a contended lease and does not deploy after lock timeout',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, { BENCHMARK_DEPLOY_LOCK_TIMEOUT_MS: '500' });
      state.db
        .prepare(
          "UPDATE scheduler_dispatch_lock SET token = 'replacement-owner', lease_until = ? WHERE id = 1"
        )
        .run(Date.now() + 60_000);
      const before = { ...state.lock() };
      const result = await state.start();
      failed(result, 'lock_timeout');
      assert.deepEqual({ ...state.lock() }, before);
      assert.equal(state.count('drain'), 0);
      assert.equal(state.count('migrations'), 0);
      assert.equal(state.count('deploy_started'), 0);
    }
  );

  test(
    'a real scheduler dispatch pass claims nothing while the deploy holds the lease',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, { BENCHMARK_DEPLOY_FIXTURE_DEPLOY_UNTIL: 'test_released:1' });
      const db = sqliteD1(state.db);
      const config = schedulerConfig('{"slots":8}');
      await scheduleRunChunks(db, {
        runId: 'fixture-run',
        entries: [{ model: 'claimable/model', variant: '' }],
        repetitions: 1,
        caseIds: ['case'],
        chunkSize: 1,
      });
      const result = state.start();
      await until(() => state.count('deploy_started') === 1);
      const held = { ...state.lock() };
      assert.equal(typeof held.token, 'string');
      assert.ok(held.lease_until > Date.now());
      assert.deepEqual(
        await claimScheduledChunks(db, config, Date.now(), 'contending-dispatch'),
        []
      );
      assert.equal(state.lock().token, held.token);
      assert.equal(
        state.db
          .prepare(
            "SELECT COUNT(*) AS n FROM scheduler_chunks WHERE status IN ('queued', 'active')"
          )
          .get().n,
        0
      );
      state.mark('test_released');
      assert.equal((await result).code, 0);
      released(state);
      const claims = await claimScheduledChunks(db, config, Date.now(), 'after-deploy');
      assert.equal(claims.length, 1);
      assert.equal(claims[0].model, 'claimable/model');
    }
  );

  test(
    'acquires an expired dispatch lease without changing operator state',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t);
      state.db.exec(
        "UPDATE scheduler_dispatch_lock SET token = 'expired-owner', lease_until = 1 WHERE id = 1"
      );
      const result = await state.start();
      assert.equal(result.code, 0, result.stdout);
      assert.equal(state.count('deploy_completed'), 1);
      diagnostics(result);
      released(state);
    }
  );

  function intentRow(state) {
    return {
      ...state.db
        .prepare('SELECT token, lease_until FROM scheduler_dispatch_lock WHERE id = 3')
        .get(),
    };
  }

  /** A D1 whose dispatch passes hold the lease while their occupancy read takes `holdMs`. */
  function slowPasses(d1, holdMs, onHold) {
    return new Proxy(d1, {
      get(target, property) {
        if (property !== 'prepare') {
          const value = target[property];
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return sql => {
          const statement = target.prepare(sql);
          if (sql !== SCHEDULER_LIVE_SQL) return statement;
          return {
            ...statement,
            async all() {
              onHold();
              await sleep(holdMs);
              return statement.all();
            },
          };
        };
      },
    });
  }

  test(
    'takes the lease from back-to-back dispatch passes within one dispatch lease',
    { timeout: 45_000 },
    async t => {
      const state = fixture(t, { BENCHMARK_DEPLOY_LOCK_TIMEOUT_MS: '8000' });
      let holds = 0;
      let stopped = false;
      const dispatcher = slowPasses(sqliteD1(state.db), 300, () => {
        holds += 1;
      });
      const config = schedulerConfig('{"slots":8}');
      const passes = (async () => {
        for (let pass = 0; !stopped; pass++) {
          const before = holds;
          await claimScheduledChunks(dispatcher, config, Date.now(), `dispatch-pass-${pass}`);
          if (holds === before) await sleep(5);
        }
      })();
      await until(() => holds >= 2);
      const result = await state.start();
      stopped = true;
      await passes;
      assert.equal(result.code, 0, result.stdout);
      const at = (kind, order) =>
        state.db
          .prepare(`SELECT at FROM fixture_events WHERE kind = ? ORDER BY rowid ${order} LIMIT 1`)
          .get(kind).at;
      assert.ok(at('acquire', 'DESC') - at('intent', 'ASC') <= SCHEDULER_DISPATCH_LEASE_MS);
      assert.equal(state.count('intent_cleared'), 1);
      assert.deepEqual(intentRow(state), { token: null, lease_until: 0 });
      assert.equal(state.count('unguarded_deploy'), 0);
      released(state);
    }
  );

  test(
    'bounds the deploy intent by the lock wait so a dead deploy cannot hold dispatch',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, { BENCHMARK_DEPLOY_LOCK_TIMEOUT_MS: '8000' });
      state.db
        .prepare(
          "UPDATE scheduler_dispatch_lock SET token = 'replacement-owner', lease_until = ? WHERE id = 1"
        )
        .run(Date.now() + 60_000);
      const startedAt = Date.now();
      const result = state.start();
      await until(() => state.count('intent') === 1);
      state.kill('SIGKILL');
      assert.equal((await result).signal, 'SIGKILL');
      const intent = intentRow(state);
      assert.match(intent.token, /^deploy-intent-/);
      assert.ok(intent.lease_until <= Date.now() + 8000);
      assert.ok(intent.lease_until >= startedAt);
    }
  );

  const PAUSE_TOKEN = 'operator-pause-fixture-secret';

  function pause(state, token = PAUSE_TOKEN, leaseUntil = Date.now() + 3_000_000_000) {
    state.db
      .prepare('UPDATE scheduler_dispatch_lock SET token = ?, lease_until = ? WHERE id = 1')
      .run(token, leaseUntil);
    return { token, lease_until: leaseUntil };
  }

  function between(events, start, end) {
    return events.slice(start + 1, end === -1 ? events.length : end);
  }

  test(
    'retains an operator pause unchanged and verifies it at every deployment checkpoint',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, {
        BENCHMARK_DEPLOY_FIXTURE_DRAIN_AFTER: '3',
        BENCHMARK_DEPLOY_FIXTURE_DEPLOY_UNTIL: 'verify_pause:1,test_released:1',
      });
      const db = sqliteD1(state.db);
      await scheduleRunChunks(db, {
        runId: 'fixture-run',
        entries: [{ model: 'claimable/model', variant: '' }],
        repetitions: 1,
        caseIds: ['case'],
        chunkSize: 1,
      });
      state.addLive();
      const held = pause(state);
      const result = state.start();
      await until(() => state.count('deploy_started') === 1);
      assert.deepEqual(
        await claimScheduledChunks(db, schedulerConfig('{"slots":8}'), Date.now(), 'contender'),
        []
      );
      state.mark('test_released');
      const finished = await result;
      assert.equal(finished.code, 0, finished.stdout);
      assert.deepEqual({ ...state.lock() }, held);
      assert.equal(state.count('renew'), 0);
      assert.equal(state.count('release'), 0);
      assert.equal(state.count('drain'), 3);
      const events = state.events();
      const migrations = events.indexOf('migrations');
      const started = events.indexOf('deploy_started');
      const completed = events.indexOf('deploy_completed');
      assert.ok(between(events, events.lastIndexOf('drain'), migrations).includes('verify_pause'));
      assert.ok(between(events, migrations, started).includes('verify_pause'));
      assert.ok(between(events, started, completed).includes('verify_pause'));
      assert.ok(between(events, completed, -1).includes('verify_pause'));
      assert.equal(state.count('unguarded_migrations'), 0);
      assert.equal(state.count('unguarded_deploy'), 0);
      const rows = diagnostics(finished);
      assert.ok(rows.some(row => row.event === 'benchmark_deploy_operator_pause_retained'));
      assert.ok(!rows.some(row => row.event === 'benchmark_deploy_lock_acquired'));
    }
  );

  for (const [checkpoint, change, reason] of [
    ['drain', 'resume', 'operator_pause_lost'],
    ['migrations', 'replace', 'operator_pause_lost'],
    ['deploy', 'resume', 'operator_pause_lost'],
    ['after_deploy', 'replace', 'deployed_operator_pause_unverified'],
  ]) {
    test(
      `fails closed without touching the lock when an operator pause is ${change}d during ${checkpoint}`,
      { timeout: 30_000 },
      async t => {
        const state = fixture(t, {
          BENCHMARK_DEPLOY_FIXTURE_PAUSE_CHANGE_AT: checkpoint,
          BENCHMARK_DEPLOY_FIXTURE_PAUSE_CHANGE: change,
          BENCHMARK_DEPLOY_FIXTURE_DRAIN_AFTER: '3',
          ...(checkpoint === 'deploy' ? { BENCHMARK_DEPLOY_FIXTURE_DEPLOY_UNTIL: 'never' } : {}),
        });
        state.addLive();
        pause(state);
        const result = await state.start();
        failed(result, reason);
        assert.equal(state.count('pause_changed'), 1);
        assert.equal(state.count('renew'), 0);
        assert.equal(state.count('release'), 0);
        const lock = { ...state.lock() };
        if (change === 'resume') assert.deepEqual(lock, { token: null, lease_until: 0 });
        else assert.equal(lock.token, 'operator-pause-replacement');
        if (checkpoint === 'drain') assert.equal(state.count('migrations'), 0);
        if (checkpoint === 'drain' || checkpoint === 'migrations') {
          assert.equal(state.count('deploy_started'), 0);
        }
        if (checkpoint === 'deploy') {
          assert.equal(state.count('deploy_aborted'), 1);
          assert.equal(state.count('deploy_completed'), 0);
        }
        if (checkpoint === 'after_deploy') assert.equal(state.count('deploy_completed'), 1);
      }
    );
  }

  for (const token of [
    'operator-pausefixture',
    'Operator-pause-fixture',
    'xoperator-pause-fixture',
  ]) {
    test(
      `treats unexpired owner ${token} as contention, not an operator pause`,
      { timeout: 30_000 },
      async t => {
        const state = fixture(t, { BENCHMARK_DEPLOY_LOCK_TIMEOUT_MS: '500' });
        const held = pause(state, token, Date.now() + 60_000);
        const result = await state.start();
        failed(result, 'lock_timeout');
        assert.deepEqual({ ...state.lock() }, held);
        assert.equal(state.count('verify_pause'), 0);
        assert.equal(state.count('drain'), 0);
      }
    );
  }

  test(
    'acquires an expired operator pause like any expired lease',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t);
      pause(state, 'operator-pause-expired', 1);
      const result = await state.start();
      assert.equal(result.code, 0, result.stdout);
      assert.equal(state.count('verify_pause'), 0);
      assert.equal(state.count('deploy_completed'), 1);
      released(state);
    }
  );

  test(
    'fails closed when queued or active chunks do not drain in time',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, { BENCHMARK_DEPLOY_DRAIN_TIMEOUT_MS: '400' });
      state.addLive();
      const result = await state.start();
      failed(result, 'drain_timeout');
      assert.equal(state.count('migrations'), 0);
      assert.equal(state.count('deploy_started'), 0);
      assert.equal(
        state.db
          .prepare(
            "SELECT COUNT(*) AS n FROM scheduler_chunks WHERE status IN ('queued', 'active')"
          )
          .get().n,
        2
      );
      released(state);
    }
  );

  test(
    'a queued claim whose queue lease expired does not hold the drain',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t);
      state.addChunk('undelivered-claim', 'queued', 0, Date.now() - 1_000);
      const result = await state.start();
      assert.equal(result.code, 0, result.stdout);
      assert.equal(state.count('drain'), 1);
      assert.equal(state.count('deploy_completed'), 1);
      assert.equal(state.count('unguarded_deploy'), 0);
      assert.equal(
        state.db.prepare("SELECT status FROM scheduler_chunks WHERE id = 'undelivered-claim'").get()
          .status,
        'queued'
      );
      assert.ok(
        diagnostics(result).some(
          row =>
            row.event === 'benchmark_deploy_drain_progress' &&
            row.queued === 0 &&
            row.active === 0 &&
            row.expired === 1
        )
      );
      released(state);
    }
  );

  test(
    'a queued claim with a live queue lease holds the drain until it times out',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, { BENCHMARK_DEPLOY_DRAIN_TIMEOUT_MS: '400' });
      state.addChunk('delivering-claim', 'queued', 0, Date.now() + 60_000);
      const result = await state.start();
      failed(result, 'drain_timeout');
      assert.equal(state.count('migrations'), 0);
      assert.equal(state.count('deploy_started'), 0);
      released(state);
    }
  );

  const CONTAINER_MARKER = /^container-inputs:[0-9a-f]{64}$/;

  test(
    'rolls containers on an unmarked deployment, then skips the rollout when container inputs are unchanged',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, { BENCHMARK_DEPLOY_FIXTURE_ROLLOUT_POLLS: '2' });
      const first = await state.start();
      assert.equal(first.code, 0, first.stdout);
      assert.equal(state.count('deploy_containers_configured'), 1);
      assert.equal(state.count('deploy_containers_none'), 0);
      const [marker] = state.deployedMessages();
      assert.match(marker, CONTAINER_MARKER);
      assert.ok(
        diagnostics(first).some(
          row => row.event === 'benchmark_deploy_container_inputs' && row.deployed === 'unknown'
        )
      );

      const second = await state.start();
      assert.equal(second.code, 0, second.stdout);
      assert.equal(state.count('deploy_containers_configured'), 1);
      assert.equal(state.count('deploy_containers_none'), 1);
      assert.deepEqual(state.deployedMessages(), [marker, marker]);
      assert.ok(
        diagnostics(second).some(
          row => row.event === 'benchmark_deploy_container_inputs' && row.deployed === 'unchanged'
        )
      );
      assert.equal(state.count('unguarded_deploy'), 0);
      released(state);
    }
  );

  test(
    'rolls containers when the rolled-out version carries different container inputs',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t);
      state.rollOut(`container-inputs:${'0'.repeat(64)}`);
      const result = await state.start();
      assert.equal(result.code, 0, result.stdout);
      assert.equal(state.count('deploy_containers_configured'), 1);
      assert.equal(state.count('deploy_containers_none'), 0);
      assert.ok(
        diagnostics(result).some(
          row => row.event === 'benchmark_deploy_container_inputs' && row.deployed === 'changed'
        )
      );
    }
  );

  test(
    're-runs the container rollout once when the Worker is live but the rollout did not apply',
    { timeout: 45_000 },
    async t => {
      const state = fixture(t, { BENCHMARK_DEPLOY_FIXTURE_HALF_APPLY: 'once' });
      state.rollOut(`container-inputs:${'0'.repeat(64)}`);
      const result = await state.start();
      assert.equal(result.code, 1);
      const rows = diagnostics(result, { commandOutput: true });
      assert.deepEqual(
        rows.filter(row => row.event === 'benchmark_deploy_half_applied').map(row => row.rollout),
        ['rerun', 'rerun-ok']
      );
      assert.equal(state.count('deploy_half_applied'), 1);
      assert.equal(state.count('deploy_completed'), 1);
      assert.equal(state.count('deploy_containers_configured'), 2);
      released(state);

      const next = await state.start();
      assert.equal(next.code, 0, next.stdout);
      assert.equal(state.count('deploy_containers_none'), 1);
      assert.equal(state.count('deploy_containers_configured'), 2);
    }
  );

  test(
    'reports a failed rollout re-run and does not let the next deploy trust the marker',
    { timeout: 45_000 },
    async t => {
      const state = fixture(t, { BENCHMARK_DEPLOY_FIXTURE_HALF_APPLY: 'always' });
      state.rollOut(`container-inputs:${'0'.repeat(64)}`);
      const result = await state.start();
      assert.equal(result.code, 1);
      const rows = diagnostics(result, { commandOutput: true });
      assert.deepEqual(
        rows.filter(row => row.event === 'benchmark_deploy_half_applied').map(row => row.rollout),
        ['rerun', 'rerun-failed']
      );
      assert.equal(state.count('deploy_completed'), 0);
      released(state);

      const next = await state.start([], { BENCHMARK_DEPLOY_FIXTURE_HALF_APPLY: '' });
      assert.equal(next.code, 0, next.stdout);
      const nextRows = diagnostics(next);
      assert.ok(
        nextRows.some(
          row => row.event === 'benchmark_deploy_container_inputs' && row.deployed !== 'unchanged'
        )
      );
      assert.equal(state.count('deploy_containers_none'), 0);
    }
  );

  test(
    'does not re-run the rollout when the applied container state is unknown',
    { timeout: 45_000 },
    async t => {
      const state = fixture(t, {
        BENCHMARK_DEPLOY_FIXTURE_HALF_APPLY: 'once',
        BENCHMARK_DEPLOY_FIXTURE_CONTAINERS: 'missing',
      });
      const result = await state.start();
      assert.equal(result.code, 1);
      const rows = diagnostics(result, { commandOutput: true });
      assert.deepEqual(
        rows
          .filter(row => row.event === 'benchmark_deploy_deploy_failure_state')
          .map(row => ({ live: row.live, applied: row.applied })),
        [{ live: 'ours', applied: 'unknown' }]
      );
      assert.equal(rows.filter(row => row.event === 'benchmark_deploy_half_applied').length, 0);
      assert.equal(state.count('deploy_containers_configured'), 1);
      assert.equal(state.deployedMessages().length, 1);
      released(state);
    }
  );

  test(
    'does not trust the marker of a deploy whose image never reached the containers',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t);
      state.rollOut(`container-inputs:${'0'.repeat(64)}`);
      const failedRun = await state.start([], { BENCHMARK_DEPLOY_FIXTURE_IMAGE_PUSH_FAIL: '1' });
      assert.equal(failedRun.code, 1);
      assert.match(state.deployedMessages().at(-1), CONTAINER_MARKER);
      diagnostics(failedRun, { commandOutput: true });
      const result = await state.start();
      assert.equal(result.code, 0, result.stdout);
      assert.equal(state.count('deploy_containers_configured'), 3);
      assert.equal(state.count('deploy_containers_none'), 0);
      assert.ok(
        diagnostics(result).some(
          row => row.event === 'benchmark_deploy_container_inputs' && row.deployed === 'changed'
        )
      );
      released(state);
    }
  );

  test(
    'container inputs change with the image build context and the containers configuration only',
    { timeout: 45_000 },
    async t => {
      const state = fixture(t);
      const copy = packageCopy(t);
      const deploy = async () => {
        const result = await state.start([], {}, copy.script);
        assert.equal(result.code, 0, result.stdout);
        return state.deployedMessages().at(-1);
      };
      const original = await deploy();
      assert.match(original, CONTAINER_MARKER);

      copy.edit('wrangler.jsonc', text =>
        text.replace('"compatibility_date"', '"keep_vars": true,\n  "compatibility_date"')
      );
      assert.equal(await deploy(), original);
      assert.equal(state.count('deploy_containers_none'), 1);

      copy.edit('container/server.mjs', text => `${text}\n// changed\n`);
      const serverChanged = await deploy();
      assert.notEqual(serverChanged, original);
      assert.equal(state.count('deploy_containers_configured'), 2);

      copy.edit('wrangler.jsonc', text =>
        text.replace('"instance_type": "standard-2"', '"instance_type": "standard-1"')
      );
      const configChanged = await deploy();
      assert.notEqual(configChanged, serverChanged);
      assert.equal(state.count('deploy_containers_configured'), 3);
      assert.equal(state.count('deploy_containers_none'), 1);
    }
  );

  test(
    'container inputs follow a Dockerfile that sits outside its build context',
    { timeout: 45_000 },
    async t => {
      const state = fixture(t);
      const copy = packageCopy(t);
      copy.move('container/Dockerfile', 'docker/Dockerfile');
      copy.edit('wrangler.jsonc', text =>
        text.replace(
          '"image": "./container/Dockerfile",',
          '"image": "./docker/Dockerfile",\n      "image_build_context": "./container",'
        )
      );
      const deploy = async () => {
        const result = await state.start([], {}, copy.script);
        assert.equal(result.code, 0, result.stdout);
        return state.deployedMessages().at(-1);
      };
      const original = await deploy();
      assert.equal(await deploy(), original);
      assert.equal(state.count('deploy_containers_none'), 1);

      copy.edit('docker/Dockerfile', text => `${text}\n# changed\n`);
      assert.notEqual(await deploy(), original);
      assert.equal(state.count('deploy_containers_configured'), 2);
      assert.equal(state.count('deploy_containers_none'), 1);
    }
  );

  for (const [name, rolledOutMessage, runEnv] of [
    ['the deployment list fails', true, { BENCHMARK_DEPLOY_FIXTURE_DEPLOYMENTS: 'fail' }],
    [
      'the deployment list is malformed',
      true,
      { BENCHMARK_DEPLOY_FIXTURE_DEPLOYMENTS: 'malformed' },
    ],
    ['traffic was split across versions', true, { BENCHMARK_DEPLOY_FIXTURE_DEPLOYMENTS: 'split' }],
    [
      'the container listing fails',
      true,
      { BENCHMARK_DEPLOY_FIXTURE_CONTAINERS: 'fail', BENCHMARK_DEPLOY_ROLLOUT_TIMEOUT_MS: '300' },
    ],
    [
      'the container application is missing',
      true,
      { BENCHMARK_DEPLOY_FIXTURE_CONTAINERS: 'missing' },
    ],
    ['the rolled-out version has no message', null, {}],
    ['the rolled-out version has an unrelated message', 'Automatic deployment on upload.', {}],
  ]) {
    test(
      `rolls containers when the deployed container inputs are unknown because ${name}`,
      { timeout: 30_000 },
      async t => {
        const state = fixture(t);
        const first = await state.start();
        assert.equal(first.code, 0, first.stdout);
        const [marker] = state.deployedMessages();
        state.rollOut(rolledOutMessage === true ? marker : rolledOutMessage);
        const result = await state.start([], runEnv);
        assert.equal(result.code, 0, result.stdout);
        assert.equal(state.count('deploy_containers_configured'), 2);
        assert.equal(state.count('deploy_containers_none'), 0);
        assert.equal(state.count('acquire'), 2);
        assert.equal(state.count('migrations'), 2);
        assert.ok(
          diagnostics(result).some(
            row => row.event === 'benchmark_deploy_container_inputs' && row.deployed === 'unknown'
          )
        );
      }
    );
  }

  test(
    'deploys without draining or taking the dispatch lease when container inputs and migrations are unchanged',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t);
      assert.equal((await state.start()).code, 0);
      const acquired = state.count('acquire');
      const drained = state.count('drain');
      const polled = state.count('rollout_poll');
      state.addLive();
      const result = await state.start();
      assert.equal(result.code, 0, result.stdout);
      assert.equal(state.count('acquire'), acquired);
      assert.equal(state.count('drain'), drained);
      assert.equal(state.count('migrations'), 1);
      assert.equal(state.count('drainless_deploy'), 1);
      assert.equal(state.count('unguarded_deploy'), 0);
      assert.equal(state.count('deploy_containers_none'), 1);
      assert.equal(state.count('rollout_poll'), polled);
      assert.deepEqual(
        state.db
          .prepare(
            "SELECT status FROM scheduler_chunks WHERE id IN ('queued-chunk', 'active-chunk') ORDER BY id"
          )
          .all()
          .map(row => row.status),
        ['active', 'queued']
      );
      assert.ok(
        diagnostics(result).some(
          row => row.event === 'benchmark_deploy_started' && row.drain === 'skipped'
        )
      );
      released(state);
    }
  );

  test(
    'reads the D1 binding and migrations directory from wrangler.jsonc',
    { timeout: 45_000 },
    async t => {
      const state = fixture(t);
      const copy = packageCopy(t);
      copy.move('migrations', 'db/migrations');
      copy.edit('wrangler.jsonc', text => {
        const binding = text.replace('"binding": "BENCH_DB"', '"binding": "RENAMED_DB"');
        assert.notEqual(binding, text, 'wrangler.jsonc still has the original D1 binding');
        const migrations = binding.replace(
          '"migrations_dir": "migrations"',
          '"migrations_dir": "db/migrations"'
        );
        assert.notEqual(
          migrations,
          binding,
          'wrangler.jsonc still has the original migrations_dir'
        );
        return migrations;
      });
      const first = await state.start([], {}, copy.script);
      assert.equal(first.code, 0, first.stdout + first.stderr);
      assert.equal(state.count('migrations'), 1);
      assert.equal(state.count('unguarded_migrations'), 0);

      copy.write('db/migrations/9999_pending.sql', 'CREATE TABLE pending_custom (id INTEGER);');
      const result = await state.start([], {}, copy.script);
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.equal(state.count('acquire'), 2);
      assert.equal(state.count('migrations'), 2);
      assert.equal(state.count('drainless_deploy'), 0);
      assert.equal(state.count('unguarded_migrations'), 0);
      assert.ok(
        diagnostics(result).some(
          row => row.event === 'benchmark_deploy_migrations_pending' && row.pending === 1
        )
      );
      released(state);
    }
  );

  for (const [name, mutate] of [
    ['missing', text => text.replace(/"d1_databases": \[[\s\S]*?\n {2}\],\n/, '')],
    ['empty', text => text.replace(/"d1_databases": \[[\s\S]*?\n {2}\],/, '"d1_databases": [],')],
    [
      'multi-entry',
      text =>
        text.replace(
          '"d1_databases": [',
          '"d1_databases": [\n    {\n      "binding": "OTHER_DB",\n    },'
        ),
    ],
    [
      'missing-migrations-directory',
      text => {
        const changed = text.replace(
          '"migrations_dir": "migrations"',
          '"migrations_dir": "does-not-exist"'
        );
        assert.notEqual(changed, text);
        return changed;
      },
    ],
    [
      'file-migrations-directory',
      text => {
        const changed = text.replace(
          '"migrations_dir": "migrations"',
          '"migrations_dir": "wrangler.jsonc"'
        );
        assert.notEqual(changed, text);
        return changed;
      },
    ],
    [
      'mismatched-container-max-instances',
      text => {
        const changed = text.replace('"max_instances": 250', '"max_instances": 249');
        assert.notEqual(changed, text);
        return changed;
      },
    ],
    [
      'mismatched-queue-max-concurrency',
      text => {
        const changed = text.replace('"max_concurrency": 250', '"max_concurrency": 249');
        assert.notEqual(changed, text);
        return changed;
      },
    ],
  ]) {
    test(`rejects ${name} configuration`, async t => {
      const state = fixture(t);
      const copy = packageCopy(t);
      copy.edit('wrangler.jsonc', mutate);
      const result = await state.start([], {}, copy.script);
      failed(result, 'invalid_configuration');
      assert.equal(state.count('migrations'), 0);
    });
  }

  test(
    'drains under the lease when a migration is pending even though container inputs are unchanged',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, { BENCHMARK_DEPLOY_FIXTURE_DRAIN_AFTER: '3' });
      assert.equal((await state.start()).code, 0);
      state.db.exec('DELETE FROM d1_migrations WHERE id = (SELECT MAX(id) FROM d1_migrations)');
      state.addLive();
      const result = await state.start();
      assert.equal(result.code, 0, result.stdout);
      assert.equal(state.count('acquire'), 2);
      assert.equal(state.count('migrations'), 2);
      assert.ok(state.events().lastIndexOf('migrations') > state.events().lastIndexOf('drain'));
      assert.equal(state.count('deploy_containers_none'), 1);
      assert.equal(state.count('drainless_deploy'), 0);
      assert.equal(state.count('unguarded_deploy'), 0);
      assert.ok(
        diagnostics(result).some(
          row => row.event === 'benchmark_deploy_migrations_pending' && row.pending === 1
        )
      );
      released(state);
    }
  );

  for (const [name, runEnv] of [
    ['cannot be read', { BENCHMARK_DEPLOY_FIXTURE_APPLIED_MIGRATIONS: 'fail' }],
    ['are malformed', { BENCHMARK_DEPLOY_FIXTURE_BAD_JSON: 'applied_migrations' }],
  ]) {
    test(`drains under the lease when applied migrations ${name}`, { timeout: 30_000 }, async t => {
      const state = fixture(t);
      assert.equal((await state.start()).code, 0);
      const result = await state.start([], runEnv);
      assert.equal(result.code, 0, result.stdout);
      assert.equal(state.count('acquire'), 2);
      assert.equal(state.count('migrations'), 2);
      assert.equal(state.count('drainless_deploy'), 0);
      assert.equal(state.count('unguarded_deploy'), 0);
      assert.ok(
        diagnostics(result).some(
          row => row.event === 'benchmark_deploy_migrations_pending' && row.pending === 'unknown'
        )
      );
      released(state);
    });
  }

  test(
    'falls back to a rolling deploy when the deploy without a container rollout fails',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t);
      assert.equal((await state.start()).code, 0);
      const result = await state.start([], { BENCHMARK_DEPLOY_FIXTURE_ROLLOUT_NONE_FAIL: '1' });
      assert.equal(result.code, 0, result.stdout);
      const events = state.events();
      assert.ok(
        events.lastIndexOf('deploy_containers_configured') >
          events.indexOf('deploy_containers_none')
      );
      assert.equal(state.count('deploy_completed'), 2);
      assert.ok(
        diagnostics(result).some(row => row.event === 'benchmark_deploy_rollout_skip_failed')
      );
      released(state);
    }
  );

  test(
    'holds the dispatch lease until the container rollout finishes',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, { BENCHMARK_DEPLOY_FIXTURE_ROLLOUT_POLLS: '3' });
      const result = await state.start();
      assert.equal(result.code, 0, result.stdout);
      const events = state.events();
      assert.equal(state.count('rollout_poll'), 4);
      assert.ok(events.indexOf('rollout_poll') > events.indexOf('deploy_completed'));
      assert.ok(events.indexOf('release') > events.lastIndexOf('rollout_poll'));
      assert.equal(state.count('rollout_without_lease'), 0);
      const progress = diagnostics(result)
        .filter(row => row.event === 'benchmark_deploy_rollout_progress')
        .map(row => row.rolling);
      assert.deepEqual(progress, [1, 1, 1, 0]);
      released(state);
    }
  );

  test(
    'stops waiting for a rollout at its deadline and still releases the lease',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, {
        BENCHMARK_DEPLOY_FIXTURE_ROLLOUT_POLLS: '1000000',
        BENCHMARK_DEPLOY_ROLLOUT_TIMEOUT_MS: '300',
      });
      const result = await state.start();
      assert.equal(result.code, 0, result.stdout);
      assert.ok(
        diagnostics(result).some(row => row.event === 'benchmark_deploy_rollout_wait_timeout')
      );
      released(state);
    }
  );

  test(
    'keeps polling through unreadable rollout state until the rollout is observed finished',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, { BENCHMARK_DEPLOY_FIXTURE_CONTAINER_INFO: 'fail:2' });
      const result = await state.start();
      assert.equal(result.code, 0, result.stdout);
      assert.equal(state.count('rollout_poll'), 3);
      const rows = diagnostics(result);
      assert.deepEqual(
        rows
          .filter(row => row.event === 'benchmark_deploy_rollout_progress')
          .map(row => row.rolling),
        [null, null, 0]
      );
      assert.ok(!rows.some(row => row.event === 'benchmark_deploy_rollout_wait_timeout'));
      released(state);
    }
  );

  test(
    'does not wait when the container application is absent from the listing',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, { BENCHMARK_DEPLOY_FIXTURE_CONTAINERS: 'missing' });
      const result = await state.start();
      assert.equal(result.code, 0, result.stdout);
      assert.equal(state.count('rollout_poll'), 0);
      assert.ok(
        diagnostics(result).some(row => row.event === 'benchmark_deploy_rollout_unobservable')
      );
      released(state);
    }
  );

  test(
    'renews the lease while draining and throughout a long deployment',
    { timeout: 90_000 },
    async t => {
      const state = fixture(t, {
        BENCHMARK_DEPLOY_DEPLOY_TIMEOUT_MS: '30000',
        BENCHMARK_DEPLOY_FIXTURE_DRAIN_UNTIL: 'renew:1',
        BENCHMARK_DEPLOY_FIXTURE_DEPLOY_UNTIL: 'renew:2',
      });
      state.addLive();
      const result = await state.start();
      assert.equal(result.code, 0, result.stdout);
      const events = state.events();
      assert.ok(events.indexOf('renew') < events.lastIndexOf('drain'));
      const duringDeploy = events.slice(
        events.indexOf('deploy_started') + 1,
        events.indexOf('deploy_completed')
      );
      assert.ok(duringDeploy.filter(event => event === 'renew').length >= 2);
      assert.equal(state.count('drain_without_lease'), 0);
      diagnostics(result);
      released(state);
    }
  );

  test(
    'retries transient renewal failures without aborting a deploy whose lease is still held',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, {
        BENCHMARK_DEPLOY_FIXTURE_RENEW_FAILURES_DURING_DEPLOY: '2',
        BENCHMARK_DEPLOY_FIXTURE_DEPLOY_UNTIL: 'renew:3',
      });
      const result = await state.start();
      assert.equal(result.code, 0, result.stdout);
      assert.equal(state.count('renew_transient'), 2);
      assert.equal(state.count('deploy_aborted'), 0);
      assert.equal(state.count('deploy_completed'), 1);
      const retries = diagnostics(result)
        .filter(row => row.event === 'benchmark_deploy_lease_renewal_retry')
        .map(row => row.reason);
      assert.deepEqual(retries, ['command_failed', 'invalid_d1_response']);
      released(state);
    }
  );

  test(
    'retries a transient renewal failure on the post-deploy check',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, {
        BENCHMARK_DEPLOY_FIXTURE_RENEW_FAILURES_AFTER_DEPLOY: '1',
        BENCHMARK_DEPLOY_FIXTURE_DEPLOY_MS: '200',
      });
      const result = await state.start();
      assert.equal(result.code, 0, result.stdout);
      assert.equal(state.count('deploy_completed'), 1);
      assert.equal(state.count('renew_after_deploy_transient'), 1);
      assert.ok(
        diagnostics(result).some(
          row =>
            row.event === 'benchmark_deploy_lease_renewal_retry' && row.reason === 'command_failed'
        )
      );
      released(state);
    }
  );

  test(
    'reports a completed deploy whose lease cannot be confirmed afterwards distinctly',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, { BENCHMARK_DEPLOY_FIXTURE_LOSE_AFTER_DEPLOY: '1' });
      const result = await state.start();
      failed(result, 'deployed_lease_unverified');
      assert.equal(state.count('deploy_completed'), 1);
      assert.ok(
        diagnostics(result).some(
          row => row.event === 'benchmark_deploy_completed' && row.phase === 'deploy'
        )
      );
      assert.equal(state.lock().token, 'replacement-owner');
    }
  );

  test(
    'prints the last wrangler output with secrets redacted when the deploy command fails',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, {
        BENCHMARK_DEPLOY_FIXTURE_DEPLOY_FAIL: '1',
        BENCHMARK_DEPLOY_FIXTURE_SECRET: 'fixture-secret-value-9f3c',
      });
      const result = await state.start();
      failed(result, 'command_failed', { commandOutput: true });
      assert.match(result.stderr, /token='\[redacted\]'/);
      assert.match(result.stderr, /CLOUDFLARE_API_TOKEN=\[redacted\]/);
      assert.match(result.stderr, /authorization=\[redacted\]/);
      assert.match(result.stderr, /--- end wrangler output ---/);
      assert.equal(state.count('deploy_failed'), 1);
      released(state);
    }
  );

  test(
    'does not deploy and prints redacted output when migrations fail',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, {
        BENCHMARK_DEPLOY_FIXTURE_MIGRATION_FAIL: '1',
        BENCHMARK_DEPLOY_FIXTURE_SECRET: 'fixture-secret-value-9f3c',
      });
      const result = await state.start();
      failed(result, 'command_failed', { commandOutput: true });
      assert.equal(state.count('deploy_started'), 0);
      released(state);
    }
  );

  test(
    'keeps a successful deploy quiet and does not print command output',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t);
      const result = await state.start();
      assert.equal(result.code, 0, result.stdout);
      assert.doesNotMatch(result.stderr, /--- wrangler/);
      diagnostics(result);
      released(state);
    }
  );

  test(
    'lease loss before migrations prevents any deployment work',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, { BENCHMARK_DEPLOY_FIXTURE_LOSE_ON_RENEW: '1' });
      const result = await state.start();
      failed(result, 'lease_lost');
      assert.equal(state.count('migrations'), 0);
      assert.equal(state.count('deploy_started'), 0);
      assert.equal(state.lock().token, 'replacement-owner');
    }
  );

  test(
    'rechecks lease ownership after migrations before deployment',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, { BENCHMARK_DEPLOY_FIXTURE_LOSE_AFTER_MIGRATION: '1' });
      const result = await state.start();
      failed(result, 'lease_lost');
      assert.equal(state.count('migrations'), 1);
      assert.equal(state.count('deploy_started'), 0);
      assert.equal(state.lock().token, 'replacement-owner');
    }
  );

  test(
    'aborts an in-flight deploy when another owner replaces its lease',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, {
        BENCHMARK_DEPLOY_FIXTURE_LOSE_DURING_DEPLOY: '1',
        BENCHMARK_DEPLOY_FIXTURE_DEPLOY_UNTIL: 'never',
      });
      const result = await state.start();
      failed(result, 'lease_lost');
      assert.equal(state.count('deploy_started'), 1);
      assert.equal(state.count('deploy_aborted'), 1);
      assert.equal(state.count('deploy_completed'), 0);
      assert.equal(state.lock().token, 'replacement-owner');
    }
  );

  test(
    'aborts deployment on a stalled renewal rather than allowing lease expiry',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, {
        BENCHMARK_DEPLOY_LEASE_MS: '8000',
        BENCHMARK_DEPLOY_COMMAND_TIMEOUT_MS: '3000',
        BENCHMARK_DEPLOY_FIXTURE_RENEW_DELAY_MS: '12000',
        BENCHMARK_DEPLOY_FIXTURE_DEPLOY_UNTIL: 'never',
      });
      const result = await state.start();
      failed(result, 'lease_lost');
      assert.equal(state.count('deploy_aborted'), 1);
      assert.equal(state.count('deploy_completed'), 0);
      released(state);
    }
  );

  test('rejects malformed D1 output without exposing it', { timeout: 30_000 }, async t => {
    const state = fixture(t, { BENCHMARK_DEPLOY_FIXTURE_BAD_JSON: 'drain' });
    const result = await state.start();
    failed(result, 'invalid_d1_response');
    assert.equal(state.count('deploy_started'), 0);
    released(state);
  });

  test(
    'handles interruption by aborting deployment and releasing its lease',
    { timeout: 30_000 },
    async t => {
      const state = fixture(t, { BENCHMARK_DEPLOY_FIXTURE_DEPLOY_UNTIL: 'never' });
      const result = state.start();
      await until(() => state.count('deploy_started') === 1);
      state.kill('SIGTERM');
      failed(await result, 'interrupted');
      assert.equal(state.count('deploy_aborted'), 1);
      released(state);
    }
  );

  test(
    'process death leaves a finite lease that expires without queue mutations',
    { timeout: 45_000 },
    async t => {
      const state = fixture(t, {
        BENCHMARK_DEPLOY_LEASE_MS: '8000',
        BENCHMARK_DEPLOY_COMMAND_TIMEOUT_MS: '3000',
      });
      state.addLive();
      const result = state.start();
      await until(() => state.count('drain') >= 1);
      state.kill('SIGKILL');
      assert.equal((await result).signal, 'SIGKILL');
      const lock = { ...state.lock() };
      assert.ok(lock.lease_until > Date.now());
      assert.ok(lock.lease_until <= Date.now() + 8000);
      await sleep(Math.max(1, lock.lease_until - Date.now() + 30));
      const recovered = state.db
        .prepare(`INSERT INTO scheduler_dispatch_lock (id, token, lease_until)
    VALUES (1, 'recovery-owner', ?) ON CONFLICT (id) DO UPDATE SET token = excluded.token,
    lease_until = excluded.lease_until WHERE scheduler_dispatch_lock.lease_until <= ? RETURNING token`)
        .get(Date.now() + 1000, Date.now());
      assert.equal(recovered.token, 'recovery-owner');
      assert.equal(state.count('migrations'), 0);
      assert.equal(state.count('deploy_started'), 0);
    }
  );

  test('production manual and automatic benchmark paths alone select the guarded package command', () => {
    const workflow = load(
      readFileSync(
        new URL('../../../.github/workflows/deploy-workers.yml', import.meta.url),
        'utf8'
      )
    );
    for (const [job, variable] of [
      ['deploy-manual-sts', 'inputs.worker'],
      ['deploy-changed-sts', 'matrix.worker'],
    ]) {
      const steps = workflow.jobs[job].steps;
      // Every upload sits behind the bundle gate: a skip runs neither the
      // benchmark's own deploy nor the standard one.
      const gate = "steps.bundle.outputs.deploy != 'false'";
      const guarded = steps.filter(step => step.name === 'Drain and deploy benchmark');
      assert.equal(guarded.length, 1);
      assert.equal(guarded[0].if, `${gate} && (${variable} == 'services/auto-routing-benchmark')`);
      assert.equal(guarded[0].run, 'pnpm run deploy');
      assert.equal(guarded[0]['working-directory'], `\${{ ${variable} }}`);
      assert.equal(guarded[0].env.CLOUDFLARE_API_TOKEN, '${{ steps.sts.outputs.token }}');
      assert.equal(
        workflow.jobs[job]['timeout-minutes'],
        `\${{ ${variable} == 'services/auto-routing-benchmark' && 60 || 25 }}`
      );
      const standard = steps.find(step => step.name === 'Deploy to Cloudflare Workers');
      assert.equal(standard.if, `${gate} && ${variable} != 'services/auto-routing-benchmark'`);
      assert.match(standard.with.preCommands, /pnpm run predeploy/);
      assert.match(standard.with.command, /deploy/);
    }
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(manifest.scripts.deploy, 'node scripts/deploy.mjs');
    assert.equal(manifest.scripts.predeploy, undefined);
    // The package CI command must run BOTH deploy-proof suites; keep the assertion about that
    // contract instead of pinning the whole runner line.
    for (const suite of ['scripts/deploy.test.mjs', 'scripts/legacy-cancel.test.mjs']) {
      assert.match(manifest.scripts['test:deploy'], new RegExp(`(^|\\s)${suite}(\\s|$)`));
    }
    assert.match(manifest.scripts.test, /pnpm run test:deploy/);
  });

  test('retries transient Cloudflare D1 authentication propagation errors before the first D1 success', async t => {
    const state = fixture(t, {
      BENCHMARK_DEPLOY_AUTH_READY_TIMEOUT_MS: '5000',
      BENCHMARK_DEPLOY_FIXTURE_D1_AUTH_FAILURES: '2',
    });
    const result = await state.start();
    assert.equal(result.code, 0, result.stderr);
    assert.equal(state.count('d1_auth_10000'), 2);
    const events = result.stdout
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    assert.equal(
      events.filter(entry => entry.event === 'benchmark_deploy_d1_auth_retry').length,
      2
    );
    assert.equal(state.count('deploy_completed'), 1);
  });

  test('fails fast on D1 authentication error once D1 has already accepted the token', async t => {
    const state = fixture(t, {
      BENCHMARK_DEPLOY_AUTH_READY_TIMEOUT_MS: '5000',
      BENCHMARK_DEPLOY_FIXTURE_D1_AUTH_FAIL_KIND: 'acquire',
    });
    const result = await state.start();
    assert.equal(result.code, 1);
    assert.equal(state.count('d1_auth_kind_fail'), 1);
    const events = result.stdout
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    assert.equal(
      events.filter(entry => entry.event === 'benchmark_deploy_d1_auth_retry').length,
      0
    );
    assert.match(result.stderr, /Authentication error \[code: 10000\]/);
  });

  test('stops retrying initial D1 authentication errors once the auth-ready budget expires', async t => {
    const state = fixture(t, {
      BENCHMARK_DEPLOY_AUTH_READY_TIMEOUT_MS: '3000',
      BENCHMARK_DEPLOY_POLL_INTERVAL_MS: '100',
      BENCHMARK_DEPLOY_FIXTURE_D1_AUTH_FAILURES: '99',
    });
    const result = await state.start();
    assert.equal(result.code, 1);
    const events = result.stdout
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    const retries = events.filter(entry => entry.event === 'benchmark_deploy_d1_auth_retry').length;
    assert.ok(retries >= 1, `expected at least one retry, saw ${retries}`);
    assert.ok(
      state.count('d1_auth_10000') >= retries,
      `expected failed attempts >= retries, saw ${state.count('d1_auth_10000')}`
    );
    assert.match(result.stderr, /Authentication error \[code: 10000\]/);
  });

  test('does not retry D1 authentication errors during cleanup after SIGTERM', async t => {
    const state = fixture(t, {
      BENCHMARK_DEPLOY_AUTH_READY_TIMEOUT_MS: '30000',
      BENCHMARK_DEPLOY_POLL_INTERVAL_MS: '1500',
      BENCHMARK_DEPLOY_FIXTURE_BAD_JSON: 'intent',
      BENCHMARK_DEPLOY_FIXTURE_D1_AUTH_FAILURES: '99',
    });
    const running = state.start();
    await until(() => state.count('acquire') >= 1);
    const started = Date.now();
    state.kill('SIGTERM');
    const result = await running;
    const elapsedMs = Date.now() - started;
    assert.equal(result.code, 1);
    assert.ok(elapsedMs < 5_000, `cleanup hung for ${elapsedMs}ms`);
    assert.equal(state.count('release'), 1);
  });

  test('caps stalled D1 authentication retries at the auth-ready deadline', async t => {
    const state = fixture(t, {
      BENCHMARK_DEPLOY_AUTH_READY_TIMEOUT_MS: '1500',
      BENCHMARK_DEPLOY_COMMAND_TIMEOUT_MS: '10000',
      BENCHMARK_DEPLOY_LEASE_MS: '30000',
      BENCHMARK_DEPLOY_POLL_INTERVAL_MS: '50',
      BENCHMARK_DEPLOY_FIXTURE_D1_AUTH_FAILURES: '1',
      BENCHMARK_DEPLOY_FIXTURE_D1_RETRY_DELAY_MS: '8000',
    });
    const started = Date.now();
    const result = await state.start();
    const elapsedMs = Date.now() - started;
    assert.equal(result.code, 0, result.stderr);
    assert.equal(state.count('d1_retry_delayed'), 1);
    assert.ok(elapsedMs < 6_000, `stalled D1 retry outlived auth-ready deadline (${elapsedMs}ms)`);
  });
});
