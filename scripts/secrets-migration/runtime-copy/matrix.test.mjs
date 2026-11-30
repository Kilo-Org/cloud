// The row table and the per-Worker matrix (M122; M395): the checked-in table (the admitted D69
// rows), a multi-Worker, multi-row synthetic table through `validateTable` and `batchesOf`, every
// table refusal, one copier run per Worker batch with the writer token's rows + 1 uses, the
// preflight's per-Worker writer scope, the reviewed source entry of every table Worker, the
// one-Worker dispatch selection and its concurrency lock, and the `source_not_on_main` refusal.
// The table-bound paths run against the fixture table.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import {
  ACCOUNT_ID,
  ALLOWED_STORE_IDS,
  CRON,
  SHARED_TARGETS,
  batchId,
  batchesOf,
  copierName,
  newReceipt,
  runTick,
  tableOf,
  validateBatch,
  validateTable,
} from './src/core.mjs';
import { TABLE } from './src/table.mjs';
import {
  SHARED_KEYS,
  WORKER_SOURCES,
  checkSource,
  evaluatePreflight,
  moduleHashes,
  OIDC_CLAIMS,
  oidcBinding,
  parsePolicy,
  readerKeysOf,
  sharedBinders,
  sharedTargetProblems,
  validatedNameTable,
} from './checks.mjs';
import { REPO_ROOT, SRC_DIR, buildConfig, pinProblems } from './render-config.mjs';
import { SHARED_WRITERS_LOCK, copyLock, planDispatch, targetOf } from '../runtime-copy-run.mjs';
import {
  DISPATCH_RUN_ID,
  FIXTURE,
  IDENTITY_ID,
  RUN_ID,
  VERSION_ID,
  WRITER_TOKEN,
  copierSettingsResult,
  fakeGateNamespace,
  fakeInfisical,
  iso,
  leaks,
  makeEnv,
  syntheticValues,
  unarmedCopierBindings,
} from './fakes.mjs';

const STORE = ALLOWED_STORE_IDS[0];
const row = (worker, binding, secretName, target) => ({
  worker,
  binding,
  storeId: STORE,
  secretName,
  target,
});
const SYNTHETIC = [
  row('alpha-worker', 'ALPHA_ONE', 'ALPHA_ONE_PROD', '/workloads/alpha/ALPHA_ONE'),
  row('beta-worker', 'BETA_TOKEN', 'BETA_TOKEN_PROD', '/workloads/beta/BETA_TOKEN'),
  row('alpha-worker', 'ALPHA_TWO', 'ALPHA_TWO_PROD', '/workloads/alpha/ALPHA_TWO'),
  row('alpha-worker', 'ALPHA_THREE', 'ALPHA_THREE_STORE', '/workloads/alpha/ALPHA_THREE'),
];
// The M142 shared-row machinery (two reviewed Workers, the exact /shared targets) is proved on this
// table: the checked-in table carries the admitted D69 rows.
const M142 = tableOf([
  row(
    'auto-routing',
    'AUTO_ROUTING_DECISION_SECRET',
    'AUTO_ROUTING_DECISION_SECRET_PROD',
    '/shared/AUTO_ROUTING_DECISION_SECRET'
  ),
  row(
    'auto-routing',
    'O11Y_CF_AE_API_TOKEN',
    'O11Y_CF_AE_API_TOKEN',
    '/shared/O11Y_CF_AE_API_TOKEN'
  ),
  row('kilo-ops', 'GF_SECRET_KEY', 'GF_SECRET_KEY', '/workloads/kilo-ops/GF_SECRET_KEY'),
]);
const T0 = Date.parse('2026-11-27T16:00:00Z');
const dirs = [];
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), 'm65-matrix-'));
  dirs.push(d);
  return d;
};

