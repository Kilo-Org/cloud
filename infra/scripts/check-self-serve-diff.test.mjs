import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { checkSelfServeDiff, collectDeclaredNames } from './check-self-serve-diff.mjs';

const FIELDS = {
  d1_databases: ['jurisdiction', 'primary_location_hint'],
  r2_buckets: ['jurisdiction', 'location'],
  queues: ['jurisdiction', 'message_retention_seconds'],
};
const ONE_OF_EACH = {
  d1_databases: { 'my-db': { jurisdiction: null, primary_location_hint: 'weur' } },
  r2_buckets: { 'my-bucket': { jurisdiction: 'eu', location: null } },
  kv_namespaces: ['my-cache'],
  queues: { 'my-jobs': { jurisdiction: null, message_retention_seconds: 345600 } },
};
const VARIABLES_TF = `
variable "d1_databases" {
  type = map(object({
    jurisdiction = string
    primary_location_hint = string
  }))
}
variable "r2_buckets" {
  type = map(object({
    jurisdiction = string
    location = string
  }))
}
variable "queues" {
  type = map(object({
    jurisdiction = string
    message_retention_seconds = number
  }))
}
`;

function check(base, head, declaredNames = new Set()) {
  return checkSelfServeDiff({ base, head, declaredNames, fields: FIELDS });
}

test('allows an empty file and no changes', () => {
  assert.deepEqual(check({}, {}), { ok: true, additions: [], error: null });
  assert.deepEqual(check({}, { d1_databases: {}, kv_namespaces: [] }), {
    ok: true,
    additions: [],
    error: null,
  });
});

test('lists additions for all four types', () => {
  const result = check({}, ONE_OF_EACH);
  assert.equal(result.ok, true);
  assert.deepEqual(result.additions, [
    { collection: 'd1_databases', name: 'my-db' },
    { collection: 'r2_buckets', name: 'my-bucket' },
    { collection: 'kv_namespaces', name: 'my-cache' },
    { collection: 'queues', name: 'my-jobs' },
  ]);
});

test('rejects removed entries', () => {
  const result = check(ONE_OF_EACH, { ...ONE_OF_EACH, kv_namespaces: [] });
  assert.equal(result.ok, false);
  assert.match(result.error, /Removed kv_namespaces entry "my-cache": restore it unchanged/);
  const all = check(ONE_OF_EACH, {});
  assert.match(all.error, /Removed d1_databases entry "my-db":/);
  assert.match(all.error, /Removed r2_buckets entry "my-bucket":/);
  assert.match(all.error, /Removed queues entry "my-jobs":/);
});

test('rejects changed entries and compares deeply', () => {
  const changed = {
    ...ONE_OF_EACH,
    queues: { 'my-jobs': { jurisdiction: 'eu', message_retention_seconds: 345600 } },
  };
  const result = check(ONE_OF_EACH, changed);
  assert.equal(result.ok, false);
  assert.equal(
    result.error,
    'Changed queues entry "my-jobs": restore its original values; additions only.'
  );
  const reordered = {
    d1_databases: { 'my-db': { primary_location_hint: 'weur', jurisdiction: null } },
  };
  assert.deepEqual(check({ d1_databases: reordered.d1_databases }, reordered), {
    ok: true,
    additions: [],
    error: null,
  });
  assert.deepEqual(check({ kv_namespaces: ['one', 'two'] }, { kv_namespaces: ['two', 'one'] }), {
    ok: true,
    additions: [],
    error: null,
  });
});

test('rejects entries without exactly the expected fields', () => {
  for (const head of [
    { d1_databases: { 'my-db': { jurisdiction: null } } },
    {
      d1_databases: {
        'my-db': { jurisdiction: null, primary_location_hint: null, extra: null },
      },
    },
    { queues: { 'my-jobs': null } },
  ]) {
    const result = check({}, head);
    assert.equal(result.ok, false);
    assert.match(result.error, /must have exactly the fields/);
  }
});

test('allows the same name across types in the request file', () => {
  const crossType = check(
    {},
    {
      kv_namespaces: ['my-name'],
      r2_buckets: { 'my-name': { jurisdiction: null, location: null } },
    }
  );
  assert.equal(crossType.ok, true);
});

