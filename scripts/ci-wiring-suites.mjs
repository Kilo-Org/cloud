import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isMainModule } from './validate.mjs';

// The `ci-wiring` job runs these suites plus the extra commands below, split
// across parallel matrix shards. The ordered list is the inventory: every
// suite the job must run, independent of the optional weights beside it. A
// suite added to, removed from, or reordered in this list belongs in the job
// in the same change; deleting a weight can only unbalance the shards.
// Weights are rounded seconds of serial test time in CI, not on a local
// machine: some suites run more tests there. A suite without a weight gets
// the default. A suite too long for one shard has a `wiringSuiteParts` entry:
// its top-level tests split by name into that many parts, and the last part
// skips what the others select, so a test the name scan cannot see (looped,
// indented, generated) still runs in exactly one part.
export const wiringSuites = [
  'scripts/stacked-ci.test.mjs',
  'scripts/changed-dependencies.test.mjs',
  'scripts/build-key-inputs.test.mjs',
  'scripts/ttsc-plugin-key.test.mjs',
  'scripts/affected-workspaces.test.mjs',
  'scripts/changed-workspaces.test.mjs',
  'scripts/changes-filter-retry.test.mjs',
  'scripts/typecheck-ci.test.mjs',
  'scripts/wiring-imports.test.mjs',
  'scripts/check-worker-routing.test.mjs',
  'scripts/deploy-bundle.test.mjs',
  'scripts/deploy-prebuilt-worker.test.mjs',
  'scripts/deployment-workflows.test.mjs',
  'scripts/axiom-deploy-annotations.test.mjs',
  'scripts/sync-eas-secrets.test.mjs',
  'scripts/preserve-kiloclaw-image.test.mjs',
  'scripts/vercel-live-commit.test.mjs',
  'scripts/vercel-app-decision.test.mjs',
  'scripts/workflow-fingerprint.test.mjs',
  'scripts/main-workflow-failure.test.mjs',
  'scripts/production-deploy-failure.test.mjs',
  'scripts/meta-janitor-approve.test.mjs',
  'scripts/mobile-sbom-workflow.test.mjs',
  'scripts/sts-deployment-watch.test.mjs',
  'scripts/wrangler-nonproduction-fence.test.mjs',
  'scripts/sts-deploy-token.test.mjs',
  'scripts/inherit-secret-bindings.test.mjs',
  'scripts/r2-temp-credentials.test.mjs',
  'scripts/sts-bundle-action.test.mjs',
  'scripts/sts-db-lease-action.test.mjs',
  'scripts/prod-operator-runner.test.mjs',
  'scripts/prod-operator-http-loop.test.mjs',
  'scripts/sts-github-app-token.test.mjs',
  'scripts/vercel-oidc-token-action.test.mjs',
  'scripts/ci/mcp-catalog-token.test.mjs',
  'scripts/ci/resolve-base-sha.test.mjs',
  'scripts/ci/verify-main-tree-reuse.test.mjs',
  'scripts/ci/scan-commit-range-trufflehog.test.mjs',
  'scripts/ci/verify-kwf-receipt.test.mjs',
  'scripts/ci/verify-kwf-verified-pr.test.mjs',
  'scripts/ci/match-path-filters.test.mjs',
  'scripts/ci/cloud-agent-plan.test.mjs',
  'scripts/ci/full-inventory.test.mjs',
  'scripts/ci/full-verdict.test.mjs',
  'scripts/ci/deploy-batch.test.mjs',
  'scripts/ci/deploy-candidate.test.mjs',
  'scripts/ci/deploy-identical-inputs.test.mjs',
  'scripts/ci/deploy-reader-probe.test.mjs',
  'scripts/pnpm-store-node-cache.test.mjs',
  'scripts/ci/check-cache-key.test.mjs',
  'scripts/ci/pack-selected-tests.test.mjs',
  'scripts/ci/selected-obligations.test.mjs',
  'scripts/ci/kwf-plan.test.mjs',
  'scripts/ci/kwf-task.test.mjs',
  'scripts/ci/kwf-task-cache.test.mjs',
  'scripts/ci/kwf-prewarm-transforms.test.mjs',
  'scripts/ci/run-packed-tests.test.mjs',
  'scripts/ci/check-uts-migrations-needed.test.mjs',
  'scripts/ci/cancel-destroyed-merge-group.test.mjs',
  'scripts/ci/run-with-flake-telemetry.test.mjs',
  'scripts/ci/execution-record.test.mjs',
  'scripts/ci/ci-quarantine.test.mjs',
  'scripts/ci/oxfmt-cache.test.mjs',
  'scripts/ci/trpc-program-probe.test.mjs',
  'scripts/ci/pnpm-seed.test.mjs',
  'scripts/ci/ttsc-seed.test.mjs',
  'scripts/ci/pnpm-seed-consumer.test.mjs',
  'scripts/ci-wiring-shards.test.mjs',
];

