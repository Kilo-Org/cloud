#!/usr/bin/env node
/** Refuses an OpenTofu JSON plan that does anything except create the four self-serve resource types. */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { areKnownActions, collectHclKeys, sanitizeAddress } from './check-plan-no-destroy.mjs';

const CREATABLE = new Set([
  'cloudflare_d1_database',
  'cloudflare_queue',
  'cloudflare_r2_bucket',
  'cloudflare_workers_kv_namespace',
]);

/** Returns the refused changes, or throws when the plan is not a complete, readable plan. */
export function findRefusedChanges(plan) {
  if (typeof plan?.format_version !== 'string' || plan.errored === true) {
    throw new Error('malformed plan');
  }
  const changes = plan.resource_changes ?? [];
  if (!Array.isArray(changes)) throw new Error('malformed plan');
  const refused = [];
  for (const { address, type, previous_address: movedFrom, change } of changes) {
    if (typeof address !== 'string' || !areKnownActions(change?.actions)) {
      throw new Error('malformed plan');
    }
    const [action] = change.actions;
    const allowed =
      change.actions.length === 1 &&
      (action === 'no-op' || action === 'read' || (action === 'create' && CREATABLE.has(type)));
    // An import or a move keeps the action `no-op`, but it changes what the state owns.
    if (allowed && !change.importing && !movedFrom) continue;
    const labels = [...change.actions];
    if (change.importing) labels.push('import');
    if (movedFrom) labels.push('move');
    refused.push({ address, labels });
  }
  return refused;
}

function main() {
  const [planPath, root, ...rest] = process.argv.slice(2);
  if (!planPath || !root || rest.length) {
    console.error('Usage: node infra/scripts/check-plan-create-only.mjs <plan.json> <root>');
    process.exit(2);
  }
  let refused;
  try {
    refused = findRefusedChanges(JSON.parse(readFileSync(planPath, 'utf8')));
  } catch {
    // The error can quote plan content, so it is never printed.
    console.error('::error::Failed to read or parse the plan JSON');
    process.exit(1);
  }
  if (refused.length) {
    const keys = collectHclKeys(root);
    const detail = refused.map(
      ({ address, labels }) => `${sanitizeAddress(address, keys)} (${labels.join(',')})`
    );
    console.error(`::error::Refusing a plan that does more than create: ${detail.join('; ')}`);
    process.exit(1);
  }
  console.log('Create-only plan guard passed.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
