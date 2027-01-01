import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { load } from 'js-yaml';
import { computeTtscPluginKey } from './kwf-task.mjs';
import { computePnpmSeedKey, SEED_KEY_FILES, SEED_KEY_PATTERNS } from './pnpm-seed-key.mjs';
import * as P from './publish-pnpm-seed.mjs';
import * as T from './ttsc-seed.mjs';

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

function tarHeader(entry) {
  const header = Buffer.alloc(512);
  const data = Buffer.from(entry.data ?? '');
  const size = entry.type === '5' ? 0 : data.length;
  const mode = entry.mode ?? (entry.type === '5' ? 0o755 : 0o644);
  header.write(entry.path, 0, 100, 'utf8');
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write(entry.type ?? '0', 156, 1, 'ascii');
  if (entry.linkname) header.write(entry.linkname, 157, 100, 'utf8');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function tarBytes(entries) {
  const chunks = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? '');
    chunks.push(tarHeader(entry));
    if (data.length > 0) {
      chunks.push(data);
      const padding = (512 - (data.length % 512)) % 512;
      if (padding) chunks.push(Buffer.alloc(padding));
    }
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

function zstdCompress(bytes) {
  const result = spawnSync('zstd', ['-q', '--no-progress', '-9', '-T1', '-c'], {
    input: bytes,
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

const ttscArchives = new Map();
function ttscArchiveFor(label) {
  if (!ttscArchives.has(label)) {
    const content = Buffer.from(`plugin-${label}\n`);
    const archive = zstdCompress(
      tarBytes([{ path: `${T.PLUGINS_RELATIVE_PATH}/plugin`, mode: 0o755, data: content }])
    );
    ttscArchives.set(label, { archive, content });
  }
  return ttscArchives.get(label);
}

function ttscSeedFromEntries(pnpmManifest, order, entries, options = {}) {
  const archive = options.archive ?? zstdCompress(tarBytes(entries));
  const files = entries.filter(entry => (entry.type ?? '0') === '0');
  const manifest = {
    version: 1,
    repository: 'Kilo-Org/cloud',
    sourceSha: options.sourceSha ?? pnpmManifest.sourceSha,
    generation: options.generation ?? order,
    pnpmKey: options.pnpmKey ?? pnpmManifest.key,
    closureKey: options.closureKey ?? 'c'.repeat(64),
    fallbackKey: options.fallbackKey ?? 'f'.repeat(64),
    platform: 'linux',
    arch: 'x64',
    libc: 'glibc',
    nodeVersion: T.NODE_VERSION,
    goVersion: options.goVersion ?? T.GO_VERSION,
    archiveSha256: options.archiveSha256 ?? HEX(archive),
    compressedBytes: options.compressedBytes ?? archive.length,
    unpackedBytes:
      options.unpackedBytes ??
      files.reduce((total, entry) => total + Buffer.byteLength(entry.data ?? ''), 0),
    fileCount: options.fileCount ?? files.length,
  };
  return { archive, manifest: T.validateTtscSeedManifest(manifest) };
}

function ttscSeedFor(pnpmManifest, order, options = {}) {
  const label =
    options.label ??
    `${order}-${pnpmManifest.key.slice(0, 8)}-${pnpmManifest.sourceSha.slice(0, 8)}`;
  const cached = ttscArchiveFor(label);
  const entries = [
    { path: `${T.PLUGINS_RELATIVE_PATH}/plugin`, mode: 0o755, data: cached.content },
  ];
  return ttscSeedFromEntries(pnpmManifest, order, entries, {
    ...options,
    archive: cached.archive,
  });
}

const publishSeed = (storage, seed, order, ttsc) =>
  P.publishPnpmSeed({
    storage,
    ...seed,
    order,
    ttsc: ttsc ?? ttscSeedFor(seed.manifest, order),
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

test('ttsc manifest validation rejects each malformed field', () => {
  const pnpm = validSeed('ttsc-manifest', '42').manifest;
  const valid = ttscSeedFor(pnpm, '42').manifest;
  assert.deepEqual(T.validateTtscSeedManifest(valid), valid);
  const bad =
    'version=2 repository=x sourceSha=x generation=x pnpmKey=x closureKey=x fallbackKey=x ' +
    'platform=x arch=x libc=x nodeVersion=x goVersion=x archiveSha256=x compressedBytes=0 ' +
    'unpackedBytes=0 fileCount=0';
  for (const entry of bad.split(' ')) {
    const index = entry.indexOf('=');
    const field = entry.slice(0, index);
    const raw = entry.slice(index + 1);
    const value = /^\d+$/.test(raw) ? Number(raw) : raw;
    assert.throws(
      () => T.validateTtscSeedManifest({ ...valid, [field]: value }),
      new RegExp(field)
    );
  }
  const missing = { ...valid };
  delete missing.closureKey;
  assert.throws(() => T.validateTtscSeedManifest(missing), /closureKey/);
  assert.throws(
    () => T.validateTtscSeedManifest({ ...valid, sourceSha: 'A'.repeat(40) }),
    /sourceSha/
  );
  assert.throws(() => T.validateTtscSeedManifest({ ...valid, generation: '0' }), /generation/);
  assert.throws(
    () => T.validateTtscSeedManifest({ ...valid, goVersion: 'go1.26.12' }),
    /goVersion/
  );
  assert.throws(() => T.validateTtscSeedManifest({ ...valid, extra: true }), /extra/);
  assert.throws(() => T.validateTtscSeedManifest(null), /manifest/);
});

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
  const companion = ttscSeedFor(seed.manifest, '100');
  const storage = P.createInMemorySeedStorage();
  const result = await publishSeed(storage, seed, '100', companion);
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
      [T.ttscBlobObjectPath(companion.manifest.archiveSha256), '0'],
      [T.ttscManifestObjectPath('100'), '0'],
      [P.CURRENT_POINTER_PATH, '0'],
    ]
  );
  assert.ok((await storage.getObject(storage.operations[0].path)).body.equals(seed.archive));
  const manifest = await storage.getObject(storage.operations[1].path);
  assert.equal(manifest.body.toString(), P.serializePnpmSeedManifest(seed.manifest));
  assert.ok(
    (await storage.getObject(T.ttscBlobObjectPath(companion.manifest.archiveSha256))).body.equals(
      companion.archive
    )
  );
  assert.equal(
    (await storage.getObject(T.ttscManifestObjectPath('100'))).body.toString(),
    T.serializeTtscSeedManifest(companion.manifest)
  );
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
  assert.equal(storage.operations.length, operationsBefore + 3);
  assert.equal(storage.operations.at(-1).path, P.CURRENT_POINTER_PATH);
  assert.equal(
    (await storage.getObject(P.manifestObjectPath(first.manifest.key))).body.toString(),
    P.serializePnpmSeedManifest(first.manifest)
  );
  assert.equal(await storage.getObject(P.blobObjectPath(secondManifest.archiveSha256)), null);
  assert.equal(storage.operations.at(-3).path.startsWith('v1/blobs/ttsc/'), true);
  assert.equal(storage.operations.at(-2).path, T.ttscManifestObjectPath('20'));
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

async function startStandIn(t, options = {}) {
  const storage = P.createInMemorySeedStorage();
  const bucket = options.bucket ?? 'test-bucket';
  const state = { fail: false, forbidPut: false, failPutPath: null };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', async () => {
      try {
        if (state.fail) return response.writeHead(503).end();
        const url = new URL(request.url ?? '/', 'http://127.0.0.1');
        if (
          request.method === 'POST' &&
          state.failPutPath &&
          String(url.searchParams.get('name') ?? '').startsWith(state.failPutPath)
        ) {
          return response.writeHead(503).end();
        }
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

function writeCliSeed(directory, seed, companion) {
  const paths = {
    manifest: join(directory, 'manifest.json'),
    archive: join(directory, 'archive.tar.zst'),
    ttscManifest: join(directory, 'ttsc-manifest.json'),
    ttscArchive: join(directory, 'ttsc-archive.tar.zst'),
  };
  writeFileSync(paths.manifest, P.serializePnpmSeedManifest(seed.manifest));
  writeFileSync(paths.archive, seed.archive);
  writeFileSync(paths.ttscManifest, T.serializeTtscSeedManifest(companion.manifest));
  writeFileSync(paths.ttscArchive, companion.archive);
  return paths;
}

function cliPublishArgs(paths, { order, buckets, apiBase }) {
  return [
    PUBLISH_SCRIPT,
    'publish',
    '--manifest',
    paths.manifest,
    '--archive',
    paths.archive,
    '--ttsc-manifest',
    paths.ttscManifest,
    '--ttsc-archive',
    paths.ttscArchive,
    '--order',
    order,
    ...buckets.flatMap(bucket => ['--bucket', bucket]),
    ...(apiBase ? ['--api-base', apiBase] : []),
  ];
}

const CLI_ENV = { ...process.env, SEED_ACCESS_TOKEN: 'test-token' };

test('the publisher CLI publishes a verified archive against the HTTP stand-in', async t => {
  const { apiBase, bucket, storage } = await startStandIn(t);
  const seed = validSeed('cli', '77');
  const companion = ttscSeedFor(seed.manifest, '77');
  const directory = mkdtempSync(join(tmpdir(), 'seed-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const paths = writeCliSeed(directory, seed, companion);
  const result = await promisify(execFile)(
    process.execPath,
    cliPublishArgs(paths, { order: '77', buckets: [bucket], apiBase }),
    { encoding: 'utf8', env: CLI_ENV }
  );
  assert.equal(result.stderr, '');
  assert.deepEqual(
    storage.operations.map(operation => operation.path),
    [
      P.blobObjectPath(seed.manifest.archiveSha256),
      P.manifestObjectPath(seed.manifest.key),
      T.ttscBlobObjectPath(companion.manifest.archiveSha256),
      T.ttscManifestObjectPath('77'),
      P.CURRENT_POINTER_PATH,
    ]
  );
  const first = JSON.parse(result.stdout.trim());
  assert.equal(first.published, true);
  assert.equal(first.reason, 'published');
  assert.deepEqual(first.pointer, { version: 1, key: seed.manifest.key, generation: '77' });
  const staleCompanion = ttscSeedFor(seed.manifest, '76', { label: 'stale-compiler' });
  writeCliSeed(directory, seed, staleCompanion);
  const stale = await promisify(execFile)(
    process.execPath,
    cliPublishArgs(paths, { order: '76', buckets: [bucket], apiBase }),
    { encoding: 'utf8', env: CLI_ENV }
  );
  assert.equal(stale.stderr, '');
  assert.deepEqual(JSON.parse(stale.stdout.trim()), {
    bucket,
    published: false,
    reason: 'stale',
    pointer: { version: 1, key: seed.manifest.key, generation: '77' },
  });
  const unseen = validSeed('cli-unseen', '78');
  const unseenCompanion = ttscSeedFor(unseen.manifest, '77');
  writeCliSeed(directory, unseen, unseenCompanion);
  const staleUnseen = await promisify(execFile)(
    process.execPath,
    cliPublishArgs(paths, { order: '77', buckets: [bucket], apiBase }),
    { encoding: 'utf8', env: CLI_ENV }
  );
  assert.equal(staleUnseen.stderr, '');
  assert.deepEqual(JSON.parse(staleUnseen.stdout.trim()), {
    bucket,
    published: false,
    reason: 'stale',
    pointer: { version: 1, key: seed.manifest.key, generation: '77' },
  });
  assert.equal(storage.operations.length, 5);
});

test('publisher CLI publishes new companion generations under one pnpm key', async t => {
  const { apiBase, bucket, storage } = await startStandIn(t);
  const directory = mkdtempSync(join(tmpdir(), 'seed-cli-shared-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const first = validSeed('cli-shared', '70');
  const firstCompanion = ttscSeedFor(first.manifest, '70', {
    closureKey: '1'.repeat(64),
    label: 'cli-first-compiler',
  });
  const paths = writeCliSeed(directory, first, firstCompanion);
  await promisify(execFile)(
    process.execPath,
    cliPublishArgs(paths, { order: '70', buckets: [bucket], apiBase }),
    { encoding: 'utf8', env: CLI_ENV }
  );
  const secondArchive = Buffer.from('cli second archive\n');
  const secondManifest = {
    ...first.manifest,
    sourceSha: 'b'.repeat(40),
    generation: '80',
    archiveSha256: HEX(secondArchive),
    compressedBytes: secondArchive.length,
    unpackedBytes: secondArchive.length + 10,
  };
  const secondCompanion = ttscSeedFor(secondManifest, '80', {
    closureKey: '2'.repeat(64),
    label: 'cli-second-compiler',
  });
  writeCliSeed(directory, { archive: secondArchive, manifest: secondManifest }, secondCompanion);
  const result = await promisify(execFile)(
    process.execPath,
    cliPublishArgs(paths, { order: '80', buckets: [bucket], apiBase }),
    { encoding: 'utf8', env: CLI_ENV }
  );
  const published = JSON.parse(result.stdout.trim());
  assert.equal(published.published, true);
  assert.equal(published.key, first.manifest.key);
  assert.deepEqual(published.pointer, {
    version: 1,
    key: first.manifest.key,
    generation: '80',
  });
  assert.deepEqual(
    storage.operations.map(operation => operation.path),
    [
      P.blobObjectPath(first.manifest.archiveSha256),
      P.manifestObjectPath(first.manifest.key),
      T.ttscBlobObjectPath(firstCompanion.manifest.archiveSha256),
      T.ttscManifestObjectPath('70'),
      P.CURRENT_POINTER_PATH,
      T.ttscBlobObjectPath(secondCompanion.manifest.archiveSha256),
      T.ttscManifestObjectPath('80'),
      P.CURRENT_POINTER_PATH,
    ]
  );
  assert.equal(await storage.getObject(P.blobObjectPath(secondManifest.archiveSha256)), null);
});

test('publisher CLI rejects an existing manifest whose blob is missing', async t => {
  const { apiBase, bucket, storage } = await startStandIn(t);
  const seed = validSeed('cli-missing-blob', '71');
  const companion = ttscSeedFor(seed.manifest, '71');
  const directory = mkdtempSync(join(tmpdir(), 'seed-cli-missing-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const paths = writeCliSeed(directory, seed, companion);
  await storage.putObject(
    P.manifestObjectPath(seed.manifest.key),
    Buffer.from(P.serializePnpmSeedManifest(seed.manifest))
  );
  const operationsBefore = storage.operations.length;
  const result = await promisify(execFile)(
    process.execPath,
    cliPublishArgs(paths, { order: '71', buckets: [bucket], apiBase }),
    { encoding: 'utf8', env: CLI_ENV }
  ).catch(error => error);
  assert.notEqual(result.code, 0);
  assert.match(String(result.stderr), /manifest blob missing/);
  assert.equal(storage.operations.length, operationsBefore);
  assert.equal(await storage.getObject(P.CURRENT_POINTER_PATH), null);
});

test('publisher CLI concurrent publications keep the higher order', async t => {
  const { apiBase, bucket, storage } = await startStandIn(t);
  const high = validSeed('cli-high', '30');
  const low = validSeed('cli-low', '5');
  const highDirectory = mkdtempSync(join(tmpdir(), 'seed-cli-high-'));
  const lowDirectory = mkdtempSync(join(tmpdir(), 'seed-cli-low-'));
  t.after(() => rmSync(highDirectory, { recursive: true, force: true }));
  t.after(() => rmSync(lowDirectory, { recursive: true, force: true }));
  const highPaths = writeCliSeed(
    highDirectory,
    high,
    ttscSeedFor(high.manifest, '30', { label: 'cli-high' })
  );
  const lowPaths = writeCliSeed(
    lowDirectory,
    low,
    ttscSeedFor(low.manifest, '5', { label: 'cli-low' })
  );
  const [highRun, lowRun] = await Promise.all([
    promisify(execFile)(
      process.execPath,
      cliPublishArgs(highPaths, { order: '30', buckets: [bucket], apiBase }),
      { encoding: 'utf8', env: CLI_ENV }
    ),
    promisify(execFile)(
      process.execPath,
      cliPublishArgs(lowPaths, { order: '5', buckets: [bucket], apiBase }),
      { encoding: 'utf8', env: CLI_ENV }
    ),
  ]);
  assert.equal(JSON.parse(highRun.stdout.trim()).published, true);
  const lowResult = JSON.parse(lowRun.stdout.trim());
  assert.equal(lowResult.bucket, bucket);
  if (!lowResult.published) assert.equal(lowResult.reason, 'stale');
  const pointer = JSON.parse((await storage.getObject(P.CURRENT_POINTER_PATH)).body.toString());
  assert.deepEqual(pointer, { version: 1, key: high.manifest.key, generation: '30' });
});

test('publisher CLI validates the ttsc archive exactly once', async t => {
  const { apiBase, bucket } = await startStandIn(t);
  const directory = mkdtempSync(join(tmpdir(), 'seed-cli-once-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const seed = validSeed('cli-once', '84');
  const companion = ttscSeedFor(seed.manifest, '84');
  const paths = writeCliSeed(directory, seed, companion);
  const counterFile = join(directory, 'decompress-count');
  const preload = join(directory, 'count-decompress.mjs');
  writeFileSync(
    preload,
    [
      "import zlib from 'node:zlib';",
      "import { appendFileSync } from 'node:fs';",
      "import { syncBuiltinESMExports } from 'node:module';",
      'const original = zlib.zstdDecompressSync;',
      'zlib.zstdDecompressSync = function (...args) {',
      "  appendFileSync(process.env.TTSC_DECOMPRESS_COUNTER, 'x');",
      '  return original.apply(this, args);',
      '};',
      'syncBuiltinESMExports();',
      '',
    ].join('\n')
  );
  const result = await promisify(execFile)(
    process.execPath,
    ['--import', preload, ...cliPublishArgs(paths, { order: '84', buckets: [bucket], apiBase })],
    {
      encoding: 'utf8',
      env: { ...CLI_ENV, TTSC_DECOMPRESS_COUNTER: counterFile },
    }
  );
  assert.equal(JSON.parse(result.stdout.trim()).published, true);
  assert.equal(readFileSync(counterFile, 'utf8').length, 1);
});

test('publishPnpmSeedBuckets validates directly when called without CLI prechecks', async () => {
  const storage = P.createInMemorySeedStorage();
  const seed = validSeed('direct-buckets', '92');
  const companion = ttscSeedFor(seed.manifest, '92');
  const corrupted = Buffer.from(companion.archive);
  corrupted[0] ^= 0xff;
  await assert.rejects(
    () =>
      P.publishPnpmSeedBuckets({
        storages: [storage],
        manifest: seed.manifest,
        archive: seed.archive,
        order: '92',
        ttsc: { ...companion, archive: corrupted },
      }),
    error => error.code === 'ttsc_archive_mismatch'
  );
  assert.equal(storage.operations.length, 0);
});

function makeTtscRepo(t) {
  const repo = createFixture(t);
  const closureKey = 'd'.repeat(64);
  repo.write('scripts/ttsc-plugin-key.mjs', `console.log('key=${closureKey}');\n`);
  repo.write('scripts/build-key-inputs.mjs', '// fixture\n');
  repo.write('.github/actions/ttsc-plugin-cache/action.yml', 'name: fixture\n');
  repo.write('node_modules/js-yaml/package.json', '{"name":"js-yaml"}\n');
  repo.write('packages/harness-sdk/package.json', '{"name":"@kilocode/harness-sdk"}');
  repo.write(
    'pnpm-lock.yaml',
    [
      "lockfileVersion: '9.0'",
      'importers:',
      '  packages/harness-sdk:',
      '    dependencies:',
      '      ttsc: 1.0.0',
      '      typia: 1.0.0',
      "      '@ttsc/unplugin': 1.0.0",
      '      typescript: 1.0.0',
      'snapshots:',
      '  ttsc@1.0.0: {}',
      '  typia@1.0.0: {}',
      "  '@ttsc/unplugin@1.0.0': {}",
      '  typescript@1.0.0: {}',
      'packages:',
      '  ttsc@1.0.0: {}',
      '  typia@1.0.0: {}',
      "  '@ttsc/unplugin@1.0.0': {}",
      '  typescript@1.0.0: {}',
      '',
    ].join('\n')
  );
  const pluginDir = join(repo.root, ...T.PLUGINS_RELATIVE_PATH.split('/'));
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, 'run.sh'), '#!/bin/sh\necho ok\n');
  chmodSync(join(pluginDir, 'run.sh'), 0o755);
  writeFileSync(join(pluginDir, 'data.txt'), 'data\n');
  chmodSync(join(pluginDir, 'data.txt'), 0o644);
  mkdirSync(join(pluginDir, 'entry.d'), { recursive: true });
  writeFileSync(join(pluginDir, 'entry.d', 'plugin'), 'entry\n');
  writeFileSync(join(pluginDir, 'entry.d.lock'), 'lock\n');
  return {
    repo,
    pluginDir,
    closureKey,
    options: {
      repositoryRoot: repo.root,
      sourceSha: 'a'.repeat(40),
      generation: '55',
      platform: 'linux',
      arch: 'x64',
      libc: 'glibc',
      nodeVersion: '24.24.0',
      pnpmVersion: '11.1.2',
      goVersion: T.GO_VERSION,
    },
  };
}

test('ttsc prepare builds a deterministic executable archive and shared keys', async t => {
  const { repo, closureKey, options } = makeTtscRepo(t);
  const expectedPnpmKey = computePnpmSeedKey({
    root: repo.root,
    platform: 'linux',
    arch: 'x64',
    libc: 'glibc',
    nodeVersion: '24.24.0',
    pnpmVersion: '11.1.2',
  });
  const pnpmManifest = {
    key: expectedPnpmKey,
    sourceSha: options.sourceSha,
    generation: options.generation,
  };
  const first = await T.prepareTtscSeed({ ...options, pnpmManifest });
  assert.equal(first.manifest.closureKey, closureKey);
  assert.equal(first.manifest.fallbackKey, computeTtscPluginKey(repo.root));
  assert.equal(first.manifest.pnpmKey, expectedPnpmKey);
  assert.equal(first.manifest.fileCount, 4);
  assert.equal(
    first.manifest.unpackedBytes,
    Buffer.byteLength('#!/bin/sh\necho ok\n') +
      Buffer.byteLength('data\n') +
      Buffer.byteLength('entry\n') +
      Buffer.byteLength('lock\n')
  );
  assert.equal(first.manifest.archiveSha256, HEX(first.archive));
  assert.deepEqual(T.inspectTtscArchive(first.archive), {
    fileCount: 4,
    unpackedBytes: first.manifest.unpackedBytes,
  });
  const second = await T.prepareTtscSeed({ ...options, pnpmManifest });
  assert.equal(first.archive.equals(second.archive), true);
  assert.deepEqual(first.manifest, second.manifest);
  const directory = mkdtempSync(join(tmpdir(), 'ttsc-archive-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const archivePath = join(directory, 'plugins.tar.zst');
  const extractDir = join(directory, 'extract');
  mkdirSync(extractDir);
  writeFileSync(archivePath, first.archive);
  execFileSync('tar', ['--zstd', '-xf', archivePath, '-C', extractDir]);
  const executable = join(extractDir, ...T.PLUGINS_RELATIVE_PATH.split('/'), 'run.sh');
  assert.equal(lstatSync(executable).mode & 0o777, 0o755);
  const plain = join(extractDir, ...T.PLUGINS_RELATIVE_PATH.split('/'), 'data.txt');
  assert.equal(lstatSync(plain).mode & 0o777, 0o644);
});

test('ttsc prepare rejects mismatched pnpm manifests and Go toolchains', async t => {
  const { options } = makeTtscRepo(t);
  await assert.rejects(
    () =>
      T.prepareTtscSeed({
        ...options,
        pnpmManifest: {
          key: 'f'.repeat(64),
          sourceSha: options.sourceSha,
          generation: options.generation,
        },
      }),
    error => error.code === 'pnpm_manifest_mismatch'
  );
  await assert.rejects(
    () => T.prepareTtscSeed({ ...options, goVersion: 'go1.26.12' }),
    error => error.code === 'go_version_mismatch'
  );
});

test('ttsc prepare rejects symlinks, special files, unsafe modes, and empty trees', async t => {
  {
    const { pluginDir, options } = makeTtscRepo(t);
    symlinkSync('/etc/passwd', join(pluginDir, 'link'));
    await assert.rejects(
      () => T.prepareTtscSeed(options),
      error => error.code === 'symlink'
    );
  }
  {
    const { pluginDir, options } = makeTtscRepo(t);
    execFileSync('mkfifo', [join(pluginDir, 'pipe')]);
    await assert.rejects(
      () => T.prepareTtscSeed(options),
      error => error.code === 'special_file'
    );
  }
  {
    const { pluginDir, options } = makeTtscRepo(t);
    chmodSync(join(pluginDir, 'data.txt'), 0o666);
    await assert.rejects(
      () => T.prepareTtscSeed(options),
      error => error.code === 'unsafe_mode'
    );
  }
  {
    const { pluginDir, options } = makeTtscRepo(t);
    rmSync(join(pluginDir, 'run.sh'));
    rmSync(join(pluginDir, 'data.txt'));
    rmSync(join(pluginDir, 'entry.d'), { recursive: true, force: true });
    rmSync(join(pluginDir, 'entry.d.lock'));
    await assert.rejects(
      () => T.prepareTtscSeed(options),
      error => error.code === 'empty_plugins'
    );
  }
  {
    const { pluginDir, options } = makeTtscRepo(t);
    rmSync(pluginDir, { recursive: true, force: true });
    await assert.rejects(
      () => T.prepareTtscSeed(options),
      error => error.code === 'missing_plugins'
    );
  }
});

function paxRecord(key, value) {
  const suffix = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(suffix) + 1;
  for (;;) {
    const candidate = `${length}${suffix}`;
    if (Buffer.byteLength(candidate) === length) return candidate;
    length = Buffer.byteLength(candidate);
  }
}

test('ttsc archive inspection rejects malformed pax size records', () => {
  for (const value of ['', ' 5', '+5', '-1', '5.5', '01', '99999999999999999999992']) {
    const archive = zstdCompress(
      tarBytes([
        {
          path: `${T.PLUGINS_RELATIVE_PATH}/PaxHeaders/x`,
          type: 'x',
          data: Buffer.from(paxRecord('size', value)),
        },
        {
          path: `${T.PLUGINS_RELATIVE_PATH}/plugin`,
          mode: 0o755,
          data: Buffer.from('plugin\n'),
        },
      ])
    );
    assert.throws(
      () => T.inspectTtscArchive(archive),
      error => error.code === 'invalid_archive' && /invalid pax size/.test(error.message),
      JSON.stringify(value)
    );
  }
});

test('ttsc archive inspection bounds decompressed output', () => {
  const { archive } = ttscArchiveFor('bounded-output');
  assert.throws(
    () => T.inspectTtscArchive(archive, { maxOutputLength: 512 }),
    error => error.code === 'archive_too_large'
  );
});

test('ttsc archive validation rejects symlinks, traversal, outside paths, and unsafe modes', () => {
  const pnpm = validSeed('ttsc-malicious', '50').manifest;
  const validEntry = {
    path: `${T.PLUGINS_RELATIVE_PATH}/plugin`,
    mode: 0o755,
    data: Buffer.from('plugin\n'),
  };
  const cases = [
    [
      'symlink',
      [
        {
          path: `${T.PLUGINS_RELATIVE_PATH}/link`,
          type: '2',
          mode: 0o777,
          linkname: '/etc/passwd',
        },
        validEntry,
      ],
      /archive link entry/,
    ],
    [
      'traversal',
      [{ path: `${T.PLUGINS_RELATIVE_PATH}/../../escape`, data: Buffer.from('x') }],
      /unsafe archive path/,
    ],
    ['outside', [{ path: 'other/file', data: Buffer.from('x') }], /outside compiler plugins/],
    [
      'unsafe mode',
      [{ path: `${T.PLUGINS_RELATIVE_PATH}/wide`, mode: 0o666, data: Buffer.from('x') }],
      /unsafe archive entry mode/,
    ],
    ['empty', [], /no plugin files/],
  ];
  for (const [name, entries, pattern] of cases) {
    const archive = zstdCompress(tarBytes(entries));
    const manifest = {
      version: 1,
      repository: 'Kilo-Org/cloud',
      sourceSha: pnpm.sourceSha,
      generation: '50',
      pnpmKey: pnpm.key,
      closureKey: 'c'.repeat(64),
      fallbackKey: 'f'.repeat(64),
      platform: 'linux',
      arch: 'x64',
      libc: 'glibc',
      nodeVersion: T.NODE_VERSION,
      goVersion: T.GO_VERSION,
      archiveSha256: HEX(archive),
      compressedBytes: archive.length,
      unpackedBytes: 1,
      fileCount: 1,
    };
    assert.throws(() => T.validateTtscArchive(archive, manifest), pattern, name);
  }
});

test('a new compiler input publishes a new companion under the same pnpm key', async () => {
  const first = validSeed('shared-key', '100');
  const storage = P.createInMemorySeedStorage();
  const firstCompanion = ttscSeedFor(first.manifest, '100', {
    closureKey: '1'.repeat(64),
    label: 'first-compiler',
  });
  await publishSeed(storage, first, '100', firstCompanion);
  const secondArchive = Buffer.from('second archive bytes\n');
  const secondManifest = {
    ...first.manifest,
    sourceSha: 'b'.repeat(40),
    generation: '200',
    archiveSha256: HEX(secondArchive),
    compressedBytes: secondArchive.length,
    unpackedBytes: secondArchive.length + 10,
  };
  const secondCompanion = ttscSeedFor(secondManifest, '200', {
    closureKey: '2'.repeat(64),
    label: 'second-compiler',
  });
  const operationsBefore = storage.operations.length;
  const result = await publishSeed(
    storage,
    { archive: secondArchive, manifest: secondManifest },
    '200',
    secondCompanion
  );
  assert.equal(result.published, true);
  assert.equal(result.key, first.manifest.key);
  assert.equal(result.archiveSha256, first.manifest.archiveSha256);
  assert.deepEqual(result.pointer, {
    version: 1,
    key: first.manifest.key,
    generation: '200',
  });
  assert.deepEqual(
    storage.operations.slice(operationsBefore).map(operation => operation.path),
    [
      T.ttscBlobObjectPath(secondCompanion.manifest.archiveSha256),
      T.ttscManifestObjectPath('200'),
      P.CURRENT_POINTER_PATH,
    ]
  );
  const firstBlob = await storage.getObject(
    T.ttscBlobObjectPath(firstCompanion.manifest.archiveSha256)
  );
  assert.equal(firstBlob.body.equals(firstCompanion.archive), true);
  const secondBlob = await storage.getObject(
    T.ttscBlobObjectPath(secondCompanion.manifest.archiveSha256)
  );
  assert.equal(secondBlob.body.equals(secondCompanion.archive), true);
  assert.equal(
    (await storage.getObject(T.ttscManifestObjectPath('100'))).body.toString(),
    T.serializeTtscSeedManifest(firstCompanion.manifest)
  );
  assert.equal(
    (await storage.getObject(T.ttscManifestObjectPath('200'))).body.toString(),
    T.serializeTtscSeedManifest(secondCompanion.manifest)
  );
  assert.equal(await storage.getObject(P.blobObjectPath(secondManifest.archiveSha256)), null);
});

test('ttsc digest corruption and identity conflicts fail before the pointer', async () => {
  const seed = validSeed('ttsc-digest', '60');
  const companion = ttscSeedFor(seed.manifest, '60');
  {
    const storage = P.createInMemorySeedStorage();
    const corrupted = Buffer.from(companion.archive);
    corrupted[0] ^= 0xff;
    await assert.rejects(
      () => publishSeed(storage, seed, '60', { ...companion, archive: corrupted }),
      error => error.code === 'ttsc_archive_mismatch'
    );
    assert.equal(storage.operations.length, 0);
    assert.equal(await storage.getObject(P.CURRENT_POINTER_PATH), null);
  }
  {
    const storage = P.createInMemorySeedStorage();
    await storage.putObject(
      T.ttscBlobObjectPath(companion.manifest.archiveSha256),
      Buffer.from('tampered')
    );
    await assert.rejects(
      () => publishSeed(storage, seed, '60', companion),
      error => error.code === 'object_identity_mismatch'
    );
    assert.equal(await storage.getObject(P.CURRENT_POINTER_PATH), null);
  }
  {
    const storage = P.createInMemorySeedStorage();
    await storage.putObject(T.ttscManifestObjectPath('60'), Buffer.from('different\n'));
    await assert.rejects(
      () => publishSeed(storage, seed, '60', companion),
      error => error.code === 'object_identity_mismatch'
    );
    assert.equal(await storage.getObject(P.CURRENT_POINTER_PATH), null);
  }
});

test('publisher CLI rejects corrupt or malicious ttsc seeds before writing', async t => {
  const { apiBase, bucket, storage } = await startStandIn(t);
  const seed = validSeed('cli-corrupt', '81');
  const companion = ttscSeedFor(seed.manifest, '81');
  const directory = mkdtempSync(join(tmpdir(), 'seed-cli-corrupt-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const paths = writeCliSeed(directory, seed, companion);
  writeFileSync(paths.ttscArchive, Buffer.concat([companion.archive, Buffer.from('x')]));
  await assert.rejects(
    promisify(execFile)(
      process.execPath,
      cliPublishArgs(paths, { order: '81', buckets: [bucket], apiBase }),
      { encoding: 'utf8', env: CLI_ENV }
    )
  );
  assert.equal(storage.operations.length, 0);
  assert.equal(await storage.getObject(P.CURRENT_POINTER_PATH), null);

  const validEntry = {
    path: `${T.PLUGINS_RELATIVE_PATH}/plugin`,
    mode: 0o755,
    data: Buffer.from('plugin\n'),
  };
  const maliciousCases = [
    {
      name: 'symlink',
      order: '82',
      entries: [
        {
          path: `${T.PLUGINS_RELATIVE_PATH}/link`,
          type: '2',
          mode: 0o777,
          linkname: '/etc/passwd',
        },
        validEntry,
      ],
      pattern: /archive link entry/,
    },
    {
      name: 'traversal',
      order: '83',
      entries: [{ path: `${T.PLUGINS_RELATIVE_PATH}/../../escape`, data: Buffer.from('x') }],
      pattern: /unsafe archive path/,
    },
  ];
  for (const { name, order, entries, pattern } of maliciousCases) {
    const maliciousSeed = validSeed(`cli-malicious-${name}`, order);
    const malicious = ttscSeedFromEntries(maliciousSeed.manifest, order, entries);
    writeCliSeed(directory, maliciousSeed, malicious);
    const result = await promisify(execFile)(
      process.execPath,
      cliPublishArgs(paths, { order, buckets: [bucket], apiBase }),
      { encoding: 'utf8', env: CLI_ENV }
    ).catch(error => error);
    assert.notEqual(result.code, 0, name);
    assert.match(String(result.stderr), pattern, name);
    assert.equal(storage.operations.length, 0, name);
    assert.equal(await storage.getObject(P.CURRENT_POINTER_PATH), null, name);
  }
});

async function startMultiBucketStandIn(t, buckets, failure = {}) {
  const storages = new Map(buckets.map(bucket => [bucket, P.createInMemorySeedStorage()]));
  const state = { failPutBucket: failure.bucket ?? null, failPutPath: failure.path ?? null };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', async () => {
      try {
        const url = new URL(request.url ?? '/', 'http://127.0.0.1');
        const bucket = decodeURIComponent(/\/b\/([^/]+)\//.exec(url.pathname)?.[1] ?? '');
        const storage = storages.get(bucket);
        if (!storage) return response.writeHead(404).end();
        const name = request.method === 'POST' ? url.searchParams.get('name') : null;
        if (
          request.method === 'POST' &&
          state.failPutBucket === bucket &&
          state.failPutPath &&
          String(name ?? '').startsWith(state.failPutPath)
        ) {
          return response.writeHead(503).end();
        }
        if (request.method === 'GET') {
          const objectName = decodeURIComponent(url.pathname.split('/o/')[1]);
          const object = await storage.getObject(objectName);
          if (!object) return response.writeHead(404).end();
          response.writeHead(200, { 'x-goog-generation': object.generation });
          return response.end(object.body);
        }
        const condition = url.searchParams.get('ifGenerationMatch') ?? undefined;
        const body = Buffer.concat(chunks);
        const result = await storage.putObject(name, body, { ifGenerationMatch: condition });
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
  return { apiBase: `http://127.0.0.1:${server.address().port}`, buckets, storages, state };
}

test('failed second-bucket companion publication promotes no pointer', async t => {
  const buckets = ['first-bucket', 'second-bucket'];
  const fixture = await startMultiBucketStandIn(t, buckets, {
    bucket: 'second-bucket',
    path: 'v1/keys/ttsc/',
  });
  const seed = validSeed('two-buckets', '91');
  const companion = ttscSeedFor(seed.manifest, '91');
  const directory = mkdtempSync(join(tmpdir(), 'seed-cli-two-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const paths = writeCliSeed(directory, seed, companion);
  const result = await promisify(execFile)(
    process.execPath,
    cliPublishArgs(paths, { order: '91', buckets, apiBase: fixture.apiBase }),
    { encoding: 'utf8', env: CLI_ENV }
  ).catch(error => error);
  assert.notEqual(result.code, 0);
  for (const bucket of buckets) {
    const storage = fixture.storages.get(bucket);
    assert.equal(await storage.getObject(P.CURRENT_POINTER_PATH), null);
    assert.equal(
      storage.operations.some(operation => operation.path === P.CURRENT_POINTER_PATH),
      false
    );
  }
  assert.equal(
    fixture.storages
      .get('first-bucket')
      .operations.some(
        operation => operation.path === T.ttscBlobObjectPath(companion.manifest.archiveSha256)
      ),
    true
  );
  assert.equal(
    fixture.storages
      .get('second-bucket')
      .operations.some(
        operation => operation.path === T.ttscBlobObjectPath(companion.manifest.archiveSha256)
      ),
    true
  );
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
  '  --ttsc-manifest "$RUNNER_TEMP/seed/ttsc-manifest.json" \\\n' +
  '  --ttsc-archive "$RUNNER_TEMP/seed/ttsc-archive.tar.zst" \\\n' +
  '  --order "$GITHUB_RUN_ID" \\\n' +
  '  --bucket kwf-ci-seed-merge-kilocode \\\n' +
  '  --bucket kwf-ci-seed-pr-kilocode';

test('seed publish prepare has exact least-privilege steps and no secret or cache', () => {
  const prepare = WORKFLOW.jobs.prepare;
  assert.deepEqual(WORKFLOW.permissions, { contents: 'read' });
  assert.deepEqual(prepare.permissions, { contents: 'read' });
  assert.equal(/secrets/i.test(JSON.stringify(WORKFLOW)), false);
  assert.deepEqual(prepare.env, { TTSC_SEED_BUILD_IMAGE: T.BUILD_IMAGE });
  assert.deepEqual(
    prepare.steps.map(step => step.name),
    [
      'Checkout trusted main',
      'Setup pnpm',
      'Setup Node',
      'Verify seed toolchain',
      'Prepare offline pnpm corepack cache',
      'Fetch clean pnpm store',
      'Pack verified seed archive and manifest',
      'Validate completeness with offline frozen installs',
      'Install harness SDK dependencies from the fetched store',
      'Verify compiler plugin toolchain',
      'Build compiled ttsc compiler plugins',
      'Pack ttsc compiler plugin seed and manifest',
      'Verify cold-consumer replay of ttsc compiler plugin seed',
      'Name seed artifact',
      'Upload verified seed artifact',
    ]
  );
  assert.deepEqual(
    prepare.steps.map(step => step.uses ?? null),
    [
      CHECKOUT,
      PNPM_SETUP,
      SETUP_NODE,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      UPLOAD_ARTIFACT,
    ]
  );
  assert.deepEqual(prepare.outputs, { artifact_name: ARTIFACT_OUTPUT });
  assert.equal(prepare.steps[13].id, 'artifact_name');
  assert.equal(prepare.steps[13].run.trim(), ARTIFACT_NAME_COMMAND);
  const corepack = prepare.steps[4].run.trim();
  assert.ok(
    corepack.includes('COREPACK_HOME="$RUNNER_TEMP/corepack" COREPACK_ENABLE_DOWNLOAD_PROMPT=0')
  );
  assert.ok(corepack.includes('corepack prepare pnpm@11.1.2 --activate'));
  assert.ok(
    prepare.steps[8].run.includes('pnpm install --frozen-lockfile --offline --ignore-scripts')
  );
  assert.ok(prepare.steps[8].run.includes("--filter '@kilocode/harness-sdk...'"));
  assert.equal(
    prepare.steps[9].run.trim(),
    'set -euo pipefail\nnode scripts/ci/ttsc-seed.mjs check-toolchain --repo-root "$GITHUB_WORKSPACE"'
  );
  const build = prepare.steps[10].run.trim();
  assert.ok(
    build.startsWith('set -euo pipefail\ndocker run --rm --init --name kwf-ttsc-seed-build \\\n')
  );
  for (const fragment of [
    '--user "$(id -u):$(id -g)"',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    '--tmpfs=/tmp:rw,exec,nosuid,nodev,mode=1777,size=6g',
    '-v "$GITHUB_WORKSPACE:/work"',
    '-v "$RUNNER_TEMP/corepack:/opt/corepack:ro"',
    '-v /etc/ssl/certs:/etc/ssl/certs:ro',
    '--workdir /work',
    '-e HOME=/tmp',
    '-e TMPDIR=/tmp',
    '-e CI=true',
    '-e GOCACHE=/tmp/go-build',
    '-e CGO_ENABLED=0',
    '-e COREPACK_ENABLE_DOWNLOAD_PROMPT=0',
    '-e COREPACK_ENABLE_STRICT=0',
    '-e COREPACK_HOME=/opt/corepack',
    '-e pnpm_config_verify_deps_before_run=false',
    '--entrypoint bash "$TTSC_SEED_BUILD_IMAGE" -c',
    'set -euo pipefail; corepack pnpm --filter @kilocode/harness-sdk run build',
  ]) {
    assert.ok(build.includes(fragment), fragment);
  }
  assert.equal(build.includes('--env-file'), false);
  assert.equal(/(?:^|\s)-e (?:CC|CXX|AR|PKG_CONFIG|CGO_CFLAGS|CGO_LDFLAGS)=/.test(build), false);
  assert.ok(
    prepare.steps[11].run.includes(
      'sha256sum archive.tar.zst manifest.json ttsc-archive.tar.zst ttsc-manifest.json > SHA256SUMS'
    )
  );
  assert.equal(
    prepare.steps[12].run.trim(),
    'set -euo pipefail\n' +
      'node scripts/ci/ttsc-seed.mjs replay \\\n' +
      '  --repo-root "$GITHUB_WORKSPACE" \\\n' +
      '  --source-sha "$GITHUB_SHA" \\\n' +
      '  --archive "$RUNNER_TEMP/seed/ttsc-archive.tar.zst" \\\n' +
      '  --manifest "$RUNNER_TEMP/seed/ttsc-manifest.json" \\\n' +
      '  --store "$RUNNER_TEMP/seed-store" \\\n' +
      '  --corepack "$RUNNER_TEMP/corepack" \\\n' +
      '  --scratch "$RUNNER_TEMP/ttsc-replay" \\\n' +
      '  --image "$TTSC_SEED_BUILD_IMAGE"'
  );
  assert.deepEqual(prepare.steps[0].env, { BLACKSMITH_VM_ID: '' });
  assert.deepEqual(prepare.steps[0].with, { 'persist-credentials': false });
  assert.deepEqual(prepare.steps[2].with, {
    'node-version-file': '.nvmrc',
    'package-manager-cache': false,
  });
  assert.deepEqual(prepare.steps[14].with, {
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
    'scripts/build-key-inputs.mjs',
    'scripts/changed-dependencies.mjs',
    'scripts/ci/kwf-task.mjs',
    'scripts/ci/pnpm-seed-key.mjs',
    'scripts/ci/publish-pnpm-seed.mjs',
    'scripts/ci/ttsc-seed.mjs',
    'scripts/ttsc-plugin-key.mjs',
    '.github/actions/ttsc-plugin-cache/**',
    'packages/harness-sdk/package.json',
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
  assert.equal(T.NODE_VERSION, nodeVersion);
  assert.equal(T.GO_VERSION, 'go1.27.4');
  assert.equal(P.PNPM_VERSION, pnpmVersion);
  assert.equal(
    WORKFLOW.jobs.prepare.env.TTSC_SEED_BUILD_IMAGE,
    'node:24.24.0-trixie-slim@sha256:b44e0a7ec392495ac86efbc9de372f1924e45c4921257ff8692af039930cd2bb'
  );
  assert.equal(WORKFLOW.jobs.prepare.env.TTSC_SEED_BUILD_IMAGE, T.BUILD_IMAGE);
  assert.ok(T.BUILD_IMAGE.startsWith(`node:${nodeVersion}-`));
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