export const wiringCommand = `node --test ${wiringSuites.join(' ')}`;

export const DEFAULT_SUITE_SECONDS = 2;

export const wiringSuiteSeconds = {
  'scripts/stacked-ci.test.mjs': 6,
  'scripts/changed-dependencies.test.mjs': 1,
  'scripts/build-key-inputs.test.mjs': 1,
  'scripts/ttsc-plugin-key.test.mjs': 1,
  'scripts/affected-workspaces.test.mjs': 2,
  'scripts/changed-workspaces.test.mjs': 5,
  'scripts/changes-filter-retry.test.mjs': 1,
  'scripts/typecheck-ci.test.mjs': 15,
  'scripts/wiring-imports.test.mjs': 1,
  'scripts/check-worker-routing.test.mjs': 2,
  'scripts/deploy-bundle.test.mjs': 12,
  'scripts/deploy-prebuilt-worker.test.mjs': 1,
  'scripts/axiom-deploy-annotations.test.mjs': 1,
  'scripts/sync-eas-secrets.test.mjs': 1,
  'scripts/preserve-kiloclaw-image.test.mjs': 1,
  'scripts/vercel-live-commit.test.mjs': 1,
  'scripts/vercel-app-decision.test.mjs': 11,
  'scripts/workflow-fingerprint.test.mjs': 1,
  'scripts/main-workflow-failure.test.mjs': 1,
  'scripts/production-deploy-failure.test.mjs': 1,
  'scripts/meta-janitor-approve.test.mjs': 1,
  'scripts/mobile-sbom-workflow.test.mjs': 1,
  'scripts/sts-deployment-watch.test.mjs': 1,
  'scripts/wrangler-nonproduction-fence.test.mjs': 1,
  'scripts/sts-deploy-token.test.mjs': 3,
  'scripts/inherit-secret-bindings.test.mjs': 3,
  'scripts/r2-temp-credentials.test.mjs': 1,
  'scripts/sts-bundle-action.test.mjs': 4,
  'scripts/sts-db-lease-action.test.mjs': 3,
  'scripts/prod-operator-runner.test.mjs': 4,
  'scripts/prod-operator-http-loop.test.mjs': 1,
  'scripts/sts-github-app-token.test.mjs': 1,
  'scripts/vercel-oidc-token-action.test.mjs': 1,
  'scripts/ci/mcp-catalog-token.test.mjs': 1,
  'scripts/ci/resolve-base-sha.test.mjs': 6,
  'scripts/ci/verify-main-tree-reuse.test.mjs': 2,
  'scripts/ci/verify-kwf-receipt.test.mjs': 1,
  'scripts/ci/verify-kwf-verified-pr.test.mjs': 1,
  'scripts/ci/match-path-filters.test.mjs': 2,
  'scripts/ci/cloud-agent-plan.test.mjs': 4,
  'scripts/ci/full-inventory.test.mjs': 2,
  'scripts/ci/full-verdict.test.mjs': 8,
  'scripts/ci/deploy-batch.test.mjs': 1,
  'scripts/ci/deploy-candidate.test.mjs': 1,
  'scripts/ci/deploy-reader-probe.test.mjs': 1,
  'scripts/pnpm-store-node-cache.test.mjs': 1,
  'scripts/ci/check-cache-key.test.mjs': 4,
  'scripts/ci/pack-selected-tests.test.mjs': 1,
  'scripts/ci/selected-obligations.test.mjs': 66,
  'scripts/ci/kwf-plan.test.mjs': 7,
  'scripts/ci/kwf-task.test.mjs': 8,
  'scripts/ci/kwf-task-cache.test.mjs': 1,
  'scripts/ci/kwf-prewarm-transforms.test.mjs': 1,
  'scripts/ci/run-packed-tests.test.mjs': 3,
  'scripts/ci/check-uts-migrations-needed.test.mjs': 1,
  'scripts/ci/cancel-destroyed-merge-group.test.mjs': 1,
  'scripts/ci/run-with-flake-telemetry.test.mjs': 1,
  'scripts/ci/ci-quarantine.test.mjs': 1,
  'scripts/ci/oxfmt-cache.test.mjs': 1,
  'scripts/ci/trpc-program-probe.test.mjs': 1,
  'scripts/ci/pnpm-seed.test.mjs': 3,
  'scripts/ci/ttsc-seed.test.mjs': 1,
  'scripts/ci/pnpm-seed-consumer.test.mjs': 8,
  'scripts/ci-wiring-shards.test.mjs': 2,
};

