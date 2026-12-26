import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { load } from 'js-yaml';

const repoRoot = new URL('../', import.meta.url);
const readJson = path => JSON.parse(readFileSync(new URL(path, repoRoot), 'utf8'));
const readYaml = path => load(readFileSync(new URL(path, repoRoot), 'utf8'));

test('google-auth-library uses the 11.4.0 workspace catalog pin everywhere', () => {
  const workspace = readYaml('pnpm-workspace.yaml');
  assert.equal(workspace.catalog['google-auth-library'], '11.4.0');
  assert.equal(workspace.overrides['google-auth-library'], 'catalog:');
  assert.equal(readJson('apps/web/package.json').dependencies['google-auth-library'], '11.4.0');
  assert.equal(
    readJson('packages/web-shared/package.json').dependencies['google-auth-library'],
    'catalog:'
  );
});

test('the lockfile resolves every google-auth-library consumer to 11.4.0', () => {
  const lockfile = readYaml('pnpm-lock.yaml');
  assert.equal(lockfile.overrides['google-auth-library'], '11.4.0');
  assert.ok(lockfile.packages['google-auth-library@11.4.0']);
  assert.deepEqual(
    [...Object.keys(lockfile.packages), ...Object.keys(lockfile.snapshots)].filter(
      key => key.startsWith('google-auth-library@') && key !== 'google-auth-library@11.4.0'
    ),
    []
  );

  for (const [name, importer] of Object.entries(lockfile.importers)) {
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const entry = importer[section]?.['google-auth-library'];
      if (!entry) continue;
      assert.equal(entry.version, '11.4.0', `${name} ${section}`);
      if (entry.specifier !== 'catalog:') {
        assert.equal(entry.specifier, '11.4.0', `${name} ${section}`);
      }
    }
  }

  for (const [key, snapshot] of Object.entries(lockfile.snapshots)) {
    for (const section of ['dependencies', 'optionalDependencies']) {
      const version = snapshot[section]?.['google-auth-library'];
      if (typeof version === 'string') {
        assert.equal(version, '11.4.0', `${key} ${section}`);
      }
    }
  }
});
