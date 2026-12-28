import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

const changePolicy = {
  schema_version: 1,
  request_path: 'infra/requests/cloudflare.json',
  areas: {
    d1: {
      enabled: true,
      attributes: { 'read_replication.mode': { kind: 'enum', values: ['disabled', 'auto'] } },
      resources: {
        'approved-replica-pilot': {
          type: 'cloudflare_d1_database',
          address: 'cloudflare_d1_database.all["demo_pilot_db"]',
          identity: {
            id: '00000000-0000-4000-8000-000000000001',
            account_id: '11111111111111111111111111111111',
            name: 'demo-pilot-db',
          },
        },
      },
    },
    queue: {
      enabled: true,
      attributes: {
        'settings.message_retention_period': {
          kind: 'integer',
          min: 60,
          max: 1209600,
          transition: 'increase',
        },
        'settings.delivery_delay': {
          kind: 'integer',
          min: 0,
          max: 86400,
          transition: 'any',
        },
      },
      resources: {
        'long-retention': {
          type: 'cloudflare_queue',
          address: 'cloudflare_queue.all["demo-pilot-queue"]',
          identity: {
            queue_name: 'demo-pilot-queue',
            account_id: '11111111111111111111111111111111',
          },
        },
      },
    },
  },
};

const d1Request = {
  resource: 'approved-replica-pilot',
  attribute: 'read_replication.mode',
  from: 'disabled',
  to: 'auto',
};

const queueRequest = attribute => ({
  resource: 'long-retention',
  attribute,
  from: attribute === 'settings.delivery_delay' ? 0 : 345600,
  to: attribute === 'settings.delivery_delay' ? 60 : 1209600,
});

const d1Before = () => ({
  id: '00000000-0000-4000-8000-000000000001',
  account_id: '11111111111111111111111111111111',
  name: 'demo-pilot-db',
  read_replication: { mode: 'disabled' },
  preserved: 'unchanged',
});
const d1After = () => ({
  ...d1Before(),
  read_replication: { mode: 'auto' },
});
const queueBefore = attribute => ({
  queue_name: 'demo-pilot-queue',
  account_id: '11111111111111111111111111111111',
  settings:
    attribute === 'settings.delivery_delay'
      ? { delivery_delay: 0, message_retention_period: 345600 }
      : { delivery_delay: 0, message_retention_period: 345600 },
});
const queueAfter = attribute => ({
  ...queueBefore(attribute),
  settings:
    attribute === 'settings.delivery_delay'
      ? { delivery_delay: 60, message_retention_period: 345600 }
      : { delivery_delay: 0, message_retention_period: 1209600 },
});
const updateChange = (resource, before, after) => ({
  address: resource.address,
  type: resource.type,
  change: { actions: ['update'], before, after },
});
const policyPlan = (changes, extra = {}) => ({
  format_version: '1.2',
  resource_changes: Array.isArray(changes) ? changes : [changes],
  ...extra,
});
const guardPolicy = (plan, request = d1Request, policy = changePolicy) =>
  checkPlanNoDestroy(plan, { changePolicy: { request, policy } });