export const wiringSuiteParts = {
  'scripts/ci/selected-obligations.test.mjs': {
    parts: 8,
    defaultSeconds: 0.5,
  },
  'scripts/deployment-workflows.test.mjs': {
    parts: 8,
    // The harness runs tests on a worker pool, so part weights approximate
    // measured test seconds divided by the runner's four worker slots.
    defaultSeconds: 0.25,
    testSeconds: {
      'production admission replays ordered and direct Cloud Agent releases without downstream decisions': 10,
      'selected source prepares queues and rejects retired relay sources before deployment': 8,
      'release admission validates the original attempt and binding without a reader fallback': 8,
      'release origin restricts admission issuance and continuation to trusted workflows and events': 7,
      'legacy differential: execute each consumer classifier and evaluate both steps of every pair': 7,
      'production EU preparation, rollback and historical source use the selected helper capability': 7,
      'manual Worker and egress entries bind the selected source through same-attempt deployment': 7,
      'release admission selects latest, checks exact egress and rejects invalid reader evidence': 6,
      'nested checkout replay retries only evidence errors and restores a clean runtime source': 6,
      'manual web and secure proxy releases carry one admission through every credential job': 4,
      'deployment gate only deploys changes since the last complete run': 4,
      'identical inputs gate admission on the trusted comparison before emitting any outputs': 2,
      'dedicated deploys verify the archive before minting and extract only Worker modules': 2,
      'inline production admission cannot fall back to legacy after selection': 2,
      'Vercel deployment steps pass the deployment URL as one argument': 2,
      'every Worker deploy job retries a failed dependency install at most three times': 2,
      'manual deploy-workers dispatch requires an allowlisted operator and selects a CI-green main commit': 2,
      'check-deployment-changes sets github_app_relay_changed only for relay sources, deploy files, or its workspace deps': 1,
      'deployment conditions consume the exact gate classification': 1,
      'release origin issuers exist and every selecting or issuing job can read Actions': 1,
      'queued scheduled tick resolves the current origin/main tip and skips already deployed targets': 1,
      'deploy gate legacy differential and invalid cases execute every classifier before selection or checkout': 1,
      'catalog admission waits only on pending evidence before the push-only writer': 1,
      'check-deployment-changes sets github_egress_changed only for egress sources, deploy files, or its workspace deps': 1,
      'services/github-app-relay/deploy/deploy.sh preserves legacy github-relay.service across failed first cutover and failed retry': 1,
      'a Pages pin move deploys the output shell beside Pages': 1,
    },
  },
  'scripts/ci/execution-record.test.mjs': {
    parts: 12,
    testSeconds: {
      'wrapper exits when the child fills stderr and both pipes are unread, including rerun': 1,
      'wrapper exits with child status when the record write stalls on an unread pipe (exit 0)': 1,
      'wrapper exits with child status when the record write stalls on an unread pipe (exit 7)': 1,
      'wrapper exits with child status when the record write stalls on an unread pipe (both unread, exit 0)': 1,
      'wrapper exits with child status when the record write stalls on an unread pipe (both unread, exit 7)': 1,
      'run-test-scripts exits when records stall on an unread pipe and flushes failure report (unread stdout, passing)': 1,
      'run-test-scripts exits when records stall on an unread pipe and flushes failure report (unread stdout, failing)': 5,
      'run-test-scripts exits when records stall on an unread pipe and flushes failure report (slow stderr drain)': 5,
      'run-test-scripts exits when records stall on an unread pipe and flushes failure report (both unread, passing)': 1,
      'run-test-scripts exits when records stall on an unread pipe and flushes failure report (both unread, failing)': 1,
      'run-test-scripts exits when records stall on an unread pipe and flushes failure report (stdout closed mid-drain)': 3,
      'closed stdout pipe keeps the wrapped exit status with recording on': 2,
      'real vitest fixture project records controlled failed-file recovery': 2,
    },
  },
  'scripts/ci/scan-commit-range-trufflehog.test.mjs': {
    parts: 3,
    testSeconds: {
      'scanCommitRange achieves full parity with real trufflehog (multi-line PEM, secret deletion, commit message, anchored exclude)': 27,
      'scheduled history scan with pinned TruffleHog': 22,
      'scanCommitRange excludes historical main commits when feature merges the base merge commit': 5,
      'scanCommitRange excludes historical main commits behind a merge-diamond base boundary': 5,
      'scanCommitRange deepens repeatedly across more than 64 branch commits': 4,
      'scanCommitRange deepens only the history needed to complete a shallow range': 3,
      'scanCommitRange deepens a long base history when the branch reaches the root': 2,
      'scanCommitRange deepens both endpoints for an unmerged branch': 2,
    },
  },
  'scripts/vercel-app-decision.test.mjs': {
    parts: 4,
    defaultSeconds: 0.3,
    testSeconds: {
      'a config/env change stages only the Vercel app whose resolved production vars changed': 5,
      'a GitHub-only manifest change without Vercel targets stages neither Vercel app': 2,
      'removing a Vercel env var changes the target digest and stages only that app': 2,
    },
  },
};

