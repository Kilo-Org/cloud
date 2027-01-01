#!/usr/bin/env node
// Pack the expanded workspace-test matrix into bounded physical jobs.
// Input is the final expanded logical matrix (never regenerated here).
// Fixed budget: at most 48 bins, 9 members per bin, 2 concurrent commands
// per bin on warm runners (1 on vendor fallback). Concurrency is a fixed
// constant, never derived from the host CPU count: a bin budgets 8 GiB per
// active workspace process tree (2 x 8 GiB + 5 GiB parent/pnpm overhead
// within 21 GiB) and stays far below the 2048 container process limit
// because each member also caps its own Vitest workers (fixed cap 4, lower
// where a workspace config demands it).
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// 48 bins: every packed cloudflare-sts/cloudflare-uts suite takes a bin of
// its own (29 at the broad selection), leaving 19 bins for other work.
export const MAX_BINS = 48;
export const MAX_MEMBERS_PER_BIN = 9;
export const PACKED_CONCURRENCY = 2;
export const VENDOR_CONCURRENCY = 1;
// Lane budget in seconds. At 70s a packed job ran 68-70s of tests plus
// ~20s of setup and wait, so a typical PR paid ~90s for its slowest bin.
// At 22s heavy workspaces run in their own lane instead of stacking behind
// each other; the workerd suites and any member heavier than the target still
// run solo in their lane (see packMatrix).
export const TARGET_LANE_SECONDS = 22;
export const MIN_PACKED_ROWS = 10;
export const UNKNOWN_WEIGHT_SECONDS = 45;
export const PACKED_TIMEOUT_MINUTES = 30;
export const MEMBER_TIMEOUT_MINUTES = 8;

export const SPECIAL_SUITES = {
  'cloudflare-sts': ['mint', ...range('rest-', 12), ...range('node-', 4)],
  'cloudflare-internal-read-proxy': range('shard-', 2),
  'cloudflare-uts': [
    ...range('shard-', 12),
    ...range('repo-script-unit-', 3),
    'repo-script-repo',
    'repo-script-script',
  ],
  'auto-routing-benchmark': [...range('vitest-', 4), 'deploy', 'python'],
  'kilo-chat': range('shard-', 3),
  'kilo-extension': range('shard-', 2),
  'cloudflare-session-sync': ['shard-1', 'shard-2', 'scripts'],
};
function range(prefix, count) {
  return Array.from({ length: count }, (_, i) => `${prefix}${i + 1}`);
}

const ALWAYS_ISOLATED = new Set([
  '@kilocode/harness-sdk',
  '@kilocode/github-egress',
  'kilo-mcp',
  'kilo-extension',
]);

// Workspaces whose suites boot workerd and spend most of their time in
// esbuild transforms. Two of them sharing a packed bin starve each other
// on the runner's vCPUs (cloudflare-sts#rest-6 + cloudflare-uts#shard-11
// took 58s in packed-03), so every member runs in a bin of its own.
export const HEAVY_WORKERD_SUITES = new Set(['cloudflare-sts', 'cloudflare-uts']);

// Rows whose measured wall time at the packed worker cap exceeds the lane
// target stay in their own legacy job. Every other packed row runs at cap 4;
// rows heavier than the lane target get a lane of their own in packMatrix
// instead of stacking. The UTS Node suites all stay unpacked: the unit shards
// are the former 66-80s repo-script workload spread across three processes,
// and repo-script-repo (9s) plus repo-script-script (7s) spawn subprocesses
// (`wrangler --dry-run`, child timers, and git-driven fixtures) that do not
// belong inside a packed bin beside another workspace's process tree.
export const UNPACKED_CAPPED = new Set([
  'cloudflare-uts#repo-script-unit-1',
  'cloudflare-uts#repo-script-unit-2',
  'cloudflare-uts#repo-script-unit-3',
  'cloudflare-uts#repo-script-repo',
  'cloudflare-uts#repo-script-script',
]);

