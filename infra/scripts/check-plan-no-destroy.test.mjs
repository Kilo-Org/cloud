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

const selfServe = (type, actions, extra = {}, name = 'a') => ({
  address: `${type}.self_serve["${name}"]`,
  type,
  change: { actions, ...extra },
});
const createOnly = (...changes) =>
  checkPlanNoDestroy({ format_version: '1.2', resource_changes: changes }, { createOnly: true });

test('create-only mode allows creates of the four types, no-op and read', () => {
  const result = createOnly(
    selfServe('cloudflare_d1_database', ['create']),
    selfServe('cloudflare_queue', ['create']),
    selfServe('cloudflare_r2_bucket', ['create']),
    selfServe('cloudflare_workers_kv_namespace', ['create']),
    selfServe('cloudflare_queue', ['no-op']),
    selfServe('cloudflare_queue', ['read'])
  );
  assert.equal(result.ok, true);
});

test('create-only mode refuses every other change next to an allowed create', () => {
  const queue = 'cloudflare_queue';
  for (const [change, actions] of [
    ...[['delete'], ['delete', 'create'], ['create', 'delete'], ['update'], ['forget']].map(
      list => [selfServe(queue, list), list]
    ),
    [selfServe(queue, ['no-op'], { importing: { id: 'x' } }), ['no-op', 'import']],
    [selfServe(queue, ['create'], { importing: {} }), ['create', 'import']],
    [{ ...selfServe(queue, ['no-op']), previous_address: 'cloudflare_queue.b' }, ['no-op', 'move']],
    [selfServe('cloudflare_workers_script', ['create']), ['create']],
    [selfServe('null_resource', ['create']), ['create']],
    [{ ...selfServe(queue, ['create']), type: undefined }, ['create']],
  ]) {
    const result = createOnly(selfServe(queue, ['create']), change);
    assert.equal(result.ok, false, actions.join());
    assert.deepEqual(result.violations, [{ address: change.address, actions }]);
  }
  assert.equal(createOnly(selfServe(queue, ['conjure'])).ok, false);
});

test('CLI create-only mode prints the sorted creates with their request names', () => {
  const root = mkdtempSync(join(tmpdir(), 'guard-create-'));
  const script = fileURLToPath(new URL('./check-plan-no-destroy.mjs', import.meta.url));
  const run = (args, ...changes) => {
    writeFileSync(
      join(root, 'plan.json'),
      JSON.stringify({ format_version: '1.2', resource_changes: changes })
    );
    return spawnSync(
      process.execPath,
      [script, join(root, 'plan.json'), '--root', root, '--create-only', ...args],
      { encoding: 'utf8' }
    );
  };
  try {
    writeFileSync(join(root, 'resources.auto.tfvars.json'), '{"queues":{"b":{},"a":{}}}');
    const queue = name => selfServe('cloudflare_queue', ['create'], {}, name);
    assert.equal(
      run([], queue('b'), selfServe('cloudflare_queue', ['no-op'], {}, 'c'), queue('a')).stdout,
      'create cloudflare_queue.self_serve["a"]\ncreate cloudflare_queue.self_serve["b"]\n'
    );
    assert.equal(run([]).stdout, '');
    const refused = run([], queue('b'), selfServe('cloudflare_queue', ['delete']));
    assert.equal(refused.status, 1);
    assert.equal(refused.stdout, '');
    assert.match(
      refused.stderr,
      /other than creates: cloudflare_queue\.self_serve\["a"\] \(delete\)/
    );
    assert.equal(run(['--import-only'], queue('b')).status, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI create-only mode includes the validated request fields', () => {
  const root = mkdtempSync(join(tmpdir(), 'guard-create-fields-'));
  const script = fileURLToPath(new URL('./check-plan-no-destroy.mjs', import.meta.url));
  try {
    writeFileSync(
      join(root, 'resources.auto.tfvars.json'),
      JSON.stringify({
        d1_databases: { db: { jurisdiction: 'eu', primary_location_hint: 'weur' } },
        kv_namespaces: ['cache'],
        queues: { jobs: { jurisdiction: 'us', message_retention_seconds: 345600 } },
        r2_buckets: { bucket: { jurisdiction: null, location: 'weur' } },
      })
    );
    const planPath = join(root, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({
        format_version: '1.2',
        resource_changes: [
          selfServe('cloudflare_workers_kv_namespace', ['create'], {}, 'cache'),
          selfServe('cloudflare_r2_bucket', ['create'], {}, 'bucket'),
          selfServe('cloudflare_queue', ['create'], {}, 'jobs'),
          selfServe('cloudflare_d1_database', ['create'], {}, 'db'),
        ],
      })
    );
    const result = spawnSync(
      process.execPath,
      [script, planPath, '--root', root, '--create-only'],
      {
        encoding: 'utf8',
      }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout,
      [
        'create cloudflare_d1_database.self_serve["db"] jurisdiction="eu" primary_location_hint="weur"',
        'create cloudflare_queue.self_serve["jobs"] jurisdiction="us" message_retention_seconds=345600',
        'create cloudflare_r2_bucket.self_serve["bucket"] jurisdiction=null location="weur"',
        'create cloudflare_workers_kv_namespace.self_serve["cache"]',
        '',
      ].join('\n')
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI create-only output excludes provider values', () => {
  const root = mkdtempSync(join(tmpdir(), 'guard-create-values-'));
  const script = fileURLToPath(new URL('./check-plan-no-destroy.mjs', import.meta.url));
  try {
    writeFileSync(join(root, 'resources.auto.tfvars.json'), '{"queues":{"my-queue":{}}}');
    const planPath = join(root, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({
        format_version: '1.2',
        resource_changes: [
          selfServe(
            'cloudflare_queue',
            ['create'],
            {
              after: {
                id: 'provider-value-id',
                queue_name: 'my-queue',
                settings: { message_retention_period: 345600 },
              },
            },
            'my-queue'
          ),
        ],
      })
    );
    const result = spawnSync(
      process.execPath,
      [script, planPath, '--root', root, '--create-only'],
      { encoding: 'utf8' }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'create cloudflare_queue.self_serve["my-queue"]\n');
    for (const value of ['provider-value-id', '345600']) {
      assert.ok(!(result.stdout + result.stderr).includes(value), `output holds ${value}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fails closed on malformed plan objects', () => {
  assert.equal(checkPlanNoDestroy(null).ok, false);
  assert.equal(checkPlanNoDestroy([]).ok, false);
  assert.equal(checkPlanNoDestroy({ resource_changes: 'bad' }).ok, false);
  assert.equal(checkPlanNoDestroy({ errored: true }).ok, false);
  assert.equal(checkPlanNoDestroy({ resource_changes: [] }, { createOnly: true }).ok, false);
  assert.equal(
    checkPlanNoDestroy({ format_version: '1.2', errored: true }, { createOnly: true }).ok,
    false
  );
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
