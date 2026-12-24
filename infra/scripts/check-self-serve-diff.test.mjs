import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  checkSelfServeDiff,
  collectDeclaredNames,
  formatAdditions,
  parseJsonStrict,
} from './check-self-serve-diff.mjs';

const EMPTY = '{}';
const ONE_OF_EACH = JSON.stringify({
  d1_databases: { 'my-db': { jurisdiction: null, primary_location_hint: 'weur' } },
  r2_buckets: { 'my-bucket': { jurisdiction: 'eu', location: null } },
  kv_namespaces: ['my-cache'],
  queues: { 'my-jobs': { jurisdiction: null, message_retention_seconds: 345600 } },
});

function check(baseText, headText, declaredNames = new Set()) {
  return checkSelfServeDiff({ baseText, headText, declaredNames });
}

test('allows an empty file and no changes', () => {
  assert.deepEqual(check(EMPTY, EMPTY), { ok: true, additions: [], error: null });
  assert.deepEqual(check(EMPTY, '{ "d1_databases": {}, "kv_namespaces": [] }'), {
    ok: true,
    additions: [],
    error: null,
  });
});

test('lists additions for all four types', () => {
  const result = check(EMPTY, ONE_OF_EACH);
  assert.equal(result.ok, true);
  assert.deepEqual(result.additions, [
    { collection: 'd1_databases', name: 'my-db' },
    { collection: 'kv_namespaces', name: 'my-cache' },
    { collection: 'queues', name: 'my-jobs' },
    { collection: 'r2_buckets', name: 'my-bucket' },
  ]);
  assert.match(
    formatAdditions(result.additions),
    /\+ cloudflare_queue\.self_serve\["my-jobs"\] \(create\)/
  );
});

test('rejects removed entries', () => {
  const removedKv = JSON.stringify({
    ...JSON.parse(ONE_OF_EACH),
    kv_namespaces: [],
  });
  const result = check(ONE_OF_EACH, removedKv);
  assert.equal(result.ok, false);
  assert.match(result.error, /Removed kv_namespaces entry "my-cache"/);

  const result2 = check(ONE_OF_EACH, EMPTY);
  assert.equal(result2.ok, false);
  assert.match(result2.error, /Removed d1_databases entry "my-db"/);
  assert.match(result2.error, /Removed r2_buckets entry "my-bucket"/);
  assert.match(result2.error, /Removed queues entry "my-jobs"/);
});

test('rejects changed entries', () => {
  const changedQueue = JSON.stringify({
    ...JSON.parse(ONE_OF_EACH),
    queues: { 'my-jobs': { jurisdiction: 'eu', message_retention_seconds: 345600 } },
  });
  const queueResult = check(ONE_OF_EACH, changedQueue);
  assert.equal(queueResult.ok, false);
  assert.match(queueResult.error, /Changed queues entry "my-jobs"/);

  const changedR2 = JSON.stringify({
    ...JSON.parse(ONE_OF_EACH),
    r2_buckets: { 'my-bucket': { jurisdiction: 'default', location: null } },
  });
  const r2Result = check(ONE_OF_EACH, changedR2);
  assert.equal(r2Result.ok, false);
  assert.match(r2Result.error, /Changed r2_buckets entry "my-bucket"/);
});

test('accepts reordering the kv list as no change', () => {
  const base = JSON.stringify({ kv_namespaces: ['one', 'two'] });
  const head = JSON.stringify({ kv_namespaces: ['two', 'one'] });
  assert.deepEqual(check(base, head), { ok: true, additions: [], error: null });
});

