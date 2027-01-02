import { describe, test } from 'node:test';
import {
  assert,
  sleep,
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
  packageCopy,
  fixture,
  until,
  diagnostics,
  released,
  failed,
  DEPLOY_CONCURRENCY,
} from './deploy-test-helpers.mjs';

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
});
