import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import * as T from './ttsc-seed.mjs';

const HEX = value => createHash('sha256').update(value).digest('hex');

function manifestFor(archive, overrides = {}) {
  return {
    version: 1,
    repository: 'Kilo-Org/cloud',
    sourceSha: 'a'.repeat(40),
    generation: '1',
    pnpmKey: 'b'.repeat(64),
    closureKey: 'c'.repeat(64),
    fallbackKey: 'd'.repeat(64),
    platform: 'linux',
    arch: 'x64',
    libc: 'glibc',
    nodeVersion: T.NODE_VERSION,
    goVersion: T.GO_VERSION,
    archiveSha256: HEX(archive),
    compressedBytes: archive.length,
    unpackedBytes: 1,
    fileCount: 1,
    ...overrides,
  };
}

test('manifest-derived archive bound rejects an oversized compressed tar stream', () => {
  const archive = zstdCompressSync(Buffer.alloc(8 * 1024 * 1024));
  const manifest = manifestFor(archive);
  assert.throws(
    () => T.validateTtscArchive(archive, manifest),
    error => error.code === 'archive_too_large'
  );
});

test('producer bounds match the KWF ttsc GCS seed limits', () => {
  assert.equal(T.MAX_COMPRESSED_BYTES, 512 * 1024 * 1024);
  assert.equal(T.MAX_UNPACKED_BYTES, 2 * 1024 * 1024 * 1024);
  assert.equal(T.MAX_FILE_COUNT, 10_000);
  const archive = zstdCompressSync(Buffer.from('plugin\n'));
  for (const [field, value] of [
    ['compressedBytes', T.MAX_COMPRESSED_BYTES + 1],
    ['unpackedBytes', T.MAX_UNPACKED_BYTES + 1],
    ['fileCount', T.MAX_FILE_COUNT + 1],
  ]) {
    assert.throws(
      () => T.validateTtscSeedManifest(manifestFor(archive, { [field]: value })),
      new RegExp(field)
    );
  }
});

test('replay container pins the KWF toolchain image, offline network, UID 1001 and read-only cache', () => {
  const closureKey = 'c'.repeat(64);
  const fallbackKey = 'd'.repeat(64);
  const directories = {
    workDir: '/scratch/work',
    storeDir: '/scratch/store',
    cacheDir: '/scratch/cache',
    corepackDir: '/scratch/corepack',
  };
  const args = T.buildReplayDockerArgs({
    ...directories,
    closureKey,
    fallbackKey,
  });
  const pair = flag => {
    const index = args.indexOf(flag);
    assert.notEqual(index, -1, flag);
    return args[index + 1];
  };
  assert.equal(args[0], 'run');
  assert.equal(pair('--network'), 'none');
  assert.equal(pair('--user'), '1001:1001');
  assert.equal(pair('--workdir'), '/work');
  assert.ok(args.includes('--pull=never'));
  assert.ok(args.includes('--cap-drop=ALL'));
  assert.ok(args.includes('--security-opt=no-new-privileges:true'));
  assert.ok(args.includes('--tmpfs=/tmp:rw,exec,nosuid,nodev,mode=1777,size=6g'));
  for (const mount of [
    '/scratch/work:/work',
    '/scratch/store:/run/kwf-seed/store',
    '/scratch/cache:/run/kwf-ttsc-cache:ro',
    '/scratch/corepack:/opt/corepack:ro',
  ]) {
    assert.ok(args.includes(mount), mount);
  }
  const envEntries = args.filter((arg, index) => index > 0 && args[index - 1] === '-e');
  assert.deepEqual(envEntries, [
    'CGO_ENABLED=0',
    'CI=true',
    'COREPACK_ENABLE_DOWNLOAD_PROMPT=0',
    'COREPACK_ENABLE_STRICT=0',
    'COREPACK_HOME=/opt/corepack',
    'GOCACHE=/tmp/go-build',
    'HOME=/tmp',
    'TMPDIR=/tmp',
    'pnpm_config_verify_deps_before_run=false',
    `KWF_TTSC_SEED_PLUGIN_KEYS=${closureKey} ${fallbackKey}`,
  ]);
  assert.equal(args[args.indexOf('--entrypoint') + 2], T.BUILD_IMAGE);
  assert.match(T.BUILD_IMAGE, /^node:24\.24\.0-trixie-slim@sha256:[0-9a-f]{64}$/);
  const script = args.at(-1);
  assert.ok(script.includes("--filter kilocode-monorepo --filter '@kilocode/harness-sdk...'"));
  assert.ok(script.includes('--ignore-pnpmfile'));
  assert.ok(
    script.includes('install --frozen-lockfile --ignore-scripts --ignore-pnpmfile --offline')
  );
  assert.ok(
    script.includes(
      'cp -r --no-preserve=ownership "$cache_dir/$candidate/plugins" node_modules/.cache/ttsc/plugins'
    )
  );
  assert.equal(script.includes('cp -a "$cache_dir'), false);
  assert.ok(script.includes('corepack pnpm --filter @kilocode/harness-sdk run build'));
  assert.ok(script.includes('test -s packages/harness-sdk/dist/index.js'));
  assert.ok(script.includes('test -s packages/harness-sdk/dist/index.d.ts'));
  assert.throws(
    () =>
      T.buildReplayDockerArgs({
        ...directories,
        closureKey,
        fallbackKey,
        image: 'node:24.24.0-trixie-slim',
      }),
    error => error.code === 'invalid_image'
  );
});