// Measured successful command-step durations (seconds) from the broad run.
// Measured on 2026-12-30 post-#25922/#25992/#26317/#26340 (rescaled to the
// CI baseline): kilo-code-review-worker, cloudflare-usage-ingest,
// notifications, @kilocode/encryption, cloudflare-git-token-service.
export const WEIGHTS = {};
{
  const put = (name, suite, seconds) => (WEIGHTS[suite ? `${name}#${suite}` : name] = seconds);
  put('cloudflare-sts', 'mint', 61);
  [29, 58, 68, 36, 52, 60, 59, 31, 33, 39, 59, 22].forEach((s, i) =>
    put('cloudflare-sts', `rest-${i + 1}`, s)
  );
  [22, 22, 22, 22].forEach((s, i) => put('cloudflare-sts', `node-${i + 1}`, s));
  [53, 27, 40, 40, 34, 61, 32, 40, 32, 44, 49, 23].forEach((s, i) =>
    put('cloudflare-uts', `shard-${i + 1}`, s)
  );
  put('cloudflare-uts', 'repo-script-unit-1', 36);
  put('cloudflare-uts', 'repo-script-unit-2', 32);
  put('cloudflare-uts', 'repo-script-unit-3', 31);
  put('cloudflare-uts', 'repo-script-repo', 9);
  put('cloudflare-uts', 'repo-script-script', 7);
  [54, 48, 63, 30].forEach((s, i) => put('auto-routing-benchmark', `vitest-${i + 1}`, s));
  put('auto-routing-benchmark', 'deploy', 59);
  [50, 55, 34].forEach((s, i) => put('kilo-chat', `shard-${i + 1}`, s));
  put('cloudflare-session-sync', 'shard-1', 48);
  put('cloudflare-session-sync', 'shard-2', 49);
  put('cloudflare-session-sync', 'scripts', 14);
  for (const [name, s] of Object.entries({
    '@kilocode/db': 35,
    '@kilocode/cloud-agent-profile': 13,
    'event-service': 31,
    'cloudflare-ai-attribution': 5,
    '@kilocode/worker-utils': 12,
    'cloudflare-audit-relay': 31,
    'kilo-code-review-worker': 12,
    'container-usage-meter': 5,
    'auto-routing': 21,
    'cloudflare-gmail-push': 6,
    'cloudflare-git-token-service': 22,
    'cloudflare-internal-read-proxy#shard-1': 20,
    'cloudflare-internal-read-proxy#shard-2': 20,
    'kiloclaw-billing': 11,
    'cloudflare-model-eval-ingest': 6,
    kiloclaw: 24,
    'cloudflare-o11y': 35,
    notifications: 48,
    'github-app-relay': 24,
    '@kilocode/sandbox-egress': 10,
    'cloudflare-security-auto-analysis': 18,
    'kiloclaw-inbound-email': 4,
    'cloudflare-security-sync': 6,
    'cloudflare-session-ingest': 24,
    'cloudflare-models-health-check': 2,
    'cloudflare-scim-sync': 3,
    'cloudflare-usage-ingest': 25,
    'user-data-export': 6,
    'cloudflare-uts-feed': 16,
    'cloudflare-webhook-agent-ingest': 13,
    'cloudflare-web-health-check': 2,
    // Rows first seen in a full run (step durations from that run).
    '@kiloclaw/kilo-chat': 33,
    '@kiloclaw/kiloclaw-customizer': 3,
    '@kiloclaw/kiloclaw-morning-briefing': 1,
    '@kilocode/ai-gateway-secure-proxy-contracts': 1,
    '@kilocode/app-shared': 3,
    '@kilocode/auto-routing-contracts': 4,
    '@kilocode/cloud-agent-sdk': 7,
    '@kilocode/container-usage': 1,
    '@kilocode/encryption': 3,
    '@kilocode/env-config': 3,
    '@kilocode/event-service': 2,
    '@kilocode/github-egress': 20,
    '@kilocode/github-egress-client': 5,
    '@kilocode/harness-sdk': 31,
    '@kilocode/kilo-chat': 2,
    '@kilocode/kilo-chat-hooks': 2,
    '@kilocode/kiloclaw-instance-tiers': 1,
    '@kilocode/kiloclaw-secret-catalog': 2,
    '@kilocode/notifications': 2,
    '@kilocode/organization-entitlement': 1,
    '@kilocode/sandbox': 5,
    '@kilocode/secrets-client': 23,
    '@kilocode/service-token-client': 13,
    '@kilocode/sts-contracts': 5,
    '@kilocode/usage-contracts': 1,
    '@kilocode/uts-contracts': 3,
    '@kilocode/verify': 18,
    '@kilocode/worker-uts-auth': 3,
    'ai-gateway-secure-proxy': 2,
    'kilo-mcp': 28,
    pages: 2,
    'pages-output': 1,
    'pages-prod': 1,
  }))
    put(name, null, s);
}

