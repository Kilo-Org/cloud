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
import { isDeepStrictEqual as equal } from 'node:util';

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

const seconds = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const targets = {
  cloudflare_d1_database: {
    collection: 'd1_replication',
    endpoint: 'd1/database',
    id: 'uuid',
    pattern: /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/,
    computed: ['file_size', 'num_tables', 'version'],
    live: ['uuid', 'name', 'jurisdiction', 'read_replication'],
    group: 'read_replication',
    rules: { mode: value => ['disabled', 'auto'].includes(value) },
  },
  cloudflare_queue: {
    collection: 'queue_settings',
    endpoint: 'queues',
    id: 'queue_id',
    pattern: /^[a-f0-9]{32}$/,
    computed: [
      'consumers',
      'consumers_total_count',
      'producers',
      'producers_total_count',
      'modified_on',
    ],
    live: [
      'queue_id',
      'queue_name',
      'settings.delivery_paused',
      'settings.delivery_delay',
      'settings.message_retention_period',
    ],
    group: 'settings',
    rules: {
      delivery_delay: value => seconds(value, 0, 43200),
      message_retention_period: value => seconds(value, 60, 1209600),
    },
  },
};
const writable = (obj, spec) =>
  Object.fromEntries(Object.entries(obj).filter(([key]) => !spec.computed.includes(key)));
const marked = obj =>
  obj !== false && (!obj || typeof obj !== 'object' || Object.values(obj).some(marked));
const noop = actions => equal(actions, ['no-op']);
class SettingsError extends Error {}

function differences(expected, actual) {
  const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  const known =
    'name uuid id account_id created_at jurisdiction primary_location_hint fields read_replication queue_id queue_name settings'.split(
      ' '
    );
  return [...keys]
    .filter(k => !equal(expected[k], actual[k]))
    .map(k => (known.includes(k) ? k : 'other field'));
}

