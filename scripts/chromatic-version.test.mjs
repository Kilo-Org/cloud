import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const repoRoot = new URL('../', import.meta.url);
const readText = path => readFileSync(new URL(path, repoRoot), 'utf8');

test('apps/storybook pins chromatic at 18.19.1', () => {
  const manifest = JSON.parse(readText('apps/storybook/package.json'));
  assert.equal(manifest.devDependencies.chromatic, '18.19.1');
});

test('the lockfile resolves apps/storybook chromatic to 18.19.1', () => {
  const lockfile = readText('pnpm-lock.yaml');
  assert.match(
    lockfile,
    /\n      chromatic:\n        specifier: 18\.19\.1\n        version: 18\.19\.1\(@chromatic-com\/playwright@1\.1\.1\(@playwright\/test@1\.65\.0\)\)\n/
  );
  assert.match(lockfile, /\n  chromatic@18\.19\.1:\n/);
  assert.doesNotMatch(lockfile, /\n  chromatic@17\.5\.0[:(]/);
});
