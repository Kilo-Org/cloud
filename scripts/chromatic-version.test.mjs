import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { load } from 'js-yaml';

const repoRoot = new URL('../', import.meta.url);
const readJson = path => JSON.parse(readFileSync(new URL(path, repoRoot), 'utf8'));
const readYaml = path => load(readFileSync(new URL(path, repoRoot), 'utf8'));

test('apps/storybook pins chromatic at 18.19.1', () => {
  const manifest = readJson('apps/storybook/package.json');
  assert.equal(manifest.devDependencies.chromatic, '18.19.1');
});

test('the lockfile resolves apps/storybook chromatic to 18.19.1', () => {
  const lockfile = readYaml('pnpm-lock.yaml');
  const entry = lockfile.importers['apps/storybook']?.devDependencies?.chromatic;
  assert.ok(entry, 'apps/storybook chromatic importer entry');
  assert.equal(entry.specifier, '18.19.1');
  assert.match(entry.version, /^18\.19\.1(?:\(|$)/);
  assert.ok(lockfile.packages['chromatic@18.19.1']);
  assert.deepEqual(
    [...Object.keys(lockfile.packages), ...Object.keys(lockfile.snapshots)].filter(key =>
      /^chromatic@17\.5\.0(?:\(|$)/.test(key)
    ),
    []
  );
});
