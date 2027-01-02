import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  SOURCE,
  buildPagesWorker,
  openPackage,
  readSource,
  sha256,
  withPinnedPackage,
} from './pinned.mjs';
import { archiveOf, goodMembers } from './test-archive.mjs';

const BUILD_ID = '0123456789ab';
const BUILD_RECEIPT = JSON.stringify({
  build_id: BUILD_ID,
  source_sha: 'abcdef0123456789',
  document_formats: ['nbformat', 'marimo'],
});
const receipt = JSON.stringify({ build_id: BUILD_ID });
const members = goodMembers.map(([name, contents]) =>
  name === 'build-receipt.json' ? [name, receipt] : [name, contents]
);

/** A source.json that pins `archive`. */
const pin = archive => ({
  repository: 'nteract/nteract',
  tag: `pages-${BUILD_ID}`,
  sha256: sha256(archive),
});

test('readSource reads the default pin or a custom manifest path', t => {
  const custom = {
    repository: 'example/example',
    tag: 'pages-abcdef012345',
    sha256: 'a'.repeat(64),
  };
  const customPath = path.join(serviceDir(t), 'source.json');
  writeFileSync(customPath, JSON.stringify(custom));

  assert.deepEqual(readSource(customPath), custom);
  assert.deepEqual(readSource(), JSON.parse(readFileSync(SOURCE, 'utf8')));
  assert.notDeepEqual(readSource(), custom);
});

test('readSource rejects invalid repository, tag, and sha256 in a custom manifest', t => {
  const dir = serviceDir(t);
  const valid = {
    repository: 'nteract/nteract',
    tag: `pages-${BUILD_ID}`,
    sha256: 'a'.repeat(64),
  };
  const cases = [
    [{ repository: 'invalid' }, /source\.json repository must be OWNER\/NAME/],
    [{ tag: 'v1.0.0' }, /source\.json tag must be pages-<build_id>/],
    [
      { sha256: 'not-a-digest' },
      /source\.json sha256 must be the archive digest, 64 lowercase hex characters/,
    ],
  ];

  for (const [index, [override, pattern]] of cases.entries()) {
    const sourcePath = path.join(dir, `invalid-${index}.json`);
    writeFileSync(sourcePath, JSON.stringify({ ...valid, ...override }));
    assert.throws(() => readSource(sourcePath), pattern);
  }
});

test('opens the pinned package and removes it afterwards', async () => {
  const archive = archiveOf(members);
  let staged;
  const result = await openPackage(archive, pin(archive), opened => {
    staged = opened.staged;
    assert.equal(opened.receipt.build_id, BUILD_ID);
    return readFileSync(path.join(staged, 'output', 'worker.js'), 'utf8');
  });
  assert.equal(result, 'export default { fetch() {} }');
  assert.equal(existsSync(staged), false);
});

test('refuses an archive the pin does not name', async () => {
  const archive = archiveOf(members);
  const source = { ...pin(archive), sha256: '0'.repeat(64) };
  await assert.rejects(
    openPackage(archive, source, () => {}),
    /but source\.json pins 0{64}/
  );
});

test('refuses a package without the output shell', async () => {
  const archive = archiveOf(members.filter(([name]) => !name.startsWith('output/')));
  await assert.rejects(
    openPackage(archive, pin(archive), () => {}),
    /The package has no output/
  );
});

test('refuses a package whose output shell lacks its configuration', async () => {
  const archive = archiveOf(members.filter(([name]) => name !== 'output/wrangler.json'));
  await assert.rejects(
    openPackage(archive, pin(archive), () => {}),
    /^Error: The package has no output\/wrangler\.json$/
  );
});

