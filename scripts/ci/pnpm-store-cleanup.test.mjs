import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(
  new URL('../../.github/actions/pnpm-store/cleanup/cleanup.cjs', import.meta.url),
);

function createWorkspace(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'pnpm-store-cleanup-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  writeFileSync(join(workspace, 'package.json'), '{"name":"root"}\n');
  writeFileSync(join(workspace, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  writeFileSync(join(workspace, 'pnpm-workspace.yaml'), 'packages: []\n');
  mkdirSync(join(workspace, 'apps/web'), { recursive: true });
  writeFileSync(join(workspace, 'apps/web/package.json'), '{"name":"web"}\n');

  const modules = join(workspace, 'node_modules');
  mkdirSync(join(modules, '.pnpm-store'), { recursive: true });
  writeFileSync(join(modules, '.pnpm-store', 'cached'), 'store\n');
  return workspace;
}

function seedInstalledTree(workspace) {
  const modules = join(workspace, 'node_modules');
  mkdirSync(join(modules, '.pnpm', 'dep'), { recursive: true });
  writeFileSync(join(modules, '.pnpm', 'dep', 'index.js'), 'dep\n');
  writeFileSync(join(modules, '.modules.yaml'), 'hoistPattern: []\n');
  writeFileSync(join(modules, 'linked-package'), 'linked\n');
}

function runCleanup(workspace) {
  const result = spawnSync(process.execPath, [SCRIPT], {
    env: { ...process.env, GITHUB_WORKSPACE: workspace },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return result;
}

const stampPath = workspace => join(workspace, 'node_modules', '.kilo-install-stamp');

test('missing stamp resets node_modules, preserves .pnpm-store, and writes stamp', t => {
  const workspace = createWorkspace(t);
  seedInstalledTree(workspace);

  runCleanup(workspace);

  assert.equal(existsSync(join(workspace, 'node_modules', '.modules.yaml')), false);
  assert.equal(existsSync(join(workspace, 'node_modules', 'linked-package')), false);
  assert.equal(existsSync(join(workspace, 'node_modules', '.pnpm')), false);
  assert.equal(existsSync(join(workspace, 'node_modules', '.pnpm-store', 'cached')), true);
  assert.match(readFileSync(stampPath(workspace), 'utf8'), /^[0-9a-f]{64}$/);
});

test('matching stamp with .modules.yaml preserves the pre-linked tree', t => {
  const workspace = createWorkspace(t);
  runCleanup(workspace);
  seedInstalledTree(workspace);
  const stamp = readFileSync(stampPath(workspace), 'utf8');

  runCleanup(workspace);

  assert.equal(existsSync(join(workspace, 'node_modules', '.modules.yaml')), true);
  assert.equal(existsSync(join(workspace, 'node_modules', 'linked-package')), true);
  assert.equal(existsSync(join(workspace, 'node_modules', '.pnpm', 'dep', 'index.js')), true);
  assert.equal(existsSync(join(workspace, 'node_modules', '.pnpm-store', 'cached')), true);
  assert.equal(readFileSync(stampPath(workspace), 'utf8'), stamp);
});

test('changed pnpm-lock.yaml resets and updates stamp', t => {
  const workspace = createWorkspace(t);
  runCleanup(workspace);
  seedInstalledTree(workspace);
  const before = readFileSync(stampPath(workspace), 'utf8');

  writeFileSync(join(workspace, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n# changed\n');
  runCleanup(workspace);

  assert.equal(existsSync(join(workspace, 'node_modules', '.modules.yaml')), false);
  assert.equal(existsSync(join(workspace, 'node_modules', 'linked-package')), false);
  assert.equal(existsSync(join(workspace, 'node_modules', '.pnpm-store', 'cached')), true);
  assert.notEqual(readFileSync(stampPath(workspace), 'utf8'), before);
});

test('changed workspace package.json resets and updates stamp', t => {
  const workspace = createWorkspace(t);
  runCleanup(workspace);
  seedInstalledTree(workspace);
  const before = readFileSync(stampPath(workspace), 'utf8');

  writeFileSync(join(workspace, 'apps/web/package.json'), '{"name":"web","version":"1.0.0"}\n');
  runCleanup(workspace);

  assert.equal(existsSync(join(workspace, 'node_modules', '.modules.yaml')), false);
  assert.equal(existsSync(join(workspace, 'node_modules', 'linked-package')), false);
  assert.notEqual(readFileSync(stampPath(workspace), 'utf8'), before);
});

test('missing .modules.yaml fails closed and resets', t => {
  const workspace = createWorkspace(t);
  runCleanup(workspace);
  const modules = join(workspace, 'node_modules');
  mkdirSync(join(modules, '.pnpm', 'dep'), { recursive: true });
  writeFileSync(join(modules, '.pnpm', 'dep', 'index.js'), 'dep\n');
  writeFileSync(join(modules, 'linked-package'), 'linked\n');

  runCleanup(workspace);

  assert.equal(existsSync(join(modules, '.pnpm')), false);
  assert.equal(existsSync(join(modules, 'linked-package')), false);
  assert.equal(existsSync(join(modules, '.pnpm-store', 'cached')), true);
  assert.match(readFileSync(stampPath(workspace), 'utf8'), /^[0-9a-f]{64}$/);
});
