import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { checkSelfServePlan } from './check-self-serve-plan.mjs';

const TYPES = [
  'cloudflare_d1_database',
  'cloudflare_r2_bucket',
  'cloudflare_workers_kv_namespace',
  'cloudflare_queue',
];

const change = (type, key, actions, extra = {}) => ({
  address: `${type}.self_serve[${JSON.stringify(key)}]`,
  change: { actions },
  ...extra,
});
const plan = (...changes) => ({ resource_changes: changes });

test('allows create and no-op on all four self-serve types', () => {
  for (const type of TYPES) {
    assert.equal(checkSelfServePlan(plan(change(type, 'example', ['create']))).ok, true);
    assert.equal(checkSelfServePlan(plan(change(type, 'example', ['no-op']))).ok, true);
  }
  assert.equal(checkSelfServePlan({}).ok, true);
  assert.equal(checkSelfServePlan({ resource_changes: [] }).ok, true);
});

test('refuses every other action and malformed action arrays', () => {
  for (const actions of [
    ['update'],
    ['delete'],
    ['delete', 'create'],
    ['create', 'delete'],
    ['forget'],
    ['read'],
    ['create', 'create'],
    [],
  ]) {
    assert.equal(
      checkSelfServePlan(plan(change('cloudflare_queue', 'my-jobs', actions))).ok,
      false,
      JSON.stringify(actions)
    );
  }
  const unknown = checkSelfServePlan(plan(change('cloudflare_queue', 'my-jobs', ['replace'])));
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /^Invalid plan JSON: /);
});

test('refuses addresses outside the four types or this root', () => {
  for (const address of [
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
  ]) {
    const result = checkSelfServePlan(plan({ address, change: { actions: ['create'] } }));
    assert.equal(result.ok, false, address);
    assert.match(result.error, /\[address\]/);
  }
});

test('refuses imports, moves, and data mode', () => {
  const imported = change('cloudflare_d1_database', 'my-db', ['no-op']);
  imported.change.importing = { id: 'account/my-db' };
  const importedTop = change('cloudflare_d1_database', 'my-db', ['no-op'], {
    importing: { id: 'account/my-db' },
  });
  const moved = change('cloudflare_queue', 'my-jobs', ['no-op'], {
    previous_address: 'cloudflare_queue.old["my-jobs"]',
  });
  const movedInChange = change('cloudflare_queue', 'my-jobs', ['no-op']);
  movedInChange.change.previous_address = 'cloudflare_queue.old["my-jobs"]';
  const data = change('cloudflare_queue', 'my-jobs', ['create'], { mode: 'data' });
  for (const entry of [imported, importedTop, moved, movedInChange, data]) {
    assert.equal(checkSelfServePlan(plan(entry)).ok, false);
  }
  assert.match(checkSelfServePlan(plan(imported)).error, /\[import\]/);
  assert.match(checkSelfServePlan(plan(moved)).error, /\[move\]/);
});

test('refuses malformed or errored plans', () => {
  for (const bad of [
    null,
    [],
    'plan',
    { resource_changes: 'bad' },
    { errored: true },
    { errored: 'no' },
    { resource_changes: [{ address: 'x', change: {} }] },
    { resource_changes: [null] },
    plan(change('cloudflare_queue', 'my-jobs', ['create']), null),
  ]) {
    assert.equal(checkSelfServePlan(bad).ok, false);
  }
});

test('CLI accepts create, refuses other actions, and rejects bad flags', () => {
  const root = mkdtempSync(join(tmpdir(), 'self-serve-plan-'));
  const script = fileURLToPath(new URL('./check-self-serve-plan.mjs', import.meta.url));
  try {
    const planPath = join(root, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify(
        plan(
          change('cloudflare_queue', 'my-jobs', ['create']),
          change('cloudflare_d1_database', 'my-db', ['no-op'])
        )
      )
    );
    const allowed = spawnSync(process.execPath, [script, planPath], { encoding: 'utf8' });
    assert.equal(allowed.status, 0);
    assert.match(allowed.stdout, /create-only plan guard passed/);

    writeFileSync(
      planPath,
      JSON.stringify(plan(change('cloudflare_queue', 'my-jobs', ['update'])))
    );
    const refused = spawnSync(process.execPath, [script, planPath], { encoding: 'utf8' });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /^::error::Refusing create-only plan/);
    assert.match(
      refused.stderr,
      /cloudflare_queue\.self_serve\["<redacted>"\] \(update\) \[action\]/
    );

    for (const args of [
      [planPath, '--unknown'],
      [planPath, '--root'],
      [planPath, '--root', '--x'],
    ]) {
      assert.equal(spawnSync(process.execPath, [script, ...args]).status, 2);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