test('the checked-in table: the admitted D69 rows, Session Ingest preserved', () => {
  assert.deepEqual(TABLE.problems, []);
  assert.deepEqual(TABLE.workers, [
    'session-ingest',
    'kilo-ai-attribution',
    'session-sync',
    'cloudflare-scim-sync',
    'kilo-chat',
    'auto-routing',
    'kilo-ops',
    'git-token-service',
    'auto-routing-benchmark',
  ]);
  assert.deepEqual(
    TABLE.rows.map(r => [r.worker, r.binding, r.secretName, r.target]),
    [
      [
        'session-ingest',
        'SESSION_SHARE_JWT_SECRET_PROD',
        'SESSION_SHARE_JWT_SECRET_PROD',
        '/workloads/session-ingest/SESSION_SHARE_JWT_SECRET',
      ],
      [
        'kilo-ai-attribution',
        'ADMIN_SECRET',
        'AI_ATTRIBUTION_ADMIN_SECRET_PROD',
        '/workloads/kilo-ai-attribution/ADMIN_SECRET',
      ],
      [
        'session-sync',
        'SESSION_SYNC_SECRET',
        'SESSION_SYNC_SECRET_PROD',
        '/workloads/session-sync/SESSION_SYNC_SECRET',
      ],
      [
        'cloudflare-scim-sync',
        'WORKOS_API_KEY',
        'WORKOS_API_KEY',
        '/workloads/cloudflare-scim-sync/WORKOS_API_KEY',
      ],
      [
        'cloudflare-scim-sync',
        'WORKOS_CLIENT_ID',
        'WORKOS_CLIENT_ID',
        '/workloads/cloudflare-scim-sync/WORKOS_CLIENT_ID',
      ],
      [
        'kilo-chat',
        'GATEWAY_TOKEN_SECRET',
        'GATEWAY_TOKEN_SECRET',
        '/workloads/kilo-chat/GATEWAY_TOKEN_SECRET',
      ],
      [
        'kilo-chat',
        'R2_ACCESS_KEY_ID',
        'R2_ACCESS_KEY_ID_KILOCHAT_MEDIA',
        '/workloads/kilo-chat/R2_ACCESS_KEY_ID',
      ],
      [
        'kilo-chat',
        'R2_SECRET_ACCESS_KEY',
        'R2_SECRET_ACCESS_KEY_KILOCHAT_MEDIA',
        '/workloads/kilo-chat/R2_SECRET_ACCESS_KEY',
      ],
      [
        'auto-routing',
        'O11Y_CF_AE_API_TOKEN',
        'O11Y_CF_AE_API_TOKEN',
        '/shared/O11Y_CF_AE_API_TOKEN',
      ],
      [
        'auto-routing',
        'AUTO_ROUTING_DECISION_SECRET',
        'AUTO_ROUTING_DECISION_SECRET_PROD',
        '/shared/AUTO_ROUTING_DECISION_SECRET',
      ],
      ['kilo-ops', 'GF_SECRET_KEY', 'GF_SECRET_KEY', '/workloads/kilo-ops/GF_SECRET_KEY'],
      [
        'git-token-service',
        'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY',
        'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY_PROD',
        '/workloads/git-token-service/SCM_SESSION_CAPABILITY_ENCRYPTION_KEY',
      ],
      [
        'git-token-service',
        'BITBUCKET_CLIENT_ID',
        'BITBUCKET_CLIENT_ID_PROD',
        '/workloads/git-token-service/BITBUCKET_CLIENT_ID',
      ],
      [
        'git-token-service',
        'BITBUCKET_CLIENT_SECRET',
        'BITBUCKET_CLIENT_SECRET_PROD',
        '/workloads/git-token-service/BITBUCKET_CLIENT_SECRET',
      ],
      [
        'auto-routing-benchmark',
        'BOT_TOKEN_MINT_SECRET',
        'BOT_TOKEN_MINT_SECRET',
        '/shared/BOT_TOKEN_MINT_SECRET',
      ],
    ]
  );
  // One target per row; each row is in its Worker's own folder or an exact shared target; no Expo
  // row. Benchmark carries only its one admitted copy row.
  assert.equal(new Set(TABLE.rows.map(r => r.target)).size, TABLE.rows.length);
  assert.deepEqual(
    TABLE.rows
      .filter(r => r.target.startsWith('/shared'))
      .map(r => r.target)
      .sort(),
    [...SHARED_TARGETS].sort()
  );
  for (const r of TABLE.rows) assert.notEqual(r.worker, 'notifications');
  assert.deepEqual(
    TABLE.rows.filter(r => r.worker === 'auto-routing-benchmark').map(r => r.binding),
    ['BOT_TOKEN_MINT_SECRET']
  );
  assert.equal(TABLE.rows.filter(r => r.binding === 'EXPO_ACCESS_TOKEN').length, 0);
  assert.ok(
    Object.isFrozen(TABLE) &&
      Object.isFrozen(TABLE.rows) &&
      Object.isFrozen(TABLE.batches) &&
      TABLE.workers.every(w => Object.isFrozen(TABLE.batches[w].rows))
  );
});

// Tracked-source texts written from a WORKER_SOURCES entry, in the shape checkSource reads.
function textsOf(worker, src) {
  const store = r => ({ binding: r.binding, store_id: r.storeId, secret_name: r.secretName });
  const reader = Object.fromEntries([
    ...src.names.map(r => [r.secretKey, r.binding]),
    ...src.plainSecrets.map(p => [p, p]),
  ]);
  return {
    wranglerText: JSON.stringify({
      name: worker,
      account_id: ACCOUNT_ID,
      vars: Object.fromEntries(
        Object.entries(src.productionVars).map(([key, value]) => [
          key,
          Array.isArray(value) ? value[0] : value,
        ])
      ),
      secrets_store_secrets: [...src.names, ...src.legacyStoreBindings].map(store),
      env: { staging: { secrets_store_secrets: src.stagingStoreBindings } },
    }),
    policyText: [
      `workload: ${src.workload}`,
      'environments:',
      '  - production',
      'identity:',
      '  kind: worker-binding',
      'secrets:',
      ...readerKeysOf(src).map(k => `  - ${k}`),
      '',
    ].join('\n'),
    readerText: `const ${src.readerMap} = {\n${Object.entries(reader)
      .map(([k, b]) => `  ${k}: '${b}',\n`)
      .join('')}} as const;\n`,
  };
}
const sourceFailures = (worker, src, table = TABLE) => {
  const t = textsOf(worker, src);
  return checkSource(t.wranglerText, t.policyText, t.readerText, table.batches[worker], src, table);
};

test('every table Worker has a reviewed source entry consistent with its batch and the folder rules', () => {
  for (const worker of TABLE.workers) {
    const src = WORKER_SOURCES[worker];
    assert.ok(src, worker);
    assert.deepEqual(sourceFailures(worker, src), [], worker);
    // Every copy row is a names row in the Worker's own folder or an exact shared target; every
    // shared name is in /shared.
    for (const r of TABLE.batches[worker].rows) {
      const shared = SHARED_TARGETS.includes(`${r.secretPath}/${r.secretKey}`);
      assert.equal(r.secretPath, shared ? '/shared' : src.folder, r.secretKey);
    }
    for (const n of src.names) {
      assert.equal(n.secretPath === '/shared', SHARED_KEYS.includes(n.secretKey), n.secretKey);
    }
  }
});

test('a target may equal its own store name, never another row’s store name', () => {
  const scim = WORKER_SOURCES['cloudflare-scim-sync'];
  const table = tableOf(
    scim.names
      .filter(n => n.secretPath === scim.folder)
      .map(n =>
        row('cloudflare-scim-sync', n.binding, n.secretName, `${n.secretPath}/${n.secretKey}`)
      )
  );
  assert.deepEqual(table.problems, []);
  const scimBatch = table.batches['cloudflare-scim-sync'];
  // WORKOS_API_KEY and WORKOS_CLIENT_ID read store entries named like their lookup names: accepted
  // by the source check and by the batch closure.
  assert.deepEqual(sourceFailures('cloudflare-scim-sync', scim, table), []);
  assert.equal(validateBatch(scimBatch), null);
  // Another row's store entry named like a target: refused by the source check ...
  const crossed = {
    ...scim,
    names: scim.names.map(n =>
      n.binding === 'INTERNAL_API_SECRET' ? { ...n, secretName: 'WORKOS_CLIENT_ID' } : n
    ),
  };
  assert.ok(
    sourceFailures('cloudflare-scim-sync', crossed, table).includes(
      'target_is_store_name_WORKOS_CLIENT_ID'
    )
  );
  // ... and by the table and batch closure.
  const own = row('gamma-worker', 'GAMMA_KEY', 'GAMMA_KEY', '/workloads/gamma/GAMMA_KEY');
  assert.deepEqual(validateTable([own]), []);
  assert.ok(
    validateTable([
      own,
      row('gamma-worker', 'GAMMA_TWO', 'GAMMA_TWO_STORE', '/workloads/gamma/GAMMA_THIRD_STORE'),
      row('gamma-worker', 'GAMMA_THIRD', 'GAMMA_THIRD_STORE', '/workloads/gamma/GAMMA_THIRD'),
    ]).includes('worker_gamma-worker_row_target_is_store_name')
  );
});