export function logicalId(member) {
  return member.suite ? `${member.name}#${member.suite}` : member.name;
}
export function weightFor(member) {
  return WEIGHTS[logicalId(member)] ?? UNKNOWN_WEIGHT_SECONDS;
}

// Typed logical command for a member; identical to the legacy workflow steps.
// Returns an argv array (no shell). `scriptsFiles` is injectable for tests.
export function commandFor(member, scriptsFiles = null) {
  const { name, suite } = member;
  const shard = prefix => Number(suite.slice(prefix.length));
  if (name === 'cloudflare-sts') {
    if (suite === 'mint')
      return [
        'pnpm',
        '--filter',
        name,
        'run',
        'test:workers',
        'test/worker/mint-core.test.ts',
        'test/worker/mint-policy.test.ts',
        'test/worker/mint-ci.test.ts',
        'test/worker/mint-refusals.test.ts',
      ];
    if (suite?.startsWith('rest-'))
      return [
        'pnpm',
        '--filter',
        name,
        'run',
        'test:workers',
        '--exclude',
        'test/worker/mint-*.test.ts',
        `--shard=${shard('rest-')}/12`,
      ];
    if (suite?.startsWith('node-'))
      return ['pnpm', '--filter', name, 'run', 'test:node', `--shard=${shard('node-')}/4`];
  }
  if (name === 'cloudflare-internal-read-proxy' && suite?.startsWith('shard-'))
    return ['pnpm', '--filter', name, 'exec', 'vitest', 'run', `--shard=${shard('shard-')}/2`];
  if (name === 'cloudflare-uts') {
    if (suite?.startsWith('shard-'))
      return ['pnpm', '--filter', name, 'run', 'test:workers', `--shard=${shard('shard-')}/12`];
    const unitShard = /^repo-script-unit-([1-3])$/.exec(suite ?? '');
    if (unitShard)
      return [
        'pnpm',
        '--filter',
        name,
        'exec',
        'vitest',
        'run',
        '--config',
        'vitest.node.config.ts',
        '--project',
        'unit',
        `--shard=${unitShard[1]}/3`,
      ];
    if (suite === 'repo-script-repo' || suite === 'repo-script-script')
      return [
        'pnpm',
        '--filter',
        name,
        'exec',
        'vitest',
        'run',
        '--config',
        'vitest.node.config.ts',
        '--project',
        suite === 'repo-script-repo' ? 'repo' : 'script',
      ];
  }
  if (name === 'auto-routing-benchmark') {
    if (suite?.startsWith('vitest-'))
      return ['pnpm', '--filter', name, 'exec', 'vitest', 'run', `--shard=${shard('vitest-')}/4`];
    if (suite === 'deploy') return ['pnpm', '--filter', name, 'run', 'test:deploy'];
  }
  if (name === 'kilo-chat' && suite?.startsWith('shard-'))
    return ['pnpm', '--filter', name, 'exec', 'vitest', 'run', `--shard=${shard('shard-')}/3`];
  if (name === 'cloudflare-session-sync') {
    if (suite?.startsWith('shard-'))
      return ['pnpm', '--filter', name, 'exec', 'vitest', 'run', `--shard=${shard('shard-')}/2`];
    if (suite === 'scripts') {
      const files = scriptsFiles ?? defaultSessionSyncScripts();
      if (files.length === 0)
        throw new Error('cloudflare-session-sync#scripts matched no script test files');
      return ['node', '--test', ...files];
    }
  }
  if (suite) throw new Error(`no packed command for ${logicalId(member)}`);
  return ['pnpm', '--filter', name, 'test'];
}
function defaultSessionSyncScripts() {
  try {
    return readdirSync('services/session-sync/scripts')
      .filter(f => f.endsWith('.test.mjs'))
      .sort()
      .map(f => `services/session-sync/scripts/${f}`);
  } catch {
    return [];
  }
}