test('rejects wrong or missing fields and wrong types', () => {
  const cases = [
    ['{"d1_databases":{"my-db":{"jurisdiction":null}}}', /missing field primary_location_hint/],
    [
      '{"d1_databases":{"my-db":{"jurisdiction":null,"primary_location_hint":null,"extra":null}}}',
      /unsupported field extra/,
    ],
    [
      '{"d1_databases":{"my-db":{"jurisdiction":"mars","primary_location_hint":null}}}',
      /field jurisdiction must be null or one of/,
    ],
    [
      '{"d1_databases":{"my-db":{"jurisdiction":42,"primary_location_hint":null}}}',
      /field jurisdiction must be a string or null/,
    ],
    [
      '{"d1_databases":{"my-db":{"jurisdiction":null,"primary_location_hint":"moon"}}}',
      /field primary_location_hint must be null or one of/,
    ],
    [
      '{"r2_buckets":{"my-bucket":{"jurisdiction":"mars","location":null}}}',
      /field jurisdiction must be null or one of/,
    ],
    [
      '{"r2_buckets":{"my-bucket":{"jurisdiction":null,"location":"moon"}}}',
      /field location must be null or one of/,
    ],
    [
      '{"queues":{"my-jobs":{"jurisdiction":"mars","message_retention_seconds":345600}}}',
      /field jurisdiction must be null or one of/,
    ],
    [
      '{"queues":{"my-jobs":{"jurisdiction":null,"message_retention_seconds":"345600"}}}',
      /message_retention_seconds must be a whole number/,
    ],
    [
      '{"queues":{"my-jobs":{"jurisdiction":null,"message_retention_seconds":59}}}',
      /message_retention_seconds must be a whole number/,
    ],
    [
      '{"queues":{"my-jobs":{"jurisdiction":null,"message_retention_seconds":1209601}}}',
      /message_retention_seconds must be a whole number/,
    ],
    [
      '{"queues":{"my-jobs":{"jurisdiction":null,"message_retention_seconds":60.5}}}',
      /message_retention_seconds must be a whole number/,
    ],
    ['{"kv_namespaces":"my-cache"}', /kv_namespaces must be an array/],
    ['{"kv_namespaces":[42]}', /kv_namespaces entries must be strings/],
    ['{"d1_databases":[]}', /d1_databases must be an object/],
    ['{"d1_databases":{"my-db":null}}', /must be an object/],
    ['{"d1_database":{}}', /unsupported top-level field d1_database/],
    ['[]', /top-level value must be an object/],
    [
      '{"queues":{"My-Jobs":{"jurisdiction":null,"message_retention_seconds":345600}}}',
      /must match/,
    ],
    ['not json', /invalid JSON|expected|invalid number/],
    ['{"kv_namespaces":["a"]} trailing', /unexpected data/],
  ];
  for (const [head, pattern] of cases) {
    const result = check(EMPTY, head);
    assert.equal(result.ok, false, `expected failure for ${head}`);
    assert.match(result.error, pattern, head);
  }
});

test('rejects duplicate JSON keys, duplicate kv entries and cross-type duplicate names', () => {
  const duplicateJson = JSON.stringify({
    d1_databases: {
      'my-db': { jurisdiction: null, primary_location_hint: null },
    },
  }).replace('"my-db":{', '"my-db":{"jurisdiction":null,"primary_location_hint":null},"my-db":{');
  const parsed = check(EMPTY, duplicateJson);
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /duplicate key "my-db"/);

  const duplicateKv = check(EMPTY, '{"kv_namespaces":["my-cache","my-cache"]}');
  assert.equal(duplicateKv.ok, false);
  assert.match(duplicateKv.error, /duplicate name "my-cache" in kv_namespaces/);

  const crossType = check(
    EMPTY,
    JSON.stringify({
      kv_namespaces: ['my-name'],
      r2_buckets: { 'my-name': { jurisdiction: null, location: null } },
    })
  );
  assert.equal(crossType.ok, false);
  assert.match(
    crossType.error,
    /duplicate name "my-name" declared in kv_namespaces and r2_buckets/
  );
});

test('rejects malformed base files', () => {
  const result = check('{', EMPTY);
  assert.equal(result.ok, false);
  assert.match(result.error, /^Base file: /);
});

