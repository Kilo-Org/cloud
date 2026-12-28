import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { load } from 'js-yaml';

const repoRoot = new URL('../', import.meta.url);
const readJson = path => JSON.parse(readFileSync(new URL(path, repoRoot), 'utf8'));
const readYaml = path => load(readFileSync(new URL(path, repoRoot), 'utf8'));

test('apps/web pins dependency-cruiser at 18.9.1', () => {
  assert.equal(readJson('apps/web/package.json').devDependencies['dependency-cruiser'], '18.9.1');
});

test('the lockfile resolves every dependency-cruiser consumer to 18.9.1', () => {
  const lockfile = readYaml('pnpm-lock.yaml');
  assert.ok(lockfile.packages['dependency-cruiser@18.9.1']);
  assert.deepEqual(
    [...Object.keys(lockfile.packages), ...Object.keys(lockfile.snapshots)].filter(
      key => key.startsWith('dependency-cruiser@') && key !== 'dependency-cruiser@18.9.1'
    ),
    []
  );

  for (const [name, importer] of Object.entries(lockfile.importers)) {
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const entry = importer[section]?.['dependency-cruiser'];
      if (!entry) continue;
      assert.equal(entry.version, '18.9.1', `${name} ${section}`);
      assert.equal(entry.specifier, '18.9.1', `${name} ${section}`);
    }
  }
});
