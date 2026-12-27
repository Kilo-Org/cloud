import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { computePnpmSeedKey } from './pnpm-seed-key.mjs';
import {
  CURRENT_POINTER_PATH,
  MAX_COMPRESSED_BYTES,
  MAX_FILE_COUNT,
  MAX_UNPACKED_BYTES,
  PnpmSeedError,
  blobObjectPath,
  createInMemorySeedStorage,
  manifestObjectPath,
  preparePnpmSeed,
  publishPnpmSeed,
  serializePnpmSeedManifest,
  validatePnpmSeedManifest,
  verifyPnpmStore,
} from './publish-pnpm-seed.mjs';

const KEY_SCRIPT = fileURLToPath(new URL('./pnpm-seed-key.mjs', import.meta.url));
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'pnpm-seed-test',
  GIT_AUTHOR_EMAIL: 'pnpm-seed-test@example.com',
  GIT_COMMITTER_NAME: 'pnpm-seed-test',
  GIT_COMMITTER_EMAIL: 'pnpm-seed-test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};
const TUPLE = {
  platform: 'linux',
  arch: 'x64',
  libc: 'glibc',
  nodeVersion: '24.24.0',
  pnpmVersion: '11.1.2',
};
const HEX = value => createHash('sha256').update(value).digest('hex');

function createRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'pnpm-seed-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, ...GIT_ENV },
    }).trim();
  git('init', '-q');
  const write = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const commit = message => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  return { root, write, commit, git };
}

function seedFixture(repo) {
  repo.write(
    'package.json',
    `${JSON.stringify({
      name: 'fixture-root',
      private: true,
      packageManager: 'pnpm@11.1.2',
    })}\n`
  );
  repo.write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
  repo.write('.nvmrc', '24.24.0\n');
  repo.write('pnpm-lock.yaml', "lockfileVersion: '9.0'\n");
  repo.write('packages/a/package.json', `${JSON.stringify({ name: '@t/a' })}\n`);
  repo.write('patches/fix.patch', 'diff --git a/x b/x\n');
}

function keyFor(repo, overrides = {}) {
  return computePnpmSeedKey({ root: repo.root, ...TUPLE, ...overrides });
}

function assertValidKey(result, label = 'seed key') {
  assert.equal(result.status, 'valid', `${label}: ${result.reason ?? ''}`);
  assert.match(result.key, /^[0-9a-f]{64}$/, label);
  return result.key;
}

function createFixture(t) {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.commit('initial');
  return repo;
}

test('key changes when the lockfile changes', t => {
  const repo = createFixture(t);
  const before = assertValidKey(keyFor(repo));
  repo.write('pnpm-lock.yaml', "lockfileVersion: '9.0'\n# changed\n");
  const after = assertValidKey(keyFor(repo));
  assert.notEqual(after, before);
});

test('key changes when the workspace file changes', t => {
  const repo = createFixture(t);
  const before = assertValidKey(keyFor(repo));
  repo.write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n# changed\n');
  const after = assertValidKey(keyFor(repo));
  assert.notEqual(after, before);
});

test('key changes when a patch changes', t => {
  const repo = createFixture(t);
  const before = assertValidKey(keyFor(repo));
  repo.write('patches/fix.patch', 'diff --git a/x b/x\n+changed\n');
  repo.commit('patch change');
  const after = assertValidKey(keyFor(repo));
  assert.notEqual(after, before);
});

test('key changes when a workspace manifest changes', t => {
  const repo = createFixture(t);
  const before = assertValidKey(keyFor(repo));
  repo.write('packages/a/package.json', `${JSON.stringify({ name: '@t/a', version: '1.0.1' })}\n`);
  const after = assertValidKey(keyFor(repo));
  assert.notEqual(after, before);
});

test('key changes when the Node version changes', t => {
  const repo = createFixture(t);
  const before = assertValidKey(keyFor(repo));
  const after = assertValidKey(keyFor(repo, { nodeVersion: '24.24.1' }));
  assert.notEqual(after, before);
});