test('rejects names already declared in infra/*.tf', () => {
  const root = mkdtempSync(join(tmpdir(), 'self-serve-declared-'));
  try {
    writeFileSync(
      join(root, 'cloudflare_d1.tf'),
      'locals {\n  d1 = {\n    pages_auth = { name = "pages-auth" }\n  }\n}\n'
    );
    writeFileSync(
      join(root, 'cloudflare_kv.tf'),
      'locals {\n  kv = { a = { title = "my-kv" } }\n}\n'
    );
    writeFileSync(
      join(root, 'cloudflare_queues.tf'),
      'locals {\n  q = {\n    "kilo-audit" = "uuid"\n  }\n}\n'
    );
    writeFileSync(join(root, 'readme.md'), 'name = "not-a-tf-file"\n');
    const declared = collectDeclaredNames(root);
    assert.ok(declared.has('pages-auth'));
    assert.ok(declared.has('my-kv'));
    assert.ok(declared.has('kilo-audit'));
    assert.equal(declared.has('not-a-tf-file'), false);

    for (const head of [
      JSON.stringify({
        d1_databases: { 'pages-auth': { jurisdiction: null, primary_location_hint: null } },
      }),
      JSON.stringify({ kv_namespaces: ['my-kv'] }),
      JSON.stringify({
        queues: { 'kilo-audit': { jurisdiction: null, message_retention_seconds: 345600 } },
      }),
    ]) {
      const result = check(EMPTY, head, declared);
      assert.equal(result.ok, false);
      assert.match(result.error, /is already declared in infra\/\*\.tf/);
    }
    const fresh = check(EMPTY, ONE_OF_EACH, declared);
    assert.equal(fresh.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('parseJsonStrict rejects duplicate keys and preserves null fields', () => {
  assert.deepEqual(parseJsonStrict('{"a":null,"b":true,"c":[1,2]}'), {
    a: null,
    b: true,
    c: [1, 2],
  });
  assert.throws(() => parseJsonStrict('{"a":1,"a":2}'), /duplicate key "a"/);
  assert.throws(() => parseJsonStrict('{"a":}'), /invalid JSON|expected/);
});

test('CLI lists additions and rejects a changed entry with a GitHub error', () => {
  const root = mkdtempSync(join(tmpdir(), 'self-serve-cli-'));
  const script = fileURLToPath(new URL('./check-self-serve-diff.mjs', import.meta.url));
  try {
    const infraDir = join(root, 'infra');
    const basePath = join(root, 'base.json');
    const headPath = join(root, 'head.json');
    writeFileSync(basePath, EMPTY);
    writeFileSync(headPath, ONE_OF_EACH);
    // No infra dir: the CLI treats missing infra/*.tf as declaring nothing.
    const added = spawnSync(
      process.execPath,
      [script, basePath, headPath, '--infra-dir', infraDir],
      { encoding: 'utf8' }
    );
    assert.equal(added.status, 0);
    assert.match(added.stdout, /\+ cloudflare_d1_database\.self_serve\["my-db"\] \(create\)/);
    assert.match(added.stdout, /Self-serve resource additions \(4\):/);

    writeFileSync(basePath, ONE_OF_EACH);
    writeFileSync(headPath, '{}');
    const removed = spawnSync(
      process.execPath,
      [script, basePath, headPath, '--infra-dir', infraDir],
      { encoding: 'utf8' }
    );
    assert.equal(removed.status, 1);
    assert.match(removed.stderr, /^::error::Removed /);

    const usage = spawnSync(process.execPath, [script, basePath], { encoding: 'utf8' });
    assert.equal(usage.status, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI treats a missing base file as empty', () => {
  const root = mkdtempSync(join(tmpdir(), 'self-serve-missing-base-'));
  const script = fileURLToPath(new URL('./check-self-serve-diff.mjs', import.meta.url));
  try {
    const headPath = join(root, 'head.json');
    writeFileSync(headPath, ONE_OF_EACH);
    const result = spawnSync(
      process.execPath,
      [script, join(root, 'missing.json'), headPath, '--infra-dir', join(root, 'infra')],
      { encoding: 'utf8' }
    );
    assert.equal(result.status, 0);
    assert.match(result.stdout, /Self-serve resource additions \(4\):/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
