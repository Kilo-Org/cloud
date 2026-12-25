#!/usr/bin/env node
/**
 * Create-only guard for `infra/self-serve` plans (`tofu show -json <planfile>`).
 * Accepts only `["create"]` or `["no-op"]` on the four self-serve Cloudflare types at
 * `<type>.self_serve["<name>"]`; refuses imports, moves, forgets, other addresses and malformed plans.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { areKnownActions, collectHclKeys, sanitizeAddress } from './check-plan-no-destroy.mjs';

const ADDRESS =
  /^(cloudflare_d1_database|cloudflare_r2_bucket|cloudflare_workers_kv_namespace|cloudflare_queue)\.self_serve\["(?:\\.|[^"\\])+"\]$/;

export function checkSelfServePlan(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    return { ok: false, violations: [], error: 'Invalid plan JSON: expected top-level object' };
  }
  if (plan.resource_changes !== undefined && !Array.isArray(plan.resource_changes)) {
    return {
      ok: false,
      violations: [],
      error: 'Invalid plan JSON: resource_changes must be an array when present',
    };
  }
  if (plan.errored !== undefined && typeof plan.errored !== 'boolean') {
    return {
      ok: false,
      violations: [],
      error: 'Invalid plan JSON: errored must be a boolean when present',
    };
  }
  if (plan.errored === true) {
    return { ok: false, violations: [], error: 'Invalid plan JSON: plan is marked errored' };
  }

  const violations = [];
  for (const change of plan.resource_changes ?? []) {
    const actions = change?.change?.actions;
    if (
      !change ||
      typeof change !== 'object' ||
      Array.isArray(change) ||
      typeof change.change !== 'object' ||
      change.change === null ||
      Array.isArray(change.change) ||
      typeof change.address !== 'string' ||
      !areKnownActions(actions)
    ) {
      return {
        ok: false,
        violations: [],
        error: 'Invalid plan JSON: a resource change has no valid address or actions',
      };
    }
    const reasons = [];
    if (!ADDRESS.test(change.address)) reasons.push('address');
    if (!(actions.length === 1 && (actions[0] === 'create' || actions[0] === 'no-op'))) {
      reasons.push('action');
    }
    if (change.change.importing != null || change.importing != null) reasons.push('import');
    if (change.previous_address != null || change.change.previous_address != null) {
      reasons.push('move');
    }
    if (change.mode !== undefined && change.mode !== 'managed') reasons.push('mode');
    if (reasons.length > 0) {
      violations.push({ address: change.address, actions, reason: reasons.join(',') });
    }
  }

  if (violations.length > 0) {
    return {
      ok: false,
      violations,
      error: `Refusing create-only plan with create-only actions: ${violations
        .map(v => `${v.address} (${v.actions.join(',')}) [${v.reason}]`)
        .join('; ')}`,
    };
  }
  return { ok: true, violations: [], error: null };
}

function usage() {
  console.error('Usage: node infra/scripts/check-self-serve-plan.mjs <plan.json> [--root <dir>]');
  process.exit(2);
}

function main() {
  const args = process.argv.slice(2);
  let root = process.env.TF_ROOT;
  let planPath;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--root') {
      root = args[++index];
      if (!root || root.startsWith('--')) usage();
    } else if (arg.startsWith('--') || planPath) usage();
    else planPath = arg;
  }
  if (!planPath) usage();

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(planPath, 'utf8'));
  } catch {
    console.error('::error::Failed to read or parse the plan JSON');
    process.exit(1);
  }

  const result = checkSelfServePlan(parsed);
  if (!result.ok) {
    if (result.error.startsWith('Invalid plan JSON')) {
      console.error(`::error::${result.error}`);
      process.exit(1);
    }
    const keys = collectHclKeys(root);
    const detail = result.violations
      .map(v => `${sanitizeAddress(v.address, keys)} (${v.actions.join(',')}) [${v.reason}]`)
      .join('; ');
    console.error(`::error::Refusing create-only plan: ${detail}`);
    process.exit(1);
  }

  console.log(
    'OpenTofu create-only plan guard passed: only create or no-op actions on self-serve resources.'
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