test('rejects non-string kv_namespaces entries', () => {
  for (const [entry, shown] of [
    [{}, '{}'],
    [42, '42'],
    [true, 'true'],
    [null, 'null'],
  ]) {
    assert.equal(
      check({}, { kv_namespaces: [entry] }).error,
      `kv_namespaces entry ${shown} must be a string name: replace it with a quoted string.`
    );
  }
});

test('exact refusal text for a typo top-level key', () => {
  assert.equal(
    check({}, { d1_database: {} }).error,
    'Unknown top-level key "d1_database": remove it; allowed keys are d1_databases, r2_buckets, kv_namespaces, queues.'
  );
  assert.equal(
    check({}, { cloudflare_account_id: 'another-account' }).error,
    'Unknown top-level key "cloudflare_account_id": remove it; allowed keys are d1_databases, r2_buckets, kv_namespaces, queues.'
  );
  assert.equal(
    check({}, { d1_databases: { 'my-db': { jurisdiction: null } } }).error,
    'd1_databases entry "my-db" must have exactly the fields jurisdiction, primary_location_hint: add missing and remove extra fields.'
  );
  assert.equal(check({}, []).error, 'Head file must be a JSON object: replace it with an object.');
  assert.equal(
    check({}, { d1_databases: [] }).error,
    'd1_databases must be an object keyed by name: replace the array with an object.'
  );
  assert.equal(
    check({}, { kv_namespaces: {} }).error,
    'kv_namespaces must be an array of names: replace the object with an array.'
  );
});

