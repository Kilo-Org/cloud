import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { isMainModule } from './validate.mjs';

// The `ci-wiring` job runs these suites plus the extra commands below, split
// across parallel matrix shards. The list, the per-suite weights and the
// shard assignment live here so every suite that pins that job reads one
// definition, and their assertions cannot disagree about what the job must
// run. A suite added to, removed from, or reordered in this list belongs in
// the job in the same change. Weights are measured individual-run seconds
// (one decimal run, rounded); a suite without a weight gets the default.
// A suite whose own serial test time exceeds one shard's budget carries
// `parts`: its top-level tests split into that many name-pattern parts, each
// part an independent shard item, so every test still runs exactly once.
export const DEFAULT_SUITE_SECONDS = 2;

const suiteEntries = [
  { file: 'scripts/stacked-ci.test.mjs', seconds: 2 },
  { file: 'scripts/changed-dependencies.test.mjs', seconds: 1 },
  { file: 'scripts/build-key-inputs.test.mjs', seconds: 1 },
  { file: 'scripts/ttsc-plugin-key.test.mjs', seconds: 1 },
  { file: 'scripts/affected-workspaces.test.mjs', seconds: 1 },
  { file: 'scripts/changed-workspaces.test.mjs', seconds: 3 },
  { file: 'scripts/changes-filter-retry.test.mjs', seconds: 1 },
  { file: 'scripts/typecheck-ci.test.mjs', seconds: 12 },
  { file: 'scripts/wiring-imports.test.mjs', seconds: 1 },
  { file: 'scripts/deploy-bundle.test.mjs', seconds: 9 },
  { file: 'scripts/deploy-prebuilt-worker.test.mjs', seconds: 1 },
  { file: 'scripts/deployment-workflows.test.mjs', seconds: 22 },
  { file: 'scripts/axiom-deploy-annotations.test.mjs', seconds: 1 },
  { file: 'scripts/sync-eas-secrets.test.mjs', seconds: 1 },
  { file: 'scripts/preserve-kiloclaw-image.test.mjs', seconds: 1 },
  { file: 'scripts/vercel-live-commit.test.mjs', seconds: 1 },
  { file: 'scripts/vercel-app-decision.test.mjs', seconds: 9 },
  { file: 'scripts/workflow-fingerprint.test.mjs', seconds: 1 },
  { file: 'scripts/main-workflow-failure.test.mjs', seconds: 1 },
  { file: 'scripts/production-deploy-failure.test.mjs', seconds: 1 },
  { file: 'scripts/meta-janitor-approve.test.mjs', seconds: 1 },
  { file: 'scripts/mobile-sbom-workflow.test.mjs', seconds: 1 },
  { file: 'scripts/sts-deployment-watch.test.mjs', seconds: 1 },
  { file: 'scripts/wrangler-nonproduction-fence.test.mjs', seconds: 1 },
  { file: 'scripts/sts-deploy-token.test.mjs', seconds: 11 },
  { file: 'scripts/inherit-secret-bindings.test.mjs', seconds: 1 },
  { file: 'scripts/r2-temp-credentials.test.mjs', seconds: 1 },
  { file: 'scripts/sts-bundle-action.test.mjs', seconds: 1 },
  { file: 'scripts/sts-db-lease-action.test.mjs', seconds: 2 },
  { file: 'scripts/prod-operator-runner.test.mjs', seconds: 2 },
  { file: 'scripts/prod-operator-http-loop.test.mjs', seconds: 1 },
  { file: 'scripts/sts-github-app-token.test.mjs', seconds: 1 },
  { file: 'scripts/vercel-oidc-token-action.test.mjs', seconds: 1 },
  { file: 'scripts/firewall-rule-inventory.test.mjs', seconds: 2 },
  { file: 'scripts/vercel-firewall-rules.test.mjs', seconds: 1 },
  { file: 'scripts/ci/mcp-catalog-token.test.mjs', seconds: 1 },
  { file: 'scripts/ci/resolve-base-sha.test.mjs', seconds: 2 },
  { file: 'scripts/ci/verify-main-tree-reuse.test.mjs', seconds: 1 },
  { file: 'scripts/ci/scan-commit-range-trufflehog.test.mjs', seconds: 9 },
  { file: 'scripts/ci/verify-kwf-receipt.test.mjs', seconds: 1 },
  { file: 'scripts/ci/verify-kwf-verified-pr.test.mjs', seconds: 1 },
  { file: 'scripts/ci/match-path-filters.test.mjs', seconds: 1 },
  { file: 'scripts/ci/cloud-agent-plan.test.mjs', seconds: 2 },
  { file: 'scripts/ci/full-inventory.test.mjs', seconds: 1 },
  { file: 'scripts/pnpm-store-node-cache.test.mjs', seconds: 1 },
  { file: 'scripts/ci/check-cache-key.test.mjs', seconds: 10 },
  { file: 'scripts/ci/check-uts-migrations-needed.test.mjs', seconds: 1 },
  { file: 'scripts/ci/cancel-destroyed-merge-group.test.mjs', seconds: 1 },
  { file: 'scripts/ci/run-with-flake-telemetry.test.mjs', seconds: 1 },
  {
    file: 'scripts/ci/execution-record.test.mjs',
    seconds: 131,
    parts: 4,
    testSeconds: {
      'wrapper exits when the child fills stderr and both pipes are unread, including rerun': 12,
      'wrapper exits with child status when the record write stalls on an unread pipe (exit 0)': 12,
      'wrapper exits with child status when the record write stalls on an unread pipe (exit 7)': 12,
      'wrapper exits with child status when the record write stalls on an unread pipe (both unread, exit 0)': 12,
      'wrapper exits with child status when the record write stalls on an unread pipe (both unread, exit 7)': 12,
      'run-test-scripts exits when records stall on an unread pipe and flushes failure report (unread stdout, passing)': 12,
      'run-test-scripts exits when records stall on an unread pipe and flushes failure report (unread stdout, failing)': 12,
      'run-test-scripts exits when records stall on an unread pipe and flushes failure report (slow stderr drain)': 12,
      'run-test-scripts exits when records stall on an unread pipe and flushes failure report (both unread, passing)': 12,
      'run-test-scripts exits when records stall on an unread pipe and flushes failure report (both unread, failing)': 12,
      'run-test-scripts exits when records stall on an unread pipe and flushes failure report (stdout closed mid-drain)': 4,
      'closed stdout pipe keeps the wrapped exit status with recording on': 2,
      'real vitest fixture project records controlled failed-file recovery': 2,
    },
  },
  { file: 'scripts/ci/ci-quarantine.test.mjs', seconds: 1 },
  { file: 'scripts/ci/oxfmt-cache.test.mjs', seconds: 1 },
  { file: 'scripts/ci/trpc-program-probe.test.mjs', seconds: 1 },
  { file: 'scripts/ci/pnpm-seed.test.mjs', seconds: 1 },
  { file: 'scripts/ci/pnpm-seed-consumer.test.mjs', seconds: 3 },
  { file: 'scripts/ci-wiring-shards.test.mjs', seconds: 1 },
];

