#!/usr/bin/env node
/**
 * Compares the base and head infra/self-serve/resources.auto.tfvars.json files.
 * Lists additions, rejects removed or changed entries, invalid fields or names,
 * duplicate names, and names already declared in infra/*.tf.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const COLLECTIONS = ['d1_databases', 'r2_buckets', 'kv_namespaces', 'queues'];
const RESOURCE_TYPES = {
  d1_databases: 'cloudflare_d1_database',
  r2_buckets: 'cloudflare_r2_bucket',
  kv_namespaces: 'cloudflare_workers_kv_namespace',
  queues: 'cloudflare_queue',
};
const NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const D1_JURISDICTIONS = ['eu', 'fedramp', 'us'];
const D1_LOCATIONS = ['wnam', 'enam', 'weur', 'eeur', 'apac', 'oc'];
const R2_JURISDICTIONS = ['default', 'eu', 'fedramp', 'us'];
const R2_LOCATIONS = ['apac', 'eeur', 'enam', 'weur', 'wnam', 'oc'];
const QUEUE_JURISDICTIONS = ['eu', 'us', 'fedramp'];
const RETENTION_MIN = 60;
const RETENTION_MAX = 1209600;

const ENTRY_FIELDS = {
  d1_databases: ['jurisdiction', 'primary_location_hint'],
  r2_buckets: ['jurisdiction', 'location'],
  queues: ['jurisdiction', 'message_retention_seconds'],
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseJsonStrict(text, label = 'JSON') {
  let index = 0;
  const fail = message => {
    throw new Error(`${label}: ${message}`);
  };
  const skipWhitespace = () => {
    while (index < text.length && ' \t\r\n'.includes(text[index])) index += 1;
  };
  const parseString = () => {
    const start = index;
    if (text[index] !== '"') fail(`expected string at offset ${index}`);
    index += 1;
    while (index < text.length) {
      const char = text[index];
      if (char === '\\') {
        index += 2;
        continue;
      }
      if (char === '"') {
        index += 1;
        const raw = text.slice(start, index);
        try {
          return JSON.parse(raw);
        } catch {
          return fail(`invalid string at offset ${start}`);
        }
      }
      if (char.charCodeAt(0) < 0x20) fail(`control character in string at offset ${index}`);
      index += 1;
    }
    return fail('unterminated string');
  };
  const parseNumber = () => {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(index));
    if (!match) fail(`invalid number at offset ${index}`);
    index += match[0].length;
    const value = Number(match[0]);
    if (!Number.isFinite(value)) fail(`number is not finite at offset ${index}`);
    return value;
  };
  const parseObject = () => {
    index += 1;
    const result = {};
    skipWhitespace();
    if (text[index] === '}') {
      index += 1;
      return result;
    }
    while (true) {
      skipWhitespace();
      const key = parseString();
      if (Object.prototype.hasOwnProperty.call(result, key)) {
        fail(`duplicate key ${JSON.stringify(key)}`);
      }
      skipWhitespace();
      if (text[index] !== ':') fail(`expected ':' at offset ${index}`);
      index += 1;
      Object.defineProperty(result, key, {
        value: parseValue(),
        enumerable: true,
        writable: true,
        configurable: true,
      });
      skipWhitespace();
      if (text[index] === ',') {
        index += 1;
        continue;
      }
      if (text[index] === '}') {
        index += 1;
        return result;
      }
      fail(`expected ',' or '}' at offset ${index}`);
    }
  };
  const parseArray = () => {
    index += 1;
    const result = [];
    skipWhitespace();
    if (text[index] === ']') {
      index += 1;
      return result;
    }
    while (true) {
      result.push(parseValue());
      skipWhitespace();
      if (text[index] === ',') {
        index += 1;
        continue;
      }
      if (text[index] === ']') {
        index += 1;
        return result;
      }
      fail(`expected ',' or ']' at offset ${index}`);
    }
  };
  function parseValue() {
    skipWhitespace();
    const char = text[index];
    if (char === '{') return parseObject();
    if (char === '[') return parseArray();
    if (char === '"') return parseString();
    if (char === '-' || (char >= '0' && char <= '9')) return parseNumber();
    for (const [word, value] of [
      ['true', true],
      ['false', false],
      ['null', null],
    ]) {
      if (text.startsWith(word, index)) {
        index += word.length;
        return value;
      }
    }
    return fail(`invalid JSON at offset ${index}`);
  }
  const value = parseValue();
  skipWhitespace();
  if (index !== text.length) fail(`unexpected data at offset ${index}`);
  return value;
}

function validateName(name, collection) {
  if (!NAME.test(name)) {
    throw new Error(`${collection} name ${JSON.stringify(name)} must match ${NAME.source}`);
  }
}

function validateStringOrNull(config, field, allowed, label) {
  const value = config[field];
  if (value === null) return;
  if (typeof value !== 'string') {
    throw new Error(`${label}: field ${field} must be a string or null`);
  }
  if (!allowed.includes(value)) {
    throw new Error(`${label}: field ${field} must be null or one of ${allowed.join(', ')}`);
  }
}

function validateEntry(config, collection, name) {
  const label = `${collection} entry ${JSON.stringify(name)}`;
  if (!isPlainObject(config)) throw new Error(`${label} must be an object`);
  const fields = ENTRY_FIELDS[collection];
  const keys = Object.keys(config);
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(config, field)) {
      throw new Error(`${label}: missing field ${field}`);
    }
  }
  for (const key of keys) {
    if (!fields.includes(key)) {
      throw new Error(`${label}: unsupported field ${key}`);
    }
  }
  if (collection === 'd1_databases') {
    validateStringOrNull(config, 'jurisdiction', D1_JURISDICTIONS, label);
    validateStringOrNull(config, 'primary_location_hint', D1_LOCATIONS, label);
    return JSON.stringify([config.jurisdiction, config.primary_location_hint]);
  }
  if (collection === 'r2_buckets') {
    validateStringOrNull(config, 'jurisdiction', R2_JURISDICTIONS, label);
    validateStringOrNull(config, 'location', R2_LOCATIONS, label);
    return JSON.stringify([config.jurisdiction, config.location]);
  }
  validateStringOrNull(config, 'jurisdiction', QUEUE_JURISDICTIONS, label);
  const retention = config.message_retention_seconds;
  if (
    typeof retention !== 'number' ||
    !Number.isInteger(retention) ||
    retention < RETENTION_MIN ||
    retention > RETENTION_MAX
  ) {
    throw new Error(
      `${label}: message_retention_seconds must be a whole number from ${RETENTION_MIN} to ${RETENTION_MAX}`
    );
  }
  return JSON.stringify([config.jurisdiction, retention]);
}

export function validateResources(raw, label = 'resources') {
  if (!isPlainObject(raw)) throw new Error(`${label}: top-level value must be an object`);
  for (const key of Object.keys(raw)) {
    if (!COLLECTIONS.includes(key)) {
      throw new Error(`${label}: unsupported top-level field ${key}`);
    }
  }
  const normalized = {
    d1_databases: new Map(),
    r2_buckets: new Map(),
    kv_namespaces: new Map(),
    queues: new Map(),
  };
  const seen = new Map();
  const claimName = (name, collection) => {
    if (seen.has(name)) {
      const collections = [seen.get(name), collection].sort();
      throw new Error(
        `duplicate name ${JSON.stringify(name)} declared in ${collections[0]} and ${collections[1]}`
      );
    }
    seen.set(name, collection);
  };

  for (const collection of ['d1_databases', 'r2_buckets', 'queues']) {
    if (!Object.prototype.hasOwnProperty.call(raw, collection)) continue;
    const entries = raw[collection];
    if (!isPlainObject(entries)) {
      throw new Error(`${label}: ${collection} must be an object keyed by name`);
    }
    for (const name of Object.keys(entries)) {
      validateName(name, collection);
      const canonical = validateEntry(entries[name], collection, name);
      claimName(name, collection);
      normalized[collection].set(name, canonical);
    }
  }

  if (Object.prototype.hasOwnProperty.call(raw, 'kv_namespaces')) {
    const entries = raw.kv_namespaces;
    if (!Array.isArray(entries)) {
      throw new Error(`${label}: kv_namespaces must be an array of names`);
    }
    const claimed = new Set();
    for (const name of entries) {
      if (typeof name !== 'string') {
        throw new Error(`${label}: kv_namespaces entries must be strings`);
      }
      validateName(name, 'kv_namespaces');
      if (claimed.has(name)) {
        throw new Error(`${label}: duplicate name ${JSON.stringify(name)} in kv_namespaces`);
      }
      claimed.add(name);
      claimName(name, 'kv_namespaces');
      normalized.kv_namespaces.set(name, '[]');
    }
  }

  return normalized;
}

function unescapeHclString(raw) {
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return raw;
  }
}

/** Names declared by the top-level Cloudflare root (infra/*.tf, not subdirectories). */
export function collectDeclaredNames(infraDir) {
  const names = new Set();
  if (!infraDir) return names;
  let entries;
  try {
    entries = readdirSync(resolve(infraDir), { withFileTypes: true });
  } catch {
    return names;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.tf')) continue;
    const text = readFileSync(join(resolve(infraDir), entry.name), 'utf8');
    for (const match of text.matchAll(/\b(?:name|title|queue_name)\s*=\s*"((?:\\.|[^"\\])*)"/g)) {
      names.add(unescapeHclString(match[1]));
    }
    for (const match of text.matchAll(/^\s*"((?:\\.|[^"\\])*)"\s*=/gm)) {
      names.add(unescapeHclString(match[1]));
    }
  }
  return names;
}