test('rejects names already declared in infra/*.tf', () => {
  const root = mkdtempSync(join(tmpdir(), 'self-serve-declared-'));
  try {
    writeFileSync(join(root, 'a.tf'), 'locals { d1 = { x = { name = "pages-auth" } } }\n');
    writeFileSync(join(root, 'b.tf'), 'locals { kv = { a = { title = "my-kv" } } }\n');
    writeFileSync(join(root, 'c.tf'), 'locals { q = { "kilo-audit" = "uuid" } }\n');
    writeFileSync(join(root, 'readme.md'), 'name = "not-a-tf-file"\n');
    const declared = collectDeclaredNames(root);
    assert.ok(declared.has('pages-auth') && declared.has('my-kv') && declared.has('kilo-audit'));
    assert.equal(declared.has('not-a-tf-file'), false);
    for (const head of [
      { d1_databases: { 'pages-auth': { jurisdiction: null, primary_location_hint: null } } },
      { kv_namespaces: ['my-kv'] },
      { queues: { 'kilo-audit': { jurisdiction: null, message_retention_seconds: 345600 } } },
    ]) {
      const result = check({}, head, declared);
      assert.equal(result.ok, false);
      assert.match(result.error, /is already declared in infra\/\*\.tf/);
    }
    assert.equal(check({}, ONE_OF_EACH, declared).ok, true);
    const unchanged = {
      d1_databases: { 'pages-auth': { jurisdiction: null, primary_location_hint: null } },
    };
    assert.equal(check(unchanged, unchanged, declared).ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI lists additions and rejects removals', () => {
  const root = mkdtempSync(join(tmpdir(), 'self-serve-cli-'));
  const script = fileURLToPath(new URL('./check-self-serve-diff.mjs', import.meta.url));
  try {
    const basePath = join(root, 'base.json');
    const headPath = join(root, 'resources.auto.tfvars.json');
    writeFileSync(join(root, 'variables.tf'), VARIABLES_TF);
    writeFileSync(headPath, JSON.stringify(ONE_OF_EACH));
    writeFileSync(basePath, '{}');
    const added = spawnSync(process.execPath, [script, basePath, headPath], {
      encoding: 'utf8',
    });
    assert.equal(added.status, 0, added.stderr);
    const missingBase = spawnSync(
      process.execPath,
      [script, join(root, 'missing.json'), headPath],
      {
        encoding: 'utf8',
      }
    );
    assert.equal(missingBase.status, 1);
    assert.match(missingBase.stderr, /ENOENT.*fix the file path or JSON syntax/);
    assert.match(added.stdout, /Self-serve resource additions \(4\):/);
    assert.match(added.stdout, /\+ cloudflare_queue\.self_serve\["my-jobs"\] \(create\)/);

    writeFileSync(basePath, JSON.stringify(ONE_OF_EACH));
    writeFileSync(headPath, '{}');
    const removed = spawnSync(process.execPath, [script, basePath, headPath], { encoding: 'utf8' });
    assert.equal(removed.status, 1);
    assert.match(removed.stderr, /^::error::Removed /);

    for (const bad of [
      '{"queues":{"my-jobs":{"jurisdiction":null,"message_retention_seconds":345600},}}',
      '{"queues":{',
    ]) {
      writeFileSync(headPath, bad);
      const malformed = spawnSync(process.execPath, [script, basePath, headPath], {
        encoding: 'utf8',
      });
      assert.equal(malformed.status, 1);
      assert.match(malformed.stderr, /Expected .*property name|Unexpected end of JSON input/);
      assert.equal(malformed.stderr.trim().split('\n').length, 1);
    }

    assert.equal(spawnSync(process.execPath, [script, basePath]).status, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI refuses duplicate JSON keys', () => {
  const root = mkdtempSync(join(tmpdir(), 'self-serve-dup-'));
  const script = fileURLToPath(new URL('./check-self-serve-diff.mjs', import.meta.url));
  try {
    writeFileSync(join(root, 'variables.tf'), VARIABLES_TF);
    writeFileSync(join(root, 'base.json'), '{}');
    const entry = '{"jurisdiction":null,"message_retention_seconds":60}';
    const run = text => {
      const headPath = join(root, 'resources.auto.tfvars.json');
      writeFileSync(headPath, text);
      return spawnSync(process.execPath, [script, join(root, 'base.json'), headPath], {
        encoding: 'utf8',
      });
    };
    for (const text of [
      `{"queues":{"a":${entry}},"queues":{"b":${entry}}}`,
      `{"queues":{"a":${entry},"a":${entry}}}`,
      `{"queues":{"a":{"jurisdiction":null,"jurisdiction":null,"message_retention_seconds":60}}}`,
      `{"queues":{"a":${entry},"\\u0061":${entry}}}`,
    ]) {
      const result = run(text);
      assert.equal(result.status, 1, text);
      assert.match(result.stderr, /The request file has the same key twice/);
    }
    const quoted = String.raw`{"queues":{"a":{"jurisdiction":"x\": \"a\":{","message_retention_seconds" : 60},"b":${entry}}}`;
    assert.equal(run(quoted).status, 0, quoted);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('tofu test reads resources.auto.tfvars.json via -var-file', t => {
  if (spawnSync('tofu', ['version']).error) {
    t.skip('tofu not installed');
    return;
  }
  const workflow = readFileSync(
    new URL('../../.github/workflows/infra-plan.yml', import.meta.url),
    'utf8'
  );
  assert.match(workflow, /tofu test -verbose -no-color -var-file=resources\.auto\.tfvars\.json/);
  const root = mkdtempSync(join(tmpdir(), 'self-serve-tfvars-'));
  try {
    const dest = join(root, 'self-serve');
    cpSync(fileURLToPath(new URL('../self-serve/', import.meta.url)), dest, {
      recursive: true,
      filter: src => !/[\\/](?:\.terraform|imports\.tf)$/.test(src),
    });
    writeFileSync(
      join(dest, 'resources.auto.tfvars.json'),
      '{"queues":{"good-queue":{"jurisdiction":null,"message_retention_seconds":345600},"my_jobs":{"jurisdiction":null,"message_retention_seconds":345600}}}'
    );
    const init = spawnSync(
      'tofu',
      ['init', '-backend=false', '-input=false', '-lockfile=readonly'],
      {
        cwd: dest,
        encoding: 'utf8',
      }
    );
    assert.equal(init.status, 0, `${init.stdout}${init.stderr}`);
    const run = spawnSync('tofu', ['test', '-no-color', '-var-file=resources.auto.tfvars.json'], {
      cwd: dest,
      encoding: 'utf8',
    });
    assert.notEqual(run.status, 0);
    const output = `${run.stdout}${run.stderr}`;
    assert.match(output, /Offending queues keys: \["my_jobs"\]/);
    assert.equal(output.includes('good-queue'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
