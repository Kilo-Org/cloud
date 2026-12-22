import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { load } from 'js-yaml';

const repoRoot = new URL('../', import.meta.url);
const readJson = path => JSON.parse(readFileSync(new URL(path, repoRoot), 'utf8'));
const readYaml = path => load(readFileSync(new URL(path, repoRoot), 'utf8'));

const storybookPackages = ['@storybook/addon-docs', '@storybook/nextjs', 'storybook'];
// Release-coupled packages move with the Storybook release; these two carry
// their own versions and are excluded from the stale-version scan.
const independentlyVersionedStorybookPackages = new Set(['@storybook/global', '@storybook/icons']);

const storybookVersion = '11.0.5';
const chromaticVersion = '18.19.1';

function isReleaseCoupledStorybookPackage(name) {
  return (
    name === 'storybook' ||
    (name.startsWith('@storybook/') && !independentlyVersionedStorybookPackages.has(name))
  );
}

function packageNameFromLockfileKey(key) {
  return key.startsWith('@') ? key.slice(0, key.indexOf('@', 1)) : key.slice(0, key.indexOf('@'));
}

function isPinnedVersion(specifier, version) {
  return specifier === version || specifier.startsWith(`${version}(`);
}

test('apps/storybook pins Storybook 11.0.5 and Chromatic 18.19.1', () => {
  const devDependencies = readJson('apps/storybook/package.json').devDependencies;
  for (const name of storybookPackages) {
    assert.equal(devDependencies[name], storybookVersion, name);
  }
  assert.equal(devDependencies.chromatic, chromaticVersion);
});

test('the workspace override pins storybook to 11.0.5', () => {
  assert.equal(readYaml('pnpm-workspace.yaml').overrides.storybook, storybookVersion);
});

test('the lockfile resolves the Storybook family to 11.0.5 and Chromatic to 18.19.1', () => {
  const lockfile = readYaml('pnpm-lock.yaml');
  assert.ok(lockfile.packages[`storybook@${storybookVersion}`]);
  assert.ok(lockfile.packages[`chromatic@${chromaticVersion}`]);

  const staleStorybook = [
    ...Object.keys(lockfile.packages),
    ...Object.keys(lockfile.snapshots),
  ].filter(key => {
    const name = packageNameFromLockfileKey(key);
    if (!isReleaseCoupledStorybookPackage(name)) return false;
    return !isPinnedVersion(key.slice(name.length + 1), storybookVersion);
  });
  assert.deepEqual(staleStorybook, []);

  const importer = lockfile.importers['apps/storybook'].devDependencies;
  for (const name of storybookPackages) {
    assert.match(importer[name].version, /^11\.0\.5(?:\(|$)/, name);
    assert.equal(importer[name].specifier, storybookVersion, name);
  }
  assert.match(importer.chromatic.version, /^18\.19\.1(?:\(|$)/);
  assert.equal(importer.chromatic.specifier, chromaticVersion);
});
