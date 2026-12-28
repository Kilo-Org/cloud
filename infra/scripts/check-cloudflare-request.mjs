#!/usr/bin/env node
/**
 * Credential-free admission for one typed Cloudflare setting request.
 *
 * The request file is never loaded by OpenTofu. This check reads the exact
 * regular Git blobs of the base and head trees, applies a bounded strict JSON
 * parser, and resolves one preclassified alias through the trusted change
 * policy. It runs no code from the pull request and prints only fixed safe
 * summaries.
 */
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const REQUEST_PATH = 'infra/requests/cloudflare.json';
export const POLICY_PATH = 'infra/change-policy.json';
export const MAX_REQUEST_BYTES = 4096;
export const MAX_POLICY_BYTES = 65536;
const MAX_STRING_LENGTH = 1024;
export const REQUEST_PARSE_LIMITS = {
  maxDepth: 4,
  maxEntries: 16,
  maxStringLength: MAX_STRING_LENGTH,
};
export const POLICY_PARSE_LIMITS = {
  maxDepth: 12,
  maxEntries: 256,
  maxStringLength: MAX_STRING_LENGTH,
};
const ALIAS = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ATTRIBUTE = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;
const AREA = /^[a-z][a-z0-9_]{0,63}$/;
const FIELD = /^[a-z][a-z0-9_]{0,63}$/;
const TYPE = /^[a-z][a-z0-9_]{0,127}$/;
const ADDRESS = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\["[a-z0-9_-]{1,64}"\]$/;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

class ParseError extends Error {}

export function decodeUtf8(buffer) {
  if (!Buffer.isBuffer(buffer)) return { ok: false, error: 'Input is not a byte buffer.' };
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(buffer) };
  } catch {
    return { ok: false, error: 'Input is not valid UTF-8.' };
  }
}

/**
 * Strict JSON parser for this trust boundary. It rejects duplicate decoded keys,
 * raw control characters, non-integer or unsafe numbers, excess depth, entries
 * and string length. Error messages never include input text.
 */
