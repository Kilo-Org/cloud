#!/usr/bin/env node
/** Create-only guard for `infra/self-serve` plans: only `create`/`no-op` on the four self-serve types at `<type>.self_serve["<name>"]`; refuses imports, moves, forgets, other addresses and malformed plans. */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { checkPlanNoDestroy, collectHclKeys, sanitizeAddress } from './check-plan-no-destroy.mjs';
const ADDRESS =
  /^(cloudflare_d1_database|cloudflare_r2_bucket|cloudflare_workers_kv_namespace|cloudflare_queue)\.self_serve\["(?:\\.|[^"\\])+"\]$/;
const fail = (message, code = 1) => process.exit(console.error(message) ?? code);
export function checkSelfServePlan(plan) {
  const base = checkPlanNoDestroy(plan);
  if (!base.ok && base.error.startsWith('Invalid plan JSON')) return base;
  if (plan.errored !== undefined && typeof plan.errored !== 'boolean') {
    return {
      ok: false,
      violations: [],
      error: 'Invalid plan JSON: errored must be a boolean when present',
    };
  }
  if (plan.errored === true)
    return { ok: false, violations: [], error: 'Invalid plan JSON: plan is marked errored' };
  const violations = [];
  for (const change of plan.resource_changes ?? []) {
    const reasons = [];
    const actions = change.change.actions;
    if (!ADDRESS.test(change.address)) reasons.push('address');
    if (!(actions.length === 1 && (actions[0] === 'create' || actions[0] === 'no-op')))
      reasons.push('action');
    if (change.change.importing != null || change.importing != null) reasons.push('import');
    if (change.previous_address != null || change.change.previous_address != null)
      reasons.push('move');
    if (reasons.length)
      violations.push({ address: change.address, actions, reason: reasons.join(',') });
  }
  if (!violations.length) return { ok: true, violations: [], error: null };
  return {
    ok: false,
    violations,
    error: `Refusing create-only plan with create-only actions: ${violations.map(v => `${v.address} (${v.actions.join(',')}) [${v.reason}]`).join('; ')}`,
  };
}
function main() {
  const args = process.argv.slice(2);
  const rootIndex = args.indexOf('--root');
  const root = rootIndex === -1 ? process.env.TF_ROOT : args[rootIndex + 1];
  const positional = args.filter((arg, i) => !arg.startsWith('--') && args[i - 1] !== '--root');
  const unknown = args.some(arg => arg.startsWith('--') && arg !== '--root');
  if (
    unknown ||
    positional.length !== 1 ||
    (rootIndex !== -1 && (!root || root.startsWith('--')))
  ) {
    fail('Usage: node infra/scripts/check-self-serve-plan.mjs <plan.json> [--root <dir>]', 2);
  }
  let plan;
  try {
    plan = JSON.parse(readFileSync(positional[0], 'utf8'));
  } catch {
    fail('::error::Failed to read or parse the plan JSON');
  }
  const result = checkSelfServePlan(plan);
  if (!result.ok && result.error.startsWith('Invalid plan JSON')) fail(`::error::${result.error}`);
  if (!result.ok) {
    const keys = collectHclKeys(root);
    const detail = result.violations
      .map(v => `${sanitizeAddress(v.address, keys)} (${v.actions.join(',')}) [${v.reason}]`)
      .join('; ');
    fail(`::error::Refusing create-only plan: ${detail}`);
  }
  console.log(
    'OpenTofu create-only plan guard passed: only create or no-op actions on self-serve resources.'
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