test('replay scratch guard rejects unsafe paths without deleting anything', t => {
  const repo = mkdtempSync(join(tmpdir(), 'ttsc-scratch-repo-'));
  const existing = mkdtempSync(join(tmpdir(), 'ttsc-scratch-existing-'));
  const marked = mkdtempSync(join(tmpdir(), 'ttsc-scratch-marked-'));
  const linkedTarget = mkdtempSync(join(tmpdir(), 'ttsc-scratch-target-'));
  const symlinkMarker = mkdtempSync(join(tmpdir(), 'ttsc-scratch-marker-link-'));
  const fileScratch = join(tmpdir(), `ttsc-scratch-file-${process.pid}-${Date.now()}`);
  const linkedScratch = join(tmpdir(), `ttsc-scratch-link-${process.pid}-${Date.now()}`);
  const markerTarget = join(symlinkMarker, 'marker-target');
  const runnerTemp = mkdtempSync(join(tmpdir(), 'ttsc-runner-temp-'));
  const outsideTarget = mkdtempSync(join(homedir(), 'ttsc-outside-'));
  const escapedScratch = join(runnerTemp, 'escape', 'nested');
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(existing, { recursive: true, force: true });
    rmSync(marked, { recursive: true, force: true });
    rmSync(linkedTarget, { recursive: true, force: true });
    rmSync(symlinkMarker, { recursive: true, force: true });
    rmSync(runnerTemp, { recursive: true, force: true });
    rmSync(outsideTarget, { recursive: true, force: true });
    rmSync(fileScratch, { force: true });
    rmSync(linkedScratch, { force: true });
  });
  writeFileSync(join(existing, 'keep.txt'), 'keep\n');
  writeFileSync(join(marked, T.SCRATCH_MARKER), '');
  writeFileSync(fileScratch, 'not a directory\n');
  symlinkSync(linkedTarget, linkedScratch);
  symlinkSync(outsideTarget, join(runnerTemp, 'escape'));
  writeFileSync(markerTarget, 'marker target\n');
  symlinkSync(markerTarget, join(symlinkMarker, T.SCRATCH_MARKER));
  const previousRunnerTemp = process.env.RUNNER_TEMP;
  process.env.RUNNER_TEMP = runnerTemp;
  try {
    for (const unsafe of [
      '/',
      homedir(),
      repo,
      join(repo, 'tmp-scratch'),
      runnerTemp,
      existing,
      join(tmpdir(), '..'),
      fileScratch,
      linkedScratch,
      symlinkMarker,
      escapedScratch,
    ]) {
      assert.throws(
        () => T.assertSafeScratchDir(unsafe, repo),
        error => error.code === 'invalid_scratch',
        unsafe
      );
    }
    const safe = join(tmpdir(), `kwf-ttsc-replay-${process.pid}-${Date.now()}-absent`);
    assert.equal(T.assertSafeScratchDir(safe, repo), resolve(safe));
    assert.equal(T.assertSafeScratchDir(marked, repo), resolve(marked));
    const manifest = manifestFor(Buffer.from('x'));
    assert.throws(
      () =>
        T.replayTtscSeed({
          repositoryRoot: repo,
          sourceSha: manifest.sourceSha,
          archive: Buffer.from('x'),
          manifest,
          store: join(existing, 'store'),
          corepack: join(existing, 'corepack'),
          scratch: existing,
        }),
      error => error.code === 'invalid_scratch'
    );
  } finally {
    if (previousRunnerTemp === undefined) delete process.env.RUNNER_TEMP;
    else process.env.RUNNER_TEMP = previousRunnerTemp;
  }
  assert.equal(existsSync(join(existing, 'keep.txt')), true);
  assert.equal(readFileSync(join(existing, 'keep.txt'), 'utf8'), 'keep\n');
  assert.equal(existsSync(linkedTarget), true);
  assert.equal(existsSync(markerTarget), true);
  assert.equal(existsSync(fileScratch), true);
  assert.equal(existsSync(outsideTarget), true);
});

