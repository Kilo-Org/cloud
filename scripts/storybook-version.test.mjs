import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { load } from 'js-yaml';

const repoRoot = new URL('../', import.meta.url);
const readJson = path => JSON.parse(readFileSync(new URL(path, repoRoot), 'utf8'));
const readYaml = path => load(readFileSync(new URL(path, repoRoot), 'utf8'));

const STORYBOOK_VERSION = '11.0.5';
const STORYBOOK_PACKAGES = ['storybook', '@storybook/addon-docs', '@storybook/nextjs'];
const STORYBOOK_KEY = /^(@storybook\/[^@]+|storybook)@([^(]+)/;
const INDEPENDENTLY_VERSIONED = new Set(['@storybook/global', '@storybook/icons']);

test('the storybook workspace and override pin the same Storybook family', () => {
  const workspace = readYaml('pnpm-workspace.yaml');
  const manifest = readJson('apps/storybook/package.json');
  assert.equal(workspace.overrides.storybook, STORYBOOK_VERSION);
  for (const name of STORYBOOK_PACKAGES) {
    assert.equal(manifest.devDependencies[name], STORYBOOK_VERSION, name);
  }
});

test('the lockfile resolves only the pinned Storybook family', () => {
  const lockfile = readYaml('pnpm-lock.yaml');
  const importer = lockfile.importers['apps/storybook'];
  for (const name of STORYBOOK_PACKAGES) {
    assert.equal(importer.devDependencies[name].specifier, STORYBOOK_VERSION, name);
    assert.ok(
      importer.devDependencies[name].version.startsWith(`${name}@${STORYBOOK_VERSION}`) ||
        importer.devDependencies[name].version.startsWith(`${STORYBOOK_VERSION}(`),
      `${name} lockfile version`
    );
  }

  assert.ok(lockfile.packages[`storybook@${STORYBOOK_VERSION}`]);
  for (const key of [...Object.keys(lockfile.packages), ...Object.keys(lockfile.snapshots)]) {
    const match = STORYBOOK_KEY.exec(key);
    if (!match || INDEPENDENTLY_VERSIONED.has(match[1])) continue;
    assert.equal(match[2], STORYBOOK_VERSION, key);
  }
});
