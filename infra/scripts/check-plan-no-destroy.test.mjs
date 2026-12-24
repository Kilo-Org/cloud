import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { checkPlanNoDestroy, collectHclKeys, sanitizeAddress } from './check-plan-no-destroy.mjs';

test('allows empty and no-op plans', () => {
  assert.deepEqual(checkPlanNoDestroy({}), { ok: true, violations: [], error: null });
  assert.deepEqual(
    checkPlanNoDestroy({
      resource_changes: [
        { address: 'cloudflare_d1_database.pages_auth', change: { actions: ['no-op'] } },
      ],
    }),
    { ok: true, violations: [], error: null }
  );
});

test('allows create and update-in-place plans', () => {
  const result = checkPlanNoDestroy({
    resource_changes: [
      { address: 'cloudflare_d1_database.new_db', change: { actions: ['create'] } },
      { address: 'cloudflare_r2_bucket.pages_assets', change: { actions: ['update'] } },
    ],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.violations, []);
});

test('blocks delete actions', () => {
  const result = checkPlanNoDestroy({
    resource_changes: [
      { address: 'cloudflare_d1_database.pages_auth', change: { actions: ['delete'] } },
    ],
  });
  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].address, 'cloudflare_d1_database.pages_auth');
});

test('blocks replace actions (delete+create and create+delete)', () => {
  const result = checkPlanNoDestroy({
    resource_changes: [
      { address: 'cloudflare_d1_database.pages_auth', change: { actions: ['delete', 'create'] } },
      { address: 'cloudflare_r2_bucket.pages_assets', change: { actions: ['create', 'delete'] } },
    ],
  });
  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 2);
});

test('import-only mode allows imports and rejects every resource change', () => {
  const plan = (...actions) => ({
    resource_changes: [{ address: 'cloudflare_queue.all["x"]', change: { actions } }],
  });
  const importOnly = { importOnly: true };
  assert.equal(checkPlanNoDestroy(plan('no-op'), importOnly).ok, true);
  assert.equal(checkPlanNoDestroy(plan('read'), importOnly).ok, true);
  assert.equal(checkPlanNoDestroy(plan('update'), importOnly).ok, false);
  assert.equal(checkPlanNoDestroy(plan('create'), importOnly).ok, false);
  assert.equal(checkPlanNoDestroy(plan('delete'), importOnly).ok, false);
  assert.equal(checkPlanNoDestroy(plan(), importOnly).ok, false);
});

test('fails closed on malformed plan objects', () => {
  assert.equal(checkPlanNoDestroy(null).ok, false);
  assert.equal(checkPlanNoDestroy([]).ok, false);
  assert.equal(checkPlanNoDestroy({ resource_changes: 'bad' }).ok, false);
  assert.equal(checkPlanNoDestroy({ resource_changes: [{ address: 'x', change: {} }] }).ok, false);
});

