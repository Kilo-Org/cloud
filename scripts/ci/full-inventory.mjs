#!/usr/bin/env node
import { execFileSync } from 'node:child_process';

import { fullSelection, selectGroups } from '../affected-workspaces.mjs';
import { isMainModule } from '../validate.mjs';
import {
  CLOUD_AGENT_FULL_PARTS,
  CLOUD_AGENT_FULL_ROWS,
  packCloudAgentParts,
} from './cloud-agent-plan.mjs';
import { FULL_WEB_SHARDS, evaluateFilters, loadFilters } from './match-path-filters.mjs';

export const DEPLOY_GATE_VALUES = ['off', 'shadow', 'enforce', 'hold'];

export function resolveDeployGateMode(value) {
  const mode = (value ?? '').trim() === '' ? 'off' : value.trim();
  if (!DEPLOY_GATE_VALUES.includes(mode)) {
    throw new Error(
      `CI_DEPLOY_GATE=${JSON.stringify(value ?? '')} is invalid; expected one of ${DEPLOY_GATE_VALUES.join(', ')}`
    );
  }
  if (mode === 'enforce' || mode === 'hold') {
    throw new Error(
      `CI_DEPLOY_GATE=${mode} is recognized but not implemented yet; it grants no permission`
    );
  }
  return mode;
}

export const DB_SUITES = [
  'container-usage',
  'session-ingest-do',
  'session-ingest-pg',
  'worker-utils',
];

export const SCRIPT_SHARDS = ['1/2', '2/2'];

export const SPECIAL_SUITES = {
  'cloudflare-sts': [
    'mint',
    'rest-1',
    'rest-2',
    'rest-3',
    'rest-4',
    'rest-5',
    'rest-6',
    'rest-7',
    'rest-8',
    'rest-9',
    'rest-10',
    'rest-11',
    'rest-12',
    'node-1',
    'node-2',
  ],
  'cloudflare-uts': [
    'shard-1',
    'shard-2',
    'shard-3',
    'shard-4',
    'shard-5',
    'shard-6',
    'shard-7',
    'shard-8',
    'shard-9',
    'shard-10',
    'shard-11',
    'shard-12',
    'repo-script',
  ],
  'auto-routing-benchmark': ['vitest-1', 'vitest-2', 'vitest-3', 'vitest-4', 'deploy', 'python'],
  'kilo-chat': ['shard-1', 'shard-2', 'shard-3'],
  'kilo-extension': ['shard-1', 'shard-2'],
  'cloudflare-session-sync': ['shard-1', 'shard-2', 'scripts'],
};

export const WORKSPACE_EXCLUDES = [
  'services/cloud-agent-next',
  'apps/web',
  'apps/mobile',
  'packages/harness-sdk',
];

export function expandWorkspaceRows(rows) {
  const identities = [];
  for (const row of rows) {
    const suites = SPECIAL_SUITES[row.name];
    if (suites) {
      for (const suite of suites) identities.push(`${row.name}#${suite}`);
    } else {
      identities.push(row.name);
    }
  }
  return identities.sort();
}

