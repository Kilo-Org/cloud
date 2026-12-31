import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { load } from 'js-yaml';
import { computePnpmSeedKey, SEED_KEY_FILES, SEED_KEY_PATTERNS } from './pnpm-seed-key.mjs';
import * as P from './publish-pnpm-seed.mjs';

const KEY_SCRIPT = fileURLToPath(new URL('./pnpm-seed-key.mjs', import.meta.url));
const PUBLISH_SCRIPT = fileURLToPath(new URL('./publish-pnpm-seed.mjs', import.meta.url));
const WORKFLOW = load(
  readFileSync(new URL('../../.github/workflows/publish-ci-pnpm-seed.yml', import.meta.url), 'utf8')
);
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
  const key = computePnpmSeedKey(keyOptions(repo, extra));
  assert.match(key, /^[0-9a-f]{64}$/);
  return key;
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
  [
    'key changes when the root manifest changes',
    'package.json',
    '{"name":"root","packageManager":"pnpm@11.1.2","description":"x"}',
  ],
  ['key changes when the Node version file changes', '.nvmrc', '24.24.1\n'],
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

test('framed tuple inputs keep distinct input sets distinct', t => {
  const repo = createFixture(t);
  assert.notEqual(
    keyOf(repo, { platform: 'linux', arch: 'x64' }),
    keyOf(repo, { platform: 'linuxx', arch: '64' })
  );
});

