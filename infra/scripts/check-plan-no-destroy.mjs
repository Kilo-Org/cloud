#!/usr/bin/env node
/**
 * Fails closed if an OpenTofu JSON plan (`tofu show -json <planfile>`) contains
 * any `delete` action (including `replace` = `["delete", "create"]` or `["create", "delete"]`).
 * With `--import-only`, it also rejects creates and in-place updates, so apply can only import.
 * With `--create-only`, it rejects everything except creates of the self-serve types, imports and
 * moves included, and prints only the sorted list of creates.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  decodeUtf8,
  isPlainObject,
  MAX_POLICY_BYTES,
  MAX_REQUEST_BYTES,
  parseStrictJson,
  POLICY_PARSE_LIMITS,
  REQUEST_PARSE_LIMITS,
  validatePolicy,
  validateRequestAgainstPolicy,
} from './check-cloudflare-request.mjs';

export function collectHclKeys(root) {
  const keys = new Set();
  const visit = dir => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(path);
        continue;
      }
      if (!entry.isFile() || !/\.(?:tf|auto\.tfvars\.json)$/.test(entry.name)) continue;
      const text = readFileSync(path, 'utf8');
      for (const match of text.matchAll(/"((?:\\.|[^"\\])*)"/g)) {
        keys.add(match[1]);
        try {
          keys.add(JSON.parse(`"${match[1]}"`));
        } catch {
          // Keep the raw literal when it is not JSON-escaped.
        }
      }
      for (const match of text.matchAll(/\b([A-Za-z_][A-Za-z0-9_-]*)\s*=/g)) {
        keys.add(match[1]);
      }
    }
  };
  if (root) visit(resolve(root));
  return keys;
}

const MAX_ADDRESS_LENGTH = 512;

export function sanitizeAddress(address, allowedKeys = new Set()) {
  // A quoted key can contain `]`, so match the whole quoted string before any other bracket text.
  // Other bracket text stops at the next `[`, so many unmatched brackets take linear time.
  const segment = /\[("(?:\\.|[^"\\])*"|[^[\]"]*)\]/g;
  const text = String(address);
  if (text.length > MAX_ADDRESS_LENGTH || /[\u0000-\u001f\u007f]/.test(text)) {
    return '<redacted address>';
  }
  if (/[[\]"]/.test(text.replace(segment, ''))) return '<redacted address>';
  return text.replace(segment, (whole, raw) => {
    if (/^\d+$/.test(raw)) return whole;
    if (!raw.startsWith('"')) return '[<redacted>]';
    let key = raw.slice(1, -1);
    try {
      key = JSON.parse(raw);
    } catch {
      // Keep raw key text when the escape form is not JSON.
    }
    return allowedKeys.has(key) ? `[${raw}]` : '["<redacted>"]';
  });
}

const ACTIONS = new Set(['no-op', 'read', 'create', 'update', 'delete', 'forget']);

/** Unknown actions are never printed, so a malformed plan cannot place text in the log. */
export function areKnownActions(actions) {
  return (
    Array.isArray(actions) && actions.length > 0 && actions.every(action => ACTIONS.has(action))
  );
}

const refusedKind = ({ importOnly, createOnly }) =>
  createOnly
    ? 'changes other than creates'
    : importOnly
      ? 'resource changes'
      : 'destructive actions';

const CREATABLE = new Set([
  'cloudflare_d1_database',
  'cloudflare_queue',
  'cloudflare_r2_bucket',
  'cloudflare_workers_kv_namespace',
]);

const REQUEST_FIELDS = {
  cloudflare_d1_database: {
    collection: 'd1_databases',
    fields: ['jurisdiction', 'primary_location_hint'],
  },
  cloudflare_queue: {
    collection: 'queues',
    fields: ['jurisdiction', 'message_retention_seconds'],
  },
  cloudflare_r2_bucket: {
    collection: 'r2_buckets',
    fields: ['jurisdiction', 'location'],
  },
  cloudflare_workers_kv_namespace: {
    collection: 'kv_namespaces',
    fields: [],
  },
};