test('source_not_on_main: a Worker whose reader is absent or whose policy grants nothing refuses by name', () => {
  const notifications = WORKER_SOURCES.notifications;
  const batch = FIXTURE.batches.notifications;
  const all = [notifications.wrangler, notifications.reader, notifications.policy];
  const rootWith = (files, policyText) => {
    const root = scratch();
    for (const f of files) {
      mkdirSync(dirname(join(root, f)), { recursive: true });
      cpSync(join(REPO_ROOT, f), join(root, f));
    }
    if (policyText !== undefined) writeFileSync(join(root, notifications.policy), policyText);
    return root;
  };
  assert.equal(validatedNameTable(batch, rootWith(all), FIXTURE).ok, true);
  const refused = ['source_not_on_main: notifications'];
  // The reader module is absent (the batch PR's src/secrets.ts is not on main).
  const noReader = validatedNameTable(
    batch,
    rootWith(all.filter(f => f !== notifications.reader)),
    FIXTURE
  );
  assert.deepEqual([noReader.ok, noReader.failures, noReader.rows], [false, refused, []]);
  // The policy is still the empty one main ships before the batch PR.
  const emptyPolicy = validatedNameTable(
    batch,
    rootWith(
      all,
      'workload: notifications\nenvironments:\n  - production\nidentity:\n  kind: worker-binding\nsecrets: []\n'
    ),
    FIXTURE
  );
  assert.deepEqual([emptyPolicy.ok, emptyPolicy.failures], [false, refused]);

  // A valid one-Worker selection still refuses an unreadable source by name.
  const sha = 'a'.repeat(40);
  const plan = planDispatch({
    env: {
      GITHUB_REPOSITORY: 'Kilo-Org/cloud',
      GITHUB_REPOSITORY_ID: OIDC_CLAIMS.repository_id,
      GITHUB_ACTOR_ID: OIDC_CLAIMS.actor_id,
      GITHUB_REF: 'refs/heads/main',
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_SHA: sha,
      EXPECTED_COMMIT: sha,
      GITHUB_RUN_ID: '1',
      GITHUB_RUN_ATTEMPT: '1',
      COPY_WORKER: 'session-ingest',
    },
    headSha: sha,
    root: scratch(),
  });
  assert.deepEqual(
    [plan.ok, plan.worker, plan.failures],
    [false, null, ['source_not_on_main: session-ingest']]
  );
});

test('a multi-Worker table: one batch per Worker in table order, rows grouped, folders split', () => {
  assert.deepEqual(validateTable(SYNTHETIC), []);
  const batches = batchesOf(SYNTHETIC);
  assert.deepEqual(Object.keys(batches), ['alpha-worker', 'beta-worker']);
  const alpha = batches['alpha-worker'];
  assert.deepEqual(
    [alpha.id, alpha.sourceScript, alpha.environment, copierName('alpha-worker')],
    [batchId('alpha-worker'), 'alpha-worker', 'production', 'm65-alpha-worker-copy']
  );
  assert.deepEqual(
    alpha.rows.map(r => [r.binding, r.secretName, r.secretPath, r.secretKey]),
    [
      ['ALPHA_ONE', 'ALPHA_ONE_PROD', '/workloads/alpha', 'ALPHA_ONE'],
      ['ALPHA_TWO', 'ALPHA_TWO_PROD', '/workloads/alpha', 'ALPHA_TWO'],
      ['ALPHA_THREE', 'ALPHA_THREE_STORE', '/workloads/alpha', 'ALPHA_THREE'],
    ]
  );
  assert.deepEqual(
    batches['beta-worker'].rows.map(r => `${r.secretPath}/${r.secretKey}`),
    ['/workloads/beta/BETA_TOKEN']
  );
  for (const b of Object.values(batches)) assert.equal(validateBatch(b), null);
});

