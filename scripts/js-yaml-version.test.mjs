import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { load } from 'js-yaml';

const repoRoot = new URL('../', import.meta.url);
const readJson = path => JSON.parse(readFileSync(new URL(path, repoRoot), 'utf8'));
const readYaml = path => load(readFileSync(new URL(path, repoRoot), 'utf8'));

test('js-yaml uses the 5.6.0 workspace catalog pin everywhere', () => {
  const workspace = readYaml('pnpm-workspace.yaml');
  assert.equal(workspace.catalog['js-yaml'], '5.6.0');
  assert.equal(workspace.overrides['js-yaml'], 'catalog:');
  assert.equal(readJson('package.json').devDependencies['js-yaml'], 'catalog:');
  assert.equal(readJson('apps/web/package.json').dependencies['js-yaml'], 'catalog:');
});

test('the lockfile resolves every js-yaml consumer to 5.6.0', () => {
  const lockfile = readYaml('pnpm-lock.yaml');
  assert.ok(lockfile.packages['js-yaml@5.6.0']);
  assert.deepEqual(
    [...Object.keys(lockfile.packages), ...Object.keys(lockfile.snapshots)].filter(
      key => key.startsWith('js-yaml@') && key !== 'js-yaml@5.6.0'
    ),
    []
  );

  for (const [name, importer] of Object.entries(lockfile.importers)) {
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const entry = importer[section]?.['js-yaml'];
      if (!entry) continue;
      assert.equal(entry.version, '5.6.0', `${name} ${section}`);
      if (entry.specifier !== 'catalog:') {
        assert.equal(entry.specifier, '5.6.0', `${name} ${section}`);
      }
    }
  }

  for (const [key, snapshot] of Object.entries(lockfile.snapshots)) {
    for (const section of ['dependencies', 'optionalDependencies']) {
      const version = snapshot[section]?.['js-yaml'];
      if (version !== undefined) assert.equal(version, '5.6.0', `${key} ${section}`);
    }
  }
});