function readRequestValues(root) {
  if (!root) return null;
  try {
    return JSON.parse(readFileSync(join(resolve(root), 'resources.auto.tfvars.json'), 'utf8'));
  } catch {
    return null;
  }
}

function requestKey(address) {
  const match = /\[("(?:\\.|[^"\\])*")\]\s*$/.exec(address);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

function requestDetail(type, address, requests) {
  const spec = REQUEST_FIELDS[type];
  if (!spec || spec.fields.length === 0 || !requests) return '';
  const key = requestKey(address);
  if (key === null) return '';
  const entry = requests[spec.collection]?.[key];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return '';
  const parts = spec.fields
    .filter(field => Object.hasOwn(entry, field))
    .map(field => `${field}=${JSON.stringify(entry[field])}`);
  return parts.length > 0 ? ` ${parts.join(' ')}` : '';
}

const sameJson = (left, right) => {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length && left.every((value, index) => sameJson(value, right[index]))
    );
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    for (const key of keys) {
      if (!Object.hasOwn(left, key) || !Object.hasOwn(right, key)) return false;
      if (!sameJson(left[key], right[key])) return false;
    }
    return true;
  }
  return false;
};

const changedLeaves = (before, after, prefix = '') => {
  if (isPlainObject(before) && isPlainObject(after)) {
    const paths = [];
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of keys) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (!Object.hasOwn(before, key) || !Object.hasOwn(after, key)) paths.push(path);
      else paths.push(...changedLeaves(before[key], after[key], path));
    }
    return paths;
  }
  return sameJson(before, after) ? [] : [prefix];
};

const readPath = (object, path) => {
  let current = object;
  for (const segment of path.split('.')) {
    if (!isPlainObject(current) || !Object.hasOwn(current, segment)) return { found: false };
    current = current[segment];
  }
  return { found: true, value: current };
};

const hasTrue = value => {
  if (value === true) return true;
  if (Array.isArray(value)) return value.some(hasTrue);
  if (isPlainObject(value)) return Object.values(value).some(hasTrue);
  return false;
};

const malformedPlan = message => ({ ok: false, violations: [], error: message });

const COMPUTED_FIELDS = {
  cloudflare_d1_database: ['file_size', 'num_tables', 'version'],
  cloudflare_queue: [
    'consumers',
    'consumers_total_count',
    'modified_on',
    'producers',
    'producers_total_count',
  ],
};

const omitPaths = (object, paths) => {
  if (!isPlainObject(object) || paths.length === 0) return object;
  const copy = {};
  for (const [key, value] of Object.entries(object)) {
    if (paths.includes(key)) continue;
    const nested = paths
      .filter(path => path.startsWith(`${key}.`))
      .map(path => path.slice(key.length + 1));
    copy[key] = nested.length > 0 ? omitPaths(value, nested) : value;
  }
  return copy;
};

const driftIsOnlyComputed = entry => {
  if (!isPlainObject(entry) || !isPlainObject(entry.change)) return false;
  const change = entry.change;
  if (!areKnownActions(change.actions)) return false;
  if (!isPlainObject(change.before) || !isPlainObject(change.after)) return false;
  const computed = COMPUTED_FIELDS[entry.type] ?? [];
  if (!sameJson(omitPaths(change.before, computed), omitPaths(change.after, computed))) {
    return false;
  }
  for (const field of ['before_unknown', 'after_unknown', 'before_sensitive', 'after_sensitive']) {
    const map = change[field];
    if (map === undefined) continue;
    if (!isPlainObject(map)) return false;
    if (hasTrue(omitPaths(map, computed))) return false;
  }
  return true;
};

