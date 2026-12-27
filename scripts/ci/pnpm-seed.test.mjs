import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { computePnpmSeedKey } from './pnpm-seed-key.mjs';
import * as P from './publish-pnpm-seed.mjs';

const KEY_SCRIPT = fileURLToPath(new URL('./pnpm-seed-key.mjs', import.meta.url));
const TOOL = { platform: 'linux', arch: 'x64', libc: 'glibc' };
const VERSIONS = { nodeVersion: '24.24.0', pnpmVersion: '11.1.2' };
const HEX = value => createHash('sha256').update(value).digest('hex');
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

function createFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'seed-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', env: GIT_ENV }).trim();
  git('init', '-q');
  git('config', 'user.name', 'seed');
  git('config', 'user.email', 'seed@example.com');
  const write = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  write('package.json', '{"name":"root","packageManager":"pnpm@11.1.2"}');
  write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
  write('.nvmrc', '24.24.0\n');
  write('pnpm-lock.yaml', "lockfileVersion: '9.0'\n");
  write('packages/a/package.json', '{"name":"@t/a"}');
  write('patches/fix.patch', 'diff --git a/x b/x\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return { root, write, git };
}
const keyOptions = (repo, extra = {}) => ({ root: repo.root, ...TOOL, ...VERSIONS, ...extra });
function keyOf(repo, extra = {}) {
  const result = computePnpmSeedKey(keyOptions(repo, extra));
  assert.equal(result.status, 'valid', result.reason);
  assert.match(result.key, /^[0-9a-f]{64}$/);
  return result.key;
}

for (const [name, file, content, extra] of [
  ['key changes when the lockfile changes', 'pnpm-lock.yaml', 'x'],
  [
    'key changes when the workspace file changes',
    'pnpm-workspace.yaml',
    'packages:\n  - packages/*\n#',
  ],
  ['key changes when a patch changes', 'patches/fix.patch', 'x'],
  ['key changes when a workspace manifest changes', 'packages/a/package.json', '{}'],
  ['key changes when the hook file changes', '.pnpmfile.cjs', 'x'],
  ['key changes when the Node version changes', null, null, { nodeVersion: '24.24.1' }],
  ['key changes when the pnpm version changes', null, null, { pnpmVersion: '11.1.3' }],
  ['key changes when the platform changes', null, null, { platform: 'darwin' }],
]) {
  test(name, t => {
    const repo = createFixture(t);
    const before = keyOf(repo);
    if (file) repo.write(file, content);
    assert.notEqual(keyOf(repo, extra), before);
  });
}

test('key changes when a configured hook file changes', t => {
  const repo = createFixture(t);
  repo.write('scripts/hook.cjs', 'module.exports = {};\n');
  repo.write('.npmrc', 'pnpmfile=scripts/hook.cjs\n');
  const before = keyOf(repo);
  repo.write('scripts/hook.cjs', 'module.exports = { hooks: {} };\n');
  assert.notEqual(keyOf(repo), before);
});

test('framed tuple inputs keep distinct input sets distinct', t => {
  const repo = createFixture(t);
  assert.notEqual(
    keyOf(repo, { platform: 'linux', arch: 'x64' }),
    keyOf(repo, { platform: 'linuxx', arch: '64' })
  );
});

test('an absent optional file and an empty optional file give different keys', t => {
  for (const file of ['.npmrc', '.pnpmfile.cjs', '.pnpmfile.mjs']) {
    const repo = createFixture(t);
    const absent = keyOf(repo);
    repo.write(file, '');
    assert.notEqual(keyOf(repo), absent, file);
  }
});

test('an unsupported hook configuration returns unsupported', t => {
  const cases = [
    ['.npmrc', 'pnpmfile=/etc/hook.cjs\n'],
    ['.npmrc', 'global-pnpmfile=${HOME}/hook.cjs\n'],
    ['.npmrc', '//r/:_authToken=secret\n'],
    ['pnpm-workspace.yaml', 'packages:\n  - packages/*\npnpmfile:\n  - ../x.cjs\n'],
    ['pnpm-workspace.yaml', 'packages:\n  - packages/*\nconfigDependencies:\n  x: "1"\n'],
    ['pnpm-workspace.yaml', 'packages:\n  - packages/*\ninclude:\n  ./x: "*"\n'],
  ];
  for (const [path, content] of cases) {
    const repo = createFixture(t);
    repo.write(path, content);
    const result = computePnpmSeedKey(keyOptions(repo));
    assert.equal(result.status, 'unsupported', content);
    assert.match(result.reason, /unsupported/i);
  }
});

