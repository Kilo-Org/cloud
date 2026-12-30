import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const {
  readNodeVersion,
  restoreNodeToolcache,
  saveNodeToolcache,
} = require('../.github/actions/pnpm-store/node-cache/node-cache.cjs');
const officialChecksums = require('../.github/actions/pnpm-store/node-cache/checksums.json');
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const cleanupScript = join(repoRoot, '.github/actions/pnpm-store/cleanup/cleanup.cjs');

const VERSION = readFileSync(join(repoRoot, '.nvmrc'), 'utf8').trim();
const ARCH = 'x64';
const FILENAME = `node-v${VERSION}-linux-${ARCH}.tar.xz`;
const NODE_SCRIPT = '#!/bin/sh\nprintf "verified fixture\\n"\n';
const TARGET = { platform: 'linux', arch: ARCH };
const MAIN = { ref: 'refs/heads/main', repository: 'Kilo-Org/cloud' };

const fixture = t => {
  const root = mkdtempSync(join(tmpdir(), 'node-cache-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const toolCache = join(root, 'toolcache');
  mkdirSync(workspace);
  mkdirSync(toolCache);
  writeFileSync(join(workspace, '.nvmrc'), `${VERSION}\n`);

  const cacheRoot = join(workspace, 'node_modules', '.pnpm-store', '.node-toolcache');
  const tarballPath = join(cacheRoot, FILENAME);
  const destDir = join(toolCache, 'node', VERSION, ARCH);
  const nodeBin = join(destDir, 'bin', 'node');
  const marker = `${destDir}.complete`;
  return { root, workspace, toolCache, cacheRoot, tarballPath, destDir, nodeBin, marker };
};

const makeArchive = (root, { executable = true } = {}) => {
  const source = 'node-fixture';
  const nodeBin = join(root, source, 'bin', 'node');
  mkdirSync(dirname(nodeBin), { recursive: true });
  writeFileSync(nodeBin, NODE_SCRIPT);
  if (executable) chmodSync(nodeBin, 0o755);
  const archivePath = join(root, 'fixture.tar.xz');
  execFileSync('tar', ['-cJf', archivePath, '-C', root, source]);
  const archive = readFileSync(archivePath);
  const checksums = { [FILENAME]: createHash('sha256').update(archive).digest('hex') };
  return { archivePath, archive, checksums };
};

test('the pinned .nvmrc release has official-digest entries for Linux x64 and arm64', () => {
  for (const arch of ['x64', 'arm64']) {
    assert.match(officialChecksums[`node-v${VERSION}-linux-${arch}.tar.xz`], /^[0-9a-f]{64}$/);
  }
});

test('readNodeVersion validates .nvmrc', t => {
  const { workspace } = fixture(t);
  const nvmrc = join(workspace, '.nvmrc');
  assert.equal(readNodeVersion(workspace), VERSION);

  for (const bad of [`v${VERSION}`, '24.24', 'node', '']) {
    writeFileSync(nvmrc, bad);
    assert.equal(readNodeVersion(workspace), null);
  }

  rmSync(nvmrc);
  assert.equal(readNodeVersion(workspace), null);
});

test('cold restore leaves the toolcache empty for setup-node', t => {
  const { workspace, toolCache } = fixture(t);
  assert.deepEqual(restoreNodeToolcache({ workspace, toolCache, ...TARGET }), { status: 'miss' });
  assert.deepEqual(readdirSync(toolCache), []);
});

test('restore skips unsupported versions, platforms and architectures', t => {
  const { workspace, toolCache } = fixture(t);
  const options = { workspace, toolCache, ...TARGET };
  for (const override of [
    { checksums: {} },
    { platform: 'darwin' },
    { arch: 's390x' },
    { toolCache: '' },
  ]) {
    assert.deepEqual(restoreNodeToolcache({ ...options, ...override }), { status: 'skip' });
  }
  assert.deepEqual(readdirSync(toolCache), []);
});

test('a verified archive installs an executable Node and a completion marker', t => {
  const { root, workspace, toolCache, cacheRoot, tarballPath, nodeBin, marker } = fixture(t);
  const { archive, checksums } = makeArchive(root);
  mkdirSync(cacheRoot, { recursive: true });
  writeFileSync(tarballPath, archive);

  const options = { workspace, toolCache, checksums, ...TARGET };
  assert.deepEqual(restoreNodeToolcache(options), { status: 'restored' });
  assert.equal(execFileSync(nodeBin, { encoding: 'utf8' }), 'verified fixture\n');
  assert.equal(lstatSync(marker).isFile(), true);

  rmSync(tarballPath);
  assert.deepEqual(restoreNodeToolcache(options), { status: 'already-present' });
});

test('a one-bit change rejects and removes the archive without touching the toolcache', t => {
  const { root, workspace, toolCache, cacheRoot, tarballPath } = fixture(t);
  const { archive, checksums } = makeArchive(root);
  archive[archive.length - 1] ^= 1;
  mkdirSync(cacheRoot, { recursive: true });
  writeFileSync(tarballPath, archive);

  assert.deepEqual(restoreNodeToolcache({ workspace, toolCache, checksums, ...TARGET }), {
    status: 'tampered',
  });
  assert.deepEqual(readdirSync(cacheRoot), []);
  assert.deepEqual(readdirSync(toolCache), []);
});

test('a symlink is rejected even when its target has the correct digest', t => {
  const { root, workspace, toolCache, cacheRoot, tarballPath } = fixture(t);
  const { archivePath, archive, checksums } = makeArchive(root);
  mkdirSync(cacheRoot, { recursive: true });
  symlinkSync(archivePath, tarballPath);

  assert.deepEqual(restoreNodeToolcache({ workspace, toolCache, checksums, ...TARGET }), {
    status: 'tampered',
  });
  assert.deepEqual(readdirSync(cacheRoot), []);
  assert.deepEqual(readdirSync(toolCache), []);
  assert.deepEqual(readFileSync(archivePath), archive);
});

test('restore replaces a completed toolcache entry whose Node is not executable', t => {
  const { root, workspace, toolCache, cacheRoot, tarballPath, nodeBin, marker } = fixture(t);
  const { archive, checksums } = makeArchive(root);
  mkdirSync(cacheRoot, { recursive: true });
  writeFileSync(tarballPath, archive);
  mkdirSync(dirname(nodeBin), { recursive: true });
  writeFileSync(nodeBin, 'not executable');
  writeFileSync(marker, '');

  assert.deepEqual(restoreNodeToolcache({ workspace, toolCache, checksums, ...TARGET }), {
    status: 'restored',
  });
  assert.equal(execFileSync(nodeBin, { encoding: 'utf8' }), 'verified fixture\n');
  assert.equal(lstatSync(marker).isFile(), true);
});

test('restore does not publish an archive with a non-executable Node', t => {
  const { root, workspace, toolCache, cacheRoot, tarballPath, destDir, marker } = fixture(t);
  const { archive, checksums } = makeArchive(root, { executable: false });
  mkdirSync(cacheRoot, { recursive: true });
  writeFileSync(tarballPath, archive);

  assert.deepEqual(restoreNodeToolcache({ workspace, toolCache, checksums, ...TARGET }), {
    status: 'error',
  });
  assert.equal(existsSync(marker), false);
  assert.deepEqual(readdirSync(dirname(destDir)), []);
});

test('restore removes a broken completion marker even on a cache miss', t => {
  const { root, workspace, toolCache } = fixture(t);
  const { checksums } = makeArchive(root);
  const destDir = join(toolCache, 'node', VERSION, TARGET.arch);
  const marker = `${destDir}.complete`;
  mkdirSync(join(destDir, 'bin'), { recursive: true });
  writeFileSync(join(destDir, 'bin', 'node'), '#!/bin/sh\n', { mode: 0o644 });
  writeFileSync(marker, '');

  assert.deepEqual(restoreNodeToolcache({ workspace, toolCache, checksums, ...TARGET }), {
    status: 'miss',
  });
  assert.equal(existsSync(marker), false);
});

test('save publishes only a verified download and prunes stale regular archives without recursive deletes', async t => {
  const { root, workspace, cacheRoot, tarballPath } = fixture(t);
  const { archive, checksums } = makeArchive(root);
  mkdirSync(cacheRoot, { recursive: true });
  const staleArchive = join(cacheRoot, 'node-v22.10.0-linux-x64.tar.xz');
  writeFileSync(staleArchive, 'old archive');
  const foreignDir = join(cacheRoot, 'unrelated-dir');
  mkdirSync(foreignDir, { recursive: true });

  const urls = [];
  const options = {
    workspace,
    checksums,
    ...TARGET,
    ...MAIN,
    fetchTarball: async url => {
      urls.push(url);
      return archive;
    },
  };
  assert.deepEqual(await saveNodeToolcache(options), { status: 'saved' });
  assert.deepEqual(readFileSync(tarballPath), archive);
  assert.equal(existsSync(staleArchive), false);
  assert.equal(existsSync(foreignDir), true);

  writeFileSync(join(cacheRoot, 'node-v22.11.0-linux-x64.tar.xz'), 'old archive');
  assert.deepEqual(await saveNodeToolcache(options), { status: 'already-cached' });
  assert.deepEqual(readdirSync(cacheRoot).sort(), [FILENAME, 'unrelated-dir']);
  assert.deepEqual(urls, [`https://nodejs.org/dist/v${VERSION}/${FILENAME}`]);
});

test('save leaves the previous entry untouched and removes the rejected download', async t => {
  const { root, workspace, cacheRoot, tarballPath } = fixture(t);
  const { checksums } = makeArchive(root);
  mkdirSync(cacheRoot, { recursive: true });
  writeFileSync(tarballPath, 'previous entry');

  const options = {
    workspace,
    checksums,
    ...TARGET,
    ...MAIN,
    fetchTarball: async () => Buffer.from('not the expected archive'),
  };
  assert.deepEqual(await saveNodeToolcache(options), { status: 'checksum-mismatch' });
  assert.equal(readFileSync(tarballPath, 'utf8'), 'previous entry');
  assert.deepEqual(readdirSync(cacheRoot), [FILENAME]);
});

test('save skips ordinary PR and fork refs, and allows an explicit override', async t => {
  const { root, workspace, cacheRoot, tarballPath } = fixture(t);
  const { archive, checksums } = makeArchive(root);
  let downloads = 0;
  const options = {
    workspace,
    checksums,
    ...TARGET,
    ...MAIN,
    fetchTarball: async () => {
      downloads++;
      return archive;
    },
  };
  const pr = { ...options, ref: 'refs/pull/1/merge' };
  const fork = { ...options, repository: 'fork/cloud' };

  assert.deepEqual(await saveNodeToolcache(pr), { status: 'skip' });
  assert.deepEqual(await saveNodeToolcache(fork), { status: 'skip' });
  assert.equal(downloads, 0);
  assert.equal(existsSync(cacheRoot), false);

  assert.deepEqual(await saveNodeToolcache({ ...pr, forceSave: '1' }), { status: 'saved' });
  assert.deepEqual(readFileSync(tarballPath), archive);
});

test('save and restore leave symlinked cache directories untouched', async t => {
  const { root, workspace, toolCache, cacheRoot } = fixture(t);
  const { archive, checksums } = makeArchive(root);
  const target = join(root, 'outside');
  mkdirSync(target);
  mkdirSync(dirname(cacheRoot), { recursive: true });
  symlinkSync(target, cacheRoot);
  writeFileSync(join(target, FILENAME), archive);
  writeFileSync(join(target, 'keep'), 'do not prune');

  assert.deepEqual(restoreNodeToolcache({ workspace, toolCache, checksums, ...TARGET }), {
    status: 'error',
  });
  assert.deepEqual(await saveNodeToolcache({ workspace, checksums, ...TARGET, ...MAIN }), {
    status: 'error',
  });
  assert.deepEqual(readdirSync(toolCache), []);
  assert.equal(readFileSync(join(target, 'keep'), 'utf8'), 'do not prune');
});

const runCleanup = (workspace, env = {}) => {
  const childEnv = { ...process.env, GITHUB_WORKSPACE: workspace };
  for (const key of ['GITHUB_STATE', 'RUNNER_NAME', 'STATE_CLEANUP_MAIN_DONE'])
    delete childEnv[key];
  return spawnSync(process.execPath, [cleanupScript], {
    encoding: 'utf8',
    env: { ...childEnv, ...env },
  });
};

test('cleanup preserves the cached Node archive while removing installed packages', t => {
  const { workspace, cacheRoot, tarballPath } = fixture(t);
  mkdirSync(cacheRoot, { recursive: true });
  writeFileSync(tarballPath, 'archive bytes');
  const installedPackage = join(workspace, 'node_modules', 'some-package');
  mkdirSync(installedPackage);
  writeFileSync(join(installedPackage, 'index.js'), '');

  const result = runCleanup(workspace);
  assert.equal(result.status, 0, result.stderr?.toString());
  assert.equal(existsSync(installedPackage), false);
  assert.equal(readFileSync(tarballPath, 'utf8'), 'archive bytes');
});

test('cleanup main step records completion and resets node_modules on kwf-spot runners', t => {
  const { workspace, cacheRoot, tarballPath } = fixture(t);
  mkdirSync(cacheRoot, { recursive: true });
  writeFileSync(tarballPath, 'archive bytes');
  const installedPackage = join(workspace, 'node_modules', 'some-package');
  mkdirSync(installedPackage, { recursive: true });
  writeFileSync(join(installedPackage, 'index.js'), '');
  const stateFile = join(workspace, 'github-state');

  const result = runCleanup(workspace, {
    GITHUB_STATE: stateFile,
    RUNNER_NAME: 'kwf-spot-pre-abc',
  });

  assert.equal(result.status, 0, result.stderr?.toString());
  assert.equal(readFileSync(stateFile, 'utf8'), 'CLEANUP_MAIN_DONE=1\n');
  assert.equal(existsSync(installedPackage), false);
  assert.equal(readFileSync(tarballPath, 'utf8'), 'archive bytes');
});

test('cleanup post step skips the redundant reset on ephemeral kwf-spot runners', t => {
  const { workspace } = fixture(t);
  const installedPackage = join(workspace, 'node_modules', 'some-package');
  mkdirSync(installedPackage, { recursive: true });
  writeFileSync(join(installedPackage, 'index.js'), '');

  const result = runCleanup(workspace, {
    STATE_CLEANUP_MAIN_DONE: '1',
    RUNNER_NAME: 'kwf-spot-pre-abc',
  });

  assert.equal(result.status, 0, result.stderr?.toString());
  assert.equal(existsSync(installedPackage), true);
});

test('cleanup post step still resets node_modules on persistent or unnamed runners', t => {
  for (const runnerName of ['blacksmith-4vcpu-ubuntu-2404', 'GitHub Actions 123', undefined]) {
    const { workspace } = fixture(t);
    const installedPackage = join(workspace, 'node_modules', 'some-package');
    mkdirSync(installedPackage, { recursive: true });
    writeFileSync(join(installedPackage, 'index.js'), '');

    const result = runCleanup(workspace, {
      STATE_CLEANUP_MAIN_DONE: '1',
      ...(runnerName ? { RUNNER_NAME: runnerName } : {}),
    });

    assert.equal(result.status, 0, result.stderr?.toString());
    assert.equal(existsSync(installedPackage), false, String(runnerName));
  }
});