const suiteEntries = wiringSuites.map(file => ({
  file,
  seconds: wiringSuiteSeconds[file],
  ...(wiringSuiteParts[file] ?? {}),
}));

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
    seconds: 4,
    position: 'after',
  },
];

export const WIRING_SHARD_COUNT = 12;

export const wiringShardCommand = 'node scripts/ci-wiring-suites.mjs --shard "$SHARD"';

export const wiringLegSteps = ['Test workflow wiring'];

export function wiringLegNames(count = WIRING_SHARD_COUNT) {
  return Array.from({ length: count }, (_value, index) => `ci-wiring (${index + 1}/${count})`);
}

const weightOf = entry => entry.seconds ?? DEFAULT_SUITE_SECONDS;

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

const readSuite = file => readFileSync(resolve(repoRoot, file), 'utf8');

const DEFAULT_TEST_SECONDS = 0.1;

const groupSeconds = (names, testSeconds, defaultSeconds) =>
  names.reduce((sum, name) => sum + (testSeconds[name] ?? defaultSeconds), 0);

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
      const testSeconds = entry.testSeconds ?? {};
      const defaultSeconds = entry.defaultSeconds ?? DEFAULT_TEST_SECONDS;
      const groups = testNameGroups(readSuite(entry.file), parts, testSeconds, defaultSeconds);
      for (let part = 0; part < parts; part++) {
        push({
          kind: 'suite-part',
          id: `${entry.file}#${part + 1}/${parts}`,
          file: entry.file,
          part,
          parts,
          testSeconds,
          defaultSeconds,
          seconds: groupSeconds(groups[part], testSeconds, defaultSeconds),
        });
      }
    } else {
      push({ kind: 'suite', id: entry.file, file: entry.file, seconds: weightOf(entry) });
    }
  }
  for (const extra of extras.filter(item => item.position !== 'before')) pushExtra(extra);
  return items;
}