const ROW_KEYS = new Set(['name', 'dir', 'runner', 'suite', 'fast']);
export function validateRows(rows) {
  if (!Array.isArray(rows)) throw new Error('workspace matrix is not an array');
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row))
      throw new Error('malformed workspace row');
    for (const key of Object.keys(row))
      if (!ROW_KEYS.has(key)) throw new Error(`unexpected field ${key} in workspace row`);
    if (typeof row.name !== 'string' || !row.name) throw new Error('workspace row missing name');
    if (
      typeof row.dir !== 'string' ||
      !row.dir ||
      row.dir.startsWith('/') ||
      row.dir.includes('..')
    )
      throw new Error(`workspace row ${row.name} has invalid dir`);
    if (typeof row.runner !== 'string' || !row.runner)
      throw new Error(`workspace row ${row.name} missing runner`);
    if (row.suite !== undefined && (typeof row.suite !== 'string' || !row.suite))
      throw new Error(`workspace row ${row.name} has invalid suite`);
    if (row.fast !== undefined && row.fast !== true)
      throw new Error(`workspace row ${row.name} has invalid fast`);
    const id = logicalId(row);
    if (seen.has(id)) throw new Error(`duplicate logical workspace row ${id}`);
    seen.add(id);
  }
  return rows;
}

export function isPackable(member, ctx = {}) {
  if (member.fast) return false;
  if (member.suite === 'python') return false;
  if (ALWAYS_ISOLATED.has(member.name)) return false;
  if (member.name === 'cloudflare-session-ingest' && ctx.heartbeatResponsible) return false;
  if (UNPACKED_CAPPED.has(logicalId(member))) return false;
  const suites = SPECIAL_SUITES[member.name];
  if (suites) {
    if (!member.suite || !suites.includes(member.suite)) return false;
  } else if (member.suite) return false;
  const runners = [ctx.runnerMedium, ctx.runnerDefault].filter(Boolean);
  if (runners.length && !runners.includes(member.runner)) return false;
  try {
    commandFor(member, ['services/session-sync/scripts/x.test.mjs']);
  } catch {
    return false;
  }
  return true;
}

export function packingEnabled(env = process.env, warn = () => {}) {
  const value = env.CI_PACK_TESTS ?? '';
  if (value !== '' && value !== 'on' && value !== 'off') {
    warn(`invalid CI_PACK_TESTS=${value}; using legacy matrix`);
    return false;
  }
  if (value !== 'on') return false;
  // Full mode (the enforcing main-push deploy gate) always runs the legacy
  // matrix: the full inventory and verdict name the unpacked workspace steps.
  if (env.FORCE_FULL === 'true') return false;
  return env.GITHUB_EVENT_NAME === 'pull_request' || env.GITHUB_EVENT_NAME === 'merge_group';
}

