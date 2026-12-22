import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const packageDir = fileURLToPath(new URL('..', import.meta.url));
const TENANT_QUOTA_VARS = [
  'USER_TENANT_SESSIONS',
  'USER_TENANT_BYTES',
  'ORGANIZATION_TENANT_SESSIONS',
  'ORGANIZATION_TENANT_BYTES',
];

function parseJsonc(text) {
  let stripped = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      stripped += char;
      if (char === '\\') stripped += text[++i] ?? '';
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      stripped += char;
    } else if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      stripped += '\n';
    } else if (char === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
    } else {
      stripped += char;
    }
  }
  return JSON.parse(stripped.replace(/,(\s*[}\]])/g, '$1'));
}

function readConfig(name) {
  return parseJsonc(readFileSync(join(packageDir, name), 'utf8'));
}

function policy(config) {
  return config.ratelimits.map(({ name, simple }) => ({
    name,
    limit: simple.limit,
    period: simple.period,
  }));
}

function collectKeys(value, keys, found) {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys, found);
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (keys.has(key)) found.add(key);
      collectKeys(child, keys, found);
    }
  }
  return found;
}

test('durable object bindings, migrations, and limiter policies match across configs', () => {
  const production = readConfig('wrangler.jsonc');
  const local = production.env.local;
  const testConfig = readConfig('wrangler.test.jsonc');

  const bindings = production.durable_objects.bindings;
  assert.deepEqual(local.durable_objects.bindings, bindings);
  assert.deepEqual(testConfig.durable_objects.bindings, bindings);
  assert.deepEqual(testConfig.migrations, production.migrations);
  if (local.migrations !== undefined) assert.deepEqual(local.migrations, production.migrations);

  const limits = policy(production);
  assert.deepEqual(policy(local), limits);
  assert.deepEqual(policy(testConfig), limits, 'Limiter policies must match production');

  const productionIDs = production.ratelimits.map(({ namespace_id }) => namespace_id);
  const localIDs = local.ratelimits.map(({ namespace_id }) => namespace_id);
  const testIDs = testConfig.ratelimits.map(({ namespace_id }) => namespace_id);
  for (const [name, ids] of [
    ['production', productionIDs],
    ['local', localIDs],
    ['test', testIDs],
  ]) {
    assert.equal(new Set(ids).size, ids.length, `${name} limiter namespaces must be unique`);
  }
  const deployed = new Set([...productionIDs, ...localIDs]);
  for (const id of testIDs) {
    assert(!deployed.has(id), `Test limiter namespace ${id} must not overlap production/local`);
  }
});

test('tenant quota defaults are not duplicated into Wrangler configs', () => {
  const vars = new Set(TENANT_QUOTA_VARS);
  for (const name of ['wrangler.jsonc', 'wrangler.test.jsonc']) {
    const found = collectKeys(readConfig(name), vars, new Set());
    assert.deepEqual(
      [...found],
      [],
      `${name} must rely on src/protocol.ts LIMITS instead of tenant quota literals`
    );
  }
});