const parseJsonList = value => {
  try {
    const parsed = JSON.parse(value ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

function dedicatedChecks({ affected, filters, groups }) {
  const checks = ['format-check', 'repo-guards'];
  const on = name => filters[name] === 'true';
  if (on('browser_acl')) checks.push('browser-acl');
  if (on('vercel_firewall_rules')) checks.push('vercel-firewall-rules');
  if (on('wiring')) checks.push('ci-wiring');
  if (on('harness_sdk')) checks.push('harness-sdk');
  if (on('mobile_diagram_host')) checks.push('mobile-diagram-host');
  if (on('session_sync')) checks.push('session-sync-postgres');
  if (on('mobile_ssh_rust')) checks.push('mobile-ssh-rust', 'mobile-ssh-rust-integration');
  if (on('sts_db_lease')) checks.push('sts-db-lease-postgres');
  if (on('cloud_agent_next')) checks.push('webhook-execution-callbacks');
  if (on('ai_gateway_secure_proxy')) checks.push('build-ai-gateway-secure-proxy');
  if (on('kilocode_backend')) checks.push('build', 'dependency-cycle-check');
  if (affected.full === true) checks.push('build-ai-gateway', 'drizzle-check');
  if (groups.typecheck_groups.includes('trpc') || groups.lint_groups.includes('trpc')) {
    checks.push('trpc-checks');
  }
  return [...new Set(checks)].sort();
}

export function inventoryFromSelection({
  base = '',
  baseValid = true,
  mainReused = false,
  affected,
  groups,
  filters,
  workspaceRows = [],
  cloudAgentParts = [],
  cloudAgentRows = null,
  dbSuites = [],
  scriptShards = [],
}) {
  const rows = cloudAgentRows ?? packCloudAgentParts(cloudAgentParts);
  const families = {
    workspaces: expandWorkspaceRows(workspaceRows),
    typecheck: [...groups.typecheck_groups],
    lint: [...groups.lint_groups],
    web:
      filters.kilocode_backend === 'true'
        ? parseJsonList(filters.web_test_shards).map(shard => `web-shard-${shard}`)
        : [],
    scripts: scriptShards.map(shard => `test-scripts-${shard}`),
    db: [...dbSuites],
    uts: parseJsonList(filters.uts_postgres_suites),
    'cloud-agent': [...cloudAgentParts],
    filters: Object.keys(loadFilters()).filter(name => filters[name] === 'true'),
    dedicated: dedicatedChecks({ affected, filters, groups }),
  };
  const counts = Object.fromEntries(
    Object.entries(families).map(([name, identities]) => [name, identities.length])
  );
  return {
    base,
    baseValid,
    mainReused,
    planSuppressedByReuse: mainReused,
    cloudAgentLogical: cloudAgentParts.length,
    cloudAgentPhysical: rows.length,
    cloudAgentRows: rows,
    counts,
    total: Object.values(counts).reduce((sum, count) => sum + count, 0),
    families,
  };
}

export function defaultWorkspaceRows(cwd = process.cwd()) {
  const args = ['scripts/changed-workspaces.sh', '--all'];
  for (const dir of WORKSPACE_EXCLUDES) args.push('--exclude', dir);
  const out = execFileSync('bash', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const rows = JSON.parse(out.trim().split('\n').pop());
  if (!Array.isArray(rows)) throw new Error('changed-workspaces.sh --all returned no matrix');
  return rows;
}

export function fullInventory({
  base = '',
  baseValid = true,
  mainReused = false,
  workspaceRows = defaultWorkspaceRows(),
} = {}) {
  const affected = fullSelection({ base, baseValid });
  const groups = selectGroups(affected);
  const filters = evaluateFilters({
    changedFiles: [],
    baseValid: true,
    full: true,
    eventName: 'push',
  });
  return inventoryFromSelection({
    base,
    baseValid,
    mainReused,
    affected,
    groups,
    filters,
    workspaceRows,
    cloudAgentParts: [...CLOUD_AGENT_FULL_PARTS],
    cloudAgentRows: [...CLOUD_AGENT_FULL_ROWS],
    dbSuites: filters.test_scripts_db === 'true' ? [...DB_SUITES] : [],
    scriptShards: filters.test_scripts === 'true' || affected.full ? [...SCRIPT_SHARDS] : [],
  });
}

export function missingObligations(inventory, { workspaceIdentities = null } = {}) {
  const missing = [];
  const requireAll = (family, expected) => {
    const present = new Set(inventory.families[family] ?? []);
    for (const identity of expected) {
      if (!present.has(identity)) missing.push(`${family}:${identity}`);
    }
  };
  const groups = selectGroups(fullSelection({ items: [] }));
  requireAll('typecheck', groups.typecheck_groups);
  requireAll('lint', groups.lint_groups);
  requireAll(
    'web',
    FULL_WEB_SHARDS.map(shard => `web-shard-${shard}`)
  );
  requireAll(
    'scripts',
    SCRIPT_SHARDS.map(shard => `test-scripts-${shard}`)
  );
  requireAll('db', DB_SUITES);
  requireAll('cloud-agent', CLOUD_AGENT_FULL_PARTS);
  requireAll('filters', Object.keys(loadFilters()));
  requireAll(
    'uts',
    parseJsonList(
      evaluateFilters({ changedFiles: [], baseValid: true, full: true, eventName: 'push' })
        .uts_postgres_suites
    )
  );
  if (workspaceIdentities) {
    requireAll('workspaces', workspaceIdentities);
  } else if ((inventory.families.workspaces ?? []).length === 0) {
    missing.push('workspaces:<all>');
  }
  for (const check of [
    'browser-acl',
    'build',
    'build-ai-gateway',
    'build-ai-gateway-secure-proxy',
    'ci-wiring',
    'dependency-cycle-check',
    'drizzle-check',
    'format-check',
    'harness-sdk',
    'mobile-diagram-host',
    'mobile-ssh-rust',
    'repo-guards',
    'session-sync-postgres',
    'sts-db-lease-postgres',
    'trpc-checks',
    'vercel-firewall-rules',
    'webhook-execution-callbacks',
  ]) {
    if (!(inventory.families.dedicated ?? []).includes(check)) {
      missing.push(`dedicated:${check}`);
    }
  }
  return missing;
}

export function formatInventoryRecord(inventory, { mode, durationMs }) {
  return `full-inventory ${JSON.stringify({ mode, durationMs, ...inventory })}`;
}

export function runFullInventory({
  env = process.env,
  stdout = process.stdout,
  workspaceRows,
} = {}) {
  const mode = resolveDeployGateMode(env.CI_DEPLOY_GATE);
  if (mode === 'off') return null;
  const started = performance.now();
  const inventory = fullInventory({
    base: env.BASE_SHA ?? '',
    baseValid: env.BASE_VALID !== 'false',
    mainReused: env.MAIN_REUSED === 'true' || env.SKIP_HEAVY === 'true',
    ...(workspaceRows ? { workspaceRows } : {}),
  });
  const missing = missingObligations(inventory);
  const durationMs = Math.round(performance.now() - started);
  const line = formatInventoryRecord(inventory, { mode, durationMs });
  stdout.write(`${line}\n`);
  if (missing.length > 0) {
    throw new Error(`full inventory is missing obligations: ${missing.join(', ')}`);
  }
  return inventory;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    runFullInventory();
  } catch (error) {
    console.error(`full-inventory: ${error.message}`);
    process.exit(1);
  }
}
