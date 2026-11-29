import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { jsoncToJson } from '../../jsonc.mjs';
import {
  DEPLOY_GAPS,
  EXCLUDED_NAMES,
  EXCLUDED_PREFIX,
  EXCLUDED_SCRIPT,
  EXPORT_WORKERS,
  classifyScripts,
  storeSources,
  workerSources,
} from './export-coverage.mjs';
import { EXPORT_CRONS } from './worker-exporter.mjs';

const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const readConfig = folder =>
  JSON.parse(jsoncToJson(readFileSync(join(root, folder, 'wrangler.jsonc'), 'utf8')));

test('the exclusion list is short and explicit', () => {
  assert.deepEqual(EXCLUDED_NAMES, [
    'MIGRATION_EXPORT_TOKEN',
    'BATCH_COPY_DEPLOYMENT',
    'BATCH_COPY_ACTIVATION',
    'BATCH_COPY_SOURCES',
  ]);
  // Token-service scripts: any name starting `sts` or `uts`.
  for (const script of ['sts', 'sts-staging', 'stsx', 'uts', 'uts-feed', 'utsav']) {
    assert.match(script, EXCLUDED_SCRIPT);
  }
  for (const script of ['usage-ingest', 'session-sync', 'kilo-sts', 'bouncer']) {
    assert.doesNotMatch(script, EXCLUDED_SCRIPT);
  }
  for (const name of ['STS_KEY_SET_CACHE_KEY', 'UTS_ANYTHING']) assert.match(name, EXCLUDED_PREFIX);
  for (const name of ['STSX_KEY', 'MY_STS_KEY', 'sts_lower', 'UTSAV']) {
    assert.doesNotMatch(name, EXCLUDED_PREFIX);
  }
});

test('copies secret_text and keeps data-encryption keys; reports unsupported names as gaps', () => {
  const sources = workerSources('kilo-mcp', [
    { name: 'NEXTAUTH_SECRET', type: 'secret_text' },
    { name: 'BYOK_ENCRYPTION_KEY', type: 'secret_text' },
    { name: 'GITHUB_TOKEN', type: 'secret_text' },
    { name: 'MIGRATION_EXPORT_TOKEN', type: 'secret_text' },
    { name: 'STS_KEY_SET_CACHE_KEY', type: 'secret_text' },
    { name: 'SIGNING', type: 'secret_key' },
    { name: 'bad-name', type: 'secret_text' },
  ]);
  assert.deepEqual(sources.names, ['BYOK_ENCRYPTION_KEY', 'GITHUB_TOKEN', 'NEXTAUTH_SECRET']);
  assert.deepEqual(sources.excluded, [
    { name: 'MIGRATION_EXPORT_TOKEN', reason: 'copy_machinery' },
    { name: 'STS_KEY_SET_CACHE_KEY', reason: 'token_service_prefix' },
    { name: 'SIGNING', reason: 'not_secret_text' },
  ]);
  assert.deepEqual(sources.gaps, [{ name: 'bad-name', reason: 'unsupported_name' }]);
  assert.deepEqual(workerSources('utsav', [{ name: 'PLAIN', type: 'secret_text' }]).excluded, [
    { name: 'PLAIN', reason: 'token_service_script' },
  ]);
});

test('Store entries: token-service entries excluded; the Store exporter never counts as a consumer', () => {
  const boundBy = new Map([
    ['SIGNER_FOR_FEED', ['uts-feed']],
    // A stale Store exporter from an earlier run must not make this look shared.
    ['STALE_SIGNER', ['stsx', 'step1-secrets-store-export']],
    ['STS_KEY_SET_CACHE_KEY', ['bouncer']],
    ['NEXTAUTH_SECRET_PROD', ['uts', 'session-ingest']],
  ]);
  const result = storeSources(
    [
      { name: 'SIGNER_FOR_FEED', scopes: ['workers'] },
      { name: 'STALE_SIGNER', scopes: ['workers'] },
      { name: 'STS_KEY_SET_CACHE_KEY', scopes: ['workers'] },
      { name: 'NEXTAUTH_SECRET_PROD', scopes: ['workers'] },
      { name: 'UNBOUND', scopes: 'workers' },
      { name: 'GATEWAY_ONLY', scopes: ['ai_gateway'] },
      { name: 'lower-dash', scopes: ['workers'] },
    ],
    boundBy
  );
  assert.deepEqual(result.names, ['NEXTAUTH_SECRET_PROD', 'UNBOUND']);
  assert.deepEqual(result.excluded, [
    { name: 'SIGNER_FOR_FEED', reason: 'token_service_script' },
    { name: 'STALE_SIGNER', reason: 'token_service_script' },
    { name: 'STS_KEY_SET_CACHE_KEY', reason: 'token_service_prefix' },
  ]);
  assert.deepEqual(result.gaps, [
    { name: 'GATEWAY_ONLY', reason: 'not_workers_scoped' },
    { name: 'lower-dash', reason: 'unsupported_name' },
  ]);
});

