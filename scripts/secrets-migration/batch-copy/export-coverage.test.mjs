import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { jsoncToJson } from '../../jsonc.mjs';
import {
  EXCLUDED_NAMES,
  EXCLUDED_PREFIX,
  EXCLUDED_SCRIPT,
  EXPORT_WORKERS,
  classifyScripts,
  storeSources,
  workerSources,
} from './export-coverage.mjs';

const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

test('the exclusion list is short and explicit', () => {
  assert.deepEqual(EXCLUDED_NAMES, [
    'MIGRATION_EXPORT_TOKEN',
    'BATCH_COPY_DEPLOYMENT',
    'BATCH_COPY_ACTIVATION',
    'BATCH_COPY_SOURCES',
  ]);
  for (const script of ['sts', 'sts-staging', 'uts', 'uts-feed', 'uts-feed-staging']) {
    assert.match(script, EXCLUDED_SCRIPT);
  }
  for (const script of ['usage-ingest', 'session-sync', 'stsx', 'utsav', 'kilo-sts']) {
    assert.doesNotMatch(script, EXCLUDED_SCRIPT);
  }
  for (const name of ['STS_KEY_SET_CACHE_KEY', 'UTS_ANYTHING']) assert.match(name, EXCLUDED_PREFIX);
  for (const name of ['STSX_KEY', 'MY_STS_KEY', 'sts_lower', 'UTSAV']) {
    assert.doesNotMatch(name, EXCLUDED_PREFIX);
  }
});

test('copies secret_text and keeps data-encryption keys; excludes only the listed names', () => {
  const { names, excluded } = workerSources('kiloclaw', [
    { name: 'NEXTAUTH_SECRET', type: 'secret_text' },
    { name: 'AGENT_ENV_VARS_PRIVATE_KEY', type: 'secret_text' },
    { name: 'BYOK_ENCRYPTION_KEY', type: 'secret_text' },
    { name: 'GITHUB_TOKEN', type: 'secret_text' },
    { name: 'MIGRATION_EXPORT_TOKEN', type: 'secret_text' },
    { name: 'STS_KEY_SET_CACHE_KEY', type: 'secret_text' },
    { name: 'SIGNING', type: 'secret_key' },
  ]);
  assert.deepEqual(names, [
    'AGENT_ENV_VARS_PRIVATE_KEY',
    'BYOK_ENCRYPTION_KEY',
    'GITHUB_TOKEN',
    'NEXTAUTH_SECRET',
  ]);
  assert.deepEqual(excluded, [
    { name: 'MIGRATION_EXPORT_TOKEN', reason: 'copy_machinery' },
    { name: 'STS_KEY_SET_CACHE_KEY', reason: 'token_service_prefix' },
    { name: 'SIGNING', reason: 'not_secret_text' },
  ]);
  // Every secret of a token-service script, whatever its name.
  const sts = workerSources('uts-feed', [{ name: 'PLAIN_NAME', type: 'secret_text' }]);
  assert.deepEqual(sts, {
    names: [],
    excluded: [{ name: 'PLAIN_NAME', reason: 'token_service_script' }],
  });
});

test('Store entries: token-service entries excluded, shared and unbound entries kept', () => {
  const boundBy = new Map([
    ['SIGNER_FOR_FEED', ['uts-feed']],
    ['STS_KEY_SET_CACHE_KEY', ['bouncer']],
    ['NEXTAUTH_SECRET_PROD', ['uts', 'session-ingest']],
    ['BYOK_ENCRYPTION_KEY', ['llm-gateway']],
  ]);
  const result = storeSources(
    [
      { name: 'SIGNER_FOR_FEED', scopes: ['workers'] },
      { name: 'STS_KEY_SET_CACHE_KEY', scopes: ['workers'] },
      { name: 'NEXTAUTH_SECRET_PROD', scopes: ['workers'] },
      { name: 'BYOK_ENCRYPTION_KEY', scopes: ['workers'] },
      { name: 'UNBOUND', scopes: 'workers' },
      { name: 'GATEWAY_ONLY', scopes: ['ai_gateway'] },
      { name: 'lower-dash', scopes: ['workers'] },
    ],
    boundBy
  );
  assert.deepEqual(result.names, ['BYOK_ENCRYPTION_KEY', 'NEXTAUTH_SECRET_PROD', 'UNBOUND']);
  assert.deepEqual(result.excluded, [
    { name: 'SIGNER_FOR_FEED', reason: 'token_service_script' },
    { name: 'STS_KEY_SET_CACHE_KEY', reason: 'token_service_prefix' },
  ]);
  assert.deepEqual(result.gaps, [
    { name: 'GATEWAY_ONLY', reason: 'not_workers_scoped' },
    { name: 'lower-dash', reason: 'unsupported_name' },
  ]);
});

test('classifies hooked, unhooked, outside, excluded and non-production scripts', () => {
  const text = name => ({ name, type: 'secret_text' });
  const coverage = classifyScripts(
    [
      { name: 'kiloclaw', secrets: [text('A')], bindings: [] },
      { name: 'kilo-mcp', secrets: [text('MIGRATION_EXPORT_TOKEN')], bindings: [] },
      { name: 'pages-dev', secrets: [text('P')], bindings: [] },
      { name: 'audit-relay', secrets: [], bindings: [] },
      { name: 'customer-bot', secrets: [text('C')], bindings: [] },
      { name: 'usage-ingest-staging', secrets: [text('S')], bindings: [] },
      { name: 'sts', secrets: [text('K')], bindings: [] },
      {
        name: 'step1-secrets-store-export',
        secrets: [text('MIGRATION_EXPORT_TOKEN')],
        bindings: [],
      },
    ],
    {
      production: new Set(['kiloclaw', 'kilo-mcp', 'pages-dev', 'audit-relay', 'sts']),
      other: new Set(['usage-ingest-staging']),
    }
  );
  assert.deepEqual(
    coverage.hooked.map(({ script, names, controls }) => [script, names, controls]),
    [
      ['kiloclaw', ['A'], false],
      ['kilo-mcp', [], true],
    ]
  );
  assert.deepEqual(
    coverage.unhooked.map(({ script }) => script),
    ['pages-dev']
  );
  assert.deepEqual(
    coverage.outside.map(({ script }) => script),
    ['customer-bot']
  );
  assert.deepEqual(
    coverage.excluded.map(({ script }) => script),
    ['sts']
  );
  assert.equal(coverage.nonProduction, 1);
});

test('every hooked Worker is a committed production config that calls the exporter itself', () => {
  assert.equal(new Set(EXPORT_WORKERS.map(({ service }) => service)).size, EXPORT_WORKERS.length);
  for (const { service, folder } of EXPORT_WORKERS) {
    assert.doesNotMatch(service, EXCLUDED_SCRIPT);
    const config = JSON.parse(
      jsoncToJson(readFileSync(join(root, folder, 'wrangler.jsonc'), 'utf8'))
    );
    assert.equal(config.name, service, `${folder}/wrangler.jsonc`);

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
