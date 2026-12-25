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

test('apps/storybook pins the Storybook family at 11.0.5 with its override', () => {
  const manifest = readJson('apps/storybook/package.json');
  const workspace = readYaml('pnpm-workspace.yaml');
  for (const name of ['storybook', '@storybook/addon-docs', '@storybook/nextjs']) {
    assert.equal(manifest.devDependencies[name], '11.0.5', name);
  }
  assert.equal(manifest.devDependencies['@chromatic-com/storybook'], '5.2.1');
  assert.equal(workspace.overrides.storybook, '11.0.5');
});

test('the lockfile resolves the apps/storybook Storybook family to 11.0.5', () => {
  const lockfile = readYaml('pnpm-lock.yaml');
  const devDependencies = lockfile.importers['apps/storybook']?.devDependencies;
  for (const name of ['storybook', '@storybook/addon-docs', '@storybook/nextjs']) {
    const entry = devDependencies?.[name];
    assert.ok(entry, `apps/storybook ${name} importer entry`);
    assert.equal(entry.specifier, '11.0.5', name);
    assert.match(entry.version, /^11\.0\.5(?:\(|$)/, name);
    assert.ok(lockfile.packages[`${name}@11.0.5`], `${name}@11.0.5 package`);
  }
  assert.deepEqual(
    [...Object.keys(lockfile.packages), ...Object.keys(lockfile.snapshots)].filter(key =>
      /^(@storybook\/(?:addon-docs|nextjs)|storybook)@10\.6\.2(?:\(|$)/.test(key)
    ),
    []
  );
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