function countFfdLanes(rows, target) {
  const loads = [];
  for (const row of [...rows].sort((a, b) => b.weight - a.weight)) {
    const idx = loads.findIndex(load => load + row.weight <= target);
    if (idx >= 0) loads[idx] += row.weight;
    else loads.push(row.weight);
  }
  return loads.length;
}
function minLanesForWeights(weights, target) {
  return countFfdLanes(
    weights.map(weight => ({ weight })),
    target
  );
}

export function packMatrix(
  rows,
  {
    enabled = false,
    runnerMedium = 'ubuntu-latest',
    runnerDefault = 'ubuntu-latest',
    heartbeatResponsible = false,
    minPackedRows = MIN_PACKED_ROWS,
    weights = WEIGHTS,
  } = {}
) {
  validateRows(rows);
  if (!enabled || rows.length === 0) return { matrix: rows, expected: {} };
  const memberWeight = m => weights[logicalId(m)] ?? UNKNOWN_WEIGHT_SECONDS;
  const ctx = { runnerMedium, runnerDefault, heartbeatResponsible };
  const eligible = rows.filter(r => isPackable(r, ctx));
  const isolated = rows.filter(r => !isPackable(r, ctx));
  // Small selections keep their parallel legacy jobs: below this many
  // eligible rows the saved registrations rarely repay the longer lane.
  if (eligible.length < minPackedRows) return { matrix: rows, expected: {} };
  const solo = eligible.filter(m => HEAVY_WORKERD_SUITES.has(m.name));
  const rest = eligible.filter(m => !HEAVY_WORKERD_SUITES.has(m.name));
  if (solo.length > MAX_BINS) throw new Error('heavy workerd suites exceed packed bin capacity');
  // Heavy rows (>TARGET_LANE_SECONDS) occupy a lane of their own; their
  // solo-lane seconds are not packable, so the exact lane demand is heavy
  // lanes plus packed light lanes.
  const heavy = rest.filter(m => memberWeight(m) > TARGET_LANE_SECONDS);
  const light = rest.filter(m => memberWeight(m) <= TARGET_LANE_SECONDS);
  const heavyCount = heavy.length;
  const heavyBins = Math.ceil(heavyCount / 2);
  const heavyByWorkspace = new Map();
  for (const m of heavy) heavyByWorkspace.set(m.name, (heavyByWorkspace.get(m.name) ?? 0) + 1);
  const lightWeightsByWorkspace = new Map();
  for (const m of light) {
    const list = lightWeightsByWorkspace.get(m.name) ?? [];
    list.push(memberWeight(m));
    lightWeightsByWorkspace.set(m.name, list);
  }
  let maxHeavyPerWorkspace = 0;
  let maxSameWorkspaceBins = 0;
  for (const [name, count] of heavyByWorkspace) {
    maxHeavyPerWorkspace = Math.max(maxHeavyPerWorkspace, count);
    // A heavy lane stays alone, and same-workspace rows cannot run in
    // parallel lanes of one bin, so same-workspace lights need enough
    // distinct bins (via FFD over their actual weights) without that
    // workspace's heavy rows.
    const lightBinsForWorkspace = minLanesForWeights(
      lightWeightsByWorkspace.get(name) ?? [],
      TARGET_LANE_SECONDS
    );
    maxSameWorkspaceBins = Math.max(maxSameWorkspaceBins, count + lightBinsForWorkspace);
  }
  const lightRows = light.map(member => ({ weight: memberWeight(member) }));
  const lightLanes = countFfdLanes(lightRows, TARGET_LANE_SECONDS);
  const binsForLanes = Math.ceil((heavyCount + lightLanes) / 2);
  let maxLightWorkspaceBins = 0;
  for (const list of lightWeightsByWorkspace.values())
    maxLightWorkspaceBins = Math.max(
      maxLightWorkspaceBins,
      minLanesForWeights(list, TARGET_LANE_SECONDS)
    );
  const memberCapBins = Math.ceil(rest.length / MAX_MEMBERS_PER_BIN);
  const restBinCount =
    rest.length === 0
      ? 0
      : Math.min(
          MAX_BINS - solo.length,
          Math.max(
            heavyBins,
            maxHeavyPerWorkspace,
            maxSameWorkspaceBins,
            binsForLanes,
            maxLightWorkspaceBins,
            memberCapBins,
            1
          )
        );
  if (restBinCount * MAX_MEMBERS_PER_BIN < rest.length)
    throw new Error('eligible rows exceed packed bin capacity');
  const soloBins = solo.map(member => {
    const weight = memberWeight(member);
    return {
      members: [{ ...member, lane: 0 }],
      loads: [weight, 0],
      laneCounts: [1, 0],
      laneHeavy: [weight > TARGET_LANE_SECONDS, false],
    };
  });
  const bins = Array.from({ length: restBinCount }, () => ({
    members: [],
    loads: [0, 0],
    laneCounts: [0, 0],
    laneHeavy: [false, false],
  }));
  const sorted = [...rest].sort(
    (a, b) =>
      memberWeight(b) - memberWeight(a) ||
      (logicalId(a) < logicalId(b) ? -1 : logicalId(a) > logicalId(b) ? 1 : 0)
  );
  for (const member of sorted) {
    const weight = memberWeight(member);
    const isHeavy = weight > TARGET_LANE_SECONDS;
    const hardInvariants = ({ bi, lane }) => {
      const bin = bins[bi];
      if (bin.members.length >= MAX_MEMBERS_PER_BIN) return false;
      return !bin.members.some(m => m.name === member.name && m.lane !== lane);
    };
    const lanes = [];
    bins.forEach((bin, bi) => {
      for (let lane = 0; lane < 2; lane++) lanes.push({ bi, lane, load: bin.loads[lane] });
    });
    lanes.sort((a, b) => a.load - b.load || a.bi - b.bi || a.lane - b.lane);
    // A heavy member runs alone in its lane: stacking a second member
    // behind a 61s suite would push the bin's wall past the heavy
    // member itself. The other lane of the bin stays free for work that
    // fits beside it. Light members never join a heavy lane.
    let choice = null;
    if (isHeavy) {
      choice = lanes.find(
        ({ bi, lane }) => hardInvariants({ bi, lane }) && bins[bi].laneCounts[lane] === 0
      );
    } else {
      // Stack light members into an already-open bin's lightest fitting
      // non-heavy lane before opening a fresh empty bin. Picking the
      // lightest lane in an open bin balances both parallel lanes and
      // keeps per-lane worst-case timeouts well under BIN_DEADLINE_MS.
      const started = lanes
        .filter(
          ({ bi, lane }) =>
            bins[bi].members.length > 0 &&
            !bins[bi].laneHeavy[lane] &&
            bins[bi].loads[lane] + weight <= TARGET_LANE_SECONDS &&
            hardInvariants({ bi, lane })
        )
        .sort((a, b) => a.load - b.load || a.bi - b.bi || a.lane - b.lane);
      choice = started[0];
      choice ??= lanes.find(
        ({ bi, lane }) => hardInvariants({ bi, lane }) && !bins[bi].laneHeavy[lane]
      );
    }
    // When MAX_BINS is saturated with heavy lanes (for example a run of
    // unknown-weight workspaces), the alone-in-lane preference yields to
    // the hard invariants instead of failing planning.
    choice ??= lanes.find(hardInvariants);
    if (!choice)
      throw new Error(`no lane can take ${logicalId(member)} without same-workspace parallelism`);
    const bin = bins[choice.bi];
    bin.members.push({ ...member, lane: choice.lane });
    bin.loads[choice.lane] += weight;
    bin.laneCounts[choice.lane] += 1;
    if (isHeavy) bin.laneHeavy[choice.lane] = true;
  }
  const usedBins = [...soloBins, ...bins.filter(b => b.members.length > 0)];
  const packed = usedBins.map((bin, i) => ({
    name: `packed-${String(i + 1).padStart(2, '0')}`,
    runner: runnerMedium,
    bin: i + 1,
    members: bin.members,
    predictedSeconds: Math.max(...bin.loads),
  }));
  // predictedSeconds is a planner aid; the workflow matrix keeps it harmless.
  const matrix = [...packed, ...isolated];
  const flat = matrix.flatMap(r => (r.bin ? r.members.map(({ lane: _lane, ...m }) => m) : [r]));
  const canon = list =>
    list.map(m => JSON.stringify(Object.fromEntries(Object.entries(m).sort()))).sort();
  if (JSON.stringify(canon(flat)) !== JSON.stringify(canon(rows)))
    throw new Error('packed plan does not preserve the logical matrix multiset');
  const expected = {};
  for (const row of packed)
    expected[`bin_${String(row.bin).padStart(2, '0')}`] = row.members.map(logicalId).join(',');
  return { matrix, expected, bins: packed };
}

