import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { load } from 'js-yaml';

const repoRoot = new URL('../', import.meta.url);
const readJson = path => JSON.parse(readFileSync(new URL(path, repoRoot), 'utf8'));
const readYaml = path => load(readFileSync(new URL(path, repoRoot), 'utf8'));

test('apps/extension pins vite at 8.4.4 with a matching workspace override', () => {
  const manifest = readJson('apps/extension/package.json');
  const workspace = readYaml('pnpm-workspace.yaml');
  assert.equal(manifest.devDependencies.vite, '8.4.4');
  assert.equal(workspace.overrides.vite, '8.4.4');
});

test('the lockfile resolves every vite consumer to 8.4.4', () => {
  const lockfile = readYaml('pnpm-lock.yaml');
  const viteVersions = [
    ...Object.keys(lockfile.packages),
    ...Object.keys(lockfile.snapshots),
  ].filter(key => /^vite@/.test(key));
  assert.ok(viteVersions.length > 0, 'vite packages present');
  for (const key of viteVersions) {
    const version = key.slice('vite@'.length).split('(')[0];
    assert.equal(version, '8.4.4', key);
  }

  const entry = lockfile.importers['apps/extension']?.devDependencies?.vite;
  assert.ok(entry, 'apps/extension vite importer entry');
  assert.equal(entry.specifier, '8.4.4');
  assert.match(entry.version, /^8\.4\.4(?:\(|$)/);
});