test('key changes when the pnpm version changes', t => {
  const repo = createFixture(t);
  const before = assertValidKey(keyFor(repo));
  const after = assertValidKey(keyFor(repo, { pnpmVersion: '11.1.3' }));
  assert.notEqual(after, before);
});

test('key changes when the platform changes', t => {
  const repo = createFixture(t);
  const before = assertValidKey(keyFor(repo));
  const after = assertValidKey(keyFor(repo, { platform: 'darwin' }));
  assert.notEqual(after, before);
});

test('key changes when the hook file changes', t => {
  const repo = createFixture(t);
  const absent = assertValidKey(keyFor(repo));
  repo.write('.pnpmfile.cjs', 'module.exports = { hooks: {} };\n');
  const first = assertValidKey(keyFor(repo));
  assert.notEqual(first, absent);
  repo.write('.pnpmfile.cjs', 'module.exports = { hooks: { readPackage: p => p } };\n');
  const second = assertValidKey(keyFor(repo));
  assert.notEqual(second, first);
});

test('key changes when a configured hook file changes', t => {
  const repo = createFixture(t);
  repo.write('scripts/seed-hook.cjs', 'module.exports = { hooks: {} };\n');
  repo.write('.npmrc', 'pnpmfile=scripts/seed-hook.cjs\n');
  repo.commit('configured hook');
  const before = assertValidKey(keyFor(repo));
  repo.write('scripts/seed-hook.cjs', 'module.exports = { hooks: { readPackage: p => p } };\n');
  const after = assertValidKey(keyFor(repo));
  assert.notEqual(after, before);
});

test('framed tuple inputs keep distinct input sets distinct', t => {
  const repo = createFixture(t);
  const left = assertValidKey(keyFor(repo, { platform: 'linux', arch: 'x64' }), 'framed left');
  const right = assertValidKey(keyFor(repo, { platform: 'linuxx', arch: '64' }), 'framed right');
  assert.notEqual(left, right);
});

test('an absent optional file and an empty optional file give different keys', t => {
  for (const file of ['.npmrc', '.pnpmfile.cjs', '.pnpmfile.mjs']) {
    const repo = createFixture(t);
    const absent = assertValidKey(keyFor(repo), `${file} absent`);
    repo.write(file, '');
    const empty = assertValidKey(keyFor(repo), `${file} empty`);
    assert.notEqual(empty, absent, `${file} absent and empty must differ`);
  }
});

test('an unsupported hook configuration returns unsupported', t => {
  const cases = [
    [
      'external pnpmfile in .npmrc',
      repo => repo.write('.npmrc', 'pnpmfile=/etc/pnpm-seed-hook.cjs\n'),
    ],
    [
      'global pnpmfile in .npmrc',
      repo => repo.write('.npmrc', 'global-pnpmfile=${HOME}/pnpm-seed-hook.cjs\n'),
    ],
    [
      'credential-bearing .npmrc',
      repo => repo.write('.npmrc', '//registry.example.com/:_authToken=secret-value\n'),
    ],
    [
      'external pnpmfile in pnpm-workspace.yaml',
      repo =>
        repo.write(
          'pnpm-workspace.yaml',
          'packages:\n  - packages/*\npnpmfile:\n  - ../outside.cjs\n'
        ),
    ],
    [
      'configDependencies in pnpm-workspace.yaml',
      repo =>
        repo.write(
          'pnpm-workspace.yaml',
          'packages:\n  - packages/*\nconfigDependencies:\n  "@acme/pnpm-policy": "1.0.0"\n'
        ),
    ],
    [
      'include in pnpm-workspace.yaml',
      repo =>
        repo.write(
          'pnpm-workspace.yaml',
          'packages:\n  - packages/*\ninclude:\n  ./config/policy.yaml: "*"\n'
        ),
    ],
  ];
  for (const [label, setup] of cases) {
    const repo = createFixture(t);
    setup(repo);
    const result = keyFor(repo);
    assert.equal(result.status, 'unsupported', label);
    assert.match(result.reason, /unsupported/i, label);
    assert.equal(result.key, undefined, label);
  }
});

