import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { jsoncToJson } from '../../jsonc.mjs';
import { workerExportSources } from './worker-export-rows.mjs';
import { isWorkerExportSchedule, runWorkerExporter } from './worker-exporter.mjs';

const service = 'git-token-service';
const batchId = 'synthetic-batch';
const notBefore = 1_800_000_000_000;
const expiresAt = notBefore + 60_000;
const deployment = { service, environment: 'production', batchId };
const activation = { batchId, notBefore, expiresAt };
const tick = { cron: '13-58/5 * * * *', scheduledTime: notBefore };
const expectedClaim = {
  key: `batch-copy/${batchId}/workers/${service}/production`,
  notBefore,
  expiresAt,
};

function fixture(t, worker = service) {
  const bindings = Object.entries(workerExportSources(worker));
  const names = bindings.map(([name]) => name);
  const values = bindings.map(([, kind], i) => `fixture-${kind}-${i}\nλ\n`);
  const claimed = new Set();
  const claims = [];
  const reads = [];
  const storeReads = [];
  const posts = [];
  const logs = [];
  const state = { time: notBefore };
  const target = {
    BATCH_COPY_DEPLOYMENT: JSON.stringify({ ...deployment, service: worker }),
    BATCH_COPY_ACTIVATION: JSON.stringify(activation),
    MIGRATION_EXPORT_TOKEN: 'fixture-writer',
    BATCH_COPY_CLAIMS: {
      getByName(key) {
        return {
          async createClaim(claim) {
            claims.push({ key, claim });
            if (claimed.has(key)) return 'exists';
            claimed.add(key);
            await state.waitForClaim;
            return 'created';
          },
        };
      },
    },
  };
  for (let i = 0; i < bindings.length; i++) {
    const [name, kind] = bindings[i];
    target[name] =
      kind === 'text'
        ? values[i]
        : {
            async get() {
              assert.equal(this, target[name]);
              assert.equal(arguments.length, 0);
              storeReads.push(name);
              state.onStoreRead?.();
              await state.waitForStore;
              return values[i];
            },
          };
    if (kind === 'store') {
      Object.defineProperty(target[name].get, 'call', {
        get() {
          throw new Error('Workerd Store method does not implement call');
        },
      });
    }
  }
  Object.defineProperty(target, 'UNREVIEWED_BINDING', {
    get() {
      throw new Error('unreviewed fixture must not be read');
    },
  });
  const env = new Proxy(target, {
    ownKeys() {
      assert.fail('exporter must not enumerate env');
    },
    getOwnPropertyDescriptor(record, key) {
      if (typeof key === 'string' && !key.startsWith('BATCH_COPY_')) reads.push(key);
      return Reflect.getOwnPropertyDescriptor(record, key);
    },
    get(record, key, receiver) {
      if (typeof key === 'string' && !key.startsWith('BATCH_COPY_')) reads.push(key);
      return Reflect.get(record, key, receiver);
    },
  });
  t.mock.method(Date, 'now', () => state.time);
  t.mock.method(console, 'log', line => logs.push(line));
  // Intercept every call; even incorrect URLs cannot reach the network.
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const name = new URL(url).pathname.split('/').at(-1);
    const body = JSON.parse(init.body);
    posts.push({ url, method: init.method, redirect: init.redirect, body });
    if (state.rejectPost) throw new Error('synthetic provider error');
    state.afterPost?.();
    return Response.json({
      secret: { secretKey: name, version: 1, secretValue: body.secretValue },
    });
  });
  function run(controller = tick, slug = worker) {
    return runWorkerExporter(controller, env, slug);
  }
  return { target, state, names, values, claims, reads, storeReads, posts, logs, run };
}

test('takes only the reserved cron; default-off never accesses claim, source or writer', async t => {
  const f = fixture(t);
  for (const cron of ['41 3 * * *', '* * * * *', '13-58/5 * * * * ']) {
    assert.equal(isWorkerExportSchedule({ cron }), false);
    assert.deepEqual(await f.run({ ...tick, cron }), { outcome: 'wrong_schedule' });
  }
  assert.equal(isWorkerExportSchedule(tick), true);
  delete f.target.BATCH_COPY_DEPLOYMENT;
  delete f.target.BATCH_COPY_ACTIVATION;
  f.target.BATCH_COPY_CLAIMS = {
    get getByName() {
      assert.fail('default-off must not inspect the claim namespace');
    },
  };
  assert.deepEqual(await f.run(), { outcome: 'unarmed' });
  assert.deepEqual([f.claims, f.reads, f.posts, f.logs], [[], [], [], ['{"outcome":"unarmed"}']]);
});

