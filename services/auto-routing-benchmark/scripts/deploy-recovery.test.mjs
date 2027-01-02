import { describe, test } from 'node:test';
import {
  assert,
  readFileSync,
  sleep,
  load,
  fixture,
  until,
  diagnostics,
  released,
  failed,
  DEPLOY_CONCURRENCY,
} from './deploy-test-helpers.mjs';

describe('deploy', { concurrency: DEPLOY_CONCURRENCY }, () => {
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
    // The package CI command must run all four deploy-proof suites; keep the assertion about that
    // contract instead of pinning the whole runner line.
    assert.match(manifest.scripts['test:deploy'], /--test-concurrency=1\b/);
    for (const suite of [
      'scripts/deploy.test.mjs',
      'scripts/deploy-recovery.test.mjs',
      'scripts/legacy-cancel.test.mjs',
      'scripts/legacy-cancel-apply.test.mjs',
    ]) {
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