// A dispatch names one Worker of a table that carries several. The plan admits only that Worker's
// batch and lock; an empty, inexact, joined or repeated value is refused before a source is read.
test('one Worker selection: two available Workers stay isolated, any multi-selection is refused', () => {
  const two = tableOf(TABLE.rows.filter(r => ['kilo-ops', 'session-sync'].includes(r.worker)));
  assert.deepEqual([two.problems, two.workers], [[], ['session-sync', 'kilo-ops']]);
  const sha = 'f'.repeat(40);
  const envFor = worker => ({
    GITHUB_REPOSITORY: 'Kilo-Org/cloud',
    GITHUB_REPOSITORY_ID: OIDC_CLAIMS.repository_id,
    GITHUB_ACTOR_ID: OIDC_CLAIMS.actor_id,
    GITHUB_REF: 'refs/heads/main',
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_SHA: sha,
    EXPECTED_COMMIT: sha,
    GITHUB_RUN_ID: '1',
    GITHUB_RUN_ATTEMPT: '1',
    COPY_WORKER: worker,
  });
  const plan = (worker, root = REPO_ROOT) =>
    planDispatch({ env: envFor(worker), headSha: sha, table: two, root });
  // Each selection admits its own batch and its own lock, and nothing of the other Worker.
  assert.deepEqual(plan('kilo-ops'), {
    gate: 'plan',
    ok: true,
    failures: [],
    worker: 'kilo-ops',
    lock: 'runtime-copy-kilo-ops',
  });
  assert.deepEqual(plan('session-sync'), {
    gate: 'plan',
    ok: true,
    failures: [],
    worker: 'session-sync',
    lock: 'runtime-copy-session-sync',
  });
  assert.deepEqual(targetOf('kilo-ops', two).targets, ['/workloads/kilo-ops/GF_SECRET_KEY']);
  assert.deepEqual(targetOf('session-sync', two).targets, [
    '/workloads/session-sync/SESSION_SYNC_SECRET',
  ]);
  // Only the selected Worker's source is read: with no tracked source, the failure names it alone.
  assert.deepEqual(plan('kilo-ops', scratch()).failures, ['source_not_on_main: kilo-ops']);
  assert.deepEqual(plan('session-sync', scratch()).failures, ['source_not_on_main: session-sync']);
  // Empty, padded, case-folded, joined, repeated, array-valued and non-string selections are
  // refused as `worker` before any source read (the scratch root would add a source failure).
  for (const value of [
    '',
    ' kilo-ops',
    'kilo-ops ',
    'KILO-OPS',
    'kilo-ops\n',
    'kilo-opsx',
    'kilo-ops,session-sync',
    'kilo-ops session-sync',
    'kilo-ops,session-sync,kilo-ops',
    'kilo-ops;kilo-ops',
    'kilo-ops kilo-ops',
    ['kilo-ops'],
    ['kilo-ops', 'session-sync'],
    null,
    undefined,
    42,
  ]) {
    assert.deepEqual(
      plan(value, scratch()),
      { gate: 'plan', ok: false, failures: ['worker'], worker: null, lock: null },
      JSON.stringify(value)
    );
  }
  // The reviewed shared writers share one lock; every other Worker has its own.
  assert.equal(copyLock('auto-routing'), SHARED_WRITERS_LOCK);
  assert.equal(copyLock('auto-routing-benchmark'), SHARED_WRITERS_LOCK);
  assert.equal(copyLock('auto-routing'), copyLock('auto-routing-benchmark'));
  assert.equal(copyLock('kilo-ops'), 'runtime-copy-kilo-ops');
  assert.notEqual(copyLock('kilo-ops'), copyLock('session-sync'));
  assert.notEqual(copyLock('auto-routing'), copyLock('kilo-ops'));
  // The plan's lock comes from the reviewed selected batch, including the shared lock.
  const routing = planDispatch({ env: envFor('auto-routing'), headSha: sha });
  assert.deepEqual(
    [routing.ok, routing.worker, routing.lock],
    [true, 'auto-routing', SHARED_WRITERS_LOCK]
  );
  const benchmark = planDispatch({ env: envFor('auto-routing-benchmark'), headSha: sha });
  assert.deepEqual(
    [benchmark.ok, benchmark.worker, benchmark.lock],
    [true, 'auto-routing-benchmark', SHARED_WRITERS_LOCK]
  );
  assert.deepEqual(targetOf('auto-routing-benchmark').targets, ['/shared/BOT_TOKEN_MINT_SECRET']);
  // Naming both shared writers is one more multi-selection, refused before any source read.
  const bothShared = planDispatch({
    env: envFor('auto-routing,auto-routing-benchmark'),
    headSha: sha,
  });
  assert.deepEqual(bothShared, {
    gate: 'plan',
    ok: false,
    failures: ['worker'],
    worker: null,
    lock: null,
  });
});

test('table refusals: duplicate target, foreign store, /shared, folders, shape, size', () => {
  const swap = (i, patch) => SYNTHETIC.map((r, j) => (j === i ? { ...r, ...patch } : r));
  const cases = [
    // One row per target: the same target twice is refused, across Workers too.
    [swap(2, { target: '/workloads/alpha/ALPHA_ONE' }), 'row_2_target_duplicate'],
    [
      [...SYNTHETIC, row('gamma-worker', 'G', 'G_PROD', '/workloads/beta/BETA_TOKEN')],
      'row_4_target_duplicate',
    ],
    // Only reviewed store ids.
    [swap(0, { storeId: '0123456789abcdef0123456789abcdef' }), 'row_0_store_not_reviewed'],
    // Never /shared, never outside a workload folder.
    [swap(1, { target: '/shared/BETA_TOKEN' }), 'row_1_target_shared'],
    [swap(1, { target: '/shared' }), 'row_1_target_shared'],
    [swap(1, { target: '/ci/BETA_TOKEN' }), 'row_1_target_invalid'],
    [swap(1, { target: '/workloads/beta/beta_token' }), 'row_1_target_invalid'],
    // One folder per Worker, and no folder shared by two Workers.
    [swap(2, { target: '/workloads/other/ALPHA_TWO' }), 'worker_alpha-worker_folders'],
    [swap(1, { target: '/workloads/alpha/BETA_TOKEN' }), 'table_folder_shared'],
    // Rows are exact and well-formed.
    [swap(0, { extra: 1 }), 'row_0_shape'],
    [swap(0, { worker: 'Alpha' }), 'row_0_worker_invalid'],
    [swap(0, { binding: 'M65_GATE' }), 'row_0_binding_invalid'],
    [swap(2, { binding: 'ALPHA_ONE' }), 'row_2_binding_duplicate'],
    // Batch closure per Worker: a target that is a store name, an environment suffix.
    [
      swap(0, { target: '/workloads/alpha/ALPHA_TWO_PROD' }),
      'worker_alpha-worker_row_target_is_store_name',
    ],
    [
      swap(0, { target: '/workloads/alpha/ALPHA_ONE_STAGING' }),
      'worker_alpha-worker_row_target_environment_suffix',
    ],
  ];
  for (const [table, code] of cases) {
    assert.ok(
      validateTable(table).includes(code),
      `${code} in ${JSON.stringify(validateTable(table))}`
    );
  }
  assert.deepEqual(validateTable([]), ['table_empty']);
  assert.deepEqual(validateTable(null), ['table_empty']);
  const many = Array.from({ length: 17 }, (_, i) =>
    row('alpha-worker', `B${i}`, `S${i}`, `/workloads/alpha/K${i}`)
  );
  assert.deepEqual(validateTable(many), ['worker_alpha-worker_batch_row_count']);
});

