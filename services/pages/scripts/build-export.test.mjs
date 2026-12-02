import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportConfig } from './build-export.mjs';

const committed = {
  $schema: 'node_modules/wrangler/config-schema.json',
  name: 'pages-dev',
  account_id: 'account',
  main: 'dist/worker/index.js',
  no_bundle: true,
  assets: { directory: 'dist/public', binding: 'ASSETS' },
  durable_objects: { bindings: [{ name: 'PAGES', class_name: 'Page' }] },
  vars: { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: 'https://pages-dev.kiloapps.io' },
};

test('the export config keeps the deployment and adds only the no-bundle module rule', () => {
  const config = exportConfig(committed);
  assert.equal(config.main, 'dist/worker/export-wrapper.mjs');
  assert.equal(config.no_bundle, true);
  assert.equal(config.assets.directory, 'dist/public');
  assert.equal(config.$schema, undefined);
  assert.deepEqual(config.rules, [
    {
      type: 'ESModule',
      globs: [
        'dist/worker/index.js',
        'dist/worker/secret-export.mjs',
        'dist/worker/infisical-writer.mjs',
      ],
    },
  ]);
  assert.equal(config.name, 'pages-dev');
  assert.equal(config.vars.NOTEBOOK_CLOUD_PUBLIC_ORIGIN, 'https://pages-dev.kiloapps.io');
  assert.deepEqual(config.durable_objects, committed.durable_objects);
});

test('the export config does not mutate the committed config', () => {
  const before = structuredClone(committed);
  exportConfig(committed);
  assert.deepEqual(committed, before);
});