test('the key CLI prints the key or an unsupported reason', t => {
  const repo = createFixture(t);
  const args = [KEY_SCRIPT, '--root', repo.root, '--platform', 'linux', '--arch', 'x64'];
  args.push('--libc', 'glibc', '--node-version', '24.24.0', '--pnpm-version', '11.1.2');
  const valid = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stdout.trim(), keyOf(repo));
  assert.match(computePnpmSeedKey({ root: repo.root }).key, /^[0-9a-f]{64}$/);
  repo.write('.npmrc', 'pnpmfile=/etc/hook.cjs\n');
  const unsupported = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(unsupported.status, 0, unsupported.stderr);
  assert.match(unsupported.stdout.trim(), /^unsupported: .+$/);
});

async function createStore(root) {
  const dir = join(root, 'store');
  mkdirSync(join(dir, 'v11/files/ab'), { recursive: true });
  writeFileSync(join(dir, 'v11/files/ab', 'a'.repeat(64)), 'content-a\n');
  const sqlite = await import('node:sqlite');
  const db = new (sqlite.Database ?? sqlite.DatabaseSync)(join(dir, 'v11/index.db'));
  try {
    db.exec("CREATE TABLE store (key TEXT PRIMARY KEY); INSERT INTO store VALUES ('x');");
  } finally {
    db.close();
  }
  return dir;
}
async function storeFixture(t) {
  const repo = createFixture(t);
  return { repo, store: await createStore(repo.root) };
}

for (const [name, breakStore, reason] of [
  [
    'store containing a symbolic link is rejected with a reason that names no content',
    (repo, store) => {
      mkdirSync(join(store, 'v11/files/ef'), { recursive: true });
      writeFileSync(join(repo.root, 'target.txt'), 'STORE_SECRET_CONTENT');
      symlinkSync(join(repo.root, 'target.txt'), join(store, 'v11/files/ef/link'));
    },
    /symbolic link/i,
  ],
  [
    'store containing an entry outside v11/files and v11/index.db is rejected',
    (_repo, store) => {
      mkdirSync(join(store, 'v11/projects'), { recursive: true });
      writeFileSync(join(store, 'v11/projects/state.json'), 'STORE_SECRET_CONTENT');
    },
    /outside v11\/files and v11\/index\.db/i,
  ],
  [
    'store containing a pending SQLite WAL file is rejected',
    (_repo, store) => writeFileSync(join(store, 'v11/index.db-wal'), 'STORE_SECRET_CONTENT'),
    /pending SQLite WAL or journal/i,
  ],
  [
    'store containing a corrupt database is rejected with a reason that names no content',
    (_repo, store) => writeFileSync(join(store, 'v11/index.db'), 'not sqlite STORE_SECRET_CONTENT'),
    /SQLite integrity/i,
  ],
]) {
  test(name, async t => {
    const { repo, store } = await storeFixture(t);
    breakStore(repo, store);
    await assert.rejects(
      () => P.verifyPnpmStore(store),
      error => reason.test(error.message) && !error.message.includes('STORE_SECRET')
    );
  });
}

test('the archive is byte-identical for the same store built twice', async t => {
  const { repo, store } = await storeFixture(t);
  const options = {
    storeDir: store,
    repositoryRoot: repo.root,
    sourceSha: repo.git('rev-parse', 'HEAD'),
    generation: '42',
    ...TOOL,
    ...VERSIONS,
  };
  const first = await P.preparePnpmSeed(options);
  const second = await P.preparePnpmSeed(options);
  assert.equal(first.archive.equals(second.archive), true);
  assert.deepEqual(first.manifest, second.manifest);
  assert.equal(first.manifest.archiveSha256, HEX(first.archive));
  assert.equal(first.manifest.key, keyOf(repo));
});

