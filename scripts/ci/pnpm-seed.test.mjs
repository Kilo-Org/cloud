import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { load } from 'js-yaml';
import { computePnpmSeedKey } from './pnpm-seed-key.mjs';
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
  assert.throws(() => P.validatePnpmSeedManifest({ ...valid, generation: '0' }), /generation/);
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
  const other = P.validatePnpmSeedManifest({ ...seed.manifest, archiveSha256: 'f'.repeat(64) });
  const manifestPath = P.manifestObjectPath(seed.manifest.key);
  await otherStorage.putObject(manifestPath, Buffer.from(P.serializePnpmSeedManifest(other)));
  await assert.rejects(
    P.publishPnpmSeed({ storage: otherStorage, ...seed }),
    error => error.code === 'object_identity_mismatch'
  );
  assert.equal(await otherStorage.getObject(P.CURRENT_POINTER_PATH), null);
});

test('a later run with the same seed key reuses the existing manifest', async () => {
  const seed = validSeed('repeat', '100');
  const storage = P.createInMemorySeedStorage();
  await P.publishPnpmSeed({ storage, ...seed });
  const later = {
    archive: seed.archive,
    manifest: {
      ...seed.manifest,
      sourceSha: 'b'.repeat(40),
      generation: '200',
    },
  };
  const result = await P.publishPnpmSeed({ storage, ...later });
  assert.deepEqual(
    [result.published, result.reason, result.generation],
    [false, 'already_current', '100']
  );
  const pointer = JSON.parse((await storage.getObject(P.CURRENT_POINTER_PATH)).body.toString());
  assert.equal(pointer.generation, '100');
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
  const { key } = older.manifest;
  const stale = { version: 1, key, generation: '5' };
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
  assert.match(result.stdout, /"published":true/);
});

test('seed publish prepare has no cloud permission, secret, cache, or mirror', () => {
  const prepare = WORKFLOW.jobs.prepare;
  assert.deepEqual(prepare.permissions, { contents: 'read' });
  assert.equal(JSON.stringify(prepare).includes('id-token'), false);
  assert.doesNotMatch(JSON.stringify([WORKFLOW.env, prepare]), /\bsecrets\s*(?:\.|\[)/i);
  for (const [name, job] of Object.entries(WORKFLOW.jobs)) {
    const uses = (job.steps ?? []).map(step => String(step.uses ?? ''));
    assert.equal(
      uses.some(item => item.includes('/checkout@') && item.includes('actions/checkout')),
      false,
      `${name} uses Blacksmith checkout`
    );
    assert.equal(
      uses.some(item => item.startsWith('actions/cache')),
      false,
      `${name} restores no cache`
    );
    assert.equal(
      uses.some(item => item.includes('stickydisk')),
      false,
      `${name} mounts no sticky disk`
    );
    for (const step of job.steps ?? []) {
      if (String(step.uses ?? '').includes('/checkout@')) {
        assert.equal(step.env?.BLACKSMITH_VM_ID, '', `${name} disables checkout mirror`);
        assert.equal(
          step.with?.['persist-credentials'],
          false,
          `${name} drops checkout credentials`
        );
      }
    }
  }
});

test('seed publish publishes only through the checkout publisher script with fixed arguments', () => {
  const publish = WORKFLOW.jobs.publish;
  const runs = publish.steps
    .map(step => step.run)
    .filter(Boolean)
    .map(script =>
      script
        .replace(/\\\n\s*/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    );
  const commands = runs.map(script => script.replaceAll('publish-pnpm-seed.mjs', 'publisher.mjs'));
  assert.equal(
    commands.some(script => /\b(?:pnpm|npm|npx|yarn|corepack)\b/.test(script)),
    false
  );
  assert.equal(
    commands.some(script => /\binstall\b/.test(script)),
    false
  );
  const nodeCommands = commands.flatMap(script => script.match(/\bnode\b/g) ?? []);
  assert.equal(nodeCommands.length, 1);
  const command = runs.find(script => script.includes('publish-pnpm-seed.mjs'));
  assert.match(
    command,
    /node scripts\/ci\/publish-pnpm-seed\.mjs publish --manifest "\$SEED_OUT\/manifest\.json" --archive "\$SEED_OUT\/archive\.tar\.zst" --bucket kwf-ci-seed-merge-kilocode --bucket kwf-ci-seed-pr-kilocode/
  );
  assert.equal(
    publish.steps.some(step => String(step.uses ?? '').startsWith('./')),
    false,
    'no local action runs under publication authority'
  );
});

test('seed publish triggers and job gates are main only', () => {
  assert.deepEqual(WORKFLOW.on.push.branches, ['main']);
  assert.equal(WORKFLOW.on.pull_request, undefined);
  assert.equal(WORKFLOW.on.merge_group, undefined);
  assert.equal(WORKFLOW.on.workflow_dispatch !== undefined, true);
  assert.deepEqual(WORKFLOW.concurrency, {
    group: 'publish-ci-pnpm-seed',
    'cancel-in-progress': false,
  });
  for (const name of ['prepare', 'publish']) {
    const condition = String(WORKFLOW.jobs[name].if);
    assert.match(condition, /github\.repository == 'Kilo-Org\/cloud'/);
    assert.match(condition, /github\.ref == 'refs\/heads\/main'/);
    assert.match(condition, /vars\.KWF_CI_SEED_PUBLISH == '1'/);
  }
  const manifest = load(
    readFileSync(new URL('../../config/env/github.yaml', import.meta.url), 'utf8')
  );
  const binding = manifest.vars.KWF_CI_SEED_PUBLISH;
  assert.match(binding.production, /^[01]$/);
  assert.ok(binding.targets.includes('github:repo'));
  assert.match(binding.description, /first manual proof|flip to '1'/);
});
