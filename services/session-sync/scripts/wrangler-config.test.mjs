import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'jsonc-parser';
import { rateLimitPolicies } from './perf-common.mjs';
import { requiredStagingSecretBindings } from './perf-identity.mjs';

const packageDir = fileURLToPath(new URL('..', import.meta.url));
const TENANT_QUOTA_VARS = [
  'USER_TENANT_SESSIONS',
  'USER_TENANT_BYTES',
  'ORGANIZATION_TENANT_SESSIONS',
  'ORGANIZATION_TENANT_BYTES',
];
const PRODUCTION_KEYS = [
  '$schema',
  'name',
  'account_id',
  'main',
  'compatibility_date',
  'compatibility_flags',
  'workers_dev',
  'preview_urls',
  'dev',
  'rules',
  'observability',
  'logpush',
  'routes',
  'vars',
  'services',
  'ratelimits',
  'analytics_engine_datasets',
  'hyperdrive',
  'durable_objects',
  'migrations',
  'r2_buckets',
  'env',
];
const LOCAL_KEYS = [
  'name',
  'logpush',
  'workers_dev',
  'routes',
  'services',
  'vars',
  'ratelimits',
  'analytics_engine_datasets',
  'hyperdrive',
  'durable_objects',
  'r2_buckets',
];
const TEST_KEYS = [
  '$schema',
  'name',
  'main',
  'compatibility_date',
  'compatibility_flags',
  'rules',
  'vars',
  'ratelimits',
  'hyperdrive',
  'durable_objects',
  'migrations',
  'r2_buckets',
];

function readConfig(name) {
  const errors = [];
  const config = parse(readFileSync(join(packageDir, name), 'utf8'), errors, {
    allowTrailingComma: true,
  });
  assert.deepEqual(errors, [], `${name} must parse without JSONC errors`);
  return config;
}

function readCanonicalPolicies() {
  const table = JSON.parse(readFileSync(join(packageDir, 'src/rate-limit-policies.json'), 'utf8'));
  assert(
    Number.isInteger(table.periodSeconds) && table.periodSeconds > 0,
    'periodSeconds must be a positive integer'
  );
  assert(
    Number.isInteger(table.blockRequests) && table.blockRequests > 0,
    'blockRequests must be a positive integer'
  );
  return table;
}

function expectedPolicies(table) {
  return table.policies.map(({ name, limit }) => ({ name, limit, period: table.periodSeconds }));
}

function policy(config) {
  return config.ratelimits.map(({ name, simple }) => ({
    name,
    limit: simple.limit,
    period: simple.period,
  }));
}

function assertKeys(value, expected, label) {
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    `${label} top-level keys must match the explicit allowlist`
  );
}