test('refuses an unexpected or ambiguous scope, pin, cron time, or claim binding before reads', async t => {
  const f = fixture(t);
  const cases = [
    [
      { BATCH_COPY_DEPLOYMENT: JSON.stringify({ ...deployment, service: 'session-sync' }) },
      'scope_mismatch',
    ],
    [
      { BATCH_COPY_DEPLOYMENT: JSON.stringify({ ...deployment, environment: 'staging' }) },
      'scope_mismatch',
    ],
    [{ BATCH_COPY_DEPLOYMENT: JSON.stringify({ ...deployment, extra: true }) }, 'scope_mismatch'],
    [
      { BATCH_COPY_DEPLOYMENT: `{"environment":"staging",${JSON.stringify(deployment).slice(1)}` },
      'scope_mismatch',
    ],
    [
      { BATCH_COPY_ACTIVATION: JSON.stringify({ ...activation, batchId: 'another-batch' }) },
      'scope_mismatch',
    ],
    [
      { BATCH_COPY_ACTIVATION: JSON.stringify({ ...activation, notBefore: `${notBefore}` }) },
      'invalid_activation',
    ],
    [
      {
        BATCH_COPY_ACTIVATION: JSON.stringify({
          ...activation,
          expiresAt: expiresAt + 4 * 60 * 60 * 1000,
        }),
      },
      'invalid_activation',
    ],
    [{ BATCH_COPY_CLAIMS: {} }, 'unarmed'],
  ];
  for (const [overrides, outcome] of cases) {
    const original = Object.fromEntries(Object.keys(overrides).map(key => [key, f.target[key]]));
    Object.assign(f.target, overrides);
    assert.deepEqual(await f.run(), { outcome });
    Object.assign(f.target, original);
  }
  assert.deepEqual(await f.run(tick, 'session-sync'), { outcome: 'scope_mismatch' });
  assert.deepEqual(await f.run({ ...tick, scheduledTime: expiresAt }), {
    outcome: 'outside_window',
  });
  f.state.time = expiresAt;
  assert.deepEqual(await f.run(), { outcome: 'outside_window' });
  assert.deepEqual([f.claims, f.reads, f.posts], [[], [], []]);
});

test('claims first; creates exact reviewed text and Store values once and logs a names-only receipt', async t => {
  const f = fixture(t);
  const gate = Promise.withResolvers();
  f.state.waitForClaim = gate.promise;
  const pending = f.run();
  assert.deepEqual(f.claims, [{ key: expectedClaim.key, claim: expectedClaim }]);
  assert.deepEqual(
    [f.reads, f.storeReads, f.posts, f.logs],
    [['MIGRATION_EXPORT_TOKEN'], [], [], []]
  );
  gate.resolve();
  const receipt = { outcome: 'copied', names: f.names };
  assert.deepEqual(await pending, receipt);
  assert.deepEqual(f.logs.map(JSON.parse), [receipt]);
  assert.deepEqual(f.reads, ['MIGRATION_EXPORT_TOKEN', 'MIGRATION_EXPORT_TOKEN', ...f.names]);
  assert.deepEqual(
    f.storeReads,
    f.names.filter(name => workerExportSources(service)[name] === 'store')
  );
  assert.deepEqual(
    f.posts.map(({ url, method, redirect, body }) => [
      url,
      method,
      redirect,
      body.environment,
      body.secretPath,
      body.secretValue,
    ]),
    f.names.map((name, i) => [
      `https://eu.infisical.com/api/v4/secrets/${name}`,
      'POST',
      'manual',
      'production',
      `/migration-temp/workers/${service}`,
      f.values[i],
    ])
  );

  f.reads.length = 0;
  assert.deepEqual(await f.run(), { outcome: 'already_claimed' });
  assert.deepEqual(f.claims, Array(2).fill({ key: expectedClaim.key, claim: expectedClaim }));
  assert.deepEqual(f.reads, ['MIGRATION_EXPORT_TOKEN']);
  assert.equal(f.posts.length, f.names.length);
});

test('a missing writer stays off and a nonliteral writer is never resolved', async t => {
  const f = fixture(t);
  delete f.target.MIGRATION_EXPORT_TOKEN;
  assert.deepEqual(await f.run(), { outcome: 'unarmed' });
  assert.deepEqual(f.claims, []);
  const getter = t.mock.fn(() => 'fixture-writer');
  Object.defineProperty(f.target, 'MIGRATION_EXPORT_TOKEN', { get: getter });
  assert.deepEqual(await f.run(), { outcome: 'unarmed' });
  assert.equal(getter.mock.callCount(), 0);
  assert.equal(f.claims.length, 1);
  assert.deepEqual(f.posts, []);
  assert.ok(f.reads.every(name => name === 'MIGRATION_EXPORT_TOKEN'));
});