export function checkSelfServeDiff({ baseText, headText, declaredNames = new Set() }) {
  let base;
  let head;
  try {
    base = validateResources(parseJsonStrict(baseText, 'Base file'), 'Base file');
  } catch (error) {
    return { ok: false, additions: [], error: error.message };
  }
  try {
    head = validateResources(parseJsonStrict(headText, 'Head file'), 'Head file');
  } catch (error) {
    return { ok: false, additions: [], error: error.message };
  }

  const errors = [];
  const additions = [];
  for (const collection of COLLECTIONS) {
    const baseMap = base[collection];
    const headMap = head[collection];
    for (const name of baseMap.keys()) {
      if (!headMap.has(name)) {
        errors.push(`Removed ${collection} entry ${JSON.stringify(name)}`);
      } else if (baseMap.get(name) !== headMap.get(name)) {
        errors.push(`Changed ${collection} entry ${JSON.stringify(name)}`);
      }
    }
    for (const name of headMap.keys()) {
      if (declaredNames.has(name)) {
        errors.push(`Name ${JSON.stringify(name)} is already declared in infra/*.tf`);
      }
      if (!baseMap.has(name)) additions.push({ collection, name });
    }
  }

  if (errors.length > 0) {
    return { ok: false, additions: [], error: errors.join('; ') };
  }

  additions.sort((left, right) => {
    const leftKey = `${left.collection}\u0000${left.name}`;
    const rightKey = `${right.collection}\u0000${right.name}`;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  return { ok: true, additions, error: null };
}

export function formatAdditions(additions) {
  if (additions.length === 0) return 'No self-serve resource additions.';
  const lines = [`Self-serve resource additions (${additions.length}):`];
  for (const { collection, name } of additions) {
    lines.push(`+ ${RESOURCE_TYPES[collection]}.self_serve[${JSON.stringify(name)}] (create)`);
  }
  return lines.join('\n');
}

function usage() {
  console.error(
    'Usage: node infra/scripts/check-self-serve-diff.mjs <base.json> <head.json> [--infra-dir <dir>]'
  );
  process.exit(2);
}

function main() {
  const args = process.argv.slice(2);
  let infraDir = 'infra';
  const positional = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--infra-dir') {
      infraDir = args[++index];
      if (!infraDir || infraDir.startsWith('--')) usage();
    } else if (arg.startsWith('--')) {
      usage();
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 2) usage();
  const [basePath, headPath] = positional;

  let baseText = '{}';
  if (existsSync(basePath)) {
    try {
      baseText = readFileSync(basePath, 'utf8');
    } catch {
      console.error(`::error::Failed to read base file ${basePath}`);
      process.exit(1);
    }
  }

  let headText;
  try {
    headText = readFileSync(headPath, 'utf8');
  } catch {
    console.error(`::error::Failed to read head file ${headPath}`);
    process.exit(1);
  }

  const result = checkSelfServeDiff({
    baseText,
    headText,
    declaredNames: collectDeclaredNames(infraDir),
  });
  if (!result.ok) {
    console.error(`::error::${result.error}`);
    process.exit(1);
  }
  console.log(formatAdditions(result.additions));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