async function live(key, planned, phase, spec) {
  const { account_id, id } = planned;
  const url = `https://api.cloudflare.com/client/v4/accounts/${account_id}/${spec.endpoint}/${id}`;
  const body = await fetch(url, {
    headers: { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` },
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  })
    .then(response => response.ok && response.json())
    .catch(() => null);
  if (body?.success !== true || !body.result)
    throw new SettingsError(`Cannot read ${key} ${spec.group} from Cloudflare`);
  const actual = { jurisdiction: null, ...body.result };
  const value = (obj, path) => {
    const found = path.split('.').reduce((entry, k) => entry?.[k], obj);
    return path === 'settings.delivery_paused' && (found === undefined || found === null)
      ? false
      : found;
  };
  const changed = spec.live.filter(field => !equal(value(planned, field), value(actual, field)));
  if (changed.length) {
    const message =
      phase === 'before'
        ? `someone changed ${key} outside of IaC`
        : `Cloudflare did not confirm ${key}`;
    throw new SettingsError(`${message}: ${changed.join(', ')}.`);
  }
}

async function settingsOnly(plan, root, phase) {
  const settings = JSON.parse(
    readFileSync(join(root, 'cloudflare_settings.auto.tfvars.json'), 'utf8')
  );
  let updates = 0;
  const list = [];
  const seen = new Set();
  if (
    typeof plan?.format_version !== 'string' ||
    plan.errored ||
    !Array.isArray(plan.resource_changes)
  )
    throw new SettingsError('Invalid settings plan');
  if (plan.resource_drift !== undefined && !equal(plan.resource_drift, []))
    throw new SettingsError('Reconcile infrastructure drift first');
  if (Object.values(plan.output_changes ?? {}).some(o => !noop(o.actions)))
    throw new SettingsError('Settings cannot change outputs');
  const provider = 'registry.opentofu.org/cloudflare/cloudflare';
  const cloudflare = { name: 'cloudflare', full_name: provider, version_constraint: '~> 5.0' };
  if (!equal(plan.configuration?.provider_config, { cloudflare }))
    throw new SettingsError('Settings require the standard Cloudflare provider without overrides');
  for (const resource of plan.resource_changes) {
    const { address, index, type, change, previous_address } = resource;
    const spec = typeof type === 'string' && Object.hasOwn(targets, type) ? targets[type] : null;
    const declared = settings[spec?.collection];
    const key =
      declared &&
      typeof index === 'string' &&
      /^[a-z0-9_-]+$/.test(index) &&
      Object.hasOwn(declared, index)
        ? index
        : null;
    const label = key
      ? `${key} ${spec.group === 'settings' ? 'settings' : 'read_replication.mode'}`
      : 'Unlisted resource';
    const refuse = reason => {
      throw new SettingsError(`${label}: ${reason}`);
    };
    if (typeof address !== 'string' || seen.has(address)) refuse('missing or duplicate address');
    seen.add(address);
    if (
      previous_address !== undefined ||
      change.importing !== undefined ||
      change.replace_paths?.length
    )
      refuse('no moves, imports or replacements');
    if (noop(change.actions)) continue;
    if (
      !key ||
      resource.mode !== 'managed' ||
      resource.provider_name !== provider ||
      address !== `${type}.all["${key}"]` ||
      !equal(change.actions, ['update'])
    )
      refuse('only in-place D1 or Queue settings updates are allowed');
    if (++updates > 3) refuse('at most three resources per run');
    const nullPause =
      spec.group === 'settings' && change.before?.settings?.delivery_paused === null;
    if (
      spec.group === 'settings' &&
      !nullPause &&
      change.before?.settings?.delivery_paused !== false
    )
      refuse('delivery_paused must stay false');
    for (const [field, flags] of Object.entries(change)) {
      if (!/_(unknown|sensitive)$/.test(field)) continue;
      const checkFlags =
        nullPause && field === 'after_unknown' && flags?.settings?.delivery_paused === true
          ? { ...flags, settings: { ...flags.settings, delivery_paused: false } }
          : flags;
      if (!checkFlags || typeof checkFlags !== 'object' || marked(writable(checkFlags, spec)))
        refuse('unknown or sensitive setting');
    }
    const { before, after } = change;
    if (
      typeof before.account_id !== 'string' ||
      typeof before.id !== 'string' ||
      !/^[a-f0-9]{32}$/.test(before.account_id) ||
      !spec.pattern.test(before.id) ||
      before.id !== before[spec.id]
    )
      refuse('invalid resource identity');
    const { group, rules } = spec;
    if (group === 'settings' && before.queue_name !== key)
      refuse('queue name differs from inventory');
    const pauseOmitted = nullPause && after.settings?.delivery_paused === undefined;
    if (
      group === 'settings' &&
      !pauseOmitted &&
      (after.settings?.delivery_paused !== before.settings?.delivery_paused ||
        ![false, null].includes(after.settings?.delivery_paused))
    )
      refuse('delivery_paused must stay false');
    const expected = writable(before, spec);
    expected[group] = { ...before[group] };
    if (pauseOmitted) delete expected[group].delivery_paused;
    const count = list.length;
    for (const [field, valid] of Object.entries(rules)) {
      const from = before[group]?.[field];
      const to = after[group]?.[field];
      const requested = field === 'mode' ? declared[key] : declared[key]?.[field];
      if (field === 'message_retention_period' && to < from)
        refuse('message_retention_period can only increase');
      if (!valid(from) || !valid(to) || to !== requested) refuse(`invalid or undeclared ${field}`);
      if (from === to) continue;
      expected[group][field] = to;
      list.push(`${key} ${group}.${field} ${from} -> ${to}`);
    }
    const extra = differences(expected, writable(after, spec));
    if (extra.length) refuse(`also changes ${extra.join(', ')}`);
    if (count === list.length) refuse('no supported setting changed');
    if (phase) await live(key, change[phase], phase, spec);
  }
  if (!phase && list.length) console.log(list.sort().join('\n'));
}

function usage() {
  console.error(
    'Usage: node infra/scripts/check-plan-no-destroy.mjs <plan.json> [--import-only | --create-only | --settings-only] [--root <dir>]'
  );
  process.exit(2);
}

function main() {
  const args = process.argv.slice(2);
  let importOnly = false;
  let createOnly = false;
  let settings = false;
  let root = process.env.TF_ROOT;
  let planPath;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--import-only') importOnly = true;
    else if (arg === '--create-only') createOnly = true;
    else if (arg === '--settings-only') settings = true;
    else if (arg === '--root') {
      root = args[++index];
      if (!root || root.startsWith('--')) usage();
    } else if (arg.startsWith('--') || planPath) usage();
    else planPath = arg;
  }
  if (!planPath || [importOnly, createOnly, settings].filter(Boolean).length > 1) usage();

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(planPath, 'utf8'));
  } catch {
    // The parse error can quote plan content, so it is never printed.
    console.error('::error::Failed to read or parse the plan JSON');
    process.exit(1);
  }

  if (settings) {
    return settingsOnly(parsed, root ?? 'infra', process.env.CHECK_LIVE).catch(error => {
      console.error(
        `::error::${error instanceof SettingsError ? error.message : 'Cannot verify D1 settings; check state and Cloudflare access'}`
      );
      process.exitCode = 1;
    });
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