export const EXTRA_CLOSURES = {
  'auto-routing': ['auto-routing-benchmark...'],
  'kilo-code-review-worker': ['cloudflare-sts...'],
  'cloudflare-git-token-service': ['cloudflare-sts...'],
  'github-app-relay': ['cloudflare-sts...'],
  'cloudflare-scim-sync': ['cloudflare-sts...'],
  'cloudflare-session-sync': ['cloudflare-sts...'],
  kiloclaw: ['kiloclaw-controller...'],
  'kilo-mcp': ['@kilocode/worker-utils...'],
  'cloudflare-o11y': ['cloudflare-internal-read-proxy...'],
  'cloudflare-session-ingest': ['notifications...', 'cloudflare-security-auto-analysis...'],
  'cloudflare-sts': [
    'cloudflare-git-token-service...',
    'kilo-chat...',
    'cloudflare-session-ingest...',
    'cloud-agent-next...',
    'cloudflare-ai-attribution...',
    'auto-routing-benchmark...',
    'auto-routing...',
    'kilo-code-review-worker...',
    'cloudflare-scim-sync...',
    'cloudflare-session-sync...',
    'user-data-export...',
  ],
  '@kilocode/uts-contracts': ['@kilocode/app-shared...'],
  '@kilocode/worker-uts-auth': ['@kilocode/app-shared...'],
  'cloudflare-uts': ['web...', 'cloudflare-sts...'],
  'cloudflare-uts-feed': ['cloudflare-uts...'],
};

export function installFiltersFor(names) {
  const filters = [];
  const add = f => {
    if (!filters.includes(f)) filters.push(f);
  };
  // Same order as the legacy step for one workspace: its closure, the root
  // project, then the extra closures.
  for (const name of names) add(`${name}...`);
  add('kilocode-monorepo');
  for (const name of names) for (const extra of EXTRA_CLOSURES[name] ?? []) add(extra);
  return filters;
}

export function planFromEnv(rows, env = process.env, warn = m => console.error(`::warning::${m}`)) {
  return packMatrix(rows, {
    enabled: packingEnabled(env, warn),
    runnerMedium: env.RUNNER_MEDIUM || 'ubuntu-latest',
    runnerDefault: env.RUNNER_DEFAULT || 'ubuntu-latest',
    heartbeatResponsible: env.TEST_SCRIPTS_DB !== 'true' && env.DATA_SESSION_INGEST !== 'true',
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  try {
    const { matrix, expected } = planFromEnv(JSON.parse(input || '[]'));
    process.stdout.write(
      `matrix=${JSON.stringify(matrix)}\nexpected=${JSON.stringify(expected)}\n`
    );
  } catch (error) {
    console.error(`::error::pack-selected-tests: ${error.message}`);
    process.exit(1);
  }
}