test('only Workers of the given table render or pass the source check; the Expo row is gone', () => {
  const alpha = batchesOf(SYNTHETIC)['alpha-worker'];
  const pins = {
    M65_RUN_ID: RUN_ID,
    M65_BATCH: 'alpha-worker',
    M65_NOT_BEFORE: iso(T0 + 20 * 60_000),
    M65_NOT_AFTER: iso(T0 + 45 * 60_000),
    M65_INFISICAL_IDENTITY_ID: IDENTITY_ID,
    M65_TOKEN_EXPIRES_AT: String(T0 + 60 * 60_000),
  };
  assert.deepEqual(pinProblems(pins, T0, FIXTURE), ['batch_not_in_table']);
  assert.equal(buildConfig(pins, SRC_DIR, FIXTURE), null);
  const f = checkSource('{}', '', '', alpha, undefined, FIXTURE);
  for (const code of ['batch_not_in_table', 'worker_source_unreviewed'])
    assert.ok(f.includes(code), code);
  assert.deepEqual(validatedNameTable(alpha, REPO_ROOT, FIXTURE).ok, false);
  // The fixture's Notifications batch renders with exactly its bindings under the fixture ...
  const notifications = { ...pins, M65_BATCH: 'notifications' };
  const cfg = buildConfig(notifications, SRC_DIR, FIXTURE);
  assert.equal(cfg.name, copierName('notifications'));
  assert.deepEqual(
    cfg.secrets_store_secrets.map(s => s.binding),
    FIXTURE.batches.notifications.rows.map(r => r.binding)
  );
  // ... and never under the checked-in table: the Expo copy is the separate one-shot run.
  assert.deepEqual(pinProblems(notifications, T0), ['batch_not_in_table']);
  assert.equal(buildConfig(notifications), null);
  // Every checked-in Worker renders its own rows.
  for (const w of TABLE.workers) {
    assert.deepEqual(
      buildConfig({ ...pins, M65_BATCH: w }).secrets_store_secrets.map(s => s.secret_name),
      TABLE.batches[w].rows.map(r => r.secretName)
    );
  }
});

test('one Worker batch with several rows: one read and one create per row, rows + 1 token uses', async () => {
  const batch = batchesOf(SYNTHETIC)['alpha-worker'];
  const values = syntheticValues(batch);
  const readLog = [];
  const run = async fakeOpts => {
    const fake = fakeInfisical({ batch, ...fakeOpts });
    const receipt = await runTick({
      env: makeEnv({
        values,
        gate: fakeGateNamespace(),
        notBefore: iso(T0 - 60_000),
        notAfter: iso(T0 + 20 * 60_000),
        readLog,
        batch,
      }),
      cron: CRON,
      scheduledTime: T0,
      now: () => T0,
      fetchImpl: fake.fetch,
      batch,
    });
    assert.deepEqual(leaks(JSON.stringify(receipt), values, fake.issued), []);
    return { fake, receipt };
  };
  const { fake, receipt } = await run();
  assert.deepEqual(
    [receipt.outcome, receipt.reads, receipt.posts, receipt.revoked, receipt.denialProved],
    ['complete', 3, 3, true, true]
  );
  assert.deepEqual(readLog, ['ALPHA_ONE', 'ALPHA_TWO', 'ALPHA_THREE']);
  assert.deepEqual(
    [...fake.store.keys()],
    ['/workloads/alpha/ALPHA_ONE', '/workloads/alpha/ALPHA_TWO', '/workloads/alpha/ALPHA_THREE']
  );
  for (const r of batch.rows) {
    assert.equal(fake.store.get(`${r.secretPath}/${r.secretKey}`), values[r.binding]);
  }
  assert.ok(receipt.rows.every(r => r.bytesParity && r.serializationParity && r.echo === 'equal'));
  // Unrevoked (revoke refused), the token spends all rows + 1 uses: three creates and the probe.
  const unrevoked = await run({ revokeStatus: 500 });
  const t = unrevoked.fake.tokens.get(WRITER_TOKEN);
  assert.deepEqual([t.uses, t.limit], [4, 4]);
  assert.equal(unrevoked.receipt.outcome, 'copied_revoke_unproven');
});

test('a refused first row does not stop later rows or overwrite the existing value', async () => {
  const batch = batchesOf(SYNTHETIC)['alpha-worker'];
  const values = syntheticValues(batch);
  const gate = fakeGateNamespace();
  const targets = batch.rows.map(r => `${r.secretPath}/${r.secretKey}`);
  const fake = fakeInfisical({ batch, preexisting: [targets[0]] });
  const env = makeEnv({
    values,
    gate,
    batch,
    notBefore: iso(T0 - 60_000),
    notAfter: iso(T0 + 20 * 60_000),
  });
  const tick = () =>
    runTick({ env, cron: CRON, scheduledTime: T0, now: () => T0, fetchImpl: fake.fetch, batch });
  const result = await tick();
  assert.deepEqual(
    [result.outcome, result.reason, result.reads, result.posts],
    ['partial', 'create_http_400', 3, 3]
  );
  assert.deepEqual(
    result.rows.map(r => [r.created, r.reason, r.bytesParity, r.serializationParity, r.echo]),
    [
      ['no', 'create_http_400', true, true, null],
      ['yes', null, true, true, 'equal'],
      ['yes', null, true, true, 'equal'],
    ]
  );
  assert.equal(fake.store.get(targets[0]), 'pre-existing-synthetic');
  for (const [i, target] of targets.entries()) {
    if (i > 0) assert.equal(fake.store.get(target), values[batch.rows[i].binding]);
  }
  assert.deepEqual([result.revoked, result.denialProved], [true, true]);
  const replay = await tick();
  assert.deepEqual([replay.prior, replay.reads, replay.posts], ['partial', 0, 0]);
  assert.equal(fake.creates, 3);
});