function validSeed(label, generation) {
  const archive = Buffer.from(`archive ${label}\n`);
  const json =
    `{"version":1,"repository":"Kilo-Org/cloud","sourceSha":"${'a'.repeat(40)}",` +
    `"key":"${HEX(`key-${label}`)}","platform":"linux","arch":"x64","libc":"glibc",` +
    `"nodeVersion":"24.24.0","pnpmVersion":"11.1.2","storeVersion":"v11",` +
    `"archiveSha256":"${HEX(archive)}","generation":"${generation}",` +
    `"compressedBytes":${archive.length},"unpackedBytes":${archive.length + 100},"fileCount":3}`;
  return { archive, manifest: JSON.parse(json) };
}

test('manifest validation rejects each malformed field', () => {
  const valid = validSeed('manifest', '42').manifest;
  assert.deepEqual(P.validatePnpmSeedManifest(valid), valid);
  const bad =
    'version=2 repository=x sourceSha=x key=x platform=x arch=x libc=x nodeVersion=x ' +
    'pnpmVersion=x storeVersion=x archiveSha256=x generation=x compressedBytes=0 ' +
    'unpackedBytes=0 fileCount=0';
  for (const entry of bad.split(' ')) {
    const index = entry.indexOf('=');
    const field = entry.slice(0, index);
    const raw = entry.slice(index + 1);
    const value = /^\d+$/.test(raw) ? Number(raw) : raw;
    assert.throws(
      () => P.validatePnpmSeedManifest({ ...valid, [field]: value }),
      new RegExp(field)
    );
  }
  const missing = { ...valid };
  delete missing.key;
  assert.throws(() => P.validatePnpmSeedManifest(missing), /key/);
  assert.throws(
    () => P.validatePnpmSeedManifest({ ...valid, sourceSha: 'A'.repeat(40) }),
    /sourceSha/
  );
  assert.throws(() => P.validatePnpmSeedManifest({ ...valid, key: 'g'.repeat(64) }), /key/);
  assert.throws(() => P.validatePnpmSeedManifest({ ...valid, extra: true }), /extra/);
  assert.throws(() => P.validatePnpmSeedManifest(null), /manifest/);
});

test('publication uploads blob and manifest create-only and the pointer last', async () => {
  const seed = validSeed('order', '100');
  const storage = P.createInMemorySeedStorage();
  const result = await P.publishPnpmSeed({ storage, ...seed });
  assert.equal(result.published, true);
  assert.deepEqual(
    storage.operations.map(op => [op.path, op.ifGenerationMatch]),
    [
      [`v1/blobs/${seed.manifest.archiveSha256}.tar.zst`, '0'],
      [`v1/keys/${seed.manifest.key}.json`, '0'],
      [P.CURRENT_POINTER_PATH, '0'],
    ]
  );
  assert.ok((await storage.getObject(storage.operations[0].path)).body.equals(seed.archive));
  const manifest = await storage.getObject(storage.operations[1].path);
  assert.equal(manifest.body.toString(), P.serializePnpmSeedManifest(seed.manifest));
  const pointer = JSON.parse((await storage.getObject(P.CURRENT_POINTER_PATH)).body.toString());
  assert.deepEqual(pointer, {
    version: 1,
    key: seed.manifest.key,
    archiveSha256: seed.manifest.archiveSha256,
    generation: '100',
  });
});

test('a publication conflict with identical content succeeds and different content fails', async () => {
  const seed = validSeed('conflict', '100');
  const storage = P.createInMemorySeedStorage();
  await P.publishPnpmSeed({ storage, ...seed });
  const identical = await P.publishPnpmSeed({ storage, ...seed });
  assert.deepEqual([identical.published, identical.reason], [false, 'already_current']);
  const blobPath = P.blobObjectPath(seed.manifest.archiveSha256);
  await storage.putObject(blobPath, Buffer.from('different'));
  await assert.rejects(
    P.publishPnpmSeed({ storage, ...seed }),
    error => error.code === 'object_identity_mismatch'
  );
  const otherStorage = P.createInMemorySeedStorage();
  const other = P.validatePnpmSeedManifest({ ...seed.manifest, sourceSha: 'd'.repeat(40) });
  const manifestPath = P.manifestObjectPath(seed.manifest.key);
  await otherStorage.putObject(manifestPath, Buffer.from(P.serializePnpmSeedManifest(other)));
  await assert.rejects(
    P.publishPnpmSeed({ storage: otherStorage, ...seed }),
    error => error.code === 'object_identity_mismatch'
  );
  assert.equal(await otherStorage.getObject(P.CURRENT_POINTER_PATH), null);
});