test('replay ownership container drops capabilities while retaining chown', () => {
  const args = T.buildReplayOwnershipDockerArgs({
    image: T.BUILD_IMAGE,
    workDir: '/scratch/work',
    storeDir: '/scratch/store',
    cacheDir: '/scratch/cache',
    corepackDir: '/scratch/corepack',
  });
  const pair = flag => {
    const index = args.indexOf(flag);
    assert.notEqual(index, -1, flag);
    return args[index + 1];
  };
  assert.equal(args[0], 'run');
  assert.equal(pair('--network'), 'none');
  assert.equal(pair('--user'), '0:0');
  for (const flag of [
    '--cap-drop=ALL',
    '--cap-add=CHOWN',
    '--cap-add=FOWNER',
    '--cap-add=DAC_OVERRIDE',
    '--security-opt=no-new-privileges:true',
  ]) {
    assert.ok(args.includes(flag), flag);
  }
  for (const mount of [
    '/scratch/work:/work',
    '/scratch/store:/store',
    '/scratch/cache:/cache',
    '/scratch/corepack:/corepack',
  ]) {
    assert.ok(args.includes(mount), mount);
  }
  assert.equal(args[args.indexOf('--entrypoint') + 2], T.BUILD_IMAGE);
  assert.match(T.BUILD_IMAGE, /^node:24\.24\.0-trixie-slim@sha256:[0-9a-f]{64}$/);
  assert.ok(args.at(-1).includes('chown -R 1001:1001'));
});

test('replay store and corepack guards reject unsafe bind directories', t => {
  const repo = mkdtempSync(join(tmpdir(), 'ttsc-bind-repo-'));
  const safeStore = mkdtempSync(join(tmpdir(), 'ttsc-bind-store-'));
  const safeCorepack = mkdtempSync(join(tmpdir(), 'ttsc-bind-corepack-'));
  const runnerTemp = mkdtempSync(join(tmpdir(), 'ttsc-bind-runner-'));
  const runnerChild = join(runnerTemp, 'store');
  const file = join(tmpdir(), `ttsc-bind-file-${process.pid}-${Date.now()}`);
  const link = join(tmpdir(), `ttsc-bind-link-${process.pid}-${Date.now()}`);
  const missing = join(tmpdir(), `ttsc-bind-missing-${process.pid}-${Date.now()}`);
  mkdirSync(runnerChild);
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(safeStore, { recursive: true, force: true });
    rmSync(safeCorepack, { recursive: true, force: true });
    rmSync(runnerTemp, { recursive: true, force: true });
    rmSync(file, { force: true });
    rmSync(link, { force: true });
  });
  writeFileSync(file, 'not a directory\n');
  symlinkSync(safeStore, link);
  const previousRunnerTemp = process.env.RUNNER_TEMP;
  process.env.RUNNER_TEMP = runnerTemp;
  try {
    for (const unsafe of [
      '/',
      homedir(),
      repo,
      join(repo, 'tmp-scratch'),
      runnerTemp,
      '/etc',
      file,
      link,
      missing,
    ]) {
      assert.throws(
        () => T.assertSafeReplayDir(unsafe, repo, 'store'),
        error => error.code === 'invalid_arguments',
        unsafe
      );
    }
    assert.equal(T.assertSafeReplayDir(safeStore, repo, 'store'), resolve(safeStore));
    assert.equal(T.assertSafeReplayDir(safeCorepack, repo, 'corepack'), resolve(safeCorepack));
    assert.equal(T.assertSafeReplayDir(runnerChild, repo, 'corepack'), resolve(runnerChild));
    const manifest = manifestFor(Buffer.from('x'));
    const cases = [
      ['store', { store: '/', corepack: safeCorepack }],
      ['store', { store: homedir(), corepack: safeCorepack }],
      ['store', { store: repo, corepack: safeCorepack }],
      ['store', { store: join(repo, 'tmp-scratch'), corepack: safeCorepack }],
      ['store', { store: runnerTemp, corepack: safeCorepack }],
      ['store', { store: file, corepack: safeCorepack }],
      ['store', { store: link, corepack: safeCorepack }],
      ['store', { store: missing, corepack: safeCorepack }],
      ['corepack', { store: safeStore, corepack: '/' }],
      ['corepack', { store: safeStore, corepack: homedir() }],
      ['corepack', { store: safeStore, corepack: repo }],
      ['corepack', { store: safeStore, corepack: join(repo, 'tmp-scratch') }],
      ['corepack', { store: safeStore, corepack: runnerTemp }],
      ['corepack', { store: safeStore, corepack: file }],
      ['corepack', { store: safeStore, corepack: link }],
      ['corepack', { store: safeStore, corepack: missing }],
    ];
    for (const [name, options] of cases) {
      const scratch = join(tmpdir(), `kwf-ttsc-replay-bind-${name}-${process.pid}-${Date.now()}`);
      assert.throws(
        () =>
          T.replayTtscSeed({
            repositoryRoot: repo,
            sourceSha: manifest.sourceSha,
            archive: Buffer.from('x'),
            manifest,
            scratch,
            ...options,
          }),
        error => error.code === 'invalid_arguments',
        `${name} ${options[name]}`
      );
    }
  } finally {
    if (previousRunnerTemp === undefined) delete process.env.RUNNER_TEMP;
    else process.env.RUNNER_TEMP = previousRunnerTemp;
  }
  assert.equal(existsSync(file), true);
  assert.equal(existsSync(link), true);
});