// A passing preflight input for `batch` of a Worker whose reviewed names are `names` (by default a
// synthetic Worker reviewed only by `names`), with the writer identity bound exactly as the console
// holds it (one create per row, rows + 1 uses, the OIDC subject, audience and claims).
function writerScope(batch, names, sources = { [batch.sourceScript]: { names } }, table = TABLE) {
  const worker = batch.sourceScript;
  const pins = {
    M65_RUN_ID: RUN_ID,
    M65_BATCH: worker,
    M65_NOT_BEFORE: iso(T0 + 20 * 60_000),
    M65_NOT_AFTER: iso(T0 + 45 * 60_000),
    M65_INFISICAL_IDENTITY_ID: IDENTITY_ID,
    M65_TOKEN_EXPIRES_AT: String(Date.parse(iso(T0 + 45 * 60_000)) + 15 * 60_000),
  };
  const WORKFLOW_SHA = 'c'.repeat(40);
  const oidc = oidcBinding(worker, WORKFLOW_SHA, DISPATCH_RUN_ID);
  const SOURCE_VERSION = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const perm = r => ({
    action: 'create',
    environment: 'production',
    secretPath: r.secretPath,
    secretName: r.secretKey,
  });
  const meta = {
    source: {
      deployments: [{ version_id: SOURCE_VERSION, percentage: 100 }],
      version: {
        id: SOURCE_VERSION,
        bindings: names.map(r => ({
          name: r.binding,
          type: 'secrets_store_secret',
          store_id: r.storeId,
          secret_name: r.secretName,
        })),
      },
    },
    store: {
      id: STORE,
      secrets: names.map((r, i) => ({
        id: String(i).repeat(32),
        name: r.secretName,
        status: 'active',
        scopes: ['workers'],
      })),
    },
    copier: {
      doNamespaces: [{ id: 'ns-1', script: copierName(worker), class: 'M65Gate' }],
      deployments: [{ version_id: VERSION_ID, percentage: 100 }],
      version: { id: VERSION_ID, bindings: unarmedCopierBindings(pins, 'ns-1', batch) },
      settings: copierSettingsResult(),
      subdomain: { enabled: false, previews_enabled: false },
      routes: [],
      domains: [],
      schedules: [CRON],
      queueConsumers: [],
      workflows: [],
      modules: moduleHashes(),
    },
    infisical: {
      names: Object.fromEntries(batch.rows.map(r => [r.secretPath, []])),
      syncs: [],
      imports: [],
      approvalPolicies: [],
      readers: [],
    },
    writer: {
      identityId: IDENTITY_ID,
      authMethod: 'oidc-auth',
      universalAuthPresent: false,
      oidc,
      permissions: batch.rows.map(perm),
      auth: {
        accessTokenTTL: 2700,
        accessTokenMaxTTL: 2700,
        accessTokenNumUsesLimit: batch.rows.length + 1,
      },
    },
  };
  const input = {
    meta,
    pins,
    oidcClaims: { workflow_sha: WORKFLOW_SHA, run_id: DISPATCH_RUN_ID },
    deployedVersionId: VERSION_ID,
    allowedReaders: ['sts-production'],
    readinessReceipt: {
      ...newReceipt(batch.id),
      runId: RUN_ID,
      versionId: VERSION_ID,
      outcome: 'unarmed',
      reason: 'writer_not_installed',
      window: 'before',
      ready: { pins: true, envClosed: true, bindings: true, gate: true, cron: true },
    },
    nowMs: T0,
  };
  const failures = (patch = {}) =>
    evaluatePreflight({ ...input, meta: { ...meta, ...patch } }, batch, sources, table).failures;
  const withWriter = w => ({ writer: { ...meta.writer, ...w } });
  const withAuth = a => withWriter({ auth: { ...meta.writer.auth, ...a } });
  return { sources, pins, perm, meta, input, failures, withWriter, withAuth };
}

test('per-Worker writer scope: exactly that Worker targets, Create-only, rows + 1 uses', () => {
  const batches = batchesOf(SYNTHETIC);
  const batch = batches['alpha-worker'];
  const names = [
    ...batch.rows.map(r => ({ ...r })),
    {
      binding: 'ALPHA_SHARED',
      storeId: STORE,
      secretName: 'ALPHA_SHARED_PROD',
      secretPath: '/shared',
      secretKey: 'ALPHA_SHARED',
    },
  ];
  const { sources, pins, perm, meta, input, failures, withWriter, withAuth } = writerScope(
    batch,
    names
  );
  assert.deepEqual(failures(), [], 'three targets, three create permissions, four uses');

  const beta = batches['beta-worker'].rows[0];
  for (const permissions of [
    [...batch.rows.map(perm), perm(beta)], // another Worker's target
    batch.rows.slice(1).map(perm), // one target missing
    [...batch.rows.map(perm), { ...perm(batch.rows[0]), action: 'edit' }], // more than Create
    [
      ...batch.rows.map(perm),
      perm({
        secretPath: '/workloads/notifications',
        secretKey: 'NOTIFICATIONS_EXPO_ACCESS_TOKEN',
      }),
    ],
  ]) {
    assert.ok(failures(withWriter({ permissions })).includes('writer_permissions_not_exact'));
  }
  for (const uses of [1, 3, 5]) {
    assert.ok(
      failures(withAuth({ accessTokenNumUsesLimit: uses })).includes('writer_auth_not_bounded'),
      `${uses}`
    );
  }
  for (const ttl of [300, 3600]) {
    assert.ok(
      failures(withAuth({ accessTokenTTL: ttl })).includes('writer_auth_not_bounded'),
      `${ttl}`
    );
  }
  // The identity is the one OIDC-bound writer: Universal Auth, another id, subject, audience or
  // claim set refuses.
  const oidc = meta.writer.oidc;
  for (const w of [
    { identityId: '00000000-0000-4000-8000-000000000000' },
    { authMethod: 'universal-auth' },
    { universalAuthPresent: true },
    { oidc: { ...oidc, subject: 'repo:other/cloud:ref:refs/heads/main' } },
    { oidc: { ...oidc, issuer: 'https://example.invalid' } },
    { oidc: { ...oidc, discoveryUrl: 'https://example.invalid' } },
    { oidc: { ...oidc, audiences: ['urn:other'] } },
    { oidc: { ...oidc, claims: { ...oidc.claims, actor_id: '1' } } },
    { oidc: { ...oidc, claims: { ...oidc.claims, workflow_sha: 'd'.repeat(40) } } },
    { oidc: { ...oidc, claims: { ...oidc.claims, run_attempt: '2' } } },
    { oidc: { ...oidc, claims: { ...oidc.claims, run_attempt: ['1'] } } },
    { oidc: { ...oidc, claims: { ...oidc.claims, extra: 'exact' } } },
    { oidc: { ...oidc, claims: { repository: 'Kilo-Org/cloud' } } },
  ]) {
    assert.ok(failures(withWriter(w)).includes('writer_identity_not_bound'), JSON.stringify(w));
  }
  // The token pin must outlive the window.
  assert.ok(
    evaluatePreflight(
      {
        ...input,
        pins: { ...pins, M65_TOKEN_EXPIRES_AT: String(Date.parse(pins.M65_NOT_AFTER) - 1) },
      },
      batch,
      sources
    ).failures.includes('writer_auth_not_bounded')
  );
  // The copier binds exactly this Worker's rows: another Worker's binding refuses.
  const foreign = {
    name: beta.binding,
    type: 'secrets_store_secret',
    store_id: beta.storeId,
    secret_name: beta.secretName,
  };
  assert.ok(
    failures({
      copier: {
        ...meta.copier,
        version: { id: VERSION_ID, bindings: [...meta.copier.version.bindings, foreign] },
      },
    }).includes('copier_bindings_not_closed')
  );
  // The batch pin must name this Worker.
  assert.ok(
    evaluatePreflight(
      { ...input, pins: { ...pins, M65_BATCH: 'beta-worker' } },
      batch,
      sources
    ).failures.includes('pins_batch_differs')
  );
  // A Worker without reviewed sources refuses.
  assert.ok(evaluatePreflight(input, batch, {}).failures.includes('worker_source_unreviewed'));
});

