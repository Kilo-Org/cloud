import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const {
  readNodeVersion,
  restoreNodeToolcache,
  saveNodeToolcache,
} = require('../.github/actions/pnpm-store/node-cache/node-cache.cjs');
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const cleanupScript = join(repoRoot, '.github/actions/pnpm-store/cleanup/cleanup.cjs');

const VERSION = '24.24.0';
const ARCH = 'x64';

const makeWorkspace = nvmrc => {
  const dir = mkdtempSync(join(tmpdir(), 'node-cache-test-'));
  if (nvmrc !== null) writeFileSync(join(dir, '.nvmrc'), `${nvmrc}\n`);
  return dir;
};

const makeToolCache = version => {
  const dir = mkdtempSync(join(tmpdir(), 'node-toolcache-test-'));
  const nodeBin = join(dir, 'node', version, ARCH, 'bin', 'node');
  mkdirSync(join(nodeBin, '..'), { recursive: true });
  writeFileSync(nodeBin, '#!/bin/sh\n');
  writeFileSync(`${join(dir, 'node', version, ARCH)}.complete`, '');
  return dir;
};

const staleCacheDir = workspace =>
  join(workspace, 'node_modules', '.pnpm-store', '.node-toolcache');

test('readNodeVersion validates .nvmrc', () => {
  const valid = makeWorkspace(VERSION);
  assert.equal(readNodeVersion(valid), VERSION);
  rmSync(valid, { recursive: true, force: true });

  for (const bad of ['v24.24.0', '24.24', 'node', '']) {
    const dir = makeWorkspace(bad);
    assert.equal(readNodeVersion(dir), null);
    rmSync(dir, { recursive: true, force: true });
  }

  const missing = makeWorkspace(null);
  assert.equal(readNodeVersion(missing), null);
  rmSync(missing, { recursive: true, force: true });
});

test('cold restore returns miss without creating toolcache', () => {
  const workspace = makeWorkspace(VERSION);
  const toolCache = mkdtempSync(join(tmpdir(), 'node-toolcache-test-'));
  assert.deepEqual(restoreNodeToolcache({ workspace, toolCache, arch: ARCH }), { status: 'miss' });
  assert.equal(existsSync(join(toolCache, 'node', VERSION, ARCH)), false);
  rmSync(workspace, { recursive: true, force: true });
  rmSync(toolCache, { recursive: true, force: true });
});

test('restore fails open on missing env and invalid .nvmrc', () => {
  const valid = makeWorkspace(VERSION);
  assert.deepEqual(restoreNodeToolcache({ workspace: valid, toolCache: undefined, arch: ARCH }), {
    status: 'skip',
  });
  assert.deepEqual(restoreNodeToolcache({ workspace: valid, toolCache: '', arch: ARCH }), {
    status: 'skip',
  });
  rmSync(valid, { recursive: true, force: true });

  const invalid = makeWorkspace('not-a-version');
  assert.deepEqual(restoreNodeToolcache({ workspace: invalid, toolCache: tmpdir(), arch: ARCH }), {
    status: 'skip',
  });
  rmSync(invalid, { recursive: true, force: true });
});

test('save on main stores toolcache and prunes stale versions', () => {
  const workspace = makeWorkspace(VERSION);
  const toolCache = makeToolCache(VERSION);
  const cacheRoot = staleCacheDir(workspace);
  const stale = join(cacheRoot, '22.11.0', ARCH);
  mkdirSync(join(stale, 'bin'), { recursive: true });
  writeFileSync(join(stale, 'bin', 'node'), 'old');

  assert.deepEqual(
    saveNodeToolcache({
      workspace,
      toolCache,
      arch: ARCH,
      ref: 'refs/heads/main',
      repository: 'Kilo-Org/cloud',
      forceSave: '0',
    }),
    { status: 'saved' }
  );
  assert.equal(existsSync(join(cacheRoot, VERSION, ARCH, 'bin', 'node')), true);
  assert.equal(existsSync(join(cacheRoot, '22.11.0')), false);

  rmSync(workspace, { recursive: true, force: true });
  rmSync(toolCache, { recursive: true, force: true });
});

