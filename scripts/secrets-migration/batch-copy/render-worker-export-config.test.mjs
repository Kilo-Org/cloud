import assert from 'node:assert/strict';
import test from 'node:test';

import { ACCOUNT_ID } from '../runtime-copy/src/core.mjs';
import {
  renderStoreExporterConfig,
  renderWorkerCleanConfig,
  renderWorkerExportConfig,
} from './render-worker-export-config.mjs';
import { STORE_EXPORTER, exportCron } from './worker-exporter.mjs';

const NOW = Date.UTC(2026, 10, 29, 12);
const ACTIVATION = {
  batchId: 'step1-a',
  notBefore: NOW,
  expiresAt: NOW + 60 * 60_000,
  names: ['API_KEY', 'OTHER_KEY'],
};
const STORE_ID = '342a86d9e3a94da698e82d0c6e2a36f0';

const committed = (overrides = {}) =>
  `// production config\n${JSON.stringify({
    name: 'kilo-mcp',
    account_id: ACCOUNT_ID,
    main: 'src/index.ts',
    vars: { KEEP: 'yes' },
    triggers: { crons: ['0 * * * *'] },
    env: { dev: { name: 'kilo-mcp-dev', vars: { KEEP: 'dev' } } },
    ...overrides,
  })}`;

test('adds only the Worker export cron and the three pins to the committed config', () => {
  const rendered = JSON.parse(renderWorkerExportConfig(committed(), ACTIVATION, NOW));
  assert.deepEqual(rendered.triggers.crons, ['0 * * * *', exportCron('kilo-mcp')]);
  assert.equal(rendered.vars.KEEP, 'yes');
  assert.deepEqual(JSON.parse(rendered.vars.BATCH_COPY_DEPLOYMENT), {
    service: 'kilo-mcp',
    environment: 'production',
    batchId: 'step1-a',
  });
  assert.deepEqual(JSON.parse(rendered.vars.BATCH_COPY_ACTIVATION), {
    batchId: 'step1-a',
    notBefore: ACTIVATION.notBefore,
    expiresAt: ACTIVATION.expiresAt,
  });
  assert.deepEqual(JSON.parse(rendered.vars.BATCH_COPY_SOURCES), {
    folder: 'workers/kilo-mcp',
    names: ['API_KEY', 'OTHER_KEY'],
  });
  assert.deepEqual(rendered.env, { dev: { name: 'kilo-mcp-dev', vars: { KEEP: 'dev' } } });
  // The writer token is a secret set after deploy, never a rendered binding.
  assert.doesNotMatch(JSON.stringify(rendered), /MIGRATION_EXPORT_TOKEN/);
});

test('works for a config without vars or triggers', () => {
  const rendered = JSON.parse(
    renderWorkerExportConfig(committed({ vars: undefined, triggers: undefined }), ACTIVATION, NOW)
  );
  assert.deepEqual(rendered.triggers.crons, [exportCron('kilo-mcp')]);
});

test('clean writes the committed crons out, an empty list when there are none', () => {
  // Wrangler keeps a deployed cron when `triggers.crons` is omitted.
  const none = JSON.parse(renderWorkerCleanConfig(committed({ triggers: undefined })));
  assert.deepEqual(none.triggers, { crons: [] });
  const kept = JSON.parse(renderWorkerCleanConfig(committed()));
  assert.deepEqual(kept.triggers, { crons: ['0 * * * *'] });
  assert.equal(kept.vars.BATCH_COPY_SOURCES, undefined);
  assert.throws(() => renderWorkerCleanConfig(committed({ name: 'cloud-agent-next' })));
});

test('refuses non-export, foreign-account and already-armed configs', () => {
  for (const overrides of [
    { name: 'pages-dev' },
    { name: 'cloud-agent-next' },
    { name: 'sts' },
    { account_id: '0'.repeat(32) },
    { vars: { BATCH_COPY_SOURCES: 'x' } },
    { triggers: { crons: [exportCron('kilo-mcp')] } },
  ]) {
    assert.throws(() => renderWorkerExportConfig(committed(overrides), ACTIVATION, NOW));
  }
  assert.throws(() => renderWorkerExportConfig('{ not json', ACTIVATION, NOW));
});

test('refuses windows over three hours, ended windows and bad names', () => {
  const cases = [
    { expiresAt: NOW + 3 * 60 * 60_000 + 1 },
    { expiresAt: NOW - 1, notBefore: NOW - 2 },
    { batchId: 'Bad_Batch' },
    { names: [] },
    { names: ['A', 'A'] },
    { names: ['MIGRATION_EXPORT_TOKEN'] },
    { names: ['BATCH_COPY_DEPLOYMENT'] },
    { names: ['bad-name'] },
    { names: ['STS_KEY_SET_CACHE_KEY'] },
  ];
  for (const change of cases) {
    assert.throws(() => renderWorkerExportConfig(committed(), { ...ACTIVATION, ...change }, NOW));
  }
});

test('the Store exporter binds each name and has no route', () => {
  const config = JSON.parse(renderStoreExporterConfig({ storeId: STORE_ID, ...ACTIVATION }, NOW));
  assert.equal(config.name, STORE_EXPORTER);
  assert.equal(config.account_id, ACCOUNT_ID);
  assert.equal(config.main, 'store-exporter-host.mjs');
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.deepEqual(config.routes, []);
  assert.deepEqual(config.triggers, { crons: [exportCron(STORE_EXPORTER)] });
  assert.deepEqual(config.secrets_store_secrets, [
    { binding: 'API_KEY', store_id: STORE_ID, secret_name: 'API_KEY' },
    { binding: 'OTHER_KEY', store_id: STORE_ID, secret_name: 'OTHER_KEY' },
  ]);
  assert.deepEqual(JSON.parse(config.vars.BATCH_COPY_SOURCES), {
    folder: `secrets-store/${STORE_ID}`,
    names: ['API_KEY', 'OTHER_KEY'],
  });
  assert.throws(() => renderStoreExporterConfig({ storeId: 'nope', ...ACTIVATION }, NOW));
});