test('an older run cannot move the pointer backward', async () => {
  const newer = validSeed('newer', '20');
  const older = validSeed('older', '10');
  const storage = P.createInMemorySeedStorage();
  await P.publishPnpmSeed({ storage, ...newer });
  const current = async () => (await storage.getObject(P.CURRENT_POINTER_PATH)).body;
  assert.equal(JSON.parse(await current()).generation, '20');
  const sequential = await P.publishPnpmSeed({ storage, ...older });
  assert.deepEqual([sequential.published, sequential.reason], [false, 'stale_generation']);
  const { key, archiveSha256 } = older.manifest;
  const stale = { version: 1, key, archiveSha256, generation: '5' };
  let serveStale = true;
  const staleStorage = {
    async getObject(path) {
      if (path !== P.CURRENT_POINTER_PATH || !serveStale) return storage.getObject(path);
      serveStale = false;
      return { body: Buffer.from(JSON.stringify(stale)), generation: '1' };
    },
    putObject: (path, body, options) => storage.putObject(path, body, options),
  };
  const raced = await P.publishPnpmSeed({ storage: staleStorage, ...older });
  assert.deepEqual([raced.published, raced.reason], [false, 'stale_generation']);
  assert.equal(JSON.parse(await current()).generation, '20');
});

async function startStandIn(t) {
  const storage = P.createInMemorySeedStorage();
  const bucket = 'test-bucket';
  const state = { fail: false };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', async () => {
      try {
        if (state.fail) return response.writeHead(503).end();
        const url = new URL(request.url ?? '/', 'http://127.0.0.1');
        if (request.method === 'GET') {
          const name = decodeURIComponent(url.pathname.split('/o/')[1]);
          const object = await storage.getObject(name);
          if (!object) return response.writeHead(404).end();
          response.writeHead(200, { 'x-goog-generation': object.generation });
          return response.end(object.body);
        }
        const condition = url.searchParams.get('ifGenerationMatch') ?? undefined;
        const options = { ifGenerationMatch: condition };
        const body = Buffer.concat(chunks);
        const result = await storage.putObject(url.searchParams.get('name'), body, options);
        response.writeHead(200, { 'content-type': 'application/json' });
        return response.end(JSON.stringify(result));
      } catch (error) {
        response.writeHead(error?.code === 'precondition_failed' ? 412 : 500).end();
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(
    () =>
      new Promise(resolve => {
        server.closeAllConnections?.();
        server.close(resolve);
      })
  );
  return { apiBase: `http://127.0.0.1:${server.address().port}`, bucket, storage, state };
}

test('the GCS adapter enforces create-only and generation preconditions against an HTTP stand-in', async t => {
  const { apiBase, bucket, storage, state } = await startStandIn(t);
  assert.throws(() => P.createGcsSeedStorage({ bucket: '', accessToken: 'x' }), /bucket/);
  assert.throws(
    () => P.createGcsSeedStorage({ bucket: 'x', accessToken: 'x', apiBase: 'ftp://x' }),
    /apiBase/
  );
  const gcs = P.createGcsSeedStorage({ bucket, accessToken: 'test-token', apiBase });
  assert.equal(await gcs.getObject('v1/missing'), null);
  const created = await gcs.putObject('v1/test', Buffer.from('one'), { ifGenerationMatch: '0' });
  assert.match(created.generation, /^[0-9]+$/);
  const fetched = await gcs.getObject('v1/test');
  assert.deepEqual([fetched.body.toString(), fetched.generation], ['one', created.generation]);
  for (const ifGenerationMatch of ['0', '999']) {
    const request = gcs.putObject('v1/test', Buffer.from('two'), { ifGenerationMatch });
    await assert.rejects(request, error => error.code === 'precondition_failed');
  }
  const updated = await gcs.putObject('v1/test', Buffer.from('three'), {
    ifGenerationMatch: created.generation,
  });
  assert.notEqual(updated.generation, created.generation);
  state.fail = true;
  await assert.rejects(gcs.getObject('v1/test'), error => error.code === 'storage_get_failed');
  await assert.rejects(
    gcs.putObject('v1/other', Buffer.from('x')),
    error => error.code === 'storage_put_failed'
  );
  assert.equal(storage.operations.length, 2);
});