test('save is skipped on pull request refs', () => {
  const workspace = makeWorkspace(VERSION);
  const toolCache = makeToolCache(VERSION);
  assert.deepEqual(
    saveNodeToolcache({
      workspace,
      toolCache,
      arch: ARCH,
      ref: 'refs/pull/1/merge',
      forceSave: '0',
    }),
    { status: 'skip' }
  );
  assert.equal(existsSync(staleCacheDir(workspace)), false);
  rmSync(workspace, { recursive: true, force: true });
  rmSync(toolCache, { recursive: true, force: true });
});

test('save skipped on PR ref can be forced', () => {
  const workspace = makeWorkspace(VERSION);
  const toolCache = makeToolCache(VERSION);
  assert.deepEqual(
    saveNodeToolcache({
      workspace,
      toolCache,
      arch: ARCH,
      ref: 'refs/pull/1/merge',
      forceSave: '1',
    }),
    { status: 'saved' }
  );
  assert.equal(existsSync(join(staleCacheDir(workspace), VERSION, ARCH, 'bin', 'node')), true);
  rmSync(workspace, { recursive: true, force: true });
  rmSync(toolCache, { recursive: true, force: true });
});

test('save reports no-source when toolcache marker is missing', () => {
  const workspace = makeWorkspace(VERSION);
  const toolCache = mkdtempSync(join(tmpdir(), 'node-toolcache-test-'));
  const binDir = join(toolCache, 'node', VERSION, ARCH, 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, 'node'), 'node');
  assert.deepEqual(
    saveNodeToolcache({
      workspace,
      toolCache,
      arch: ARCH,
      ref: 'refs/heads/main',
      repository: 'Kilo-Org/cloud',
      forceSave: '0',
    }),
    { status: 'no-source' }
  );
  rmSync(workspace, { recursive: true, force: true });
  rmSync(toolCache, { recursive: true, force: true });
});

test('warm restore creates node binary and .complete marker and is idempotent', () => {
  const workspace = makeWorkspace(VERSION);
  const savedToolCache = makeToolCache(VERSION);
  assert.deepEqual(
    saveNodeToolcache({
      workspace,
      toolCache: savedToolCache,
      arch: ARCH,
      ref: 'refs/heads/main',
      repository: 'Kilo-Org/cloud',
      forceSave: '0',
    }),
    { status: 'saved' }
  );

  const destToolCache = mkdtempSync(join(tmpdir(), 'node-toolcache-test-'));
  assert.deepEqual(restoreNodeToolcache({ workspace, toolCache: destToolCache, arch: ARCH }), {
    status: 'restored',
  });
  const dest = join(destToolCache, 'node', VERSION, ARCH);
  assert.equal(existsSync(join(dest, 'bin', 'node')), true);
  assert.equal(existsSync(`${dest}.complete`), true);
  assert.deepEqual(restoreNodeToolcache({ workspace, toolCache: destToolCache, arch: ARCH }), {
    status: 'already-present',
  });

  rmSync(workspace, { recursive: true, force: true });
  rmSync(savedToolCache, { recursive: true, force: true });
  rmSync(destToolCache, { recursive: true, force: true });
});

test('cleanup preserves .pnpm-store/.node-toolcache', () => {
  const workspace = makeWorkspace(VERSION);
  const keep = join(staleCacheDir(workspace), VERSION, ARCH);
  mkdirSync(join(keep, 'bin'), { recursive: true });
  writeFileSync(join(keep, 'bin', 'node'), 'node');
  mkdirSync(join(workspace, 'node_modules', 'some-package'), { recursive: true });
  writeFileSync(join(workspace, 'node_modules', 'some-package', 'index.js'), '');

  const result = spawnSync(process.execPath, [cleanupScript], {
    env: { ...process.env, GITHUB_WORKSPACE: workspace },
  });
  assert.equal(result.status, 0, result.stderr.toString());
  assert.equal(existsSync(join(workspace, 'node_modules', 'some-package')), false);
  assert.equal(readFileSync(join(keep, 'bin', 'node'), 'utf8'), 'node');
  rmSync(workspace, { recursive: true, force: true });
});