export function parseStrictJson(
  text,
  { maxDepth = 10, maxEntries = 256, maxStringLength = MAX_STRING_LENGTH } = {}
) {
  if (typeof text !== 'string') return { ok: false, error: 'JSON input must be text.' };
  if (text.charCodeAt(0) === 0xfeff) {
    return { ok: false, error: 'JSON must not start with a byte order mark.' };
  }
  const length = text.length;
  let index = 0;
  const fail = message => {
    throw new ParseError(message);
  };
  const skipWhitespace = () => {
    while (index < length) {
      const code = text.charCodeAt(index);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) index += 1;
      else break;
    }
  };
  const parseString = () => {
    index += 1;
    let out = '';
    while (index < length) {
      const ch = text[index];
      if (ch === '"') {
        index += 1;
        if (out.length > maxStringLength) fail('JSON string is too long.');
        return out;
      }
      if (ch === '\\') {
        index += 1;
        if (index >= length) fail('Unterminated JSON escape.');
        const esc = text[index];
        index += 1;
        if (esc === '"' || esc === '\\' || esc === '/') out += esc;
        else if (esc === 'b') out += '\b';
        else if (esc === 'f') out += '\f';
        else if (esc === 'n') out += '\n';
        else if (esc === 'r') out += '\r';
        else if (esc === 't') out += '\t';
        else if (esc === 'u') {
          const hex = text.slice(index, index + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('Invalid JSON unicode escape.');
          out += String.fromCharCode(Number.parseInt(hex, 16));
          index += 4;
        } else fail('Invalid JSON escape.');
        const last = out.charCodeAt(out.length - 1);
        if (last < 0x20 || last === 0x7f) fail('JSON string contains a control character.');
      } else {
        if (ch.charCodeAt(0) < 0x20) fail('JSON string contains a control character.');
        out += ch;
        index += 1;
      }
      if (out.length > maxStringLength) fail('JSON string is too long.');
    }
    return fail('Unterminated JSON string.');
  };
  const parseNumber = () => {
    const match = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(
      text.slice(index)
    );
    if (!match) fail('Invalid JSON number.');
    const raw = match[0];
    index += raw.length;
    if (/[.eE]/.test(raw)) fail('JSON numbers must be whole integers.');
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) {
      fail('JSON number is outside the safe integer range.');
    }
    return value;
  };
  const parseValue = depth => {
    if (depth > maxDepth) fail('JSON is too deeply nested.');
    skipWhitespace();
    if (index >= length) fail('Unexpected end of JSON.');
    const ch = text[index];
    if (ch === '"') return parseString();
    if (ch === '{') {
      index += 1;
      const object = {};
      const seen = new Set();
      skipWhitespace();
      if (text[index] === '}') {
        index += 1;
        return object;
      }
      for (;;) {
        skipWhitespace();
        if (text[index] !== '"') fail('JSON object keys must be strings.');
        const key = parseString();
        if (seen.has(key)) fail('JSON object has a duplicate key.');
        seen.add(key);
        if (seen.size > maxEntries) fail('JSON object has too many entries.');
        skipWhitespace();
        if (text[index] !== ':') fail('Expected a colon after a JSON object key.');
        index += 1;
        const value = parseValue(depth + 1);
        Object.defineProperty(object, key, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        skipWhitespace();
        if (text[index] === ',') {
          index += 1;
          continue;
        }
        if (text[index] === '}') {
          index += 1;
          return object;
        }
        fail('Expected a comma or closing brace in a JSON object.');
      }
    }
    if (ch === '[') {
      index += 1;
      const array = [];
      skipWhitespace();
      if (text[index] === ']') {
        index += 1;
        return array;
      }
      for (;;) {
        if (array.length >= maxEntries) fail('JSON array has too many entries.');
        array.push(parseValue(depth + 1));
        skipWhitespace();
        if (text[index] === ',') {
          index += 1;
          continue;
        }
        if (text[index] === ']') {
          index += 1;
          return array;
        }
        fail('Expected a comma or closing bracket in a JSON array.');
      }
    }
    if (text.startsWith('true', index)) {
      index += 4;
      return true;
    }
    if (text.startsWith('false', index)) {
      index += 5;
      return false;
    }
    if (text.startsWith('null', index)) {
      index += 4;
      return null;
    }
    return parseNumber();
  };
  try {
    const value = parseValue(0);
    skipWhitespace();
    if (index !== length) fail('Unexpected text after the JSON value.');
    return { ok: true, value };
  } catch (error) {
    if (error instanceof ParseError) return { ok: false, error: error.message };
    return { ok: false, error: 'Invalid JSON.' };
  }
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const hasExactKeys = (object, keys) => {
  const actual = Object.keys(object).sort();
  return (
    actual.length === keys.length &&
    actual.every((key, index) => key === [...keys].sort()[index])
  );
};

const fail = error => ({ ok: false, error });
const validAscii = (value, pattern, max = MAX_STRING_LENGTH) =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= max &&
  PRINTABLE_ASCII.test(value) &&
  pattern.test(value);
const validScalar = value =>
  (typeof value === 'string' && validAscii(value, /^[\x20-\x7e]*$/)) ||
  (typeof value === 'number' && Number.isSafeInteger(value)) ||
  typeof value === 'boolean';

function validateAttributeSpec(spec) {
  if (!isPlainObject(spec) || typeof spec.kind !== 'string') {
    return fail('Policy attribute is not a valid object.');
  }
  if (spec.kind === 'enum') {
    if (!hasExactKeys(spec, ['kind', 'values'])) return fail('Policy enum attribute has invalid keys.');
    if (
      !Array.isArray(spec.values) ||
      spec.values.length === 0 ||
      spec.values.length > 32 ||
      !spec.values.every(value => validAscii(value, /^[\x20-\x7e]+$/, 64)) ||
      new Set(spec.values).size !== spec.values.length
    ) {
      return fail('Policy enum values are invalid.');
    }
    return { ok: true };
  }
  if (spec.kind === 'integer') {
    if (!hasExactKeys(spec, ['kind', 'min', 'max', 'transition'])) {
      return fail('Policy integer attribute has invalid keys.');
    }
    if (
      !Number.isSafeInteger(spec.min) ||
      !Number.isSafeInteger(spec.max) ||
      spec.min > spec.max ||
      (spec.transition !== 'increase' && spec.transition !== 'any')
    ) {
      return fail('Policy integer attribute bounds are invalid.');
    }
    return { ok: true };
  }
  if (spec.kind === 'rule_list') {
    if (!hasExactKeys(spec, ['kind', 'list_field', 'change', 'forbid'])) {
      return fail('Policy rule list attribute has invalid keys.');
    }
    const allowedForbid = new Set(['delete_objects', 'shorten_expiry', 'widen_prefix']);
    if (
      !validAscii(spec.list_field, FIELD, 64) ||
      spec.change !== 'add_or_extend' ||
      !Array.isArray(spec.forbid) ||
      !spec.forbid.every(value => allowedForbid.has(value)) ||
      new Set(spec.forbid).size !== spec.forbid.length
    ) {
      return fail('Policy rule list attribute is invalid.');
    }
    return { ok: true };
  }
  if (spec.kind === 'event_notifications') {
    if (!hasExactKeys(spec, ['kind', 'approved_queues'])) {
      return fail('Policy event notification attribute has invalid keys.');
    }
    if (
      !Array.isArray(spec.approved_queues) ||
      spec.approved_queues.length > 64 ||
      !spec.approved_queues.every(queue => validAscii(queue, ALIAS, 64)) ||
      new Set(spec.approved_queues).size !== spec.approved_queues.length
    ) {
      return fail('Policy event notification queues are invalid.');
    }
    return { ok: true };
  }
  return fail('Policy attribute kind is not supported.');
}

export function validatePolicy(policy) {
  if (!isPlainObject(policy) || !hasExactKeys(policy, ['schema_version', 'request_path', 'areas'])) {
    return fail('Policy must have exactly schema_version, request_path and areas.');
  }
  if (policy.schema_version !== 1 || policy.request_path !== REQUEST_PATH) {
    return fail('Policy schema version or request path is not supported.');
  }
  if (!isPlainObject(policy.areas) || Object.keys(policy.areas).length === 0) {
    return fail('Policy areas must be a non-empty object.');
  }
  const aliases = new Set();
  const attributes = new Set();
  for (const [areaName, area] of Object.entries(policy.areas)) {
    if (!validAscii(areaName, AREA, 64)) return fail('Policy area name is invalid.');
    if (!isPlainObject(area) || !hasExactKeys(area, ['enabled', 'attributes', 'resources'])) {
      return fail('Policy area has invalid keys.');
    }
    if (typeof area.enabled !== 'boolean') return fail('Policy area enabled flag is invalid.');
    if (!isPlainObject(area.attributes) || Object.keys(area.attributes).length === 0) {
      return fail('Policy area attributes must be a non-empty object.');
    }
    if (!isPlainObject(area.resources)) return fail('Policy area resources must be an object.');
    for (const [attribute, spec] of Object.entries(area.attributes)) {
      if (!validAscii(attribute, ATTRIBUTE, 128)) return fail('Policy attribute name is invalid.');
      if (attributes.has(attribute)) return fail('Policy attribute is listed in more than one area.');
      attributes.add(attribute);
      const checked = validateAttributeSpec(spec);
      if (!checked.ok) return checked;
    }
    for (const [alias, resource] of Object.entries(area.resources)) {
      if (!validAscii(alias, ALIAS, 64)) return fail('Policy resource alias is invalid.');
      if (aliases.has(alias)) return fail('Policy resource alias is listed more than once.');
      aliases.add(alias);
      if (
        !isPlainObject(resource) ||
        !hasExactKeys(resource, ['type', 'address', 'identity']) ||
        !validAscii(resource.type, TYPE, 128) ||
        !validAscii(resource.address, ADDRESS, 256) ||
        !isPlainObject(resource.identity) ||
        Object.keys(resource.identity).length === 0 ||
        Object.keys(resource.identity).length > 16
      ) {
        return fail('Policy resource entry is invalid.');
      }
      for (const [field, value] of Object.entries(resource.identity)) {
        if (!validAscii(field, FIELD, 64) || !validScalar(value)) {
          return fail('Policy resource identity is invalid.');
        }
      }
    }
  }
  return { ok: true };
}

export function validateRequestAgainstPolicy(request, policy) {
  const policyCheck = validatePolicy(policy);
  if (!policyCheck.ok) return policyCheck;
  if (
    !isPlainObject(request) ||
    !hasExactKeys(request, ['resource', 'attribute', 'from', 'to'])
  ) {
    return fail('A Cloudflare change request must have exactly resource, attribute, from and to.');
  }
  if (!validAscii(request.resource, ALIAS, 64)) return fail('Request resource alias is invalid.');
  if (!validAscii(request.attribute, ATTRIBUTE, 128)) {
    return fail('Request attribute name is invalid.');
  }
  let resourceAreaName = null;
  let attributeAreaName = null;
  let area = null;
  let spec = null;
  for (const [name, candidate] of Object.entries(policy.areas)) {
    if (Object.hasOwn(candidate.resources, request.resource)) resourceAreaName = name;
    if (Object.hasOwn(candidate.attributes, request.attribute)) {
      attributeAreaName = name;
      area = candidate;
      spec = candidate.attributes[request.attribute];
    }
  }
  if (attributeAreaName === null) return fail('Request attribute is not in the change policy.');
  if (!area.enabled) return fail(`Cloudflare change area ${attributeAreaName} is not switched on yet.`);
  if (resourceAreaName === null) return fail('Request resource is not approved in the change policy.');
  if (resourceAreaName !== attributeAreaName) {
    return fail('Request resource and attribute belong to different change areas.');
  }
  const resource = area.resources[request.resource];
  const { from, to } = request;
  if (spec.kind === 'enum') {
    if (typeof from !== 'string' || typeof to !== 'string') {
      return fail('Request from and to must be strings for this attribute.');
    }
    if (!spec.values.includes(from) || !spec.values.includes(to)) {
      return fail('Request value is not allowed for this attribute.');
    }
    if (from === to) return fail('Request must change the attribute value.');
  } else if (spec.kind === 'integer') {
    if (
      typeof from !== 'number' ||
      typeof to !== 'number' ||
      !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(to)
    ) {
      return fail('Request from and to must be whole numbers for this attribute.');
    }
    if (from < spec.min || from > spec.max || to < spec.min || to > spec.max) {
      return fail('Request value is outside the allowed range for this attribute.');
    }
    if (spec.transition === 'increase' && to <= from) {
      return fail('Request value must increase for this attribute.');
    }
    if (from === to) return fail('Request must change the attribute value.');
  } else {
    return fail('Requests for this attribute kind are not implemented yet.');
  }
  return {
    ok: true,
    resolved: {
      area: attributeAreaName,
      resourceAlias: request.resource,
      resource,
      attribute: request.attribute,
      spec,
      from,
      to,
    },
  };
}

function inspectRequestBuffer(buffer) {
  if (buffer === null) return { ok: true, state: 'absent' };
  if (!Buffer.isBuffer(buffer)) return fail('Cloudflare change request is not a Git blob.');
  if (buffer.length > MAX_REQUEST_BYTES) return fail('Cloudflare change request is too large.');
  const decoded = decodeUtf8(buffer);
  if (!decoded.ok) return fail('Cloudflare change request is not valid UTF-8.');
  if (decoded.text.trim() === '') return { ok: true, state: 'empty' };
  const parsed = parseStrictJson(decoded.text, REQUEST_PARSE_LIMITS);
  if (!parsed.ok) return fail(`Invalid Cloudflare change request: ${parsed.error}`);
  if (isPlainObject(parsed.value) && Object.keys(parsed.value).length === 0) {
    return { ok: true, state: 'empty' };
  }
  return { ok: true, state: 'request', value: parsed.value };
}

const canonicalJson = value => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
};