function checkPolicyPlan(plan, { request, policy } = {}) {
  if (!isPlainObject(plan)) {
    return malformedPlan('Invalid plan JSON: expected top-level object');
  }
  if (
    typeof plan.format_version !== 'string' ||
    plan.errored === true ||
    !Array.isArray(plan.resource_changes)
  ) {
    return malformedPlan(
      'Invalid plan JSON: the plan must have a format_version, no error and a resource_changes array'
    );
  }
  if (plan.output_changes !== undefined) {
    if (!isPlainObject(plan.output_changes)) {
      return malformedPlan('Invalid plan JSON: output_changes must be an object when present');
    }
    for (const output of Object.values(plan.output_changes)) {
      if (
        !isPlainObject(output) ||
        !Array.isArray(output.actions) ||
        output.actions.length !== 1 ||
        output.actions[0] !== 'no-op'
      ) {
        return malformedPlan('Refusing plan: output changes are not approved');
      }
    }
  }
  if (plan.resource_drift !== undefined && !Array.isArray(plan.resource_drift)) {
    return malformedPlan('Invalid plan JSON: resource_drift must be an array when present');
  }
  for (const entry of plan.resource_drift ?? []) {
    if (!driftIsOnlyComputed(entry)) {
      return malformedPlan('Refusing plan with resource drift; inspect and reconcile drift first');
    }
  }
  const policyCheck = validatePolicy(policy);
  if (!policyCheck.ok) return malformedPlan(policyCheck.error);
  const requestCheck = validateRequestAgainstPolicy(request, policy);
  if (!requestCheck.ok) return malformedPlan(requestCheck.error);
  const { resolved } = requestCheck;
  const { resource, attribute, from, to } = resolved;
  const addresses = new Set();
  let target = null;
  for (const rc of plan.resource_changes) {
    const actions = rc?.change?.actions;
    if (typeof rc?.address !== 'string' || !areKnownActions(actions)) {
      return malformedPlan('Invalid plan JSON: a resource change has no valid address or actions');
    }
    if (addresses.has(rc.address)) {
      return malformedPlan('Refusing plan with duplicate resource addresses');
    }
    addresses.add(rc.address);
    if (rc.address === resource.address) {
      target = rc;
      continue;
    }
    const labels = [...actions];
    if (rc.change.importing !== undefined) labels.push('import');
    if (rc.previous_address !== undefined) labels.push('move');
    const harmless = labels.length === 1 && (labels[0] === 'no-op' || labels[0] === 'read');
    if (!harmless) {
      return malformedPlan('Refusing plan: a resource change is outside the approved request');
    }
  }
  if (!target) return malformedPlan('Refusing plan: the requested change is missing');
  if (target.type !== resource.type) {
    return malformedPlan('Refusing plan: the resource type does not match the change policy');
  }
  if (target.previous_address !== undefined || target.change.importing !== undefined) {
    return malformedPlan('Refusing plan: the requested change must not import or move resources');
  }
  if (target.change.actions.length !== 1 || target.change.actions[0] !== 'update') {
    return malformedPlan('Refusing plan: the requested change must be a single in-place update');
  }
  if (Array.isArray(target.change.replace_paths) && target.change.replace_paths.length > 0) {
    return malformedPlan('Refusing plan: the requested change must not replace the resource');
  }
  if (!isPlainObject(target.change.before) || !isPlainObject(target.change.after)) {
    return malformedPlan('Invalid plan JSON: the requested change has no before and after objects');
  }
  const computed = COMPUTED_FIELDS[resource.type] ?? [];
  for (const field of ['before_unknown', 'after_unknown', 'before_sensitive', 'after_sensitive']) {
    const map = target.change[field];
    if (map === undefined) continue;
    if (!isPlainObject(map)) {
      return malformedPlan(`Invalid plan JSON: ${field} must be an object when present`);
    }
    if (hasTrue(omitPaths(map, computed))) {
      return malformedPlan(
        'Refusing plan: the requested change has unknown or sensitive writable values'
      );
    }
  }
  const before = omitPaths(target.change.before, computed);
  const after = omitPaths(target.change.after, computed);
  for (const [field, expected] of Object.entries(resource.identity)) {
    if (
      !Object.hasOwn(before, field) ||
      !Object.hasOwn(after, field) ||
      !sameJson(before[field], expected) ||
      !sameJson(after[field], expected)
    ) {
      return malformedPlan('Refusing plan: resource identity does not match the change policy');
    }
  }
  const beforeLeaf = readPath(before, attribute);
  const afterLeaf = readPath(after, attribute);
  if (!beforeLeaf.found || !afterLeaf.found) {
    return malformedPlan('Refusing plan: the requested attribute is missing from the plan change');
  }
  if (!sameJson(beforeLeaf.value, from)) {
    return malformedPlan('Refusing plan: the plan before value does not match the request');
  }
  if (!sameJson(afterLeaf.value, to)) {
    return malformedPlan('Refusing plan: the plan after value does not match the request');
  }
  const leaves = changedLeaves(before, after);
  if (leaves.length !== 1 || leaves[0] !== attribute) {
    return malformedPlan(
      'Refusing plan: the plan changes fields other than the requested attribute'
    );
  }
  return {
    ok: true,
    violations: [],
    error: null,
    summary: `Cloudflare change policy guard passed: ${resolved.resourceAlias} ${attribute} ${JSON.stringify(from)} -> ${JSON.stringify(to)}`,
  };
}

