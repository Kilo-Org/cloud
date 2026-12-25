import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { findRefusedChanges } from './check-plan-create-only.mjs';

const SCRIPT = fileURLToPath(new URL('./check-plan-create-only.mjs', import.meta.url));
const ROOT = fileURLToPath(new URL('../self-serve', import.meta.url));

const change = (type, actions, extra = {}) => ({
  address: `${type}.self_serve["a"]`,
  type,
  change: { actions, ...extra },
});
const plan = (...changes) => ({ format_version: '1.2', resource_changes: changes });
const labels = (...changes) => findRefusedChanges(plan(...changes)).map(entry => entry.labels);

test('allows create of the four types, no-op and read', () => {
  assert.deepEqual(
    labels(
      change('cloudflare_d1_database', ['create']),
      change('cloudflare_queue', ['create']),
      change('cloudflare_r2_bucket', ['create']),
      change('cloudflare_workers_kv_namespace', ['create']),
      change('cloudflare_queue', ['no-op']),
      change('cloudflare_queue', ['read'])
    ),
    []
  );
  assert.deepEqual(findRefusedChanges({ format_version: '1.2' }), []);
});

for (const [name, actions] of [
  ['delete', ['delete']],
  ['replace, delete first', ['delete', 'create']],
  ['replace, create first', ['create', 'delete']],
  ['update', ['update']],
  ['forget', ['forget']],
  ['forget and create', ['forget', 'create']],
]) {
  test(`refuses ${name} next to an allowed create`, () => {
    assert.deepEqual(
      labels(
        change('cloudflare_r2_bucket', ['create']),
        change('cloudflare_d1_database', actions),
        change('cloudflare_queue', ['create'])
      ),
      [actions]
    );
  });
}

test('refuses an import and a move, also without another change', () => {
  const queue = 'cloudflare_queue';
  assert.deepEqual(labels(change(queue, ['no-op'], { importing: { id: 'x' } })), [
    ['no-op', 'import'],
  ]);
  assert.deepEqual(labels(change(queue, ['create'], { importing: {} })), [['create', 'import']]);
  assert.deepEqual(
    labels({ ...change(queue, ['no-op']), previous_address: 'cloudflare_queue.old' }),
    [['no-op', 'move']]
  );
});

test('refuses create of every other resource type', () => {
  for (const type of ['cloudflare_workers_script', 'cloudflare_r2_custom_domain', 'null_resource'])
    assert.deepEqual(labels(change(type, ['create'])), [['create']], type);
  assert.deepEqual(labels({ ...change('x', ['create']), type: undefined }), [['create']]);
});

test('refuses a plan that is unreadable, failed or has unknown actions', () => {
  for (const bad of [
    null,
    [],
    {},
    { ...plan(), errored: true },
    { format_version: '1.2', resource_changes: {} },
    plan({}),
    plan(null),
    plan(change('cloudflare_queue', [])),
    plan(change('cloudflare_queue', 'create')),
    plan(change('cloudflare_queue', ['conjure'])),
  ])
    assert.throws(() => findRefusedChanges(bad), JSON.stringify(bad));
});

test('CLI exits 0 only for a create-only plan and prints no plan values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'create-only-'));
  const run = text => {
    writeFileSync(join(dir, 'plan.json'), text);
    return spawnSync(process.execPath, [SCRIPT, join(dir, 'plan.json'), ROOT], {
      encoding: 'utf8',
    });
  };
  try {
    assert.equal(run(JSON.stringify(plan(change('cloudflare_queue', ['create'])))).status, 0);
    const refused = run(JSON.stringify(plan(change('cloudflare_queue', ['delete']))));
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /cloudflare_queue\.self_serve\["<redacted>"\] \(delete\)/);
    const broken = run('{"canary');
    assert.equal(broken.status, 1);
    assert.equal(broken.stderr.includes('canary'), false);
    assert.equal(spawnSync(process.execPath, [SCRIPT]).status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
