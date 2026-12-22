import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { load } from 'js-yaml';

const repoRoot = new URL('../', import.meta.url);
const readJson = path => JSON.parse(readFileSync(new URL(path, repoRoot), 'utf8'));
const readYaml = path => load(readFileSync(new URL(path, repoRoot), 'utf8'));

const storybookPackages = ['@storybook/addon-docs', '@storybook/nextjs', 'storybook'];

test('apps/storybook pins Storybook 11.0.5 and Chromatic 18.19.1', () => {
  const devDependencies = readJson('apps/storybook/package.json').devDependencies;
  for (const name of storybookPackages) {
    assert.equal(devDependencies[name], '11.0.5', name);
  }
  assert.equal(devDependencies.chromatic, '18.19.1');
});

test('the workspace override pins storybook to 11.0.5', () => {
  assert.equal(readYaml('pnpm-workspace.yaml').overrides.storybook, '11.0.5');
});

test('the lockfile resolves the Storybook family to 11.0.5 and Chromatic to 18.19.1', () => {
  const lockfile = readYaml('pnpm-lock.yaml');
  assert.ok(lockfile.packages['storybook@11.0.5']);
  assert.ok(lockfile.packages['chromatic@18.19.1']);

  const staleStorybook = [
    ...Object.keys(lockfile.packages),
    ...Object.keys(lockfile.snapshots),
  ].filter(key => key.startsWith('storybook@') && !key.startsWith('storybook@11.0.5'));
  assert.deepEqual(staleStorybook, []);

  const importer = lockfile.importers['apps/storybook'].devDependencies;
  for (const name of storybookPackages) {
    assert.match(importer[name].version, /^11\.0\.5(?:\(|$)/, name);
    assert.equal(importer[name].specifier, '11.0.5', name);
  }
  assert.match(importer.chromatic.version, /^18\.19\.1(?:\(|$)/);
  assert.equal(importer.chromatic.specifier, '18.19.1');
});