export function checkPlanNoDestroy(
  plan,
  { importOnly = false, createOnly = false, changePolicy = null } = {}
) {
  const modeCount = (importOnly ? 1 : 0) + (createOnly ? 1 : 0) + (changePolicy !== null ? 1 : 0);
  if (modeCount > 1) {
    return malformedPlan(
      'Invalid guard options: --import-only, --create-only and --change-policy are mutually exclusive'
    );
  }
  if (changePolicy !== null) return checkPolicyPlan(plan, changePolicy);
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    return {
      ok: false,
      violations: [],
      error: 'Invalid plan JSON: expected top-level object',
    };
  }

  if (plan.errored === true || (createOnly && typeof plan.format_version !== 'string')) {
    return {
      ok: false,
      violations: [],
      error: 'Invalid plan JSON: the plan is errored or has no format_version',
    };
  }

  const changes = plan.resource_changes;
  if (changes !== undefined && !Array.isArray(changes)) {
    return {
      ok: false,
      violations: [],
      error: 'Invalid plan JSON: resource_changes must be an array when present',
    };
  }

  const violations = [];
  for (const rc of changes ?? []) {
    const actions = rc?.change?.actions;
    if (typeof rc?.address !== 'string' || !areKnownActions(actions)) {
      return {
        ok: false,
        violations: [],
        error: 'Invalid plan JSON: a resource change has no valid address or actions',
      };
    }
    const harmless = actions.length === 1 && (actions[0] === 'no-op' || actions[0] === 'read');
    if (createOnly) {
      // An import or a move keeps the action `no-op`, but it changes what the state owns.
      const labels = [...actions];
      if (rc.change.importing) labels.push('import');
      if (rc.previous_address) labels.push('move');
      const create = labels.length === 1 && labels[0] === 'create' && CREATABLE.has(rc.type);
      if (!create && !(harmless && labels.length === 1)) {
        violations.push({ address: rc.address, actions: labels });
      }
    } else if (importOnly ? !harmless : actions.includes('delete')) {
      violations.push({
        address: rc.address,
        actions,
      });
    }
  }

  if (violations.length > 0) {
    return {
      ok: false,
      violations,
      error: `Refusing plan with ${refusedKind({ importOnly, createOnly })}: ${violations
        .map(v => `${v.address} (${v.actions.join(',')})`)
        .join('; ')}`,
    };
  }

  return { ok: true, violations: [], error: null };
}

function usage() {
  console.error(
    'Usage: node infra/scripts/check-plan-no-destroy.mjs <plan.json> [--import-only | --create-only | --change-policy <request.json> [--policy <policy.json>]] [--root <dir>]'
  );
  process.exit(2);
}