function assertVarsDelta(actual, productionVars, { label, omitted, added, overridden }) {
  const productionNames = Object.keys(productionVars);
  assert.deepEqual(
    productionNames.filter(key => !(key in actual)),
    omitted,
    `${label} vars omissions must match the explicit allowlist`
  );
  assert.deepEqual(
    Object.keys(actual).filter(key => !(key in productionVars)),
    added,
    `${label} vars additions must match the explicit allowlist`
  );
  assert.deepEqual(
    Object.keys(actual).filter(key => key in productionVars && actual[key] !== productionVars[key]),
    Object.keys(overridden),
    `${label} vars overrides must match the explicit allowlist`
  );
  for (const [key, value] of Object.entries(overridden)) {
    assert.equal(actual[key], value);
  }
  for (const key of productionNames) {
    if (key in actual && !(key in overridden)) {
      assert.equal(actual[key], productionVars[key]);
    }
  }
  for (const key of added) {
    assert.equal(typeof actual[key], 'string', `${label} ${key} must be a string`);
    assert(actual[key].length > 0, `${label} ${key} must be non-empty`);
  }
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
  const table = readCanonicalPolicies();
  const expected = expectedPolicies(table);
  const production = readConfig('wrangler.jsonc');
  const local = production.env.local;
  const testConfig = readConfig('wrangler.test.jsonc');

  const bindings = production.durable_objects.bindings;
  assert.deepEqual(local.durable_objects.bindings, bindings);
  assert.deepEqual(testConfig.durable_objects.bindings, bindings);
  assert.deepEqual(testConfig.migrations, production.migrations);
  if (local.migrations !== undefined) assert.deepEqual(local.migrations, production.migrations);

  assert.equal(expected.length, 5, 'Canonical rate-limit table must define five policies');
  assert.deepEqual(policy(production), expected);
  assert.deepEqual(policy(local), expected);
  assert.deepEqual(policy(testConfig), expected, 'Limiter policies must match production');

  const request = table.policies.find(({ name }) => name === 'USER_REQUEST_LIMITER');
  const block = table.policies.find(({ name }) => name === 'USER_DATA_BLOCK_LIMITER');
  assert(request && block, 'Canonical table must define request and block user policies');
  assert.equal(
    block.limit * table.blockRequests,
    request.limit,
    'USER_DATA_BLOCK_LIMITER.limit * blockRequests must equal USER_REQUEST_LIMITER.limit'
  );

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

test('perf limiter policies derive from the canonical table', () => {
  const table = readCanonicalPolicies();
  const expected = expectedPolicies(table);
  assert.deepEqual(rateLimitPolicies, expected);
  assert(Object.isFrozen(rateLimitPolicies));
});

test('README Request admission table matches the canonical limiter policies', () => {
  const table = readCanonicalPolicies();
  const expected = expectedPolicies(table);
  const readme = readFileSync(join(packageDir, 'README.md'), 'utf8');
  const sectionMatch = /^### Request admission[ \t]*$([\s\S]*?)(?=^#{2,3} )/m.exec(readme);
  assert(sectionMatch, 'README.md must contain a Request admission section');
  const section = sectionMatch[1];

  const header = /^\|\s*Binding\s*\|\s*Key\s*\|\s*Default per (\d+) seconds\s*\|\s*$/m.exec(
    section
  );
  assert(header, 'Request admission table must declare its period header');
  assert.equal(Number(header[1]), table.periodSeconds);

  const admissionRow = /^\|\s*`([A-Z0-9_]+)`\s*\|[^|\n]*\|\s*([\d,]+)(?:\s+blocks)?\s*\|/gm;
  const rows = [...section.matchAll(admissionRow)].map(([, name, limit]) => ({
    name,
    limit: Number(limit.replaceAll(',', '')),
  }));
  assert.deepEqual(
    rows,
    expected.map(({ name, limit }) => ({ name, limit })),
    'Request admission rows must match the canonical policy order and limits'
  );

  const retryAfter = [...section.matchAll(/`Retry-After: (\d+)`/g)].map(([, seconds]) =>
    Number(seconds)
  );
  assert(retryAfter.length > 0, 'Request admission section must document Retry-After');
  for (const seconds of retryAfter) {
    assert.equal(seconds, table.periodSeconds, 'README Retry-After must match the policy period');
  }
});

test('runtime settings and bindings align across production, local, and test configs', () => {
  const production = readConfig('wrangler.jsonc');
  const local = production.env.local;
  const testConfig = readConfig('wrangler.test.jsonc');

  assertKeys(production, PRODUCTION_KEYS, 'wrangler.jsonc');
  assertKeys(local, LOCAL_KEYS, 'wrangler.jsonc env.local');
  assertKeys(testConfig, TEST_KEYS, 'wrangler.test.jsonc');

  assert.deepEqual(Object.keys(production.env), ['local']);
  assert.equal(testConfig.env, undefined);

  assert.equal(production.$schema, 'node_modules/wrangler/config-schema.json');
  assert.equal(testConfig.$schema, production.$schema);
  assert.equal(production.main, 'src/index.ts');
  assert.equal(testConfig.main, production.main);
  assert.equal(production.compatibility_date, '2026-05-15');
  assert.equal(testConfig.compatibility_date, production.compatibility_date);

  const extraFlags = testConfig.compatibility_flags.filter(
    flag => !production.compatibility_flags.includes(flag)
  );
  assert.deepEqual(extraFlags, ['service_binding_extra_handlers']);
  assert.deepEqual(
    production.compatibility_flags,
    testConfig.compatibility_flags.filter(flag => flag !== 'service_binding_extra_handlers')
  );
  assert.deepEqual(testConfig.rules, production.rules);

  assert.equal(production.workers_dev, false);
  assert.equal(local.workers_dev, production.workers_dev);
  assert.equal(testConfig.workers_dev, undefined);
  assert.equal(production.logpush, true);
  assert.equal(local.logpush, production.logpush);
  assert.equal(testConfig.logpush, undefined);
  assert.equal(production.preview_urls, false);
  assert.deepEqual(production.routes, [
    { pattern: 'session-sync.kiloapps.io', zone_name: 'kiloapps.io', custom_domain: true },
  ]);
  assert.deepEqual(local.routes, []);
  assert.equal(testConfig.routes, undefined);
  assert.deepEqual(production.observability, {
    enabled: true,
    logs: { enabled: true, invocation_logs: false },
    traces: { enabled: false },
  });
  assert.equal(local.observability, undefined);
  assert.equal(testConfig.observability, undefined);

  assert.deepEqual(production.analytics_engine_datasets, [
    { binding: 'SESSION_SYNC_METRICS', dataset: 'session_sync_metrics' },
  ]);
  assert.deepEqual(local.analytics_engine_datasets, production.analytics_engine_datasets);
  assert.equal(testConfig.analytics_engine_datasets, undefined);

  const services = entries =>
    Object.fromEntries(entries.map(service => [service.binding, service]));
  const productionServices = services(production.services);
  const localServices = services(local.services);
  assert.deepEqual(Object.keys(productionServices).sort(), [
    'CLOUD_AGENT_SYNC_AUTH',
    'STS',
    'UTS_FEED',
    'UTS_TICKETS',
  ]);
  assert.deepEqual(Object.keys(localServices).sort(), [
    'CLOUD_AGENT_SYNC_AUTH',
    'UTS_FEED',
    'UTS_TICKETS',
  ]);
  assert.equal(testConfig.services, undefined);
  assert.deepEqual(
    Object.keys(productionServices).filter(binding => !(binding in localServices)),
    ['STS']
  );
  for (const [binding, localService] of Object.entries(localServices)) {
    const productionService = productionServices[binding];
    assert.deepEqual(Object.keys(localService).sort(), Object.keys(productionService).sort());
    assert.notEqual(
      localService.service,
      productionService.service,
      `${binding} must use a non-production service name locally`
    );
    assert.equal(localService.entrypoint, productionService.entrypoint);
    if (productionService.props?.caller === undefined) {
      assert.equal(localService.props, undefined);
    } else {
      assert.equal(productionService.props.caller, production.name);
      assert.equal(localService.props?.caller, local.name);
    }
  }

  for (const [label, entries] of [
    ['production', production.hyperdrive],
    ['local', local.hyperdrive],
    ['test', testConfig.hyperdrive],
  ]) {
    assert.equal(entries.length, 1, `${label} must bind one Hyperdrive configuration`);
    assert.deepEqual(
      entries.map(({ binding }) => binding),
      ['HYPERDRIVE']
    );
  }
  const productionHyperdrive = production.hyperdrive[0];
  assert.deepEqual(Object.keys(productionHyperdrive).sort(), ['binding', 'id']);
  for (const [label, entry] of [
    ['local', local.hyperdrive[0]],
    ['test', testConfig.hyperdrive[0]],
  ]) {
    assert.deepEqual(Object.keys(entry).sort(), ['binding', 'id', 'localConnectionString']);
    assert.notEqual(
      entry.id,
      productionHyperdrive.id,
      `${label} Hyperdrive ID must not be a production ID`
    );
    assert.equal(typeof entry.localConnectionString, 'string');
    assert(entry.localConnectionString.length > 0);
  }
  assert.notEqual(local.hyperdrive[0].id, testConfig.hyperdrive[0].id);

  for (const [label, buckets] of [
    ['production', production.r2_buckets],
    ['local', local.r2_buckets],
    ['test', testConfig.r2_buckets],
  ]) {
    assert.equal(buckets.length, 1, `${label} must bind one R2 bucket`);
    assert.deepEqual(
      buckets.map(({ binding }) => binding),
      ['SESSION_SYNC_R2']
    );
    assert.deepEqual(Object.keys(buckets[0]).sort(), ['binding', 'bucket_name']);
  }
  const productionBucket = production.r2_buckets[0].bucket_name;
  const localBucket = local.r2_buckets[0].bucket_name;
  const testBucket = testConfig.r2_buckets[0].bucket_name;
  assert.notEqual(localBucket, productionBucket);
  assert.notEqual(testBucket, productionBucket);
  assert.notEqual(localBucket, testBucket);

  assert.deepEqual(production.vars, {
    ENVIRONMENT: 'production',
    STS_ENVIRONMENT: 'production',
    STS_RESOURCE_ORIGIN: 'https://session-sync.kiloapps.io',
  });
  assertVarsDelta(local.vars, production.vars, {
    label: 'env.local',
    omitted: ['STS_ENVIRONMENT', 'STS_RESOURCE_ORIGIN'],
    added: ['SESSION_SYNC_LOCAL_SECRET_BINDINGS'],
    overridden: { ENVIRONMENT: 'development' },
  });
  assertVarsDelta(testConfig.vars, production.vars, {
    label: 'wrangler.test.jsonc',
    omitted: ['STS_ENVIRONMENT', 'STS_RESOURCE_ORIGIN'],
    added: ['STS_BROKER_CALLER_HMAC_KEY'],
    overridden: { ENVIRONMENT: 'development' },
  });
});

function readCompiledSessionSyncPolicySecrets() {
  const path = join(packageDir, '../sts/src/policy/compiled.generated.json');
  return parse(readFileSync(path, 'utf8'))['session-sync.yaml'].secrets;
}

function readDevVarsExampleNames() {
  return readFileSync(join(packageDir, '.dev.vars.example'), 'utf8')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
    .map(line => line.split('=')[0]);
}

test('staging secret bindings, dev vars example, and STS policy share canonical secrets', () => {
  const canonical = [...readCompiledSessionSyncPolicySecrets()].sort();
  assert.deepEqual([...requiredStagingSecretBindings].sort(), canonical);
  assert.deepEqual(readDevVarsExampleNames().sort(), canonical);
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