test('a non-regular input file is rejected', t => {
  const repo = createFixture(t);
  rmSync(join(repo.root, 'packages/a/package.json'));
  symlinkSync(join(repo.root, 'package.json'), join(repo.root, 'packages/a/package.json'));
  assert.throws(
    () => computePnpmSeedKey(keyOptions(repo)),
    /not a regular file: packages\/a\/package\.json/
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

test('the key CLI rejects malformed and unknown arguments with exit 2', t => {
  const repo = createFixture(t);
  const valid = spawnSync(
    process.execPath,
    [
      KEY_SCRIPT,
      `--root=${repo.root}`,
      '--platform=linux',
      '--arch=x64',
      '--libc=glibc',
      '--node-version=24.24.0',
      '--pnpm-version=11.1.2',
    ],
    { encoding: 'utf8' }
  );
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stdout.trim(), keyOf(repo));
  for (const args of [
    ['--plarform', 'linux'],
    ['--root'],
    ['--root', '--platform', 'linux'],
    ['--root', repo.root, 'extra'],
    ['--root', repo.root, '--root', repo.root],
    ['--root='],
  ]) {
    const result = spawnSync(process.execPath, [KEY_SCRIPT, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /^usage:/m);
  }
});

test('the key CLI prints the key and fails on a missing required input', t => {
  const repo = createFixture(t);
  const args = [KEY_SCRIPT, '--root', repo.root, '--platform', 'linux', '--arch', 'x64'];
  args.push('--libc', 'glibc', '--node-version', '24.24.0', '--pnpm-version', '11.1.2');
  const valid = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stdout.trim(), keyOf(repo));
  assert.match(computePnpmSeedKey({ root: repo.root }), /^[0-9a-f]{64}$/);
  rmSync(join(repo.root, 'pnpm-lock.yaml'));
  const missing = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /^error: missing pnpm-lock\.yaml/m);
  assert.throws(() => computePnpmSeedKey(keyOptions(repo)), /missing pnpm-lock\.yaml/);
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
      mkdirSync(join(store, 'v11/cache'), { recursive: true });
      writeFileSync(join(store, 'v11/cache/state.json'), 'STORE_SECRET_CONTENT');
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

test('v11/projects is excluded from the seed inventory and archive', async t => {
  const { repo, store } = await storeFixture(t);
  mkdirSync(join(store, 'v11/projects'), { recursive: true });
  writeFileSync(join(store, 'v11/projects/state.json'), 'project metadata');
  const prepared = await P.preparePnpmSeed({
    storeDir: store,
    repositoryRoot: repo.root,
    sourceSha: repo.git('rev-parse', 'HEAD'),
    generation: '43',
    ...TOOL,
    ...VERSIONS,
  });
  assert.equal(prepared.manifest.fileCount, 2);
  const directory = mkdtempSync(join(tmpdir(), 'seed-archive-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const archivePath = join(directory, 'seed.tar.zst');
  const tarPath = join(directory, 'seed.tar');
  writeFileSync(archivePath, prepared.archive);
  writeFileSync(tarPath, execFileSync('zstd', ['-q', '-dc', archivePath]));
  const listing = execFileSync('tar', ['-tf', tarPath], { encoding: 'utf8' });
  assert.doesNotMatch(listing, /v11\/projects/);
});

test('archive preparation aborts before buffering past the compressed bound', async t => {
  const { store } = await storeFixture(t);
  await assert.rejects(
    () => P.archivePnpmStore(store, { maxCompressedBytes: 1 }),
    error => error.code === 'store_too_large' && /store exceeds bounds/.test(error.message)
  );
});

test('completeness scratch guards reserved and outside-parent paths', t => {
  const repo = createFixture(t);
  const safe = join(tmpdir(), `seed-validation-${process.pid}`);
  assert.equal(P.assertSafeScratchDir(safe, repo.root), resolve(safe));
  for (const value of [
    '',
    '   ',
    '/',
    repo.root,
    homedir(),
    tmpdir(),
    join(tmpdir(), '..', 'seed-scratch-outside'),
  ]) {
    assert.throws(
      () => P.assertSafeScratchDir(value, repo.root),
      error => error.code === 'invalid_scratch',
      JSON.stringify(value)
    );
  }
});

function runScratchGuard(scratch, repoRoot, env) {
  const moduleUrl = new URL('./publish-pnpm-seed.mjs', import.meta.url).href;
  const source =
    `import { assertSafeScratchDir } from ${JSON.stringify(moduleUrl)};` +
    `process.stdout.write(assertSafeScratchDir(${JSON.stringify(scratch)}, ${JSON.stringify(repoRoot)}));`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('completeness scratch allows a temp directory that is the home directory', t => {
  const home = mkdtempSync(join(tmpdir(), 'seed-home-'));
  const otherTemp = mkdtempSync(join(tmpdir(), 'seed-other-temp-'));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(otherTemp, { recursive: true, force: true });
  });
  const scratch = join(home, 'seed-validation');
  const repoRoot = join(home, 'repo');
  for (const env of [
    { HOME: home, TMPDIR: home, RUNNER_TEMP: '' },
    { HOME: home, TMPDIR: otherTemp, RUNNER_TEMP: home },
  ]) {
    const allowed = runScratchGuard(scratch, repoRoot, env);
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.equal(allowed.stdout, resolve(scratch));
    const reserved = runScratchGuard(home, repoRoot, env);
    assert.notEqual(reserved.status, 0);
    assert.match(reserved.stderr, /scratch directory is reserved/);
  }
});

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

const publishSeed = (storage, seed, order) => P.publishPnpmSeed({ storage, ...seed, order });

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
  assert.throws(() => P.validatePnpmSeedManifest({ ...valid, generation: '0' }), /generation/);
  assert.throws(() => P.validatePnpmSeedManifest({ ...valid, extra: true }), /extra/);
  assert.throws(() => P.validatePnpmSeedManifest(null), /manifest/);
});

test('first publication into empty buckets writes blob, manifest, and pointer create-only', async () => {
  const seed = validSeed('order', '100');
  const storage = P.createInMemorySeedStorage();
  const result = await publishSeed(storage, seed, '100');
  assert.equal(result.published, true);
  assert.equal(result.reason, 'published');
  assert.equal(result.key, seed.manifest.key);
  assert.equal(result.archiveSha256, seed.manifest.archiveSha256);
  assert.deepEqual(result.pointer, {
    version: 1,
    key: seed.manifest.key,
    generation: '100',
  });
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
  assert.deepEqual(pointer, { version: 1, key: seed.manifest.key, generation: '100' });
});

test('an existing key keeps its first manifest regardless of archive digest', async () => {
  const first = validSeed('first', '10');
  const storage = P.createInMemorySeedStorage();
  await publishSeed(storage, first, '10');
  const operationsBefore = storage.operations.length;
  const secondArchive = Buffer.from('different archive bytes\n');
  const secondManifest = {
    ...first.manifest,
    sourceSha: 'b'.repeat(40),
    generation: '20',
    archiveSha256: HEX(secondArchive),
    compressedBytes: secondArchive.length,
    unpackedBytes: secondArchive.length + 100,
  };
  const result = await publishSeed(
    storage,
    {
      archive: secondArchive,
      manifest: secondManifest,
    },
    '20'
  );
  assert.equal(result.published, true);
  assert.equal(result.reason, 'published');
  assert.equal(result.key, first.manifest.key);
  assert.equal(result.archiveSha256, first.manifest.archiveSha256);
  assert.deepEqual(result.pointer, {
    version: 1,
    key: first.manifest.key,
    generation: '20',
  });
  assert.equal(storage.operations.length, operationsBefore + 1);
  assert.equal(storage.operations.at(-1).path, P.CURRENT_POINTER_PATH);
  assert.equal(
    (await storage.getObject(P.manifestObjectPath(first.manifest.key))).body.toString(),
    P.serializePnpmSeedManifest(first.manifest)
  );
  assert.equal(await storage.getObject(P.blobObjectPath(secondManifest.archiveSha256)), null);
});

test('existing manifest whose blob is missing is rejected', async () => {
  const seed = validSeed('missing-blob', '9');
  const storage = P.createInMemorySeedStorage();
  await storage.putObject(
    P.manifestObjectPath(seed.manifest.key),
    Buffer.from(P.serializePnpmSeedManifest(seed.manifest))
  );
  await assert.rejects(
    () => publishSeed(storage, seed, '10'),
    error => error.code === 'existing_blob_missing'
  );
});

test('re-run of an older run is a clean stale no-op without mixed identities', async () => {
  const seed = validSeed('rerun', '40');
  const storage = P.createInMemorySeedStorage();
  await publishSeed(storage, seed, '40');
  const operationsBefore = storage.operations.length;
  const stale = await publishSeed(storage, seed, '39');
  assert.deepEqual(stale, {
    published: false,
    reason: 'stale',
    pointer: { version: 1, key: seed.manifest.key, generation: '40' },
  });
  assert.equal(Object.hasOwn(stale, 'key'), false);
  assert.equal(Object.hasOwn(stale, 'archiveSha256'), false);
  const equal = await publishSeed(storage, seed, '40');
  assert.deepEqual(equal, {
    published: false,
    reason: 'stale',
    pointer: { version: 1, key: seed.manifest.key, generation: '40' },
  });
  assert.equal(storage.operations.length, operationsBefore);
});

test('a stale or equal order with an unseen key performs zero puts', async () => {
  const pointer = Buffer.from(
    `${JSON.stringify({ version: 1, key: 'a'.repeat(64), generation: '40' })}\n`
  );
  for (const order of ['39', '40']) {
    const seed = validSeed(`unseen-${order}`, order);
    const storage = P.createInMemorySeedStorage();
    await storage.putObject(P.CURRENT_POINTER_PATH, pointer);
    storage.operations.length = 0;
    const result = await publishSeed(storage, seed, order);
    assert.deepEqual(result, {
      published: false,
      reason: 'stale',
      pointer: { version: 1, key: 'a'.repeat(64), generation: '40' },
    });
    assert.deepEqual(storage.operations, []);
    assert.equal(await storage.getObject(P.blobObjectPath(seed.manifest.archiveSha256)), null);
    assert.equal(await storage.getObject(P.manifestObjectPath(seed.manifest.key)), null);
  }
});

test('two publication runs racing on the pointer keep the higher ordering', async () => {
  const base = P.createInMemorySeedStorage();
  const high = validSeed('high', '30');
  const low = validSeed('low', '5');
  let pointerReads = 0;
  let releaseGate;
  const gate = new Promise(resolveGate => {
    releaseGate = resolveGate;
  });
  let releaseHigh;
  const highDone = new Promise(resolveHigh => {
    releaseHigh = resolveHigh;
  });
  const storage = {
    operations: base.operations,
    async getObject(path) {
      const value = await base.getObject(path);
      if (path === P.CURRENT_POINTER_PATH) {
        pointerReads += 1;
        if (pointerReads === 2) releaseGate();
        if (pointerReads <= 2) await gate;
      }
      return value;
    },
    async putObject(path, body, options) {
      const parsed =
        path === P.CURRENT_POINTER_PATH ? JSON.parse(Buffer.from(body).toString('utf8')) : null;
      if (parsed?.generation === '5') await highDone;
      const result = await base.putObject(path, body, options);
      if (parsed?.generation === '30') releaseHigh();
      return result;
    },
    objectExists: path => base.objectExists(path),
  };
  const [highResult, lowResult] = await Promise.all([
    publishSeed(storage, high, '30'),
    publishSeed(storage, low, '5'),
  ]);
  const pointer = JSON.parse((await base.getObject(P.CURRENT_POINTER_PATH)).body.toString());
  assert.deepEqual(pointer, { version: 1, key: high.manifest.key, generation: '30' });
  assert.equal(highResult.published, true);
  assert.equal(highResult.key, high.manifest.key);
  assert.deepEqual(lowResult, {
    published: false,
    reason: 'stale',
    pointer: { version: 1, key: high.manifest.key, generation: '30' },
  });
});

test('blob create-only conflict with different bytes fails', async () => {
  const seed = validSeed('blob-conflict', '12');
  const storage = P.createInMemorySeedStorage();
  await storage.putObject(P.blobObjectPath(seed.manifest.archiveSha256), Buffer.from('tampered'));
  await assert.rejects(
    () => publishSeed(storage, seed, '12'),
    error => error.code === 'object_identity_mismatch'
  );
  assert.equal(await storage.getObject(P.CURRENT_POINTER_PATH), null);
});

async function startStandIn(t) {
  const storage = P.createInMemorySeedStorage();
  const bucket = 'test-bucket';
  const state = { fail: false, forbidPut: false };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', async () => {
      try {
        if (state.fail) return response.writeHead(503).end();
        const url = new URL(request.url ?? '/', 'http://127.0.0.1');
        if (request.method === 'POST' && state.forbidPut) {
          return response.writeHead(403).end();
        }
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

test('a create-only 403 is a conflict only when the object exists', async t => {
  const { apiBase, bucket, state } = await startStandIn(t);
  const gcs = P.createGcsSeedStorage({ bucket, accessToken: 'test-token', apiBase });
  await gcs.putObject('v1/existing', Buffer.from('one'), { ifGenerationMatch: '0' });
  state.forbidPut = true;
  await assert.rejects(
    gcs.putObject('v1/existing', Buffer.from('two'), { ifGenerationMatch: '0' }),
    error => error.code === 'precondition_failed'
  );
  await assert.rejects(
    gcs.putObject('v1/forbidden-missing', Buffer.from('two'), { ifGenerationMatch: '0' }),
    error => error.code === 'storage_put_failed' && /HTTP 403/.test(error.message)
  );
  await assert.rejects(
    gcs.putObject('v1/existing', Buffer.from('three')),
    error => error.code === 'storage_put_failed' && /HTTP 403/.test(error.message)
  );
});

test('the publisher CLI publishes a verified archive against the HTTP stand-in', async t => {
  const { apiBase, bucket, storage } = await startStandIn(t);
  const seed = validSeed('cli', '77');
  const directory = mkdtempSync(join(tmpdir(), 'seed-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const manifestPath = join(directory, 'manifest.json');
  const archivePath = join(directory, 'archive.tar.zst');
  writeFileSync(manifestPath, P.serializePnpmSeedManifest(seed.manifest));
  writeFileSync(archivePath, seed.archive);
  const result = await promisify(execFile)(
    process.execPath,
    [
      PUBLISH_SCRIPT,
      'publish',
      '--manifest',
      manifestPath,
      '--archive',
      archivePath,
      '--order',
      '77',
      '--bucket',
      bucket,
      '--api-base',
      apiBase,
    ],
    { encoding: 'utf8', env: { ...process.env, SEED_ACCESS_TOKEN: 'test-token' } }
  );
  assert.equal(result.stderr, '');
  assert.deepEqual(
    storage.operations.map(operation => operation.path),
    [
      P.blobObjectPath(seed.manifest.archiveSha256),
      P.manifestObjectPath(seed.manifest.key),
      P.CURRENT_POINTER_PATH,
    ]
  );
  const first = JSON.parse(result.stdout.trim());
  assert.equal(first.published, true);
  assert.equal(first.reason, 'published');
  assert.deepEqual(first.pointer, { version: 1, key: seed.manifest.key, generation: '77' });
  const stale = await promisify(execFile)(
    process.execPath,
    [
      PUBLISH_SCRIPT,
      'publish',
      '--manifest',
      manifestPath,
      '--archive',
      archivePath,
      '--order',
      '76',
      '--bucket',
      bucket,
      '--api-base',
      apiBase,
    ],
    { encoding: 'utf8', env: { ...process.env, SEED_ACCESS_TOKEN: 'test-token' } }
  );
  assert.equal(stale.stderr, '');
  const staleResult = JSON.parse(stale.stdout.trim());
  assert.deepEqual(staleResult, {
    bucket,
    published: false,
    reason: 'stale',
    pointer: { version: 1, key: seed.manifest.key, generation: '77' },
  });
  assert.deepEqual(
    storage.operations.map(operation => operation.path),
    [
      P.blobObjectPath(seed.manifest.archiveSha256),
      P.manifestObjectPath(seed.manifest.key),
      P.CURRENT_POINTER_PATH,
    ]
  );
  const unseen = validSeed('cli-unseen', '78');
  writeFileSync(manifestPath, P.serializePnpmSeedManifest(unseen.manifest));
  writeFileSync(archivePath, unseen.archive);
  const staleUnseen = await promisify(execFile)(
    process.execPath,
    [
      PUBLISH_SCRIPT,
      'publish',
      '--manifest',
      manifestPath,
      '--archive',
      archivePath,
      '--order',
      '77',
      '--bucket',
      bucket,
      '--api-base',
      apiBase,
    ],
    { encoding: 'utf8', env: { ...process.env, SEED_ACCESS_TOKEN: 'test-token' } }
  );
  assert.equal(staleUnseen.stderr, '');
  assert.deepEqual(JSON.parse(staleUnseen.stdout.trim()), {
    bucket,
    published: false,
    reason: 'stale',
    pointer: { version: 1, key: seed.manifest.key, generation: '77' },
  });
  assert.equal(storage.operations.length, 3);
});

const CHECKOUT = 'useblacksmith/checkout@41cdeedae8edb2e684ba22896a5fd2a3cb85db6b';
const SETUP_NODE = 'actions/setup-node@53b83947a5a98c8d113130e565377fae1a50d02f';
const PNPM_SETUP = 'pnpm/action-setup@fc06bc1257f339d1d5d8b3a19a8cae5388b55320';
const UPLOAD_ARTIFACT = 'actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a';
const DOWNLOAD_ARTIFACT = 'actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333';
const GOOGLE_AUTH = 'google-github-actions/auth@7c6bc770dae815cd3e89ee6cdf493a5fab2cc093';
const ARTIFACT_OUTPUT = '${{ steps.artifact_name.outputs.name }}';
const ARTIFACT_DOWNLOAD = '${{ needs.prepare.outputs.artifact_name }}';
const ARTIFACT_NAME_COMMAND =
  'echo "name=pnpm-seed-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}" >> "$GITHUB_OUTPUT"';
const DIGEST_COMMAND =
  'set -euo pipefail\ncd "$RUNNER_TEMP/seed"\nsha256sum --check --strict SHA256SUMS';
const PUBLISH_COMMAND =
  'set -euo pipefail\n' +
  'node scripts/ci/publish-pnpm-seed.mjs publish \\\n' +
  '  --manifest "$RUNNER_TEMP/seed/manifest.json" \\\n' +
  '  --archive "$RUNNER_TEMP/seed/archive.tar.zst" \\\n' +
  '  --order "$GITHUB_RUN_ID" \\\n' +
  '  --bucket kwf-ci-seed-merge-kilocode \\\n' +
  '  --bucket kwf-ci-seed-pr-kilocode';

test('seed publish prepare has exact least-privilege steps and no secret or cache', () => {
  const prepare = WORKFLOW.jobs.prepare;
  assert.deepEqual(WORKFLOW.permissions, { contents: 'read' });
  assert.deepEqual(prepare.permissions, { contents: 'read' });
  assert.equal(/secrets/i.test(JSON.stringify(WORKFLOW)), false);
  assert.deepEqual(
    prepare.steps.map(step => step.name),
    [
      'Checkout trusted main',
      'Setup pnpm',
      'Setup Node',
      'Verify seed toolchain',
      'Fetch clean pnpm store',
      'Pack verified seed archive and manifest',
      'Validate completeness with offline frozen installs',
      'Name seed artifact',
      'Upload verified seed artifact',
    ]
  );
  assert.deepEqual(
    prepare.steps.map(step => step.uses ?? null),
    [CHECKOUT, PNPM_SETUP, SETUP_NODE, null, null, null, null, null, UPLOAD_ARTIFACT]
  );
  assert.deepEqual(prepare.outputs, { artifact_name: ARTIFACT_OUTPUT });
  assert.equal(prepare.steps[7].id, 'artifact_name');
  assert.equal(prepare.steps[7].run.trim(), ARTIFACT_NAME_COMMAND);
  assert.deepEqual(prepare.steps[0].env, { BLACKSMITH_VM_ID: '' });
  assert.deepEqual(prepare.steps[0].with, { 'persist-credentials': false });
  assert.deepEqual(prepare.steps[2].with, {
    'node-version-file': '.nvmrc',
    'package-manager-cache': false,
  });
  assert.deepEqual(prepare.steps[8].with, {
    name: ARTIFACT_OUTPUT,
    path: '${{ runner.temp }}/seed',
    'retention-days': 1,
    'compression-level': 0,
    'if-no-files-found': 'error',
  });
});

test('seed publish runs only the exact allowed publish steps and commands', () => {
  const publish = WORKFLOW.jobs.publish;
  assert.deepEqual(publish.permissions, { contents: 'read', 'id-token': 'write' });
  assert.deepEqual(
    publish.steps.map(step => step.name),
    [
      'Checkout trusted main',
      'Setup Node',
      'Download verified seed artifact',
      'Re-verify artifact digests',
      'Authenticate seed publisher',
      'Publish verified pnpm seed to both buckets',
    ]
  );
  assert.deepEqual(
    publish.steps.map(step => step.uses ?? null),
    [CHECKOUT, SETUP_NODE, DOWNLOAD_ARTIFACT, null, GOOGLE_AUTH, null]
  );
  assert.deepEqual(
    publish.steps.map(step => step.run?.trim() ?? null),
    [null, null, null, DIGEST_COMMAND, null, PUBLISH_COMMAND]
  );
  assert.deepEqual(publish.steps[0].env, { BLACKSMITH_VM_ID: '' });
  assert.deepEqual(publish.steps[0].with, { 'persist-credentials': false });
  assert.deepEqual(publish.steps[1].with, {
    'node-version-file': '.nvmrc',
    'package-manager-cache': false,
  });
  assert.deepEqual(publish.steps[2].with, {
    name: ARTIFACT_DOWNLOAD,
    path: '${{ runner.temp }}/seed',
  });
  assert.deepEqual(publish.steps[4].with, {
    workload_identity_provider:
      'projects/1000529458754/locations/global/workloadIdentityPools/kwf-ci-seed/providers/github-cloud-ci-seed',
    service_account: 'kwf-ci-seed-publisher@kilocode.iam.gserviceaccount.com',
    token_format: 'access_token',
    create_credentials_file: false,
  });
  assert.deepEqual(publish.steps[5].env, {
    SEED_ACCESS_TOKEN: '${{ steps.auth.outputs.access_token }}',
  });
});

test('seed publish push paths cover the fixed key inputs plus publisher scripts', () => {
  const expected = new Set([
    ...SEED_KEY_FILES,
    ...SEED_KEY_PATTERNS,
    'scripts/affected-workspaces.mjs',
    'scripts/ci/pnpm-seed-key.mjs',
    'scripts/ci/publish-pnpm-seed.mjs',
    '.github/workflows/publish-ci-pnpm-seed.yml',
  ]);
  assert.deepEqual([...WORKFLOW.on.push.paths].sort(), [...expected].sort());
});

test('seed publish prepare resolves to an x64 runner from production config', () => {
  const manifest = load(
    readFileSync(new URL('../../config/env/github.yaml', import.meta.url), 'utf8')
  );
  const prepareRunner = String(WORKFLOW.jobs.prepare['runs-on']);
  const match = /^\$\{\{\s*vars\.([A-Z0-9_]+)\s*\|\|\s*'([^']+)'\s*\}\}$/.exec(prepareRunner);
  assert.ok(match, prepareRunner);
  const [, variableName, fallback] = match;
  const binding = manifest.vars[variableName];
  assert.ok(binding, variableName);
  assert.ok(binding.targets.includes('github:repo'));
  assert.equal(String(binding.production), 'blacksmith-4vcpu-ubuntu-2404');
  assert.equal(fallback, 'ubuntu-latest');
  assert.equal(
    String(WORKFLOW.jobs.publish['runs-on']),
    "${{ (github.event_name == 'merge_group' || (github.event_name == 'push' && github.ref == 'refs/heads/main')) && github.repository == 'Kilo-Org/cloud' && ((startsWith(vars.KWF_FAST_RUNNER_LABEL, 'kwf-') && vars.KWF_FAST_RUNNER_LABEL) || (startsWith(vars.KWF_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_WARM_RUNNER_LABEL)) || (github.event_name == 'pull_request' && github.repository == 'Kilo-Org/cloud' && github.event.pull_request.head.repo.full_name == 'Kilo-Org/cloud' && ((startsWith(vars.KWF_PR_FAST_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_FAST_RUNNER_LABEL) || (startsWith(vars.KWF_PR_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_WARM_RUNNER_LABEL))) || (vars.RUNNER_DEFAULT_LABEL || 'ubuntu-latest') }}"
  );
});

test('seed publish passes the prepare artifact name output to the publish download', () => {
  const prepare = WORKFLOW.jobs.prepare;
  const publish = WORKFLOW.jobs.publish;
  const nameStep = prepare.steps.find(step => step.id === 'artifact_name');
  assert.ok(nameStep);
  assert.equal(nameStep.run.trim(), ARTIFACT_NAME_COMMAND);
  assert.deepEqual(prepare.outputs, { artifact_name: ARTIFACT_OUTPUT });
  const upload = prepare.steps.find(step => step.uses === UPLOAD_ARTIFACT);
  assert.equal(upload.with.name, ARTIFACT_OUTPUT);
  const download = publish.steps.find(step => step.uses === DOWNLOAD_ARTIFACT);
  assert.equal(download.with.name, ARTIFACT_DOWNLOAD);
  assert.equal(JSON.stringify(publish).includes('github.run_attempt'), false);
});

test('toolchain literals match .nvmrc and the root packageManager pin', () => {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const nodeVersion = readFileSync(join(repoRoot, '.nvmrc'), 'utf8').trim();
  const root = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const match = /^pnpm@(.+)$/.exec(String(root.packageManager ?? ''));
  assert.ok(match, root.packageManager);
  const pnpmVersion = match[1];
  assert.equal(P.NODE_VERSION, nodeVersion);
  assert.equal(P.PNPM_VERSION, pnpmVersion);
  const verify = WORKFLOW.jobs.prepare.steps.find(step => step.name === 'Verify seed toolchain');
  assert.ok(verify);
  assert.ok(verify.run.includes(`test "$(node -p 'process.versions.node')" = '${nodeVersion}'`));
  assert.ok(verify.run.includes(`test "$(pnpm --version)" = '${pnpmVersion}'`));
});

test('seed publish triggers and job gates are exactly main only', () => {
  assert.deepEqual(Object.keys(WORKFLOW.on).sort(), ['push', 'schedule', 'workflow_dispatch']);
  assert.deepEqual(Object.keys(WORKFLOW.on.push).sort(), ['branches', 'paths']);
  assert.deepEqual(WORKFLOW.on.push.branches, ['main']);
  assert.deepEqual(WORKFLOW.on.schedule, [{ cron: '17 3 * * *' }]);
  assert.equal(WORKFLOW.on.workflow_dispatch, null);
  assert.deepEqual(WORKFLOW.concurrency, {
    group: 'publish-ci-pnpm-seed',
    'cancel-in-progress': false,
  });
  const conditions = {
    prepare:
      "${{ github.repository == 'Kilo-Org/cloud' && github.ref == 'refs/heads/main' && vars.KWF_CI_SEED_PUBLISH == '1' }}",
    publish:
      "${{ needs.prepare.result == 'success' && github.repository == 'Kilo-Org/cloud' && github.ref == 'refs/heads/main' && vars.KWF_CI_SEED_PUBLISH == '1' }}",
  };
  for (const [name, expected] of Object.entries(conditions)) {
    assert.equal(String(WORKFLOW.jobs[name].if).replace(/\s+/g, ' ').trim(), expected, name);
  }
  const manifest = load(
    readFileSync(new URL('../../config/env/github.yaml', import.meta.url), 'utf8')
  );
  const binding = manifest.vars.KWF_CI_SEED_PUBLISH;
  assert.match(binding.production, /^[01]$/);
  assert.ok(binding.targets.includes('github:repo'));
  assert.match(binding.description, /first manual proof|flip to '1'/);
});
