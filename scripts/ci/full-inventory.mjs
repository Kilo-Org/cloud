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
  const mode = (value ?? '').trim();
  if (mode === '' || mode.toLowerCase() === 'off') return 'off';
  if (mode === 'shadow') return 'shadow';
  if (mode === 'enforce' || mode === 'hold') {
    throw new Error(
      `CI_DEPLOY_GATE=${mode} is recognized but not implemented yet; it grants no permission`
    );
  }
  throw new Error(
    `CI_DEPLOY_GATE=${JSON.stringify(value ?? '')} is invalid; expected one of ${DEPLOY_GATE_VALUES.join(', ')}`
  );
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

const onFilter =
  name =>
  ({ filters }) =>
    filters[name] === 'true';

export const DEDICATED_RULES = [
  { check: 'format-check', when: () => true },
  { check: 'repo-guards', when: () => true },
  { check: 'browser-acl', when: onFilter('browser_acl') },
  { check: 'vercel-firewall-rules', when: onFilter('vercel_firewall_rules') },
  { check: 'ci-wiring', when: onFilter('wiring') },
  { check: 'harness-sdk', when: onFilter('harness_sdk') },
  { check: 'mobile-diagram-host', when: onFilter('mobile_diagram_host') },
  { check: 'session-sync-postgres', when: onFilter('session_sync') },
  { check: 'mobile-ssh-rust', when: onFilter('mobile_ssh_rust') },
  { check: 'mobile-ssh-rust-integration', when: onFilter('mobile_ssh_rust') },
  { check: 'sts-db-lease-postgres', when: onFilter('sts_db_lease') },
  { check: 'webhook-execution-callbacks', when: onFilter('cloud_agent_next') },
  { check: 'build-ai-gateway-secure-proxy', when: onFilter('ai_gateway_secure_proxy') },
  { check: 'build', when: onFilter('kilocode_backend') },
  { check: 'dependency-cycle-check', when: onFilter('kilocode_backend') },
  { check: 'build-ai-gateway', when: ({ affected }) => affected.full === true },
  { check: 'drizzle-check', when: ({ affected }) => affected.full === true },
  {
    check: 'trpc-checks',
    when: ({ groups }) =>
      groups.typecheck_groups.includes('trpc') || groups.lint_groups.includes('trpc'),
  },
];

function dedicatedChecks(selection) {
  return DEDICATED_RULES.filter(rule => rule.when(selection))
    .map(rule => rule.check)
    .sort();
}

export const JOB_FAMILIES = {
  'workspace-tests': 'workspaces',
  'typecheck-groups': 'typecheck',
  'lint-groups': 'lint',
  'web-test': 'web',
  'test-scripts': 'scripts',
  'test-scripts-db': 'db',
  'uts-postgres': 'uts',
  'cloud-agent-next': 'cloud-agent',
};

export const JOB_EXCLUSIONS = {
  changes: 'the selection job itself; it runs no checks of its own',
  test: 'fan-in aggregate over the jobs the other families already name',
  typecheck: 'fan-in aggregate over the typecheck family',
  lint: 'fan-in aggregate over the lint family',
  'uts-migrations':
    'production migration that runs only on main pushes; later slices gate the migration receipt separately from test selection',
};

export function workflowCoverageProblems({
  jobNames,
  specialSuiteNames,
  workspaceExcludes,
  scriptShards,
}) {
  const problems = [];
  const dedicated = new Set(DEDICATED_RULES.map(rule => rule.check));
  const jobs = new Set(jobNames);
  for (const job of jobNames) {
    if (!JOB_FAMILIES[job] && !dedicated.has(job) && !JOB_EXCLUSIONS[job]) {
      problems.push(`job ${job} maps to no inventory family, dedicated check, or exclusion`);
    }
  }
  for (const job of [...Object.keys(JOB_FAMILIES), ...Object.keys(JOB_EXCLUSIONS), ...dedicated]) {
    if (!jobs.has(job)) problems.push(`inventory maps job ${job} but the workflow has no such job`);
  }
  const compare = (label, expected, actual) => {
    const expectedSet = new Set(expected);
    const actualSet = new Set(actual);
    for (const value of actual) {
      if (!expectedSet.has(value)) problems.push(`${label} ${value} is missing from the inventory`);
    }
    for (const value of expected) {
      if (!actualSet.has(value)) problems.push(`${label} ${value} is missing from the workflow`);
    }
  };
  compare('special suite', Object.keys(SPECIAL_SUITES), specialSuiteNames);
  compare('workspace exclude', WORKSPACE_EXCLUDES, workspaceExcludes);
  compare('script shard', SCRIPT_SHARDS, scriptShards);
  return problems;
}

export function inventoryFromSelection({
  base = '',
  baseValid = true,
  mainReused = false,
  planSuppressedByReuse = mainReused,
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
    planSuppressedByReuse,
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
  planSuppressedByReuse = mainReused,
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
    planSuppressedByReuse,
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
  requireAll(
    'dedicated',
    DEDICATED_RULES.map(rule => rule.check)
  );
  return missing;
}

export function formatInventoryRecord(inventory, { mode, durationMs }) {
  return `full-inventory ${JSON.stringify({ mode, durationMs, ...inventory })}`;
}

const SHA_RE = /^[0-9a-f]{40}$/;

function resolvedBaseValid(base) {
  if (!SHA_RE.test(base)) return false;
  try {
    execFileSync('git', ['cat-file', '-e', `${base}^{commit}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function runFullInventory({
  env = process.env,
  stdout = process.stdout,
  workspaceRows,
} = {}) {
  const mode = resolveDeployGateMode(env.CI_DEPLOY_GATE);
  if (mode === 'off') return null;
  const started = performance.now();
  const base = env.BASE_SHA ?? '';
  const inventory = fullInventory({
    base,
    baseValid:
      env.BASE_VALID === 'true'
        ? true
        : env.BASE_VALID === 'false'
          ? false
          : resolvedBaseValid(base),
    mainReused: env.MAIN_REUSED === 'true',
    planSuppressedByReuse: env.MAIN_REUSED === 'true' || env.SKIP_HEAVY === 'true',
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