test('M142 shared targets: each created once, by its first binder; a later binder proves parity only', () => {
  for (const w of M142.workers) assert.deepEqual(sharedTargetProblems(w, M142), [], w);
  // kilo-ops binds the O11Y entry (as CF_ANALYTICS_API_KEY) but has no row for it.
  assert.deepEqual(
    M142.batches['kilo-ops'].rows.map(r => `${r.secretPath}/${r.secretKey}`),
    ['/workloads/kilo-ops/GF_SECRET_KEY']
  );
  // A second binder may not create: a second row for the same shared target is a duplicate.
  const kiloOpsShared = row(
    'kilo-ops',
    'CF_ANALYTICS_API_KEY',
    'O11Y_CF_AE_API_TOKEN',
    '/shared/O11Y_CF_AE_API_TOKEN'
  );
  assert.ok(
    validateTable([...M142.rows, kiloOpsShared]).includes(
      `row_${M142.rows.length}_target_duplicate`
    )
  );
  // Moving the create to kilo-ops refuses: auto-routing binds it first in table order.
  const moved = tableOf([
    ...M142.rows.filter(r => r.target !== '/shared/O11Y_CF_AE_API_TOKEN'),
    kiloOpsShared,
  ]);
  assert.deepEqual(moved.problems, []);
  const kiloOps = WORKER_SOURCES['kilo-ops'];
  const t = textsOf('kilo-ops', kiloOps);
  assert.ok(
    checkSource(
      t.wranglerText,
      t.policyText,
      t.readerText,
      moved.batches['kilo-ops'],
      kiloOps,
      moved
    ).includes('shared_target_not_first_binder_O11Y_CF_AE_API_TOKEN')
  );
  // Parity: a binder whose store entry differs from the creator's refuses.
  const drifted = {
    ...WORKER_SOURCES,
    'kilo-ops': {
      ...kiloOps,
      names: kiloOps.names.map(n =>
        n.binding === 'CF_ANALYTICS_API_KEY'
          ? { ...n, secretName: 'O11Y_CF_AE_API_TOKEN_OTHER' }
          : n
      ),
    },
  };
  assert.deepEqual(sharedTargetProblems('kilo-ops', M142, drifted), [
    'shared_parity_differs_O11Y_CF_AE_API_TOKEN',
  ]);
});

test('M142: a /shared target off the list is refused by the table and the batch closure', () => {
  const openrouter = row(
    'auto-routing',
    'OPENROUTER_API_KEY',
    'OPENROUTER_API_KEY',
    '/shared/OPENROUTER_API_KEY'
  );
  assert.ok(
    validateTable([...M142.rows, openrouter]).includes(`row_${M142.rows.length}_target_shared`)
  );
  const batch = M142.batches['auto-routing'];
  assert.equal(validateBatch(batch), null);
  for (const patch of [
    { secretKey: 'OPENROUTER_API_KEY' },
    { secretPath: '/shared/AUTO_ROUTING_DECISION_SECRET' },
    { secretPath: '/' },
  ]) {
    assert.equal(
      validateBatch({ ...batch, rows: [{ ...batch.rows[0], ...patch }] }),
      'row_target_not_allowed',
      JSON.stringify(patch)
    );
  }
});

test('M142: a shared-target copy creates each listed key once in /shared', async () => {
  const batch = M142.batches['auto-routing'];
  const values = syntheticValues(batch);
  const tick = fake =>
    runTick({
      env: makeEnv({
        values,
        gate: fakeGateNamespace(),
        notBefore: iso(T0 - 60_000),
        notAfter: iso(T0 + 20 * 60_000),
        batch,
      }),
      cron: CRON,
      scheduledTime: T0,
      now: () => T0,
      fetchImpl: fake.fetch,
      batch,
    });
  const fake = fakeInfisical({ batch });
  const first = await tick(fake);
  assert.deepEqual([first.outcome, first.posts], ['complete', 2]);
  // Exactly this selected batch's targets, in batch row order: the global SHARED_TARGETS list may
  // carry targets another shared writer creates.
  const selectedTargets = batch.rows.map(r => `${r.secretPath}/${r.secretKey}`);
  assert.deepEqual([...fake.store.keys()], selectedTargets);
  for (const r of batch.rows) {
    assert.equal(fake.store.get(`${r.secretPath}/${r.secretKey}`), values[r.binding]);
  }
  // A replay where the first shared target already exists creates nothing: Create-only refuses.
  const again = fakeInfisical({ batch, preexisting: [selectedTargets[0]] });
  const replay = await tick(again);
  assert.deepEqual(
    [replay.rows[0].created, replay.reason, again.store.get(selectedTargets[0])],
    ['no', 'create_http_400', 'pre-existing-synthetic']
  );
});

