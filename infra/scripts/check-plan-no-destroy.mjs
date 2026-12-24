#!/usr/bin/env node
/**
 * Fails closed if an OpenTofu JSON plan (`tofu show -json <planfile>`) contains
 * any `delete` action (including `replace` = `["delete", "create"]` or `["create", "delete"]`).
 * With `--import-only`, it also rejects creates and in-place updates, so apply can only import.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function checkPlanNoDestroy(plan, { importOnly = false } = {}) {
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

  const violations = [];
  for (const rc of changes ?? []) {
    const actions = rc?.change?.actions;
    if (!Array.isArray(actions)) {
      return {
        ok: false,
        violations: [],
        error: `Invalid plan JSON: missing change.actions for ${String(rc?.address ?? 'unknown')}`,
      };
    }
    const harmless = actions.length === 1 && (actions[0] === 'no-op' || actions[0] === 'read');
    if (importOnly ? !harmless : actions.includes('delete')) {
      violations.push({
        address: String(rc.address ?? 'unknown'),
        actions,
      });
    }
  }

  if (violations.length > 0) {
    return {
      ok: false,
      violations,
      error: `Refusing plan with ${importOnly ? 'resource changes' : 'destructive actions'}: ${violations
        .map(v => `${v.address} (${v.actions.join(',')})`)
        .join('; ')}`,
    };
  }

  return { ok: true, violations: [], error: null };
}

function main() {
  const [planPath, flag] = process.argv.slice(2);
  if (!planPath || (flag !== undefined && flag !== '--import-only')) {
    console.error(
      'Usage: node infra/scripts/check-plan-no-destroy.mjs <plan.json> [--import-only]'
    );
    process.exit(2);
  }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(planPath, 'utf8'));
  } catch (err) {
    console.error(
      `Failed to parse plan JSON at ${planPath}: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  }

  const result = checkPlanNoDestroy(parsed, { importOnly: flag === '--import-only' });
  if (!result.ok) {
    console.error(`::error::${result.error}`);
    process.exit(1);
  }

  console.log('OpenTofu plan guard passed: zero delete or replace actions.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