export function checkCloudflareRequest({ base = null, head = null, changedPaths = [], policy }) {
  const policyCheck = validatePolicy(policy);
  if (!policyCheck.ok) return policyCheck;
  const baseState = inspectRequestBuffer(base);
  if (!baseState.ok) return baseState;
  const headState = inspectRequestBuffer(head);
  if (!headState.ok) return headState;
  if (baseState.state !== 'request' && headState.state !== 'request') {
    return { ok: true, summary: 'No Cloudflare change request is pending.' };
  }
  if (baseState.state === 'request' && headState.state !== 'request') {
    return { ok: true, summary: 'No Cloudflare change request is pending.' };
  }
  if (baseState.state === 'request' && headState.state === 'request') {
    if (canonicalJson(baseState.value) === canonicalJson(headState.value)) {
      return { ok: true, summary: 'Cloudflare change request is unchanged.' };
    }
    return fail('Another Cloudflare change request is already pending; remove it first.');
  }
  if (
    !Array.isArray(changedPaths) ||
    changedPaths.length !== 1 ||
    changedPaths[0] !== REQUEST_PATH
  ) {
    return fail('A Cloudflare change request must be the only changed file in the pull request.');
  }
  const checked = validateRequestAgainstPolicy(headState.value, policy);
  if (!checked.ok) return checked;
  const { resolved } = checked;
  return {
    ok: true,
    summary: `Cloudflare change request admitted: ${resolved.resourceAlias} ${resolved.attribute} ${JSON.stringify(resolved.from)} -> ${JSON.stringify(resolved.to)}`,
  };
}

