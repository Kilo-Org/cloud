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
export const REQUEST_PARSE_LIMITS = { maxDepth: 4 };
export const POLICY_PARSE_LIMITS = { maxDepth: 12 };
const ALIAS = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ATTRIBUTE = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;
const AREA = /^[a-z][a-z0-9_]{0,63}$/;
const FIELD = /^[a-z][a-z0-9_]{0,63}$/;
const TYPE = /^[a-z][a-z0-9_]{0,127}$/;
const ADDRESS = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\["[a-z0-9_-]{1,64}"\]$/;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

export function decodeUtf8(buffer) {
  if (!Buffer.isBuffer(buffer)) return { ok: false, error: 'Input is not a byte buffer.' };
  try {
    return {
      ok: true,
      text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer),
    };
  } catch {
    return { ok: false, error: 'Input is not valid UTF-8.' };
  }
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const containsControl = value => {
  if (typeof value === 'string') return /[\u0000-\u001f\u007f]/.test(value);
  if (Array.isArray(value)) return value.some(containsControl);
  if (isPlainObject(value)) return Object.entries(value).flat().some(containsControl);
  return false;
};

const parseLimitError = (root, maxDepth, maxStringLength) => {
  const stack = [[root, 0]];
  while (stack.length > 0) {
    const [value, depth] = stack.pop();
    if (depth > maxDepth) return 'JSON is too deeply nested.';
    if (typeof value === 'string' && value.length > maxStringLength) {
      return 'JSON string is too long.';
    }
    if (typeof value === 'number' && !Number.isSafeInteger(value)) {
      return 'JSON number is not a safe integer.';
    }
    if (Array.isArray(value)) {
      for (const item of value) stack.push([item, depth + 1]);
    } else if (isPlainObject(value)) {
      for (const item of Object.entries(value).flat()) stack.push([item, depth + 1]);
    }
  }
  return null;
};

/**
 * Canonical JSON boundary: JSON.parse plus a whitespace-insensitive round trip.
 * That refuses duplicate decoded keys, non-integer or unsafe number forms and
 * escaped spellings. Error messages never include input text.
 */
export function parseStrictJson(text, { maxDepth = 10, maxStringLength = MAX_STRING_LENGTH } = {}) {
  if (typeof text !== 'string') return { ok: false, error: 'JSON input must be text.' };
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: 'Invalid JSON.' };
  }
  const canonical = text.replace(/("(?:\\.|[^"\\])*")|\s+/g, '$1');
  if (JSON.stringify(value) !== canonical) {
    return { ok: false, error: 'JSON object has a duplicate key or is not canonical.' };
  }
  if (containsControl(value)) {
    return { ok: false, error: 'JSON string contains a control character.' };
  }
  const limitError = parseLimitError(value, maxDepth, maxStringLength);
  if (limitError) return { ok: false, error: limitError };
  return { ok: true, value };
}

const hasExactKeys = (object, keys) => {
  const actual = Object.keys(object).sort();
  return (
    actual.length === keys.length && actual.every((key, index) => key === [...keys].sort()[index])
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
    if (!hasExactKeys(spec, ['kind', 'values']))
      return fail('Policy enum attribute has invalid keys.');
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
  return fail('Policy attribute kind is not supported.');
}

export function validatePolicy(policy) {
  if (
    !isPlainObject(policy) ||
    !hasExactKeys(policy, ['schema_version', 'request_path', 'areas'])
  ) {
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
      if (attributes.has(attribute))
        return fail('Policy attribute is listed in more than one area.');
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
  if (!isPlainObject(request) || !hasExactKeys(request, ['resource', 'attribute', 'from', 'to'])) {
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
  if (!area.enabled)
    return fail(`Cloudflare change area ${attributeAreaName} is not switched on yet.`);
  if (resourceAreaName === null)
    return fail('Request resource is not approved in the change policy.');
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
    if (from === to) return fail('Request must change the attribute value.');
    if (spec.transition === 'increase' && to < from) {
      return fail('Request value must increase for this attribute.');
    }
  } else {
    return fail('Requests for this attribute kind are not implemented yet.');
  }
  return {
    ok: true,
    resolved: {
      resourceAlias: request.resource,
      resource,
      attribute: request.attribute,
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
  const headState = inspectRequestBuffer(head);
  if (!headState.ok) return headState;
  if (headState.state !== 'request') {
    return { ok: true, summary: 'No Cloudflare change request is pending.' };
  }
  const baseState = inspectRequestBuffer(base);
  if (!baseState.ok) return baseState;
  if (baseState.state === 'request') {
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
  const entries = String(listed.stdout).split('\0').filter(Boolean);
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
  if (blob.stdout.length !== size)
    return { ok: false, error: 'Git blob size changed while reading.' };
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
  const headBlob = readGitBlob(repo, head, REQUEST_PATH, MAX_REQUEST_BYTES);
  if (!headBlob.ok) return headBlob;
  const headState = inspectRequestBuffer(headBlob.absent ? null : headBlob.buffer);
  if (!headState.ok) return headState;
  if (headState.state !== 'request') {
    return { ok: true, summary: 'No Cloudflare change request is pending.' };
  }
  const baseBlob = readGitBlob(repo, base, REQUEST_PATH, MAX_REQUEST_BYTES);
  if (!baseBlob.ok) return baseBlob;
  const diff = runGit(repo, ['diff', '--name-only', '-z', '--no-renames', base, head]);
  if (diff.error || diff.status !== 0)
    return fail('Failed to list changed paths between Git revisions.');
  const changedPaths = String(diff.stdout).split('\0').filter(Boolean);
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