test('change-policy mode admits one exact D1 or Queue update and is mutually exclusive', () => {
  const d1Resource = changePolicy.areas.d1.resources['approved-replica-pilot'];
  const queueResource = changePolicy.areas.queue.resources['long-retention'];
  const d1 = guardPolicy(policyPlan(updateChange(d1Resource, d1Before(), d1After())));
  assert.equal(d1.ok, true, d1.error);
  assert.equal(
    d1.summary,
    'Cloudflare change policy guard passed: approved-replica-pilot read_replication.mode "disabled" -> "auto"'
  );
  for (const attribute of ['settings.message_retention_period', 'settings.delivery_delay']) {
    const accepted = guardPolicy(
      policyPlan(updateChange(queueResource, queueBefore(attribute), queueAfter(attribute))),
      queueRequest(attribute)
    );
    assert.equal(accepted.ok, true, accepted.error);
  }
  const decrease = guardPolicy(
    policyPlan(
      updateChange(
        queueResource,
        queueBefore('settings.delivery_delay'),
        queueAfter('settings.delivery_delay')
      )
    ),
    { ...queueRequest('settings.delivery_delay'), to: -1 }
  );
  assert.equal(decrease.ok, false);
  assert.match(decrease.error, /outside the allowed range/);

  const plan = policyPlan(updateChange(d1Resource, d1Before(), d1After()));
  for (const option of [{ importOnly: true }, { createOnly: true }]) {
    const result = checkPlanNoDestroy(plan, {
      ...option,
      changePolicy: { request: d1Request, policy: changePolicy },
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /mutually exclusive/);
  }
});

test('change-policy mode refuses substituted objects, nested siblings and multiple updates', () => {
  const resource = changePolicy.areas.d1.resources['approved-replica-pilot'];
  const wrongIdentityBefore = { ...d1Before(), name: 'other-db' };
  const wrongIdentityAfter = { ...d1After(), name: 'other-db' };
  const cases = [
    [
      policyPlan(updateChange(resource, wrongIdentityBefore, wrongIdentityAfter)),
      /identity does not match/,
    ],
    [
      policyPlan({ ...updateChange(resource, d1Before(), d1After()), type: 'cloudflare_queue' }),
      /resource type/,
    ],
    [
      policyPlan({
        ...updateChange(resource, d1Before(), d1After()),
        address: 'cloudflare_d1_database.all["other"]',
      }),
      /outside the approved request/,
    ],
    [
      policyPlan(
        updateChange(
          resource,
          { ...d1Before(), read_replication: { mode: 'disabled', sibling: 'a' } },
          { ...d1After(), read_replication: { mode: 'auto', sibling: 'b' } }
        )
      ),
      /fields other than/,
    ],
    [
      policyPlan([
        updateChange(resource, d1Before(), d1After()),
        {
          address: 'cloudflare_queue.all["demo-pilot-queue"]',
          type: 'cloudflare_queue',
          change: { actions: ['update'], before: {}, after: {} },
        },
      ]),
      /outside the approved request/,
    ],
    [
      policyPlan([
        updateChange(resource, d1Before(), d1After()),
        updateChange(resource, d1Before(), d1After()),
      ]),
      /duplicate resource addresses/,
    ],
    [
      policyPlan([
        updateChange(resource, d1Before(), d1After()),
        {
          address: 'cloudflare_queue.new',
          type: 'cloudflare_queue',
          change: { actions: ['create'] },
        },
      ]),
      /outside the approved request/,
    ],
    [
      policyPlan({
        ...updateChange(resource, d1Before(), d1After()),
        change: {
          actions: ['delete', 'create'],
          before: d1Before(),
          after: d1After(),
        },
      }),
      /single in-place update/,
    ],
    [
      policyPlan({
        ...updateChange(resource, d1Before(), d1After()),
        change: {
          actions: ['update'],
          before: d1Before(),
          after: d1After(),
          after_unknown: { read_replication: { mode: true } },
        },
      }),
      /unknown or sensitive/,
    ],
  ];
  for (const [plan, pattern] of cases) {
    const result = guardPolicy(plan);
    assert.equal(result.ok, false);
    assert.match(result.error, pattern);
  }
});

test('change-policy mode refuses drift, malformed or empty plans and missing preimages', () => {
  const resource = changePolicy.areas.d1.resources['approved-replica-pilot'];
  const valid = policyPlan(updateChange(resource, d1Before(), d1After()));
  const drift = guardPolicy(
    policyPlan(updateChange(resource, d1Before(), d1After()), {
      resource_drift: [{ address: resource.address }],
    })
  );
  assert.equal(drift.ok, false);
  assert.match(drift.error, /drift/);

  const stale = guardPolicy(
    policyPlan(
      updateChange(resource, { ...d1Before(), read_replication: { mode: 'auto' } }, d1After())
    )
  );
  assert.equal(stale.ok, false);
  assert.match(stale.error, /fields other than|does not match/);

  const wrongAfter = guardPolicy(
    policyPlan(
      updateChange(resource, d1Before(), { ...d1After(), read_replication: { mode: 'disabled' } })
    )
  );
  assert.equal(wrongAfter.ok, false);
  assert.match(wrongAfter.error, /after value|fields other than/);

  for (const malformed of [
    {},
    [],
    { format_version: '1.2' },
    { format_version: '1.2', resource_changes: 'bad' },
    { format_version: '1.2', errored: true, resource_changes: [] },
    { format_version: '1.2', resource_changes: [] },
    { ...valid, resource_drift: 'bad' },
  ]) {
    const result = guardPolicy(malformed);
    assert.equal(result.ok, false, JSON.stringify(malformed));
  }
});

test('CLI change-policy mode prints safe summaries, refuses disabled areas and fixed refusal text', () => {
  const root = mkdtempSync(join(tmpdir(), 'guard-policy-'));
  const script = fileURLToPath(new URL('./check-plan-no-destroy.mjs', import.meta.url));
  try {
    const resource = changePolicy.areas.d1.resources['approved-replica-pilot'];
    const planPath = join(root, 'plan.json');
    const requestPath = join(root, 'request.json');
    const policyPath = join(root, 'policy.json');
    writeFileSync(
      planPath,
      JSON.stringify(policyPlan(updateChange(resource, d1Before(), d1After())))
    );
    writeFileSync(requestPath, JSON.stringify(d1Request));
    writeFileSync(policyPath, JSON.stringify(changePolicy));
    const accepted = spawnSync(
      process.execPath,
      [script, planPath, '--change-policy', requestPath, '--policy', policyPath],
      { encoding: 'utf8' }
    );
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.match(accepted.stdout, /Cloudflare change policy guard passed/);

    const conflicts = [['--import-only'], ['--create-only']];
    for (const conflict of conflicts) {
      const result = spawnSync(
        process.execPath,
        [script, planPath, '--change-policy', requestPath, '--policy', policyPath, ...conflict],
        { encoding: 'utf8' }
      );
      assert.equal(result.status, 2);
    }
    assert.equal(
      spawnSync(process.execPath, [script, planPath, '--policy', policyPath], { encoding: 'utf8' })
        .status,
      2
    );

    const realPolicyPath = fileURLToPath(new URL('../change-policy.json', import.meta.url));
    const disabled = spawnSync(
      process.execPath,
      [script, planPath, '--change-policy', requestPath, '--policy', realPolicyPath],
      { encoding: 'utf8' }
    );
    assert.equal(disabled.status, 1);
    assert.match(disabled.stderr, /d1 is not switched on yet/);

    const sentinel = 'sentinel_secret_identifier';
    for (const address of [`cloudflare_queue.${sentinel}`, `cloudflare_queue.all["${sentinel}"]`]) {
      const hostile = policyPlan([
        updateChange(resource, d1Before(), d1After()),
        {
          address,
          type: 'cloudflare_queue',
          change: { actions: ['create'] },
        },
      ]);
      writeFileSync(planPath, JSON.stringify(hostile));
      const refused = spawnSync(
        process.execPath,
        [script, planPath, '--change-policy', requestPath, '--policy', policyPath],
        { encoding: 'utf8' }
      );
      assert.equal(refused.status, 1);
      assert.equal(
        refused.stderr,
        '::error::Refusing plan: a resource change is outside the approved request\n'
      );
      assert.equal(`${refused.stdout}${refused.stderr}`.includes(sentinel), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const fixture = name =>
  JSON.parse(readFileSync(new URL(`./fixtures/cloudflare/${name}.json`, import.meta.url), 'utf8'));

const targetChange = (plan, type) =>
  plan.resource_changes.find(
    change => change.type === type && change.change.actions[0] === 'update'
  );

const driftWith = (before, address, type, computedChanges) => ({
  address,
  type,
  change: {
    actions: ['update'],
    before: structuredClone(before),
    after: { ...structuredClone(before), ...computedChanges },
  },
});

const d1Drift = plan => {
  const target = targetChange(plan, 'cloudflare_d1_database');
  const before = target.change.before;
  return driftWith(before, target.address, 'cloudflare_d1_database', {
    file_size: before.file_size + 4096,
    num_tables: before.num_tables + 1,
    version: `${before.version}-drift`,
  });
};

const queueDrift = plan => {
  const target = targetChange(plan, 'cloudflare_queue');
  const before = target.change.before;
  return driftWith(before, target.address, 'cloudflare_queue', {
    consumers: [{ name: 'drift-consumer' }],
    consumers_total_count: before.consumers_total_count + 1,
    modified_on: '2026-01-02T00:00:00Z',
    producers: [{ name: 'drift-producer' }],
    producers_total_count: before.producers_total_count + 1,
  });
};

const withDrift = (plan, entries) => ({ ...plan, resource_drift: entries });

test('change-policy mode admits real provider plans with computed-only noise and drift', () => {
  const d1 = fixture('d1-replication');
  const retention = fixture('queue-retention');
  const delay = fixture('queue-delay');
  const cases = [
    ['d1-replication', d1, d1Request],
    ['queue-retention', retention, queueRequest('settings.message_retention_period')],
    ['queue-delay', delay, queueRequest('settings.delivery_delay')],
    ['d1 replication with drift', withDrift(d1, [d1Drift(d1)]), d1Request],
    [
      'queue retention with drift',
      withDrift(retention, [queueDrift(retention)]),
      queueRequest('settings.message_retention_period'),
    ],
    [
      'queue retention with D1 drift',
      withDrift(retention, [d1Drift(d1)]),
      queueRequest('settings.message_retention_period'),
    ],
    [
      'queue delay with drift',
      withDrift(delay, [queueDrift(delay)]),
      queueRequest('settings.delivery_delay'),
    ],
  ];
  for (const [name, plan, request] of cases) {
    const result = guardPolicy(plan, request);
    assert.equal(result.ok, true, `${name}: ${result.error}`);
  }
});

test('change-policy mode refuses writable queue noise and non-computed drift or unknowns', () => {
  const queue = fixture('queue-retention');
  const queueChange = targetChange(queue, 'cloudflare_queue');
  queueChange.change.after_unknown.settings.delivery_paused = true;
  const paused = guardPolicy(queue, queueRequest('settings.message_retention_period'));
  assert.equal(paused.ok, false);
  assert.match(paused.error, /unknown or sensitive writable values/);

  const d1 = fixture('d1-replication');
  const d1DriftEntry = d1Drift(d1);
  d1DriftEntry.change.after.name = 'other-db';
  const drift = guardPolicy(withDrift(d1, [d1DriftEntry]), d1Request);
  assert.equal(drift.ok, false);
  assert.match(drift.error, /drift/);

  const queueDriftEntry = queueDrift(queue);
  queueDriftEntry.change.after.settings = {
    ...queueDriftEntry.change.after.settings,
    delivery_paused: true,
  };
  const settingsDrift = guardPolicy(
    withDrift(queue, [queueDriftEntry]),
    queueRequest('settings.message_retention_period')
  );
  assert.equal(settingsDrift.ok, false);
  assert.match(settingsDrift.error, /drift/);

  const unknown = fixture('d1-replication');
  targetChange(unknown, 'cloudflare_d1_database').change.after_unknown.extra = true;
  const extraUnknown = guardPolicy(unknown, d1Request);
  assert.equal(extraUnknown.ok, false);
  assert.match(extraUnknown.error, /unknown or sensitive writable values/);

  const delivery = fixture('queue-delay');
  targetChange(delivery, 'cloudflare_queue').change.after_unknown.settings.delivery_paused = true;
  const unknownDelivery = guardPolicy(delivery, queueRequest('settings.delivery_delay'));
  assert.equal(unknownDelivery.ok, false);
});

test('change-policy mode requires every output change entry to be exactly no-op', () => {
  const plan = fixture('d1-replication');
  plan.output_changes = { allowed: { actions: ['no-op'], before: 'a', after: 'a' } };
  const noop = guardPolicy(plan, d1Request);
  assert.equal(noop.ok, true, noop.error);

  for (const outputChanges of [
    { changed: { actions: ['update'], before: 'a', after: 'b' } },
    { changed: { actions: ['create'] } },
    { changed: { actions: [] } },
    { changed: { actions: ['delete', 'create'] } },
    { changed: {} },
    [],
  ]) {
    const hostile = fixture('d1-replication');
    hostile.output_changes = outputChanges;
    const result = guardPolicy(hostile, d1Request);
    assert.equal(result.ok, false, JSON.stringify(outputChanges));
    assert.match(result.error, /output changes|output_changes/);
  }
});