test('replay verification rejects any ttsc plugin recompile attempt', () => {
  for (const output of [
    'ttsc: building source plugin "typia" from /work/typia\nkwf-ttsc-replay-ok\n',
    'ttsc: building plugin "typia" via "go build" failed:\nkwf-ttsc-replay-ok\n',
  ]) {
    assert.throws(
      () => T.verifyReplayResult({ status: 0, output }),
      error => error.code === 'replay_recompiled'
    );
  }
  assert.throws(
    () => T.verifyReplayResult({ status: 2, output: 'boom\n' }),
    error => error.code === 'replay_failed'
  );
  assert.throws(
    () => T.verifyReplayResult({ status: 0, output: '$ rm -rf dist\n' }),
    error => error.code === 'replay_incomplete'
  );
  assert.equal(T.verifyReplayResult({ status: 0, output: 'kwf-ttsc-replay-ok\n' }), undefined);
});

function writeExecutable(path, body) {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

async function withFakePath(bin, callback) {
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous ?? ''}`;
  try {
    return await callback();
  } finally {
    process.env.PATH = previous;
  }
}

async function archiveFailure({ tool, code, tail, fakeTar, fakeZstd }) {
  const directory = mkdtempSync(join(tmpdir(), 'ttsc-tool-fail-'));
  try {
    const bin = join(directory, 'bin');
    const repo = join(directory, 'repo');
    mkdirSync(bin);
    mkdirSync(repo);
    writeExecutable(join(bin, 'tar'), fakeTar);
    writeExecutable(join(bin, 'zstd'), fakeZstd);
    const error = await withFakePath(bin, () => T.archiveTtscPlugins(repo).catch(caught => caught));
    assert.equal(error.code, 'archive_failed');
    assert.match(error.message, new RegExp(`^${tool} exited ${code}: `));
    assert.ok(error.message.includes(tail));
    assert.ok(error.message.endsWith(tail));
    assert.ok(error.message.length < 3000);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('archive tool failures include the bounded stderr tail', async () => {
  const prefix = 'e'.repeat(3000);
  const writer = (tail, code) =>
    `#!${process.execPath}\nprocess.stderr.write(${JSON.stringify(prefix + tail)});\nprocess.exit(${code});\n`;
  await archiveFailure({
    tool: 'tar',
    code: 7,
    tail: 'TAR_FAIL_TAIL',
    fakeTar: writer('TAR_FAIL_TAIL', 7),
    fakeZstd: `#!${process.execPath}\nprocess.exit(0);\n`,
  });
  await archiveFailure({
    tool: 'zstd',
    code: 9,
    tail: 'ZSTD_FAIL_TAIL',
    fakeTar: `#!${process.execPath}\nprocess.exit(0);\n`,
    fakeZstd: writer('ZSTD_FAIL_TAIL', 9),
  });
});