test('the key CLI prints the key or an unsupported reason', t => {
  const repo = createFixture(t);
  const args = [
    KEY_SCRIPT,
    '--root',
    repo.root,
    '--platform',
    'linux',
    '--arch',
    'x64',
    '--libc',
    'glibc',
    '--node-version',
    '24.24.0',
    '--pnpm-version',
    '11.1.2',
  ];
  const valid = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stdout.trim(), assertValidKey(keyFor(repo)));
  repo.write('.npmrc', 'pnpmfile=/etc/pnpm-seed-hook.cjs\n');
  const unsupportedRun = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(unsupportedRun.status, 0, unsupportedRun.stderr);
  assert.match(unsupportedRun.stdout.trim(), /^unsupported: .+$/);
});

async function sqliteDatabase(file) {
  const sqlite = await import('node:sqlite');
  const Database = sqlite.Database ?? sqlite.DatabaseSync;
  const db = new Database(file);
  try {
    db.exec(
      'PRAGMA journal_mode=DELETE; CREATE TABLE store (key TEXT PRIMARY KEY, value BLOB); ' +
        "INSERT INTO store VALUES ('entry', X'0102');"
    );
  } finally {
    db.close();
  }
}

async function createStore(root, label = 'store') {
  const dir = join(root, label);
  mkdirSync(join(dir, 'v11', 'files', 'ab'), { recursive: true });
  writeFileSync(join(dir, 'v11', 'files', 'ab', 'a'.repeat(64)), 'content-a\n');
  mkdirSync(join(dir, 'v11', 'files', 'cd'), { recursive: true });
  writeFileSync(join(dir, 'v11', 'files', 'cd', 'b'.repeat(64)), 'content-b\n');
  await sqliteDatabase(join(dir, 'v11', 'index.db'));
  return dir;
}