export const wiringSuites = suiteEntries.map(entry => entry.file);

export const wiringCommand = `node --test ${wiringSuites.join(' ')}`;

// The job's non-suite commands, in the order they ran around the suite list.
// Each one is a shard item, so exactly one shard runs it.
export const wiringExtras = [
  {
    name: 'runtime-ci',
    command: 'pnpm --filter cloud-agent-next test:runtime-ci',
    seconds: 1,
    position: 'before',
  },
  {
    name: 'release-workflow',
    command: 'node --test scripts/kilo-app-release-workflow.test.mjs',
    seconds: 3,
    position: 'after',
  },
];

export const WIRING_SHARD_COUNT = 4;

export const wiringShardCommand = `node scripts/ci-wiring-suites.mjs --shard "$SHARD/${WIRING_SHARD_COUNT}"`;

const weightOf = entry => entry.seconds ?? DEFAULT_SUITE_SECONDS;

export function wiringItems(entries = suiteEntries, extras = wiringExtras) {
  const items = [];
  const push = item => items.push({ ...item, order: items.length });
  const pushExtra = extra =>
    push({
      kind: 'command',
      id: extra.name,
      command: extra.command,
      seconds: weightOf(extra),
    });
  for (const extra of extras.filter(item => item.position === 'before')) pushExtra(extra);
  for (const entry of entries) {
    const parts = entry.parts ?? 1;
    if (parts > 1) {
      for (let part = 0; part < parts; part++) {
        push({
          kind: 'suite-part',
          id: `${entry.file}#${part + 1}/${parts}`,
          file: entry.file,
          part,
          parts,
          testSeconds: entry.testSeconds ?? {},
          seconds: weightOf(entry) / parts,
        });
      }
    } else {
      push({ kind: 'suite', id: entry.file, file: entry.file, seconds: weightOf(entry) });
    }
  }
  for (const extra of extras.filter(item => item.position !== 'before')) pushExtra(extra);
  return items;
}