function readBoundedJsonFile(path, maxBytes, limits, label) {
  let buffer;
  try {
    buffer = readFileSync(path);
  } catch {
    return { ok: false, error: `Failed to read the ${label} file` };
  }
  if (buffer.length > maxBytes) return { ok: false, error: `The ${label} file is too large` };
  const decoded = decodeUtf8(buffer);
  if (!decoded.ok) return { ok: false, error: `The ${label} file is not valid UTF-8` };
  if (decoded.text.trim() === '') return { ok: false, error: `The ${label} file is empty` };
  const parsed = parseStrictJson(decoded.text, limits);
  if (!parsed.ok) return { ok: false, error: `Invalid ${label} file: ${parsed.error}` };
  return { ok: true, value: parsed.value };
}

function main() {
  const args = process.argv.slice(2);
  let importOnly = false;
  let createOnly = false;
  let changePolicyPath = null;
  let policyPath = null;
  let root = process.env.TF_ROOT;
  let planPath;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--import-only') importOnly = true;
    else if (arg === '--create-only') createOnly = true;
    else if (arg === '--change-policy') {
      changePolicyPath = args[++index];
      if (!changePolicyPath || changePolicyPath.startsWith('--')) usage();
    } else if (arg === '--policy') {
      policyPath = args[++index];
      if (!policyPath || policyPath.startsWith('--')) usage();
    } else if (arg === '--root') {
      root = args[++index];
      if (!root || root.startsWith('--')) usage();
    } else if (arg.startsWith('--') || planPath) usage();
    else planPath = arg;
  }
  const modeCount =
    (importOnly ? 1 : 0) + (createOnly ? 1 : 0) + (changePolicyPath !== null ? 1 : 0);
  if (!planPath || modeCount > 1 || (policyPath !== null && changePolicyPath === null)) usage();

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(planPath, 'utf8'));
  } catch {
    // The parse error can quote plan content, so it is never printed.
    console.error('::error::Failed to read or parse the plan JSON');
    process.exit(1);
  }

  if (changePolicyPath !== null) {
    const resolvedPolicy =
      policyPath ??
      (root
        ? join(resolve(root), 'change-policy.json')
        : join(process.cwd(), 'infra/change-policy.json'));
    const policyResult = readBoundedJsonFile(
      resolvedPolicy,
      MAX_POLICY_BYTES,
      POLICY_PARSE_LIMITS,
      'change policy'
    );
    if (!policyResult.ok) {
      console.error(`::error::${policyResult.error}`);
      process.exit(1);
    }
    const requestResult = readBoundedJsonFile(
      changePolicyPath,
      MAX_REQUEST_BYTES,
      REQUEST_PARSE_LIMITS,
      'change request'
    );
    if (!requestResult.ok) {
      console.error(`::error::${requestResult.error}`);
      process.exit(1);
    }
    const result = checkPlanNoDestroy(parsed, {
      changePolicy: {
        request: requestResult.value,
        policy: policyResult.value,
      },
    });
    if (!result.ok) {
      console.error(`::error::${result.error}`);
      process.exit(1);
    }
    console.log(result.summary);
    return;
  }

  const result = checkPlanNoDestroy(parsed, { importOnly, createOnly });
  if (!result.ok) {
    if (typeof result.error === 'string' && result.error.startsWith('Invalid plan JSON')) {
      console.error(`::error::${result.error}`);
      process.exit(1);
    }
    const keys = collectHclKeys(root);
    const detail = result.violations
      .map(
        violation => `${sanitizeAddress(violation.address, keys)} (${violation.actions.join(',')})`
      )
      .join('; ');
    console.error(
      `::error::Refusing plan with ${refusedKind({ importOnly, createOnly })}: ${detail}`
    );
    process.exit(1);
  }

  if (createOnly) {
    const keys = collectHclKeys(root);
    const requests = readRequestValues(root);
    const creates = (parsed.resource_changes ?? [])
      .filter(({ change }) => change.actions[0] === 'create')
      .map(
        ({ address, type }) =>
          `create ${sanitizeAddress(address, keys)}${requestDetail(type, address, requests)}`
      );
    if (creates.length) console.log(creates.sort().join('\n'));
    return;
  }
  console.log('OpenTofu plan guard passed: zero delete or replace actions.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