// Whole suites run this many files at once, so each adds that fraction of its
// seconds to the leg. The number is explicit because the runner's own default
// follows the CPU count of the host. A part or an extra command holds a process
// slot for all of its seconds.
export const SUITE_CONCURRENCY = 6;

const loadOf = item => (item.kind === 'suite' ? item.seconds / SUITE_CONCURRENCY : item.seconds);

// Longest first into the least-loaded shard; equal weights keep list order
// and equal loads keep the lowest shard index, so the assignment is a pure
// function of the list above.
export function wiringShards(count, items = wiringItems()) {
  if (!Number.isInteger(count) || count < 1) throw new Error(`invalid shard count: ${count}`);
  const shards = Array.from({ length: count }, () => []);
  const loads = Array.from({ length: count }, () => 0);
  const ordered = [...items].sort((a, b) => loadOf(b) - loadOf(a) || a.order - b.order);
  for (const item of ordered) {
    let target = 0;
    for (let index = 1; index < count; index++) {
      if (loads[index] < loads[target]) target = index;
    }
    shards[target].push(item);
    loads[target] += loadOf(item);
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
  return [...source.matchAll(/^test\('([^'\\]*)'/gm)].map(match => match[1]);
}

// Longest first into the least-loaded part, using the entry's measured
// per-test seconds for the heavy tests and a small default for the rest;
// names keep source order inside each part.
export function testNameGroups(
  source,
  parts,
  testSeconds = {},
  defaultSeconds = DEFAULT_TEST_SECONDS
) {
  const names = topLevelTestNames(source);
  const groups = Array.from({ length: parts }, () => []);
  const loads = Array.from({ length: parts }, () => 0);
  const ordered = names
    .map((name, index) => ({ name, index, seconds: testSeconds[name] ?? defaultSeconds }))
    .sort((a, b) => b.seconds - a.seconds || a.index - b.index);
  for (const entry of ordered) {
    let target = 0;
    for (let index = 1; index < parts; index++) {
      if (loads[index] < loads[target]) target = index;
    }
    groups[target].push(entry);
    loads[target] += entry.seconds;
  }
  return groups.map(group => group.sort((a, b) => a.index - b.index).map(entry => entry.name));
}

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function exactNamePattern(names) {
  return `^(?:${names.map(escapeRegExp).join('|')})$`;
}

// One runner flag per part. Every part but the last selects its tests by exact
// name; the last skips all of those, so it runs everything else in the file.
// The complement must be a skip pattern: the runner also matches a name
// pattern against the root test, so a negative lookahead matches the root and
// selects the whole file.
export function partFlags(source, parts, testSeconds = {}, defaultSeconds = DEFAULT_TEST_SECONDS) {
  if (parts < 2) throw new Error(`a split suite needs at least 2 parts, not ${parts}`);
  const groups = testNameGroups(source, parts, testSeconds, defaultSeconds);
  const exact = groups.slice(0, -1);
  for (const group of groups) {
    if (group.length === 0) {
      throw new Error(`empty name group for ${parts} parts over ${groups.flat().length} tests`);
    }
  }
  return [
    ...exact.map(group => `--test-name-pattern=${exactNamePattern(group)}`),
    `--test-skip-pattern=${exactNamePattern(exact.flat())}`,
  ];
}

// All whole suites run in one `node --test` invocation, as they did before
// sharding; suite parts and extra commands are their own processes, longest
// first so the second slot starts with the longest one.
export function shardInvocations(items) {
  const invocations = [];
  const files = items.filter(item => item.kind === 'suite').map(item => item.file);
  if (files.length > 0) {
    invocations.push({
      command: process.execPath,
      args: ['--test', `--test-concurrency=${SUITE_CONCURRENCY}`, ...files],
    });
  }
  const others = items.filter(item => item.kind !== 'suite');
  for (const item of others.sort((a, b) => b.seconds - a.seconds)) {
    if (item.kind === 'command') {
      invocations.push({ command: item.command, args: [], options: { shell: true } });
    } else {
      const flag = partFlags(
        readSuite(item.file),
        item.parts,
        item.testSeconds,
        item.defaultSeconds
      )[item.part];
      invocations.push({
        command: process.execPath,
        args: ['--test', flag, item.file],
        part: item.id,
      });
    }
  }
  return invocations;
}

// Four processes at most: the whole-suite invocation already runs its files
// concurrently across the runner's cores, and the other slots overlap suite
// parts (largely wall-clock waits) or extra commands with it.
export const MAX_CONCURRENT_INVOCATIONS = 4;

const run = (command, args, options) =>
  new Promise((done, fail) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options });
    child.on('error', fail);
    child.on('close', status => done(status ?? 1));
  });