test('rejects missing required members before creating a staging directory', async t => {
  const dir = serviceDir(t);
  const archive = archiveOf(members.filter(([name]) => name !== 'output/wrangler.json'));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  try {
    await assert.rejects(
      openPackage(archive, pin(archive), () => {}),
      /^Error: The package has no output\/wrangler\.json$/
    );
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
});

test('refuses a package from another build', async () => {
  const archive = archiveOf(members);
  const source = { ...pin(archive), tag: 'pages-ba9876543210' };
  await assert.rejects(
    openPackage(archive, source, () => {}),
    /reports build 0123456789ab, not the one pages-ba9876543210 names/
  );
});

test('withPinnedPackage reads a custom pin and removes its staging directory', async t => {
  const archive = archiveOf(members);
  const source = { ...pin(archive), repository: 'example/example' };
  const sourcePath = path.join(serviceDir(t), 'source.json');
  writeFileSync(sourcePath, JSON.stringify(source));
  let staged;

  const result = await withPinnedPackage(
    writeArchive(t, archive),
    opened => {
      staged = opened.staged;
      assert.deepEqual(opened.source, source);
      assert.equal(opened.receipt.build_id, BUILD_ID);
      return readFileSync(path.join(staged, 'worker', 'index.js'), 'utf8');
    },
    sourcePath
  );

  assert.equal(result, 'export default {}');
  assert.equal(existsSync(staged), false);
});

test('withPinnedPackage rejects an archive that does not match the custom pin', async t => {
  const archive = archiveOf(members);
  const sourcePath = path.join(serviceDir(t), 'source.json');
  writeFileSync(sourcePath, JSON.stringify({ ...pin(archive), sha256: 'f'.repeat(64) }));

  await assert.rejects(
    withPinnedPackage(writeArchive(t, archive), () => {}, sourcePath),
    /but source\.json pins f{64}/
  );
});

test('withPinnedPackage reads the default pin when sourcePath is omitted', async t => {
  const archive = archiveOf(members);
  const source = readSource();
  assert.notEqual(sha256(archive), source.sha256);

  await assert.rejects(
    withPinnedPackage(writeArchive(t, archive), () => {}),
    new RegExp(`but source\\.json pins ${source.sha256}`)
  );
});

const commit = name => ({
  name,
  main: 'dist/worker/index.js',
  assets: { directory: 'dist/public', binding: 'ASSETS' },
});

const packagedConfig = JSON.stringify({
  main: 'worker/index.js',
  assets: { directory: 'public', binding: 'ASSETS' },
});

const rows = (overrides = {}) => {
  const id = overrides.build_id ?? BUILD_ID;
  const receiptJson = JSON.stringify({
    build_id: id,
    source_sha: 'abcdef0123456789',
    document_formats: ['nbformat', 'marimo'],
    ...overrides.receipt,
  });
  return goodMembers.map(([name, contents]) => {
    if (name === 'build-receipt.json') return [name, receiptJson];
    if (name === 'wrangler.json') return [name, overrides.packaged ?? packagedConfig];
    return [name, contents];
  });
};

const pinFor = (archive, id = BUILD_ID) => ({
  repository: 'nteract/nteract',
  tag: `pages-${id}`,
  sha256: sha256(archive),
});

function serviceDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'pages-build-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('buildPagesWorker reads the service pin and writes only its release files', async t => {
  const service = serviceDir(t);
  const archive = archiveOf(rows());
  const source = pinFor(archive);
  writeFileSync(path.join(service, 'source.json'), JSON.stringify(source));
  const dist = path.join(service, 'dist');
  mkdirSync(path.join(dist, 'worker'), { recursive: true });
  writeFileSync(path.join(dist, 'stale.txt'), 'old');
  writeFileSync(path.join(dist, 'worker', 'old.js'), 'old');

  const summary = await buildPagesWorker({
    service,
    committed: commit('pages-test'),
    localArchive: writeArchive(t, archive),
  });

  assert.deepEqual(summary, {
    worker: 'pages-test',
    repository: 'nteract/nteract',
    tag: `pages-${BUILD_ID}`,
    build_id: BUILD_ID,
    source_commit: 'abcdef0123456789',
    document_formats: ['nbformat', 'marimo'],
  });
  assert.deepEqual(readdirSync(dist).sort(), ['build-receipt.json', 'public', 'worker']);
  const workerFiles = readdirSync(path.join(dist, 'worker')).sort();
  assert.deepEqual(workerFiles, ['automerge.wasm', 'index.js']);
  assert.equal(existsSync(path.join(dist, 'stale.txt')), false);
  assert.equal(existsSync(path.join(dist, 'worker', 'old.js')), false);
  assert.equal(existsSync(path.join(dist, 'output')), false);
  assert.equal(existsSync(path.join(dist, 'wrangler.json')), false);
  assert.equal(readFileSync(path.join(dist, 'build-receipt.json'), 'utf8'), BUILD_RECEIPT);
  assert.equal(readFileSync(path.join(dist, 'worker', 'index.js'), 'utf8'), 'export default {}');
  assert.equal(readFileSync(path.join(dist, 'public', 'index.html'), 'utf8'), '<!doctype html>');
});

