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

export function checkPlanNoDestroy(plan, { importOnly = false, createOnly = false } = {}) {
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
    'Usage: node infra/scripts/check-plan-no-destroy.mjs <plan.json> [--import-only | --create-only] [--root <dir>]'
  );
  process.exit(2);
}

function main() {
  const args = process.argv.slice(2);
  let importOnly = false;
  let createOnly = false;
  let root = process.env.TF_ROOT;
  let planPath;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--import-only') importOnly = true;
    else if (arg === '--create-only') createOnly = true;
    else if (arg === '--root') {
      root = args[++index];
      if (!root || root.startsWith('--')) usage();
    } else if (arg.startsWith('--') || planPath) usage();
    else planPath = arg;
  }
  if (!planPath || (importOnly && createOnly)) usage();

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(planPath, 'utf8'));
  } catch {
    // The parse error can quote plan content, so it is never printed.
    console.error('::error::Failed to read or parse the plan JSON');
    process.exit(1);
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