const EXECUTED_REPORTER = new URL('./ci/executed-tests-reporter.mjs', import.meta.url).href;

// A part whose filter selects nothing exits 0, so the exit status alone cannot
// show that its tests ran. A second reporter in the same process counts them.
async function runPart({ command, args: [testFlag, ...rest], part }) {
  const dir = mkdtempSync(join(tmpdir(), 'wiring-part-'));
  const countFile = join(dir, 'executed');
  try {
    const status = await run(command, [
      testFlag,
      '--test-reporter=spec',
      '--test-reporter-destination=stdout',
      `--test-reporter=${EXECUTED_REPORTER}`,
      `--test-reporter-destination=${countFile}`,
      ...rest,
    ]);
    if (status !== 0) return status;
    if (Number(readFileSync(countFile, 'utf8')) > 0) return 0;
    console.error(`ci-wiring-suites: ${part} executed no tests`);
    return 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runShardItems(items) {
  if (items.length === 0) throw new Error('empty shard: no items to run');
  const invocations = shardInvocations(items);
  if (invocations.length === 0) throw new Error('empty shard: no invocations to run');
  const statuses = Array.from({ length: invocations.length }, () => 0);
  let next = 0;
  const worker = async () => {
    while (next < invocations.length) {
      const index = next++;
      const invocation = invocations[index];
      statuses[index] = invocation.part
        ? await runPart(invocation)
        : await run(invocation.command, invocation.args, invocation.options);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(MAX_CONCURRENT_INVOCATIONS, invocations.length) }, worker)
  );
  return statuses.find(status => status !== 0) ?? 0;
}

export async function runWiringShardCli(argv = process.argv.slice(2), stdout = process.stdout) {
  let spec;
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
  if (spec === undefined) {
    if (!print) throw new Error('missing --shard value');
    spec = '1/1';
  }
  const { index, count } = parseShardSpec(spec);
  if (!print && count !== WIRING_SHARD_COUNT) {
    throw new Error(
      `--shard denominator ${count} does not match the configured shard count ${WIRING_SHARD_COUNT}`
    );
  }
  const items = wiringShards(count)[index - 1];
  if (print) {
    for (const item of items) stdout.write(`${item.kind} ${item.id}\n`);
    return 0;
  }
  return runShardItems(items);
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