test('M142 writer scope with shared keys: exact path and key creates, never a broad /shared grant', () => {
  const gamma = batchesOf([
    row('gamma-worker', 'GAMMA_ONE', 'GAMMA_ONE_PROD', '/workloads/gamma/GAMMA_ONE'),
    row(
      'gamma-worker',
      'AUTO_ROUTING_DECISION_SECRET',
      'AUTO_ROUTING_DECISION_SECRET_PROD',
      '/shared/AUTO_ROUTING_DECISION_SECRET'
    ),
  ])['gamma-worker'];
  assert.equal(validateBatch(gamma), null);
  const { perm, failures, withWriter } = writerScope(
    gamma,
    gamma.rows.map(r => ({ ...r }))
  );
  assert.deepEqual(failures(), [], 'one workload and one shared create, three uses');
  const shared = gamma.rows[1];
  const workload = gamma.rows[0];
  for (const permissions of [
    [perm(workload), { ...perm(shared), secretName: undefined }], // every key in /shared
    [perm(workload), { ...perm(shared), secretName: '*' }],
    [perm(workload), { ...perm(shared), secretPath: '/shared/**' }],
    [
      perm(workload),
      perm(shared),
      perm({ secretPath: '/shared', secretKey: 'OPENROUTER_API_KEY' }),
    ],
    [perm(workload)], // the shared create missing
  ]) {
    assert.ok(
      failures(withWriter({ permissions })).includes('writer_permissions_not_exact'),
      JSON.stringify(permissions)
    );
  }
});

test('M142 live parity: the creating entry reads every other binder of its shared key first', () => {
  const batch = M142.batches['auto-routing'];
  const src = WORKER_SOURCES['auto-routing'];
  // kilo-ops binds the O11Y entry; nothing else in the table binds either auto-routing key.
  assert.deepEqual(sharedBinders(batch, M142), [
    {
      worker: 'kilo-ops',
      key: 'O11Y_CF_AE_API_TOKEN',
      binding: 'CF_ANALYTICS_API_KEY',
      storeId: STORE,
      secretName: 'O11Y_CF_AE_API_TOKEN',
    },
  ]);
  assert.deepEqual(
    sharedBinders(M142.batches['kilo-ops'], M142),
    [],
    'kilo-ops creates nothing shared'
  );
  const { failures } = writerScope(batch, src.names, WORKER_SOURCES, M142);
  const VERSION = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const kiloOps = bindings => ({
    sharedBinders: {
      'kilo-ops': {
        deployments: [{ version_id: VERSION, percentage: 100 }],
        version: { id: VERSION, bindings },
      },
    },
  });
  const binding = (secretName, name = 'CF_ANALYTICS_API_KEY') => ({
    name,
    type: 'secrets_store_secret',
    store_id: STORE,
    secret_name: secretName,
  });
  const code = 'shared_parity_live_differs_O11Y_CF_AE_API_TOKEN';
  assert.deepEqual(
    failures(kiloOps([binding('O11Y_CF_AE_API_TOKEN'), binding('GF_SECRET_KEY', 'GF_SECRET_KEY')])),
    []
  );
  for (const [patch, why] of [
    [{}, 'not read'],
    [kiloOps([binding('O11Y_CF_AE_API_TOKEN_OTHER')]), 'another store entry'],
    [kiloOps([]), 'binding gone'],
    [kiloOps([binding('O11Y_CF_AE_API_TOKEN'), binding('O11Y_CF_AE_API_TOKEN')]), 'bound twice'],
    [
      {
        sharedBinders: {
          'kilo-ops': {
            deployments: [
              { version_id: VERSION, percentage: 50 },
              { version_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', percentage: 50 },
            ],
            version: { id: VERSION, bindings: [binding('O11Y_CF_AE_API_TOKEN')] },
          },
        },
      },
      'split deployment',
    ],
  ]) {
    assert.deepEqual(failures(patch), [code], why);
  }
});

test('policy: a flow list is read, an unreadable policy refuses by name, never as empty', () => {
  assert.deepEqual(parsePolicy('workload: w\nsecrets: [A_ONE, B_TWO]\n').lists.secrets, [
    'A_ONE',
    'B_TWO',
  ]);
  assert.deepEqual(parsePolicy('secrets: []\n').lists.secrets, []);
  for (const text of ['secrets: [A, "B"]\n', 'secrets: [A, B\n', 'secrets: [A B]\n', '  ???\n']) {
    assert.throws(() => parsePolicy(text), JSON.stringify(text));
  }
  const notifications = WORKER_SOURCES.notifications;
  const batch = FIXTURE.batches.notifications;
  const rootWith = policyText => {
    const root = scratch();
    for (const f of [notifications.wrangler, notifications.reader, notifications.policy]) {
      mkdirSync(dirname(join(root, f)), { recursive: true });
      cpSync(join(REPO_ROOT, f), join(root, f));
    }
    writeFileSync(join(root, notifications.policy), policyText);
    return root;
  };
  const head =
    'workload: notifications\nenvironments:\n  - production\nidentity:\n  kind: worker-binding\n';
  // The same grants as a flow list pass the full check.
  const keys = notifications.names.map(n => n.secretKey).join(', ');
  assert.equal(
    validatedNameTable(batch, rootWith(`${head}secrets: [${keys}]\n`), FIXTURE).ok,
    true
  );
  // An unreadable policy: a names-only refusal, no rows.
  for (const bad of [
    `${head}secrets: [${keys}\n`,
    `${head}secrets: ${notifications.names[0].secretKey}\n`,
  ]) {
    const v = validatedNameTable(batch, rootWith(bad), FIXTURE);
    assert.deepEqual(
      [v.gate, v.ok, v.failures, v.rows],
      ['table', false, ['policy_unreadable: notifications'], []]
    );
    assert.doesNotThrow(() => JSON.stringify(v));
  }
  // The plan passes the refusal through by name, unprefixed.
  const sha = 'b'.repeat(40);
  const plan = planDispatch({
    env: {
      GITHUB_REPOSITORY: 'Kilo-Org/cloud',
      GITHUB_REPOSITORY_ID: OIDC_CLAIMS.repository_id,
      GITHUB_ACTOR_ID: OIDC_CLAIMS.actor_id,
      GITHUB_REF: 'refs/heads/main',
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_SHA: sha,
      EXPECTED_COMMIT: sha,
      GITHUB_RUN_ID: '1',
      GITHUB_RUN_ATTEMPT: '1',
      COPY_WORKER: 'notifications',
    },
    headSha: sha,
    table: FIXTURE,
    root: rootWith(`${head}secrets: [${keys}\n`),
  });
  assert.deepEqual(
    [plan.ok, plan.worker, plan.failures],
    [false, null, ['policy_unreadable: notifications']]
  );
});
