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
