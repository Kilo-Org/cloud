const SCOPE_FIELDS = ['runtime', 'service', 'environment'];
const ENTRY_FIELDS = [...SCOPE_FIELDS, 'source', 'destination'];
const RUNTIMES = new Set(['workers', 'vercel', 'ci']);
const ENVIRONMENTS = new Set(['production', 'staging']);
const SERVICE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SOURCE_NAME = /^[A-Z][A-Z0-9_]*$/;
const RESERVED_PREFIX = /^(?:BATCH_COPY_|M65_|INFISICAL_|ACTIONS_|VERCEL_|CLOUDFLARE_API_|CF_API_)/;
const RESERVED_NAMES = new Set([
  'CF_VERSION_METADATA',
  'CRON_SECRET',
  'GITHUB_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GH_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'MIGRATION_EXPORT_TOKEN',
]);

function dataField(record, key, error) {
  const field = Object.getOwnPropertyDescriptor(record, key);
  if (!field?.enumerable || !Object.hasOwn(field, 'value')) throw new Error(error);
  return field.value;
}

function fieldsOf(record, keys, error) {
  if (record === null || typeof record !== 'object') throw new Error(error);
  const prototype = Object.getPrototypeOf(record);
  if (
    (prototype !== Object.prototype && prototype !== null) ||
    Reflect.ownKeys(record).length !== keys.length
  ) {
    throw new Error(error);
  }
  return keys.map(key => dataField(record, key, error));
}

function listLength(rows, error) {
  if (
    !Array.isArray(rows) ||
    rows.length === 0 ||
    Reflect.ownKeys(rows).length !== rows.length + 1
  ) {
    throw new Error(error);
  }
  return rows.length;
}

function scopeKey(runtime, service, environment) {
  if (!RUNTIMES.has(runtime)) throw new Error('Invalid runtime');
  if (typeof service !== 'string' || !SERVICE_SLUG.test(service)) {
    throw new Error('Invalid service slug');
  }
  if (!ENVIRONMENTS.has(environment)) throw new Error('Invalid environment');
  return `${runtime}/${service}/${environment}`;
}

function scopeKeyOf(scope) {
  const [runtime, service, environment] = fieldsOf(scope, SCOPE_FIELDS, 'Invalid scope fields');
  return scopeKey(runtime, service, environment);
}

// Only construct from reviewed rows, never from a copy request or receipt. BATCH_COPY_ is
// reserved for adapter controls, including the writer and any separate activation credential.
export function createManifest(reviewedEntries) {
  const length = listLength(reviewedEntries, 'Invalid manifest rows');
  const scopes = new Map();
  for (let i = 0; i < length; i++) {
    const entry = dataField(reviewedEntries, i, 'Invalid manifest rows');
    const [runtime, service, environment, source, destination] = fieldsOf(
      entry,
      ENTRY_FIELDS,
      'Invalid manifest entry fields'
    );
    const key = scopeKey(runtime, service, environment);
    if (typeof source !== 'string' || !SOURCE_NAME.test(source)) {
      throw new Error('Invalid source name');
    }
    if (RESERVED_PREFIX.test(source) || RESERVED_NAMES.has(source)) {
      throw new Error('Reserved source name');
    }
    const folder = runtime === 'vercel' ? key : `${runtime}/${service}`;
    if (destination !== `/migration-temp/${folder}/${source}`) {
      throw new Error('Invalid migration destination');
    }
    let reviewed = scopes.get(key);
    if (!reviewed) {
      reviewed = new Map();
      scopes.set(key, reviewed);
    }
    if (reviewed.has(source)) throw new Error('Duplicate migration destination');
    reviewed.set(source, Object.freeze({ runtime, service, environment, source, destination }));
  }

  function reviewedScope(key) {
    const reviewed = scopes.get(key);
    if (!reviewed) throw new Error('Unreviewed copy scope');
    return reviewed;
  }

  function entriesFor(scope) {
    return [...reviewedScope(scopeKeyOf(scope)).values()];
  }

  // observedScope must come from trusted out-of-band provenance, not the receipt payload.
  function validateReceipt(expectedScope, observedScope, names) {
    const key = scopeKeyOf(expectedScope);
    const reviewed = reviewedScope(key);
    if (scopeKeyOf(observedScope) !== key) throw new Error('Receipt scope mismatch');
    const length = listLength(names, 'Invalid receipt names');
    if (length !== reviewed.size) throw new Error('Incomplete or excessive receipt names');
    const seen = new Set();
    for (let i = 0; i < length; i++) {
      const name = dataField(names, i, 'Invalid receipt names');
      if (!reviewed.has(name)) throw new Error('Unreviewed receipt name');
      if (seen.has(name)) throw new Error('Duplicate receipt name');
      seen.add(name);
    }
    return [...reviewed.keys()];
  }

  return Object.freeze({ entriesFor, validateReceipt });
}