function runGit(repo, args, { encoding = 'utf8', maxBuffer = 1024 * 1024 } = {}) {
  return spawnSync('git', ['-C', repo, ...args], { encoding, maxBuffer });
}

function readGitBlob(repo, revision, path, maxBytes) {
  const listed = runGit(repo, ['ls-tree', '-z', revision, '--', path]);
  if (listed.error || listed.status !== 0) {
    return { ok: false, error: 'Failed to read Git tree entries.' };
  }
  const entries = String(listed.stdout)
    .split('\0')
    .filter(Boolean);
  if (entries.length === 0) return { ok: true, absent: true };
  if (entries.length !== 1) return { ok: false, error: 'Git tree entry is ambiguous.' };
  const entry = entries[0];
  const tab = entry.indexOf('\t');
  if (tab === -1) return { ok: false, error: 'Git tree entry is malformed.' };
  const [mode, type, hash] = entry.slice(0, tab).split(' ');
  const entryPath = entry.slice(tab + 1);
  if (entryPath !== path) return { ok: false, error: 'Git tree entry path does not match.' };
  if (mode !== '100644' || type !== 'blob' || !/^[0-9a-f]{40,64}$/.test(hash ?? '')) {
    return { ok: false, error: 'File must be a regular Git blob (100644).' };
  }
  const sized = runGit(repo, ['cat-file', '-s', hash]);
  if (sized.error || sized.status !== 0 || !/^\d+$/.test(String(sized.stdout).trim())) {
    return { ok: false, error: 'Failed to read the Git blob size.' };
  }
  const size = Number.parseInt(String(sized.stdout).trim(), 10);
  if (!Number.isSafeInteger(size)) return { ok: false, error: 'Git blob size is invalid.' };
  if (size > maxBytes) return { ok: false, error: 'File is too large.' };
  const blob = runGit(repo, ['cat-file', 'blob', hash], {
    encoding: 'buffer',
    maxBuffer: maxBytes + 1024,
  });
  if (blob.error || blob.status !== 0 || !Buffer.isBuffer(blob.stdout)) {
    return { ok: false, error: 'Failed to read the Git blob.' };
  }
  if (blob.stdout.length !== size) return { ok: false, error: 'Git blob size changed while reading.' };
  return { ok: true, absent: false, buffer: blob.stdout };
}