// Longest first into the least-loaded shard; equal weights keep list order
// and equal loads keep the lowest shard index, so the assignment is a pure
// function of the list above.
export function wiringShards(count, items = wiringItems()) {
  if (!Number.isInteger(count) || count < 1) throw new Error(`invalid shard count: ${count}`);
  const shards = Array.from({ length: count }, () => []);
  const loads = Array.from({ length: count }, () => 0);
  const ordered = [...items].sort((a, b) => b.seconds - a.seconds || a.order - b.order);
  for (const item of ordered) {
    let target = 0;
    for (let index = 1; index < count; index++) {
      if (loads[index] < loads[target]) target = index;
    }
    shards[target].push(item);
    loads[target] += item.seconds;
  }
  for (const shard of shards) shard.sort((a, b) => a.order - b.order);
  return shards;
}

export function parseShardSpec(spec) {
  const match = /^(\d+)\/(\d+)$/.exec(spec ?? '');
  if (!match) throw new Error(`invalid --shard value: ${spec}`);
  const index = Number(match[1]);
  const count = Number(match[2]);
  if (count < 1 || index < 1 || index > count) throw new Error(`invalid --shard value: ${spec}`);
  return { index, count };
}

export function topLevelTestNames(source) {
  return [...source.matchAll(/^test\('((?:\\.|[^'\\])*)'/gm)].map(match =>
    match[1].replace(/\\(.)/g, '$1')
  );
}

// Longest first into the least-loaded part, using the entry's measured
// per-test seconds for the heavy tests and a small default for the rest;
// names keep source order inside each part.
export function testNameGroups(source, parts, testSeconds = {}) {
  const names = topLevelTestNames(source);
  const groups = Array.from({ length: parts }, () => []);
  const loads = Array.from({ length: parts }, () => 0);
  const ordered = names
    .map((name, index) => ({ name, index, seconds: testSeconds[name] ?? 0.1 }))
    .sort((a, b) => b.seconds - a.seconds || a.index - b.index);
  for (const entry of ordered) {
    let target = 0;
    for (let index = 1; index < parts; index++) {
      if (loads[index] < loads[target]) target = index;
    }
    groups[target].push(entry);
    loads[target] += entry.seconds;
  }
  return groups.map(group =>
    group
      .sort((a, b) => a.index - b.index)
      .map(entry => entry.name)
  );
}

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function testNamePattern(names) {
  return `^(?:${names.map(escapeRegExp).join('|')})$`;
}

// The suites keep the original one-invocation shape; suite parts and extra
// commands need their own processes, and those run alongside it, the way the
// parted files ran as concurrent files inside the original invocation.
function shardInvocations(items) {
  const invocations = [];
  let pendingSuites = [];
  const flushSuites = () => {
    if (pendingSuites.length === 0) return;
    invocations.push({ command: process.execPath, args: ['--test', ...pendingSuites] });
    pendingSuites = [];
  };
  for (const item of items) {
    if (item.kind === 'suite') {
      pendingSuites.push(item.file);
      continue;
    }
    flushSuites();
    if (item.kind === 'command') {
      invocations.push({ command: item.command, args: [], options: { shell: true } });
    } else {
      const source = readFileSync(new URL(`../${item.file}`, import.meta.url), 'utf8');
      const names = testNameGroups(source, item.parts, item.testSeconds)[item.part];
      if (names.length === 0) continue;
      invocations.push({
        command: process.execPath,
        args: ['--test', `--test-name-pattern=${testNamePattern(names)}`, item.file],
      });
    }
  }
  flushSuites();
  return invocations;
}

async function runItems(items) {
  const statuses = await Promise.all(
    shardInvocations(items).map(
      invocation =>
        new Promise((resolve, reject) => {
          const child = spawn(invocation.command, invocation.args, {
            stdio: 'inherit',
            ...invocation.options,
          });
          child.on('error', reject);
          child.on('close', status => resolve(status ?? 1));
        })
    )
  );
  return statuses.find(status => status !== 0) ?? 0;
}

export async function runWiringShardCli(argv = process.argv.slice(2), stdout = process.stdout) {
  let spec = '1/1';
  let print = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--shard') {
      if (index + 1 >= argv.length) throw new Error('missing value for --shard');
      spec = argv[++index];
    } else if (arg.startsWith('--shard=')) {
      spec = arg.slice('--shard='.length);
    } else if (arg === '--print') {
      print = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  const { index, count } = parseShardSpec(spec);
  const items = wiringShards(count)[index - 1];
  if (print) {
    for (const item of items) stdout.write(`${item.kind} ${item.id}\n`);
    return 0;
  }
  return runItems(items);
}

if (isMainModule(import.meta.url, process.argv[1])) {
  runWiringShardCli().then(
    status => process.exit(status),
    error => {
      console.error(`ci-wiring-suites: ${error.message}`);
      process.exit(1);
    }
  );
}
