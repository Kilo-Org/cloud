#!/usr/bin/env node
/**
 * Fails closed if an OpenTofu JSON plan (`tofu show -json <planfile>`) contains
 * any `delete` action (including `replace` = `["delete", "create"]` or `["create", "delete"]`).
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function checkPlanNoDestroy(plan) {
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
    if (actions.includes('delete')) {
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
      error: `Refusing plan with destructive actions: ${violations
        .map(v => `${v.address} (${v.actions.join(',')})`)
        .join('; ')}`,
    };
  }

  return { ok: true, violations: [], error: null };
}

function main() {
  const planPath = process.argv[2];
  if (!planPath) {
    console.error('Usage: node infra/scripts/check-plan-no-destroy.mjs <plan.json>');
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

  const result = checkPlanNoDestroy(parsed);
  if (!result.ok) {
    console.error(`::error::${result.error}`);
    process.exit(1);
  }

  console.log('OpenTofu plan guard passed: zero delete or replace actions.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