test('sanitizes addresses with quoted and identifier HCL keys and redacts others', () => {
  const root = mkdtempSync(join(tmpdir(), 'guard-keys-'));
  try {
    writeFileSync(
      join(root, 'main.tf'),
      'locals {\n  names = {\n    kiloapps_io = "x"\n    "kilo-quoted" = "y"\n  }\n}\n'
    );
    const keys = collectHclKeys(root);
    assert.ok(keys.has('kiloapps_io'));
    assert.ok(keys.has('kilo-quoted'));
    assert.equal(
      sanitizeAddress('cloudflare_queue.all["kiloapps_io"]', keys),
      'cloudflare_queue.all["kiloapps_io"]'
    );
    assert.equal(
      sanitizeAddress('cloudflare_queue.all["kilo-quoted"]', keys),
      'cloudflare_queue.all["kilo-quoted"]'
    );
    assert.equal(
      sanitizeAddress('cloudflare_queue.all["secret-key"]', keys),
      'cloudflare_queue.all["<redacted>"]'
    );
    assert.equal(sanitizeAddress('cloudflare_queue.all[0]', keys), 'cloudflare_queue.all[0]');
    assert.equal(
      sanitizeAddress('cloudflare_queue.all[secret]', keys),
      'cloudflare_queue.all[<redacted>]'
    );
    for (const key of ['a]state-only', 'a[state-only', 'a\\"]state-only', '[::1]state-only']) {
      assert.equal(
        sanitizeAddress(`cloudflare_queue.all["${key}"]`, keys),
        'cloudflare_queue.all["<redacted>"]'
      );
    }
    assert.equal(sanitizeAddress('cloudflare_queue.all["state-only', keys), '<redacted address>');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sanitizes a long hostile address in linear time', () => {
  const start = performance.now();
  assert.equal(sanitizeAddress(`x.y${'['.repeat(200_000)}`), '<redacted address>');
  assert.equal(sanitizeAddress(`x.y${'["a'.repeat(200_000)}`), '<redacted address>');
  // This takes milliseconds. The quadratic pattern needs about a minute, so the bound is wide
  // enough for a loaded runner.
  assert.ok(performance.now() - start < 10_000);
});

test('CLI refuses a resource change without actions in both modes', () => {
  const root = mkdtempSync(join(tmpdir(), 'guard-empty-'));
  const script = fileURLToPath(new URL('./check-plan-no-destroy.mjs', import.meta.url));
  try {
    const planPath = join(root, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({ resource_changes: [{ address: 'x.y', change: { actions: [] } }] })
    );
    for (const args of [[], ['--import-only']]) {
      const result = spawnSync(process.execPath, [script, planPath, ...args], { encoding: 'utf8' });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /^::error::Invalid plan JSON: /);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI never quotes plan content when the plan is malformed', () => {
  const root = mkdtempSync(join(tmpdir(), 'guard-malformed-'));
  const script = fileURLToPath(new URL('./check-plan-no-destroy.mjs', import.meta.url));
  try {
    const planPath = join(root, 'plan.json');
    const malformed = [
      'secret-value {',
      JSON.stringify({ resource_changes: [{ address: 'x.y["secret-value"]', change: {} }] }),
      JSON.stringify({
        resource_changes: [{ address: ['secret'], change: { actions: ['delete'] } }],
      }),
      JSON.stringify({
        resource_changes: [{ address: 'x.y', change: { actions: ['delete', 'secret'] } }],
      }),
    ];
    for (const text of malformed) {
      writeFileSync(planPath, text);
      const result = spawnSync(process.execPath, [script, planPath], { encoding: 'utf8' });
      assert.equal(result.status, 1);
      assert.equal(`${result.stdout}${result.stderr}`.includes('secret'), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI rejects a --root option without a value instead of dropping --import-only', () => {
  const root = mkdtempSync(join(tmpdir(), 'guard-args-'));
  const script = fileURLToPath(new URL('./check-plan-no-destroy.mjs', import.meta.url));
  try {
    const planPath = join(root, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({ resource_changes: [{ address: 'x.y', change: { actions: ['create'] } }] })
    );
    for (const args of [
      ['--root', '--import-only'],
      ['--import-only', '--root'],
    ]) {
      const result = spawnSync(process.execPath, [script, planPath, ...args]);
      assert.equal(result.status, 2);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI prints sanitized addresses for refused plans', () => {
  const root = mkdtempSync(join(tmpdir(), 'guard-cli-'));
  const script = fileURLToPath(new URL('./check-plan-no-destroy.mjs', import.meta.url));
  try {
    writeFileSync(join(root, 'main.tf'), 'locals {\n  names = {\n    allowed_key = "x"\n  }\n}\n');
    const planPath = join(root, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({
        resource_changes: [
          { address: 'cloudflare_queue.all["allowed_key"]', change: { actions: ['delete'] } },
          { address: 'cloudflare_queue.all["secret-key"]', change: { actions: ['delete'] } },
        ],
      })
    );
    const result = spawnSync(process.execPath, [script, planPath, '--root', root], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /cloudflare_queue\.all\["allowed_key"\] \(delete\)/);
    assert.match(result.stderr, /cloudflare_queue\.all\["<redacted>"\] \(delete\)/);
    assert.equal(result.stderr.includes('secret-key'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const SELF_SERVE_TYPES = [
  'cloudflare_d1_database',
  'cloudflare_r2_bucket',
  'cloudflare_workers_kv_namespace',
  'cloudflare_queue',
];

function createOnlyPlan(...resourceChanges) {
  return { resource_changes: resourceChanges };
}

function selfServeChange(type, key, actions, extra = {}) {
  return {
    address: `${type}.self_serve[${JSON.stringify(key)}]`,
    change: { actions },
    ...extra,
  };
}

test('create-only mode allows create and no-op on all four self-serve types', () => {
  const create = { createOnly: true };
  for (const type of SELF_SERVE_TYPES) {
    assert.equal(
      checkPlanNoDestroy(createOnlyPlan(selfServeChange(type, 'example', ['create'])), create).ok,
      true
    );
    assert.equal(
      checkPlanNoDestroy(createOnlyPlan(selfServeChange(type, 'example', ['no-op'])), create).ok,
      true
    );
  }
  assert.equal(checkPlanNoDestroy({}, create).ok, true);
  assert.equal(checkPlanNoDestroy({ resource_changes: [] }, create).ok, true);
});

test('create-only mode refuses every other action and malformed action arrays', () => {
  const create = { createOnly: true };
  const refused = [
    ['update'],
    ['delete'],
    ['delete', 'create'],
    ['create', 'delete'],
    ['forget'],
    ['read'],
    ['create', 'create'],
    [],
  ];
  for (const actions of refused) {
    const result = checkPlanNoDestroy(
      createOnlyPlan(selfServeChange('cloudflare_queue', 'my-jobs', actions)),
      create
    );
    assert.equal(result.ok, false, `actions ${JSON.stringify(actions)} must be refused`);
  }
  const unknown = checkPlanNoDestroy(
    createOnlyPlan(selfServeChange('cloudflare_queue', 'my-jobs', ['replace'])),
    create
  );
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /^Invalid plan JSON: /);
});

test('create-only mode refuses addresses outside the four types or this root', () => {
  const create = { createOnly: true };
  const foreign = [
    'cloudflare_hyperdrive_config.self_serve["my-drive"]',
    'cloudflare_zone.self_serve["example.com"]',
    'cloudflare_queue.all["my-jobs"]',
    'cloudflare_queue.self_serve',
    'cloudflare_queue.self_serve[]',
    'cloudflare_queue.self_serve[0]',
    'data.cloudflare_queue.self_serve["my-jobs"]',
    'module.self_serve.cloudflare_queue.self_serve["my-jobs"]',
    'cloudflare_queue.self_serve["a"]["b"]',
    'cloudflare_queue.self_serve[""]',
    'aws_s3_bucket.self_serve["my-bucket"]',
  ];
  for (const address of foreign) {
    const result = checkPlanNoDestroy(
      createOnlyPlan({ address, change: { actions: ['create'] } }),
      create
    );
    assert.equal(result.ok, false, `${address} must be refused`);
    assert.match(result.error, /\[address\]/);
  }
});

test('create-only mode refuses imports and moves', () => {
  const create = { createOnly: true };
  const imported = selfServeChange('cloudflare_d1_database', 'my-db', ['no-op']);
  imported.change.importing = { id: 'account/my-db' };
  const importedTopLevel = selfServeChange('cloudflare_d1_database', 'my-db', ['no-op'], {
    importing: { id: 'account/my-db' },
  });
  const moved = selfServeChange('cloudflare_queue', 'my-jobs', ['no-op'], {
    previous_address: 'cloudflare_queue.old["my-jobs"]',
  });
  const movedChange = selfServeChange('cloudflare_queue', 'my-jobs', ['no-op']);
  movedChange.change.previous_address = 'cloudflare_queue.old["my-jobs"]';
  for (const change of [imported, importedTopLevel, moved, movedChange]) {
    const result = checkPlanNoDestroy(createOnlyPlan(change), create);
    assert.equal(result.ok, false);
  }
  assert.match(checkPlanNoDestroy(createOnlyPlan(imported), create).error, /\[import\]/);
  assert.match(checkPlanNoDestroy(createOnlyPlan(moved), create).error, /\[move\]/);
});

test('create-only mode refuses data mode and malformed or errored plans', () => {
  const create = { createOnly: true };
  const dataMode = selfServeChange('cloudflare_queue', 'my-jobs', ['create'], { mode: 'data' });
  assert.equal(checkPlanNoDestroy(createOnlyPlan(dataMode), create).ok, false);
  assert.equal(checkPlanNoDestroy({ errored: true }, create).ok, false);
  assert.equal(checkPlanNoDestroy({ errored: 'no' }, create).ok, false);
  assert.equal(checkPlanNoDestroy(null, create).ok, false);
  assert.equal(checkPlanNoDestroy([], create).ok, false);
  assert.equal(checkPlanNoDestroy({ resource_changes: 'bad' }, create).ok, false);
  assert.equal(checkPlanNoDestroy(createOnlyPlan({ address: 'x', change: {} }), create).ok, false);
  assert.equal(
    checkPlanNoDestroy(
      createOnlyPlan(selfServeChange('cloudflare_queue', 'my-jobs', ['create']), null),
      create
    ).ok,
    false
  );
});

test('create-only CLI accepts create, refuses other actions, and rejects conflicting flags', () => {
  const root = mkdtempSync(join(tmpdir(), 'guard-create-only-'));
  const script = fileURLToPath(new URL('./check-plan-no-destroy.mjs', import.meta.url));
  try {
    const planPath = join(root, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify(
        createOnlyPlan(
          selfServeChange('cloudflare_queue', 'my-jobs', ['create']),
          selfServeChange('cloudflare_d1_database', 'my-db', ['no-op'])
        )
      )
    );
    const allowed = spawnSync(process.execPath, [script, planPath, '--create-only'], {
      encoding: 'utf8',
    });
    assert.equal(allowed.status, 0);
    assert.match(allowed.stdout, /create-only plan guard passed/);

    writeFileSync(
      planPath,
      JSON.stringify(createOnlyPlan(selfServeChange('cloudflare_queue', 'my-jobs', ['update'])))
    );
    const refused = spawnSync(process.execPath, [script, planPath, '--create-only'], {
      encoding: 'utf8',
    });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /^::error::Refusing create-only plan/);
    assert.match(
      refused.stderr,
      /cloudflare_queue\.self_serve\["<redacted>"\] \(update\) \[action\]/
    );

    const conflict = spawnSync(
      process.execPath,
      [script, planPath, '--create-only', '--import-only'],
      { encoding: 'utf8' }
    );
    assert.equal(conflict.status, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