function parseTar(tar) {
  const entries = [];
  let offset = 0;
  const readString = (buffer, start, length) => {
    const slice = buffer.subarray(start, start + length);
    const end = slice.indexOf(0);
    return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8');
  };
  const readOctal = (buffer, start, length) =>
    Number.parseInt(readString(buffer, start, length).trim() || '0', 8);
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const size = readOctal(header, 124, 12);
    entries.push({
      name: readString(header, 0, 100),
      mode: readOctal(header, 100, 8),
      uid: readOctal(header, 108, 8),
      gid: readOctal(header, 116, 8),
      size,
      mtime: readOctal(header, 136, 12),
      type: String.fromCharCode(header[156]),
      uname: readString(header, 265, 32),
      gname: readString(header, 297, 32),
    });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

test('store containing a symbolic link is rejected with a reason that names no content', async t => {
  const repo = createRepo(t);
  const store = await createStore(repo.root);
  mkdirSync(join(store, 'v11', 'files', 'ef'), { recursive: true });
  writeFileSync(join(repo.root, 'outside-target.txt'), 'STORE_SECRET_CONTENT');
  symlinkSync(join(repo.root, 'outside-target.txt'), join(store, 'v11', 'files', 'ef', 'link'));
  await assert.rejects(
    () => verifyPnpmStore(store),
    error => {
      assert.match(error.message, /symbolic link/i);
      assert.equal(error.message.includes('STORE_SECRET_CONTENT'), false);
      return true;
    }
  );
});

test('store containing an entry outside v11/files and v11/index.db is rejected', async t => {
  const repo = createRepo(t);
  const store = await createStore(repo.root);
  mkdirSync(join(store, 'v11', 'projects'), { recursive: true });
  writeFileSync(join(store, 'v11', 'projects', 'state.json'), 'STORE_SECRET_CONTENT');
  await assert.rejects(
    () => verifyPnpmStore(store),
    error => {
      assert.match(error.message, /outside v11\/files and v11\/index\.db/i);
      assert.equal(error.message.includes('STORE_SECRET_CONTENT'), false);
      return true;
    }
  );
});

test('store containing a pending SQLite WAL file is rejected', async t => {
  const repo = createRepo(t);
  const store = await createStore(repo.root);
  writeFileSync(join(store, 'v11', 'index.db-wal'), 'STORE_SECRET_CONTENT');
  await assert.rejects(
    () => verifyPnpmStore(store),
    error => {
      assert.match(error.message, /pending SQLite WAL or journal/i);
      assert.equal(error.message.includes('STORE_SECRET_CONTENT'), false);
      return true;
    }
  );
});

test('store containing a corrupt database is rejected with a reason that names no content', async t => {
  const repo = createRepo(t);
  const store = await createStore(repo.root);
  writeFileSync(join(store, 'v11', 'index.db'), 'not a sqlite database STORE_SECRET_CONTENT');
  await assert.rejects(
    () => verifyPnpmStore(store),
    error => {
      assert.match(error.message, /SQLite integrity/i);
      assert.equal(error.message.includes('STORE_SECRET_CONTENT'), false);
      return true;
    }
  );
});

test('the archive is byte-identical for the same store built twice', async t => {
  const repo = createFixture(t);
  const sourceSha = repo.git('rev-parse', 'HEAD');
  const store = await createStore(repo.root);
  const options = {
    storeDir: store,
    repositoryRoot: repo.root,
    sourceSha,
    generation: '42',
    ...TUPLE,
  };
  const first = await preparePnpmSeed(options);
  const second = await preparePnpmSeed(options);
  assert.ok(Buffer.isBuffer(first.archive));
  assert.equal(first.archive.equals(second.archive), true, 'archives must be byte-identical');
  assert.deepEqual(first.manifest, second.manifest);
  assert.equal(first.manifest.key, assertValidKey(keyFor(repo)));
  assert.equal(first.manifest.compressedBytes, first.archive.length);
  assert.equal(first.manifest.archiveSha256, HEX(first.archive));

  const zlib = await import('node:zlib');
  const tar = zlib.zstdDecompressSync(first.archive);
  const entries = parseTar(tar);
  const names = entries.map(entry => entry.name);
  assert.deepEqual(names, [...names].sort(), 'tar entries must be sorted');
  for (const entry of entries) {
    assert.equal(entry.uid, 0, `${entry.name} uid`);
    assert.equal(entry.gid, 0, `${entry.name} gid`);
    assert.equal(entry.mtime, 0, `${entry.name} mtime`);
    assert.equal(entry.uname, '', `${entry.name} uname`);
    assert.equal(entry.gname, '', `${entry.name} gname`);
  }
  assert.ok(names.includes('v11/index.db'));
  assert.ok(names.includes(`v11/files/ab/${'a'.repeat(64)}`));
  assert.ok(names.includes(`v11/files/cd/${'b'.repeat(64)}`));
  const files = entries.filter(entry => entry.type === '0');
  assert.equal(first.manifest.fileCount, files.length);
  assert.equal(
    first.manifest.unpackedBytes,
    files.reduce((total, entry) => total + entry.size, 0)
  );
});

test('manifest validation rejects each malformed field', () => {
  const valid = {
    version: 1,
    repository: 'Kilo-Org/cloud',
    sourceSha: 'a'.repeat(40),
    key: 'b'.repeat(64),
    platform: 'linux',
    arch: 'x64',
    libc: 'glibc',
    nodeVersion: '24.24.0',
    pnpmVersion: '11.1.2',
    storeVersion: 'v11',
    archiveSha256: 'c'.repeat(64),
    generation: '42',
    compressedBytes: 1234,
    unpackedBytes: 5678,
    fileCount: 9,
  };
  assert.deepEqual(validatePnpmSeedManifest(valid), valid);
  const cases = [
    ['version', { version: 2 }],
    ['version', { version: '1' }],
    ['repository', { repository: 'Kilo-Org/other' }],
    ['sourceSha', { sourceSha: 'a'.repeat(39) }],
    ['sourceSha', { sourceSha: 'A'.repeat(40) }],
    ['key', { key: 'b'.repeat(63) }],
    ['key', { key: 'g'.repeat(64) }],
    ['platform', { platform: 'darwin' }],
    ['arch', { arch: 'arm64' }],
    ['libc', { libc: 'musl' }],
    ['nodeVersion', { nodeVersion: '24.23.0' }],
    ['pnpmVersion', { pnpmVersion: '10.0.0' }],
    ['storeVersion', { storeVersion: 'v10' }],
    ['archiveSha256', { archiveSha256: 'c'.repeat(63) }],
    ['archiveSha256', { archiveSha256: 'C'.repeat(64) }],
    ['generation', { generation: 'not-decimal' }],
    ['generation', { generation: '01' }],
    ['generation', { generation: 42 }],
    ['compressedBytes', { compressedBytes: 0 }],
    ['compressedBytes', { compressedBytes: -1 }],
    ['compressedBytes', { compressedBytes: 1.5 }],
    ['compressedBytes', { compressedBytes: MAX_COMPRESSED_BYTES + 1 }],
    ['unpackedBytes', { unpackedBytes: 0 }],
    ['unpackedBytes', { unpackedBytes: MAX_UNPACKED_BYTES + 1 }],
    ['unpackedBytes', { unpackedBytes: 1.5 }],
    ['fileCount', { fileCount: 0 }],
    ['fileCount', { fileCount: MAX_FILE_COUNT + 1 }],
    ['fileCount', { fileCount: 1.5 }],
  ];
  for (const [field, patch] of cases) {
    const mutated = { ...valid, ...patch };
    assert.throws(
      () => validatePnpmSeedManifest(mutated),
      error => error.message.includes(field),
      `malformed ${field}: ${JSON.stringify(patch)}`
    );
  }
  const missing = { ...valid };
  delete missing.key;
  assert.throws(
    () => validatePnpmSeedManifest(missing),
    error => error.message.includes('key')
  );
  assert.throws(
    () => validatePnpmSeedManifest({ ...valid, extra: true }),
    error => error.message.includes('extra')
  );
  for (const value of [null, [], 'manifest']) {
    assert.throws(() => validatePnpmSeedManifest(value), /manifest/);
  }
});

function manualSeed({ label, generation, sourceSha = 'a'.repeat(40) }) {
  const archive = Buffer.from(`deterministic archive ${label}\n`);
  return {
    archive,
    manifest: {
      version: 1,
      repository: 'Kilo-Org/cloud',
      sourceSha,
      key: HEX(`key-${label}`),
      platform: 'linux',
      arch: 'x64',
      libc: 'glibc',
      nodeVersion: '24.24.0',
      pnpmVersion: '11.1.2',
      storeVersion: 'v11',
      archiveSha256: HEX(archive),
      generation,
      compressedBytes: archive.length,
      unpackedBytes: archive.length + 100,
      fileCount: 3,
    },
  };
}

test('publication uploads blob and manifest create-only and the pointer last', async () => {
  const seed = manualSeed({ label: 'publish-order', generation: '100' });
  const storage = createInMemorySeedStorage();
  const result = await publishPnpmSeed({
    storage,
    manifest: seed.manifest,
    archive: seed.archive,
  });
  assert.equal(result.published, true);
  assert.deepEqual(
    storage.operations.map(operation => operation.path),
    [
      `v1/blobs/${seed.manifest.archiveSha256}.tar.zst`,
      `v1/keys/${seed.manifest.key}.json`,
      CURRENT_POINTER_PATH,
    ]
  );
  assert.equal(storage.operations[0].ifGenerationMatch, '0');
  assert.equal(storage.operations[1].ifGenerationMatch, '0');
  assert.equal(storage.operations[2].ifGenerationMatch, '0');
  assert.equal(blobObjectPath(seed.manifest.archiveSha256), storage.operations[0].path);
  assert.equal(manifestObjectPath(seed.manifest.key), storage.operations[1].path);
  const blob = await storage.getObject(storage.operations[0].path);
  assert.ok(blob.body.equals(seed.archive));
  const manifest = await storage.getObject(storage.operations[1].path);
  assert.equal(manifest.body.toString('utf8'), serializePnpmSeedManifest(seed.manifest));
  const pointer = await storage.getObject(CURRENT_POINTER_PATH);
  assert.deepEqual(JSON.parse(pointer.body.toString('utf8')), {
    version: 1,
    key: seed.manifest.key,
    archiveSha256: seed.manifest.archiveSha256,
    generation: '100',
  });
});

test('a publication conflict with identical content succeeds and different content fails', async () => {
  const seed = manualSeed({ label: 'conflict', generation: '100' });
  const storage = createInMemorySeedStorage();
  await publishPnpmSeed({ storage, manifest: seed.manifest, archive: seed.archive });
  const identical = await publishPnpmSeed({
    storage,
    manifest: seed.manifest,
    archive: seed.archive,
  });
  assert.equal(identical.published, false);
  assert.equal(identical.reason, 'already_current');

  await storage.putObject(
    `v1/blobs/${seed.manifest.archiveSha256}.tar.zst`,
    Buffer.from('different blob'),
    {}
  );
  await assert.rejects(
    () => publishPnpmSeed({ storage, manifest: seed.manifest, archive: seed.archive }),
    error => {
      assert.equal(error instanceof PnpmSeedError, true);
      assert.match(error.message, /identity|conflict/i);
      return true;
    }
  );

  const manifestStorage = createInMemorySeedStorage();
  const otherManifest = { ...seed.manifest, sourceSha: 'd'.repeat(40) };
  await manifestStorage.putObject(
    `v1/keys/${seed.manifest.key}.json`,
    Buffer.from(serializePnpmSeedManifest(validatePnpmSeedManifest(otherManifest))),
    {}
  );
  await assert.rejects(
    () =>
      publishPnpmSeed({ storage: manifestStorage, manifest: seed.manifest, archive: seed.archive }),
    error => /identity|conflict/i.test(error.message)
  );
  assert.equal(await manifestStorage.getObject(CURRENT_POINTER_PATH), null);
});

test('an older run cannot move the pointer backward', async () => {
  const newer = manualSeed({ label: 'newer', generation: '20' });
  const older = manualSeed({ label: 'older', generation: '10' });
  const storage = createInMemorySeedStorage();
  await publishPnpmSeed({
    storage,
    manifest: newer.manifest,
    archive: newer.archive,
  });
  let current = JSON.parse((await storage.getObject(CURRENT_POINTER_PATH)).body.toString('utf8'));
  assert.equal(current.generation, '20');

  const sequential = await publishPnpmSeed({
    storage,
    manifest: older.manifest,
    archive: older.archive,
  });
  assert.equal(sequential.published, false);
  assert.equal(sequential.reason, 'stale_generation');
  current = JSON.parse((await storage.getObject(CURRENT_POINTER_PATH)).body.toString('utf8'));
  assert.equal(current.generation, '20');
  assert.equal(current.key, newer.manifest.key);

  const stalePointer = {
    version: 1,
    key: older.manifest.key,
    archiveSha256: older.manifest.archiveSha256,
    generation: '5',
  };
  let serveStale = true;
  const staleStorage = {
    async getObject(path) {
      if (path === CURRENT_POINTER_PATH && serveStale) {
        serveStale = false;
        return {
          body: Buffer.from(`${JSON.stringify(stalePointer)}\n`),
          generation: '1',
        };
      }
      return storage.getObject(path);
    },
    putObject(path, body, options) {
      return storage.putObject(path, body, options);
    },
  };
  const raced = await publishPnpmSeed({
    storage: staleStorage,
    manifest: older.manifest,
    archive: older.archive,
  });
  assert.equal(raced.published, false);
  assert.equal(raced.reason, 'stale_generation');
  current = JSON.parse((await storage.getObject(CURRENT_POINTER_PATH)).body.toString('utf8'));
  assert.equal(current.generation, '20');
  assert.equal(current.key, newer.manifest.key);
});