export function checkCloudflareRequestFromGit({ repo, base, head, trustedRev = base }) {
  if (!repo || !base || !head) return fail('Missing required Git revision arguments.');
  const policyBlob = readGitBlob(repo, trustedRev, POLICY_PATH, MAX_POLICY_BYTES);
  if (!policyBlob.ok) return policyBlob;
  if (policyBlob.absent) return fail('The trusted change policy is missing.');
  const policyText = decodeUtf8(policyBlob.buffer);
  if (!policyText.ok) return fail('The trusted change policy is not valid UTF-8.');
  const parsedPolicy = parseStrictJson(policyText.text, POLICY_PARSE_LIMITS);
  if (!parsedPolicy.ok) return fail(`Invalid change policy: ${parsedPolicy.error}`);
  const baseBlob = readGitBlob(repo, base, REQUEST_PATH, MAX_REQUEST_BYTES);
  if (!baseBlob.ok) return baseBlob;
  const headBlob = readGitBlob(repo, head, REQUEST_PATH, MAX_REQUEST_BYTES);
  if (!headBlob.ok) return headBlob;
  const diff = runGit(repo, ['diff', '--name-only', '-z', '--no-renames', base, head]);
  if (diff.error || diff.status !== 0) return fail('Failed to list changed paths between Git revisions.');
  const changedPaths = String(diff.stdout)
    .split('\0')
    .filter(Boolean);
  return checkCloudflareRequest({
    base: baseBlob.absent ? null : baseBlob.buffer,
    head: headBlob.absent ? null : headBlob.buffer,
    changedPaths,
    policy: parsedPolicy.value,
  });
}

function usage() {
  console.error(
    'Usage: node infra/scripts/check-cloudflare-request.mjs --repo <dir> --base <rev> --head <rev> [--trusted-rev <rev>]'
  );
  process.exit(2);
}

function main() {
  const args = process.argv.slice(2);
  let repo = process.cwd();
  let base;
  let head;
  let trustedRev;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = () => {
      const next = args[++index];
      if (!next || next.startsWith('--')) usage();
      return next;
    };
    if (arg === '--repo') repo = value();
    else if (arg === '--base') base = value();
    else if (arg === '--head') head = value();
    else if (arg === '--trusted-rev') trustedRev = value();
    else usage();
  }
  if (!base || !head) usage();
  const result = checkCloudflareRequestFromGit({ repo, base, head, trustedRev });
  if (!result.ok) {
    console.error(`::error::${result.error}`);
    process.exit(1);
  }
  console.log(result.summary);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