test('buildPagesWorker rejects an archive that does not match the service pin', async t => {
  const service = serviceDir(t);
  const archive = archiveOf(rows());
  writeFileSync(
    path.join(service, 'source.json'),
    JSON.stringify({ ...pinFor(archive), sha256: '0'.repeat(64) })
  );
  mkdirSync(path.join(service, 'dist'));
  writeFileSync(path.join(service, 'dist', 'keep.txt'), 'keep');

  await assert.rejects(
    buildPagesWorker({
      service,
      committed: commit('pages-test'),
      localArchive: writeArchive(t, archive),
    }),
    /but source\.json pins 0{64}/
  );
  assert.equal(readFileSync(path.join(service, 'dist', 'keep.txt'), 'utf8'), 'keep');
});

test('buildPagesWorker forwards an explicit sourcePath override', async t => {
  const service = serviceDir(t);
  const customBuildId = 'ba9876543210';
  const customArchive = archiveOf(rows({ build_id: customBuildId }));
  const customSourcePath = path.join(serviceDir(t), 'custom-source.json');
  writeFileSync(customSourcePath, JSON.stringify(pinFor(customArchive, customBuildId)));
  writeFileSync(
    path.join(service, 'source.json'),
    JSON.stringify({ ...pinFor(customArchive), sha256: '0'.repeat(64) })
  );

  const summary = await buildPagesWorker({
    service,
    committed: commit('pages-test'),
    localArchive: writeArchive(t, customArchive),
    sourcePath: customSourcePath,
  });

  assert.equal(summary.tag, `pages-${customBuildId}`);
  assert.equal(summary.build_id, customBuildId);
  assert.equal(
    JSON.parse(readFileSync(path.join(service, 'dist', 'build-receipt.json'), 'utf8')).build_id,
    customBuildId
  );
});

test('buildPagesWorker rejects config drift before changing dist', async t => {
  const service = serviceDir(t);
  const archive = archiveOf(rows());
  writeFileSync(path.join(service, 'source.json'), JSON.stringify(pinFor(archive)));
  const dist = path.join(service, 'dist');
  mkdirSync(dist);
  writeFileSync(path.join(dist, 'existing.txt'), 'keep');

  await assert.rejects(
    buildPagesWorker({
      service,
      committed: { ...commit('pages-test'), main: 'dist/worker/other.js' },
      localArchive: writeArchive(t, archive),
    }),
    /main in wrangler\.jsonc differs/
  );
  assert.equal(existsSync(path.join(dist, 'existing.txt')), true);
  assert.equal(readFileSync(path.join(dist, 'existing.txt'), 'utf8'), 'keep');
});

function writeArchive(t, archive) {
  const dir = serviceDir(t);
  const file = path.join(dir, 'package.tar.gz');
  writeFileSync(file, archive);
  return file;
}