test('every secret_text name the export cannot copy is a gap, by script and name', () => {
  const text = name => ({ name, type: 'secret_text' });
  const coverage = classifyScripts(
    [
      { name: 'kilo-mcp', secrets: [text('A'), text('MIGRATION_EXPORT_TOKEN')], bindings: [] },
      { name: 'cloud-agent-next', secrets: [text('C')], bindings: [] },
      { name: 'kiloclaw', secrets: [text('K')], bindings: [] },
      { name: 'pages-dev', secrets: [text('bad-name'), text('P')], bindings: [] },
      { name: 'only-unsupported', secrets: [text('x-y')], bindings: [] },
      { name: 'customer-bot', secrets: [text('B')], bindings: [] },
      { name: 'usage-ingest-staging', secrets: [text('S')], bindings: [] },
      { name: 'sts', secrets: [text('T')], bindings: [] },
      {
        name: 'step1-secrets-store-export',
        secrets: [text('MIGRATION_EXPORT_TOKEN')],
        bindings: [],
      },
    ],
    {
      production: new Set(['kilo-mcp', 'cloud-agent-next', 'kiloclaw', 'pages-dev', 'sts']),
      other: new Set(['usage-ingest-staging']),
    }
  );
  assert.deepEqual(coverage.exported, [{ script: 'kilo-mcp', names: ['A'] }]);
  assert.deepEqual(coverage.gaps, [
    { script: 'cloud-agent-next', name: 'C', reason: 'custom_deploy' },
    { script: 'kiloclaw', name: 'K', reason: 'manual_deploy' },
    { script: 'pages-dev', name: 'bad-name', reason: 'unsupported_name' },
    { script: 'pages-dev', name: 'P', reason: 'no_hook' },
    { script: 'only-unsupported', name: 'x-y', reason: 'unsupported_name' },
    { script: 'customer-bot', name: 'B', reason: 'outside_repository' },
  ]);
  assert.deepEqual(coverage.excluded, [
    { script: 'kilo-mcp', name: 'MIGRATION_EXPORT_TOKEN', reason: 'copy_machinery' },
    { script: 'sts', name: 'T', reason: 'token_service_script' },
  ]);
  assert.equal(coverage.nonProduction, 1);
});

test('export Workers deploy with the plain command; every special-cased Worker is a deploy gap', () => {
  const workflow = readFileSync(join(root, '.github/workflows/deploy-workers.yml'), 'utf8');
  const special = new Set(
    [...workflow.matchAll(/matrix\.worker == '(services\/[a-z0-9-]+)'/g)].map(match => match[1])
  );
  const excludedBlock = /EXCLUDED=\(([\s\S]*?)\n\s*\)/.exec(workflow)[1];
  const manual = new Set(
    [...excludedBlock.matchAll(/^\s*(services\/[a-z0-9-]+)/gm)].map(m => m[1])
  );
  assert.ok(special.size > 0 && manual.size > 0);
  for (const { folder } of EXPORT_WORKERS) {
    assert.ok(!special.has(folder) && !manual.has(folder), folder);
  }
  for (const folder of special) assert.equal(DEPLOY_GAPS[readConfig(folder).name], 'custom_deploy');
  for (const folder of manual) assert.equal(DEPLOY_GAPS[readConfig(folder).name], 'manual_deploy');
});

test('every export Worker is a committed production config that calls the exporter itself', () => {
  assert.equal(new Set(EXPORT_WORKERS.map(({ service }) => service)).size, EXPORT_WORKERS.length);
  for (const { service, folder } of EXPORT_WORKERS) {
    assert.doesNotMatch(service, EXCLUDED_SCRIPT);
    const config = readConfig(folder);
    assert.equal(config.name, service, `${folder}/wrangler.jsonc`);
    for (const cron of config.triggers?.crons ?? []) assert.ok(!EXPORT_CRONS.includes(cron));

    const sources = [];
    const walk = dir => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.(?:ts|mts|mjs|js)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
          sources.push(readFileSync(path, 'utf8'));
        }
      }
    };
    walk(join(root, folder, 'src'));
    const call = new RegExp(`runWorkerExporter\\([^)]*'${service}'\\)`);
    assert.ok(
      sources.some(source => call.test(source)),
      `${service} must call runWorkerExporter with its own script name`
    );
  }
});
