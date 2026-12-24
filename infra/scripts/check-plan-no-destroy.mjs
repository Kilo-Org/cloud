#!/usr/bin/env node
/**
 * Fails closed if an OpenTofu JSON plan (`tofu show -json <planfile>`) contains
 * any `delete` action (including `replace` = `["delete", "create"]` or `["create", "delete"]`).
 * With `--import-only`, it also rejects creates and in-place updates, so apply can only import.
 * With `--create-only`, it only accepts `["create"]` or `["no-op"]` on the four self-serve
 * Cloudflare resource types at `<type>.self_serve["<name>"]`, refusing imports, moves, forgets,
 * other addresses and malformed plans.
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
      if (!entry.isFile() || !entry.name.endsWith('.tf')) continue;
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

export function sanitizeAddress(address, allowedKeys = new Set()) {
  // A quoted key can contain `]`, so match the whole quoted string before any other bracket text.
  // Other bracket text stops at the next `[`, so many unmatched brackets take linear time.
  const segment = /\[("(?:\\.|[^"\\])*"|[^[\]"]*)\]/g;
  const text = String(address);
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
const CREATE_ONLY_ACTIONS = new Set(['create', 'no-op']);
const SELF_SERVE_ADDRESS =
  /^(cloudflare_d1_database|cloudflare_r2_bucket|cloudflare_workers_kv_namespace|cloudflare_queue)\.self_serve\["(?:\\.|[^"\\])+"\]$/;

/** Unknown actions are never printed, so a malformed plan cannot place text in the log. */
export function areKnownActions(actions) {
  return (
    Array.isArray(actions) && actions.length > 0 && actions.every(action => ACTIONS.has(action))
  );
}

function present(value) {
  return value !== undefined && value !== null;
}

export function checkPlanNoDestroy(plan, { importOnly = false, createOnly = false } = {}) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    return {
      ok: false,
      violations: [],
      error: 'Invalid plan JSON: expected top-level object',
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

  if (createOnly) {
    if (plan.errored === true) {
      return {
        ok: false,
        violations: [],
        error: 'Invalid plan JSON: plan is marked errored',
      };
    }
    if (plan.errored !== undefined && typeof plan.errored !== 'boolean') {
      return {
        ok: false,
        violations: [],
        error: 'Invalid plan JSON: errored must be a boolean when present',
      };
    }
  }

  const violations = [];
  for (const rc of changes ?? []) {
    const actions = rc?.change?.actions;
    if (
      !rc ||
      typeof rc !== 'object' ||
      Array.isArray(rc) ||
      typeof rc.change !== 'object' ||
      rc.change === null ||
      Array.isArray(rc.change) ||
      typeof rc.address !== 'string' ||
      !areKnownActions(actions)
    ) {
      return {
        ok: false,
        violations: [],
        error: 'Invalid plan JSON: a resource change has no valid address or actions',
      };
    }
    if (createOnly) {
      const reasons = [];
      if (!SELF_SERVE_ADDRESS.test(rc.address)) reasons.push('address');
      if (!(actions.length === 1 && CREATE_ONLY_ACTIONS.has(actions[0]))) reasons.push('action');
      if (present(rc.change.importing) || present(rc.importing)) reasons.push('import');
      if (present(rc.previous_address) || present(rc.change.previous_address)) reasons.push('move');
      if (rc.mode !== undefined && rc.mode !== 'managed') reasons.push('mode');
      if (reasons.length > 0) {
        violations.push({
          address: rc.address,
          actions,
          reason: reasons.join(','),
        });
      }
      continue;
    }
    const harmless = actions.length === 1 && (actions[0] === 'no-op' || actions[0] === 'read');
    if (importOnly ? !harmless : actions.includes('delete')) {
      violations.push({
        address: rc.address,
        actions,
      });
    }
  }

  if (violations.length > 0) {
    const prefix = createOnly
      ? 'Refusing create-only plan with create-only actions'
      : `Refusing plan with ${importOnly ? 'resource changes' : 'destructive actions'}`;
    return {
      ok: false,
      violations,
      error: `${prefix}: ${violations
        .map(v => `${v.address} (${v.actions.join(',')})${v.reason ? ` [${v.reason}]` : ''}`)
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
        violation =>
          `${sanitizeAddress(violation.address, keys)} (${violation.actions.join(',')})${
            violation.reason ? ` [${violation.reason}]` : ''
          }`
      )
      .join('; ');
    const prefix = createOnly
      ? 'Refusing create-only plan'
      : `Refusing plan with ${importOnly ? 'resource changes' : 'destructive actions'}`;
    console.error(`::error::${prefix}: ${detail}`);
    process.exit(1);
  }

  console.log(
    createOnly
      ? 'OpenTofu create-only plan guard passed: only create or no-op actions on self-serve resources.'
      : 'OpenTofu plan guard passed: zero delete or replace actions.'
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