test('expired or changed activation after an await stops before the next read or POST', async t => {
  const f = fixture(t);
  const claim = Promise.withResolvers();
  f.state.waitForClaim = claim.promise;
  const pendingClaim = f.run();
  f.target.BATCH_COPY_DEPLOYMENT = JSON.stringify({ ...deployment, batchId: 'another-batch' });
  claim.resolve();
  assert.deepEqual(await pendingClaim, { outcome: 'inactive' });
  assert.deepEqual([f.reads, f.posts], [['MIGRATION_EXPORT_TOKEN'], []]);
  f.target.BATCH_COPY_DEPLOYMENT = JSON.stringify(deployment);
  assert.deepEqual(await f.run(), { outcome: 'already_claimed' });

  const nextBatch = 'other-synthetic-batch';
  f.target.BATCH_COPY_DEPLOYMENT = JSON.stringify({ ...deployment, batchId: nextBatch });
  f.target.BATCH_COPY_ACTIVATION = JSON.stringify({ ...activation, batchId: nextBatch });
  const store = Promise.withResolvers();
  const started = Promise.withResolvers();
  f.state.waitForStore = store.promise;
  f.state.onStoreRead = () => started.resolve('store_started');
  const pendingRead = f.run();
  assert.equal(await Promise.race([started.promise, pendingRead]), 'store_started');
  f.state.time = expiresAt;
  store.resolve();
  assert.deepEqual(await pendingRead, { outcome: 'inactive' });
  assert.deepEqual([f.storeReads, f.posts], [[f.names[0]], []]);
});

test('an activation change while the first POST is pending stops the next read and omits names', async t => {
  const f = fixture(t);
  f.state.afterPost = () => {
    delete f.target.BATCH_COPY_ACTIVATION;
  };
  assert.deepEqual(await f.run(), { outcome: 'inactive' });
  assert.deepEqual(f.reads.slice(2), [f.names[0]]);
  assert.equal(f.posts.length, 1);
  assert.deepEqual(f.logs, ['{"outcome":"inactive"}']);
});

test('a failed POST stops immediately, emits no partial receipt and never resets the claim', async t => {
  const f = fixture(t);
  f.state.rejectPost = true;
  assert.deepEqual(await f.run(), { outcome: 'write_unconfirmed' });
  assert.deepEqual(f.reads.slice(2), [f.names[0]]);
  assert.equal(f.posts.length, 1);
  assert.deepEqual(await f.run(), { outcome: 'already_claimed' });
  assert.equal(f.posts.length, 1);
  assert.deepEqual(f.logs, ['{"outcome":"write_unconfirmed"}', '{"outcome":"already_claimed"}']);
});

test('a literal string never substitutes for a Store binding', async t => {
  const f = fixture(t);
  f.target[f.names[0]] = 'fixture-incorrect-literal-store';
  assert.deepEqual(await f.run(), { outcome: 'missing_source' });
  assert.deepEqual([f.storeReads, f.posts], [[], []]);
});

test('a Store binding or inherited property never substitutes for a text binding', async t => {
  const worker = 'cloud-agent-next';
  const g = fixture(t, worker);
  const get = t.mock.fn(() => 'fixture-incorrect-text-store');
  g.target[g.names[0]] = { get };
  assert.deepEqual(await g.run(), { outcome: 'missing_source' });
  assert.equal(get.mock.callCount(), 0);
  assert.deepEqual(g.posts, []);

  const nextBatch = 'other-synthetic-batch';
  g.target.BATCH_COPY_DEPLOYMENT = JSON.stringify({
    ...deployment,
    service: worker,
    batchId: nextBatch,
  });
  g.target.BATCH_COPY_ACTIVATION = JSON.stringify({ ...activation, batchId: nextBatch });
  delete g.target[g.names[0]];
  Object.setPrototypeOf(g.target, { [g.names[0]]: 'fixture-inherited' });
  assert.deepEqual(await g.run(), { outcome: 'missing_source' });
  assert.deepEqual(g.posts, []);
});

test('custom claim config is production-account scoped and declares only an RPC SQLite host', () => {
  const text = readFileSync(new URL('./wrangler.worker-claim-host.jsonc', import.meta.url), 'utf8');
  const config = JSON.parse(jsoncToJson(text));
  assert.deepEqual(config, {
    name: 'd82-worker-claim-production',
    account_id: 'e115e769bcdd4c3d66af59d3332cb394',
    main: 'worker-claim-host.mjs',
    compatibility_date: '2026-11-29',
    workers_dev: false,
    preview_urls: false,
    routes: [],
    triggers: { crons: [] },
    observability: { enabled: false },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['WorkerClaim'] }],
  });
});
