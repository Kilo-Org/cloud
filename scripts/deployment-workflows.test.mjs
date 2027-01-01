import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';

import { load } from 'js-yaml';

import { afterSuite, concurrentSuite, registerTest } from './ci/worker-test-harness.mjs';

import externalWorkloads from '../services/sts/test/repo/external-workloads.json' with { type: 'json' };
import { jsoncToJson } from './jsonc.mjs';

function workflow(name) {
  return load(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
}

const proxyEnvironmentInputs = {
  ROLE: 'PROXY_RELEASE_ROLE',
  SIGNING_KEY: 'PROXY_SIGNING_KEY',
  KEY_ID: 'PROXY_KEY_ID',
  STATE_BUCKET: 'PROXY_STATE_BUCKET',
  RELEASE_BUCKET: 'PROXY_RELEASE_BUCKET',
  BASELINE_ORIGIN: 'PROXY_BASELINE_ORIGIN',
  WORKER_ORIGIN: 'PROXY_WORKER_ORIGIN',
};
const production = workflow('deploy-production');
const redeploy = workflow('redeploy-web');
const secureProxy = workflow('deploy-ai-gateway-secure-proxy');
const gate = workflow('check-deployment-changes');
const appGate = workflow('decide-vercel-apps');
// A sha256-shaped fingerprint for the stage workflow stamp tests.
const WORKFLOW_FINGERPRINT = 'f00dface'.repeat(8);
const workers = workflow('deploy-workers');
const pinnedWorker = workflow('worker-version-deploy');
const ci = workflow('ci');
const extensionCi = workflow('extension-ci');
const blacksmithCheckout = 'useblacksmith/checkout@41cdeedae8edb2e684ba22896a5fd2a3cb85db6b';
const mirrorCheckout = 'useblacksmith/checkout@75c49b6ed30ce59336e9252425796cfcfac155f8';
const findGreenMainShaScript = new URL('./ci/find-green-main-sha.mjs', import.meta.url);

function installFindGreenMainSha(directory) {
  mkdirSync(join(directory, 'scripts', 'ci'), { recursive: true });
  copyFileSync(findGreenMainShaScript, join(directory, 'scripts', 'ci', 'find-green-main-sha.mjs'));
  const info = join(directory, '.git', 'info');
  if (existsSync(join(directory, '.git'))) {
    mkdirSync(info, { recursive: true });
    const excludePath = join(info, 'exclude');
    const prior = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
    writeFileSync(excludePath, `${prior}\nscripts/ci/find-green-main-sha.mjs\n`);
  }
}

function installGhStub(directory, body) {
  const bin = join(directory, '.git', 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`, {
    mode: 0o700,
  });
  return bin;
}
// The UTS database rows keep migration-gate and untrusted events on the current runner
// and route the five private-PostgreSQL rows to the configured warm pool.
const utsWarmRunner =
  "${{ (matrix.suite != 'migration-gate' && ((github.event_name == 'merge_group' || (github.event_name == 'push' && github.ref == 'refs/heads/main')) && github.repository == 'Kilo-Org/cloud' && startsWith(vars.KWF_WARM_RUNNER_LABEL, 'kwf-') || (github.event_name == 'pull_request' && github.repository == 'Kilo-Org/cloud' && github.event.pull_request.head.repo.full_name == 'Kilo-Org/cloud' && startsWith(vars.KWF_PR_WARM_RUNNER_LABEL, 'kwf-')))) && ((github.event_name == 'merge_group' || (github.event_name == 'push' && github.ref == 'refs/heads/main')) && vars.KWF_WARM_RUNNER_LABEL || vars.KWF_PR_WARM_RUNNER_LABEL) || (vars.RUNNER_LARGE_LABEL || 'ubuntu-latest') }}";
const hostedOrKwfRunner =
  /^(?:ubuntu-latest|blacksmith-[a-z0-9-]+|\$\{\{ (?:matrix\.workspace\.runner \|\| )?vars\.RUNNER_(?:DEFAULT|MEDIUM|LARGE)_LABEL \|\| '(?:blacksmith-[a-z0-9-]+|ubuntu-latest)' \}\}|\$\{\{ (?:github\.event_name == 'schedule' && '(?:blacksmith-[a-z0-9-]+|ubuntu-latest)'(?: \|\| \(\(github\.event_name == 'merge_group' \|\| \(github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'\)\) && github\.repository == 'Kilo-Org\/cloud' && (?:startsWith\(vars\.KWF_WARM_RUNNER_LABEL, 'kwf-'\) && vars\.KWF_WARM_RUNNER_LABEL|\(\(startsWith\(vars\.KWF_FAST_RUNNER_LABEL, 'kwf-'\) && vars\.KWF_FAST_RUNNER_LABEL\) \|\| \(startsWith\(vars\.KWF_WARM_RUNNER_LABEL, 'kwf-'\) && vars\.KWF_WARM_RUNNER_LABEL\)\))\)(?: \|\| \(github\.event_name == 'pull_request' && github\.repository == 'Kilo-Org\/cloud' && github\.event\.pull_request\.head\.repo\.full_name == 'Kilo-Org\/cloud' && \(\(startsWith\(vars\.KWF_PR_FAST_RUNNER_LABEL, 'kwf-'\) && vars\.KWF_PR_FAST_RUNNER_LABEL\) \|\| \(startsWith\(vars\.KWF_PR_WARM_RUNNER_LABEL, 'kwf-'\) && vars\.KWF_PR_WARM_RUNNER_LABEL\)\)\))?)?|(?:inputs|matrix)\.worker == 'services\/auto-routing-benchmark' && '(?:blacksmith-[a-z0-9-]+|ubuntu-latest)'|\(github\.event_name == 'pull_request' && github\.repository == 'Kilo-Org\/cloud' && github\.event\.pull_request\.head\.repo\.full_name == 'Kilo-Org\/cloud' && \(\(startsWith\(vars\.KWF_PR_FAST_RUNNER_LABEL, 'kwf-'\) && vars\.KWF_PR_FAST_RUNNER_LABEL\) \|\| \(startsWith\(vars\.KWF_PR_WARM_RUNNER_LABEL, 'kwf-'\) && vars\.KWF_PR_WARM_RUNNER_LABEL\)\)\)) \|\| \(vars\.RUNNER_DEFAULT_LABEL \|\| '(?:blacksmith-[a-z0-9-]+|ubuntu-latest)'\) \}\}|\$\{\{ \(github\.event_name == 'merge_group' \|\| \(github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'\)\) && github\.repository == 'Kilo-Org\/cloud' && (?:(?:matrix\.workspace\.suite != 'python'|needs\.changes\.outputs\.browser_acl != 'true') && )?(?:\(\(matrix\.workspace\.fast == true && startsWith\(vars\.KWF_FAST_RUNNER_LABEL, 'kwf-'\) && vars\.KWF_FAST_RUNNER_LABEL\) \|\| \(startsWith\(vars\.KWF_WARM_RUNNER_LABEL, 'kwf-'\) && vars\.KWF_WARM_RUNNER_LABEL\)\)|startsWith\(vars\.KWF_WARM_RUNNER_LABEL, 'kwf-'\) && vars\.KWF_WARM_RUNNER_LABEL|\(\(startsWith\(vars\.KWF_FAST_RUNNER_LABEL, 'kwf-'\) && vars\.KWF_FAST_RUNNER_LABEL\) \|\| \(startsWith\(vars\.KWF_WARM_RUNNER_LABEL, 'kwf-'\) && vars\.KWF_WARM_RUNNER_LABEL\)\))(?: \|\| \(github\.event_name == 'pull_request' && github\.repository == 'Kilo-Org\/cloud' && github\.event\.pull_request\.head\.repo\.full_name == 'Kilo-Org\/cloud' && (?:(?:matrix\.workspace\.suite != 'python'|needs\.changes\.outputs\.browser_acl != 'true') && )?(?:\(\(matrix\.workspace\.fast == true && startsWith\(vars\.KWF_PR_FAST_RUNNER_LABEL, 'kwf-'\) && vars\.KWF_PR_FAST_RUNNER_LABEL\) \|\| \(startsWith\(vars\.KWF_PR_WARM_RUNNER_LABEL, 'kwf-'\) && vars\.KWF_PR_WARM_RUNNER_LABEL\)\)|startsWith\(vars\.KWF_PR_WARM_RUNNER_LABEL, 'kwf-'\) && vars\.KWF_PR_WARM_RUNNER_LABEL|\(\(startsWith\(vars\.KWF_PR_FAST_RUNNER_LABEL, 'kwf-'\) && vars\.KWF_PR_FAST_RUNNER_LABEL\) \|\| \(startsWith\(vars\.KWF_PR_WARM_RUNNER_LABEL, 'kwf-'\) && vars\.KWF_PR_WARM_RUNNER_LABEL\)\))\))? \|\| \((?:matrix\.workspace\.runner \|\| )?vars\.RUNNER_(?:DEFAULT|MEDIUM|LARGE)_LABEL \|\| '(?:blacksmith-[a-z0-9-]+|ubuntu-latest)'\) \}\})$/;

const kwfFallbacks = [
  "vars.RUNNER_DEFAULT_LABEL || 'ubuntu-latest'",
  "vars.RUNNER_MEDIUM_LABEL || 'ubuntu-latest'",
  "vars.RUNNER_LARGE_LABEL || 'ubuntu-latest'",
  "vars.RUNNER_X64_LABEL || 'ubuntu-latest'",
];
const kwfCanonicalGuard =
  "(github.event_name == 'merge_group' || (github.event_name == 'push' && github.ref == 'refs/heads/main')) && github.repository == 'Kilo-Org/cloud'";
const kwfCanonicalMainEventsGuard =
  "(github.event_name == 'merge_group' || ((github.event_name == 'push' || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' || github.event_name == 'workflow_run') && github.ref == 'refs/heads/main')) && github.repository == 'Kilo-Org/cloud'";
const kwfMergeGroupGuard =
  "github.event_name == 'merge_group' && github.repository == 'Kilo-Org/cloud'";
const kwfPrGuard =
  "github.event_name == 'pull_request' && github.repository == 'Kilo-Org/cloud' && github.event.pull_request.head.repo.full_name == 'Kilo-Org/cloud'";
const kwfTrustedFastCore =
  "((startsWith(vars.KWF_FAST_RUNNER_LABEL, 'kwf-') && vars.KWF_FAST_RUNNER_LABEL) || (startsWith(vars.KWF_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_WARM_RUNNER_LABEL))";
const kwfTrustedWarm =
  "startsWith(vars.KWF_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_WARM_RUNNER_LABEL";
const kwfPrFastCore =
  "((startsWith(vars.KWF_PR_FAST_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_FAST_RUNNER_LABEL) || (startsWith(vars.KWF_PR_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_WARM_RUNNER_LABEL))";
const kwfPrWarm =
  "startsWith(vars.KWF_PR_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_WARM_RUNNER_LABEL";
const kwfMixedRunner = (tier, fallback) =>
  tier === 'fast'
    ? `\${{ ${kwfCanonicalGuard} && ${kwfTrustedFastCore} || (${kwfPrGuard} && ${kwfPrFastCore}) || (${fallback}) }}`
    : `\${{ ${kwfCanonicalGuard} && ${kwfTrustedWarm} || (${kwfPrGuard} && ${kwfPrWarm}) || (${fallback}) }}`;
const kwfMainEventsFastRunner = fallback =>
  `\${{ ${kwfCanonicalMainEventsGuard} && ${kwfTrustedFastCore} || (${fallback}) }}`;
const kwfMergeGroupFastRunner = fallback =>
  `\${{ ${kwfMergeGroupGuard} && ${kwfTrustedFastCore} || (${fallback}) }}`;
const kwfMainEventsColdSpotGuard =
  "(github.event_name == 'push' || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' || github.event_name == 'workflow_run') && github.ref == 'refs/heads/main' && github.repository == 'Kilo-Org/cloud'";
const kwfColdSpotRunners = new Set([
  `\${{ ${kwfMainEventsColdSpotGuard} && 'kwf-gcp-spot-4vcpu' || (${kwfFallbacks[0]}) }}`,
  `\${{ ${kwfMainEventsColdSpotGuard} && 'kwf-gcp-spot-8vcpu' || (${kwfFallbacks[2]}) }}`,
]);
const kwfMainEventsStandardRunner = fallback =>
  `\${{ ${kwfMainEventsColdSpotGuard} && 'kwf-gcp-standard-4vcpu' || (${fallback}) }}`;
const kwfIssueCommentFastRunner = fallback =>
  `\${{ github.event_name == 'issue_comment' && github.ref == 'refs/heads/main' && github.repository == 'Kilo-Org/cloud' && ${kwfTrustedFastCore} || (${fallback}) }}`;
const defaultFallback = kwfFallbacks[0];
const mediumFallback = kwfFallbacks[1];
const largeFallback = kwfFallbacks[2];
const x64Fallback = kwfFallbacks[3];
const canonicalKwfRunner = runner =>
  typeof runner === 'string' &&
  (kwfColdSpotRunners.has(runner) ||
    kwfFallbacks.some(fallback => {
      const allowed = [
        kwfMixedRunner('fast', fallback),
        kwfMixedRunner('warm', fallback),
        kwfMainEventsFastRunner(fallback),
        kwfMergeGroupFastRunner(fallback),
        kwfMainEventsStandardRunner(fallback),
        kwfIssueCommentFastRunner(fallback),
      ];
      return allowed.includes(runner);
    }));

// The tests run synchronously (spawnSync, git, files), so concurrent node:test callbacks
// cannot overlap them in one thread. Collect each registration and run the tests on a
// worker-thread pool; the tests are independent and create unique temporary fixtures.
const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('UTS migration calls queue without replacing pending CI receipts', () => {
  assert.deepEqual(workflow('uts-production-migrations').concurrency, {
    group: 'uts-production-migrations',
    'cancel-in-progress': false,
    queue: 'max',
  });
});

test('either manual Worker deploy refuses UTS without the exact SHA migration result', () => {
  const cwd = fileURLToPath(new URL('../', import.meta.url));
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
  const fixture = mkdtempSync(join(tmpdir(), 'uts-deploy-gate-'));
  try {
    writeFileSync(
      join(fixture, 'gh'),
      `#!/usr/bin/env bash
set -euo pipefail
[[ "$1" == api && "$GH_TOKEN" == fixture ]]
case " $* " in
  *" repos/fixture/repo/actions/workflows/ci.yml/runs "*)
    [[ " $* " == *" branch=main "* && " $* " == *" event=push "* &&
       " $* " == *" head_sha=$FIXTURE_SHA "* && " $* " != *" status="* ]]
    response=$RUNS
    ;;
  *" repos/fixture/repo/actions/runs/12/attempts/2/jobs?per_page=100 "*)
    response=$JOBS
    ;;
  *) exit 99 ;;
esac
while [[ "$1" != --jq ]]; do shift; done
jq -r "$2" <<< "$response"
`,
      { mode: 0o700 }
    );
    const run = {
      id: 12,
      run_attempt: 2,
      head_sha: sha,
      head_branch: 'main',
      event: 'push',
      status: 'completed',
      conclusion: 'success',
    };
    const migration = {
      name: 'uts-migrations / migrate',
      status: 'completed',
      conclusion: 'success',
      head_sha: sha,
    };

    for (const [jobName, worker] of [['deploy-manual-sts', 'services/uts-feed']]) {
      const { steps, permissions } = workers.jobs[jobName];
      assert.equal(permissions.actions, 'read');
      const step = steps.find(
        item => item.name === 'Require UTS migrations for the checked-out SHA'
      );
      assert.ok(step);
      assert.equal(step.env.GH_TOKEN, '${{ github.token }}');
      const dispatch = (runs, jobs, selectedWorker = worker) =>
        spawnSync('bash', ['-e', '-c', step.run], {
          cwd,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${fixture}:${process.env.PATH}`,
            GH_TOKEN: 'fixture',
            GITHUB_REPOSITORY: 'fixture/repo',
            GITHUB_WORKSPACE: cwd,
            WORKER: selectedWorker,
            FIXTURE_SHA: sha,
            RUNS: JSON.stringify({ workflow_runs: runs }),
            JOBS: JSON.stringify({ jobs }),
          },
        });

      for (const [runs, jobs] of [
        [[], [migration]],
        [[{ ...run, event: 'workflow_dispatch' }], [migration]],
        [[{ ...run, head_branch: 'other' }], [migration]],
        [[{ ...run, status: 'in_progress' }], [migration]],
        [[{ ...run, conclusion: 'failure' }], [migration]],
        [[{ ...run, head_sha: '0'.repeat(40) }], [migration]],
        [[run], []],
        [[run], [{ ...migration, status: 'in_progress' }]],
        [[run], [{ ...migration, conclusion: 'skipped' }]],
        [[run], [{ ...migration, head_sha: '0'.repeat(40) }]],
        [[run], [{ ...migration, name: 'other / migrate' }]],
      ]) {
        const denied = dispatch(runs, jobs);
        assert.equal(denied.status, 1, denied.stderr);
        assert.match(denied.stderr, /requires a successful uts-migrations/);
      }

      const allowed = dispatch([run], [migration]);
      assert.equal(allowed.status, 0, allowed.stderr);
      assert.match(allowed.stdout, /Verified UTS migrations/);
      for (const descendant of [
        'services/uts/src/../package.json',
        join(cwd, 'services/uts-feed/src/child'),
      ]) {
        const denied = dispatch([], [], descendant);
        assert.equal(denied.status, 1, denied.stderr);
        assert.match(denied.stderr, /requires a successful uts-migrations/);
        const allowed = dispatch([run], [migration], descendant);
        assert.equal(allowed.status, 0, allowed.stderr);
        assert.match(allowed.stdout, /Verified UTS migrations/);
      }
      assert.equal(dispatch([], [], 'services/uts-feed-other/src').status, 0);
      assert.equal(dispatch([], [], 'services/session-ingest').status, 0);
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('workflows use hosted or KWF runners and only reference valid local actions', () => {
  const workflowDirectory = new URL('../.github/workflows/', import.meta.url);
  const actionDirectory = new URL('../.github/actions/', import.meta.url);
  const manifests = readdirSync(actionDirectory, { recursive: true })
    .filter(file => /(?:^|\/)action\.ya?ml$/.test(file))
    .toSorted();
  const localReference = /^(?:\.\/(.+\/)?|\$\/)(\.github\/actions\/.+)$/;
  const localActions = new Map(
    manifests.map(file => [
      `.github/actions/${file.replace(/\/action\.ya?ml$/, '')}`,
      load(readFileSync(new URL(file, actionDirectory), 'utf8')).runs,
    ])
  );
  const violations = [];
  function inspectSteps(
    steps,
    location,
    privileged = false,
    roots = new Set(),
    visited = new Set()
  ) {
    for (const { uses = '', with: options, env } of steps ?? []) {
      if (/^actions\/checkout@/i.test(uses)) {
        violations.push(`${location} uses ${uses}`);
      }
      if (/^useblacksmith\/checkout@/i.test(uses)) {
        const lfs =
          String(options?.lfs ?? '')
            .trim()
            .toLowerCase() === 'true';
        if (lfs && String(options?.filter ?? '').trim() === 'blob:none') {
          violations.push(`${location} must not combine checkout LFS with blob:none`);
        }
        if (privileged && env?.BLACKSMITH_VM_ID !== '') {
          violations.push(
            `${location} must disable the checkout mirror with secrets or OIDC write`
          );
        }
        if (
          typeof options?.path === 'string' &&
          (options.repository === undefined || options.repository === 'Kilo-Org/cloud')
        ) {
          roots.add(`${options.path}/`);
        }
      }
      if (privileged && /^useblacksmith\/stickydisk@/i.test(uses)) {
        violations.push(`${location} must not mount a sticky disk with secrets or OIDC write`);
      }
      if (/^(?:[.$]\/|\.github\/actions\/)/.test(uses)) {
        const match = localReference.exec(uses);
        const local = match && (!match[1] || roots.has(match[1])) ? match[2] : undefined;
        if (!localActions.has(local)) {
          violations.push(
            `${location} uses ${uses}, which does not resolve to a local action manifest`
          );
        } else if (!visited.has(local)) {
          visited.add(local);
          inspectSteps(localActions.get(local).steps, location, privileged, roots, visited);
        }
      }
    }
  }
  const workflows = readdirSync(workflowDirectory)
    .filter(file => /\.ya?ml$/.test(file))
    .toSorted();
  const ubuntuAggregatorJobs = new Set([
    'ci.yml:typecheck',
    'ci.yml:lint',
    'ci.yml:test',
    'kilo-app-ci.yml:mobile-test-result',
    'extension-ci.yml:e2e-chrome',
    'ci.yml:deploy-gate',
  ]);
  const fastAggregatorRunner =
    "${{ (github.event_name == 'merge_group' || (github.event_name == 'push' && github.ref == 'refs/heads/main')) && github.repository == 'Kilo-Org/cloud' && ((startsWith(vars.KWF_FAST_RUNNER_LABEL, 'kwf-') && vars.KWF_FAST_RUNNER_LABEL) || (startsWith(vars.KWF_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_WARM_RUNNER_LABEL)) || (github.event_name == 'pull_request' && github.repository == 'Kilo-Org/cloud' && github.event.pull_request.head.repo.full_name == 'Kilo-Org/cloud' && ((startsWith(vars.KWF_PR_FAST_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_FAST_RUNNER_LABEL) || (startsWith(vars.KWF_PR_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_WARM_RUNNER_LABEL))) || 'ubuntu-latest' }}";
  const x64Runner = "${{ vars.RUNNER_X64_LABEL || 'ubuntu-latest' }}";
  const trufflehogRunner =
    "${{ github.event_name == 'schedule' && 'ubuntu-latest' || (github.event_name == 'pull_request' && github.repository == 'Kilo-Org/cloud' && github.event.pull_request.head.repo.full_name == 'Kilo-Org/cloud' && ((startsWith(vars.KWF_PR_FAST_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_FAST_RUNNER_LABEL) || (startsWith(vars.KWF_PR_WARM_RUNNER_LABEL, 'kwf-') && vars.KWF_PR_WARM_RUNNER_LABEL))) || (vars.RUNNER_DEFAULT_LABEL || 'ubuntu-latest') }}";
  for (const file of workflows) {
    const document = load(readFileSync(new URL(file, workflowDirectory), 'utf8'));
    for (const [name, job] of Object.entries(document.jobs)) {
      const location = `${file}:${name}`;
      const runner = job['runs-on'];
      const reuse = job.uses && runner === undefined;
      const allowedUbuntuAggregator =
        ubuntuAggregatorJobs.has(location) && runner === fastAggregatorRunner;
      if (
        !reuse &&
        !allowedUbuntuAggregator &&
        (typeof runner !== 'string' ||
          (runner !== utsWarmRunner &&
            runner !== x64Runner &&
            runner !== trufflehogRunner &&
            !runner.match(hostedOrKwfRunner) &&
            !canonicalKwfRunner(runner)))
      ) {
        violations.push(`${location} runs-on: ${JSON.stringify(runner)}`);
      }
      const permissions = job.permissions ?? document.permissions;
      const hasOidc = permissions === 'write-all' || permissions?.['id-token'] === 'write';
      const hasSecrets = /\$\{\{[^}]*\bsecrets\s*(?:\.|\[)/i.test(
        JSON.stringify([document.env, job])
      );
      inspectSteps(job.steps, location, hasOidc || hasSecrets);
    }
  }
  for (const [location, runs] of localActions) {
    if (runs.using === 'composite') inspectSteps(runs.steps, location);
  }
  assert.deepEqual(violations, []);
});

const migratedKwfJobs = [
  ['ci', 'full-tests', 'fast', mediumFallback],
  ['mobile-native-build', 'gate', 'fast', defaultFallback],
  ['mobile-native-build', 'prepare-harness-sdk', 'warm', defaultFallback],
  ['mobile-native-build', 'prepare-trpc', 'warm', defaultFallback],
  ['kilo-mcp-catalog', 'catalog-prepare', 'warm', largeFallback],
  ['kilo-mcp-catalog', 'catalog-verify', 'warm', largeFallback],
  ['kilo-mcp-catalog', 'catalog-merge', 'fast', defaultFallback],
  ['kilo-mcp-catalog', 'catalog-index-sts', 'warm', largeFallback],
  ['check-vercel-firewall-rules', 'verify', 'fast', mediumFallback],
  ['validate-env-vars', 'validate', 'fast', defaultFallback],
  ['sync-env-vars', 'detect-manifest', 'fast', defaultFallback],
  ['publish-ci-pnpm-seed', 'publish', 'fast', defaultFallback],
  ['codeql', 'analyze', 'warm', x64Fallback],
];
const kwfTestLabels = {
  KWF_FAST_RUNNER_LABEL: 'kwf-ss-fast-16vcpu',
  KWF_WARM_RUNNER_LABEL: 'kwf-ss-warm-16vcpu',
  KWF_PR_FAST_RUNNER_LABEL: 'kwf-ss-pr-fast-16vcpu',
  KWF_PR_WARM_RUNNER_LABEL: 'kwf-ss-pr-warm-16vcpu',
};
const disabledKwfLabels = Object.fromEntries(
  Object.keys(kwfTestLabels).map(key => [key, 'disabled'])
);
const routeKwfRunner = (
  runner,
  {
    event = 'push',
    repository = 'Kilo-Org/cloud',
    ref = 'refs/heads/main',
    head = 'Kilo-Org/cloud',
    vars = kwfTestLabels,
  } = {}
) => {
  const template = String(runner).trim();
  if (!template.startsWith('${{')) return template;
  return evaluateExpression(template.replace(/^\$\{\{\s*|\s*\}\}$/g, ''), {
    github: {
      event_name: event,
      repository,
      ref,
      event: { pull_request: { head: { repo: { full_name: head } } } },
    },
    vars,
  });
};

test('migrated jobs route only allowed events to KWF pools and fail closed otherwise', () => {
  for (const [file, name, tier, fallback] of migratedKwfJobs) {
    const location = `${file}.yml:${name}`;
    const job = workflow(file).jobs[name];
    assert.ok(job, `${location} exists`);
    const runner = job['runs-on'];
    const trusted = tier === 'fast' ? 'kwf-ss-fast-16vcpu' : 'kwf-ss-warm-16vcpu';
    const pr = tier === 'fast' ? 'kwf-ss-pr-fast-16vcpu' : 'kwf-ss-pr-warm-16vcpu';
    const fallbackLabel = fallback.match(/'([^']+)'/)[1];
    for (const event of ['push', 'merge_group']) {
      assert.equal(
        routeKwfRunner(runner, { event }),
        trusted,
        `${location} routes canonical ${event} runs to the KWF ${tier} pool`
      );
    }
    assert.equal(
      routeKwfRunner(runner, { event: 'push', ref: 'refs/heads/feature' }),
      fallbackLabel,
      `${location} keeps non-main pushes on Blacksmith`
    );
    for (const event of [
      'schedule',
      'workflow_dispatch',
      'workflow_call',
      'workflow_run',
      'issue_comment',
    ]) {
      assert.equal(
        routeKwfRunner(runner, { event }),
        fallbackLabel,
        `${location} keeps ${event} runs on Blacksmith`
      );
    }
    assert.equal(
      routeKwfRunner(runner, { event: 'pull_request', head: 'Kilo-Org/cloud' }),
      pr,
      `${location} routes same-repo PRs to the KWF PR ${tier} pool`
    );
    assert.equal(
      routeKwfRunner(runner, { event: 'pull_request', head: 'contributor/cloud' }),
      fallbackLabel,
      `${location} keeps fork PRs on Blacksmith`
    );
    assert.equal(
      routeKwfRunner(runner, { event: 'push', repository: 'Kilo-Org/kilocode' }),
      fallbackLabel,
      `${location} keeps another repository's push on Blacksmith`
    );
    assert.equal(
      routeKwfRunner(runner, { event: 'merge_group', repository: 'Kilo-Org/kilocode' }),
      fallbackLabel,
      `${location} keeps another repository's merge_group on Blacksmith`
    );
    assert.equal(
      routeKwfRunner(runner, { event: 'pull_request', repository: 'Kilo-Org/kilocode' }),
      fallbackLabel,
      `${location} keeps another repository's pull_request on Blacksmith`
    );
    assert.equal(
      routeKwfRunner(runner, { vars: disabledKwfLabels }),
      fallbackLabel,
      `${location} falls back when the KWF labels are unset`
    );
    assert.equal(
      routeKwfRunner(runner, {
        event: 'pull_request',
        head: 'Kilo-Org/cloud',
        vars: disabledKwfLabels,
      }),
      fallbackLabel,
      `${location} falls back for PRs when the KWF labels are unset`
    );
    if (file === 'codeql') {
      assert.equal(
        fallback,
        "vars.RUNNER_X64_LABEL || 'ubuntu-latest'",
        `${location} uses the x64 Blacksmith fallback`
      );
      assert.equal(
        routeKwfRunner(runner, { event: 'schedule' }),
        'ubuntu-latest',
        `${location} falls back to x64 Blacksmith for schedule runs`
      );
    }
    const expected = kwfMixedRunner(tier, fallback);
    assert.equal(runner, expected, `${location} uses the canonical KWF runner expression`);
  }
});

test('temporary Blacksmith jobs route trusted events to KWF runners and fail closed otherwise', () => {
  const standard = kwfMainEventsStandardRunner(defaultFallback);
  const fast = kwfMainEventsFastRunner(defaultFallback);
  const issueComment = kwfIssueCommentFastRunner(defaultFallback);
  const x64Standard = kwfMainEventsStandardRunner(x64Fallback);
  const jobs = [
    ['kilo-app-release', 'build-and-submit', standard, 'kwf-gcp-standard-4vcpu'],
    ['kilo-app-release', 'changelog', fast, 'kwf-ss-fast-16vcpu'],
    ['kilo-mcp-catalog', 'catalog-index-admission', standard, 'kwf-gcp-standard-4vcpu'],
    ['kilo-mcp-release', 'tag', fast, 'kwf-ss-fast-16vcpu'],
    ['decide-vercel-apps', 'verify', fast, 'kwf-ss-fast-16vcpu'],
    ['deploy-cloud-agent-next', 'deploy', x64Standard, 'kwf-gcp-standard-4vcpu'],
  ];
  for (const [file, name, expression, trustedLabel] of jobs) {
    const location = `${file}.yml:${name}`;
    assert.equal(workflow(file).jobs[name]['runs-on'], expression, location);
    for (const event of ['push', 'schedule', 'workflow_dispatch', 'workflow_run']) {
      assert.equal(routeKwfRunner(expression, { event }), trustedLabel, `${location} ${event}`);
    }
    assert.equal(
      routeKwfRunner(expression, { event: 'push', ref: 'refs/heads/feature' }),
      'ubuntu-latest',
      `${location} keeps non-main pushes off KWF`
    );
    assert.equal(
      routeKwfRunner(expression, { event: 'workflow_dispatch', repository: 'Kilo-Org/kilocode' }),
      'ubuntu-latest',
      `${location} keeps other repositories off KWF`
    );
  }
  assert.equal(
    routeKwfRunner(issueComment, { event: 'issue_comment' }),
    'kwf-ss-fast-16vcpu',
    'issue_comment on Kilo-Org/cloud main routes to the KWF fast pool'
  );
  assert.equal(
    routeKwfRunner(issueComment, { event: 'issue_comment', ref: 'refs/heads/feature' }),
    'ubuntu-latest',
    'issue_comment off main keeps the Blacksmith fallback'
  );
  assert.equal(
    routeKwfRunner(issueComment, { event: 'issue_comment', repository: 'Kilo-Org/kilocode' }),
    'ubuntu-latest',
    'issue_comment in another repository keeps the Blacksmith fallback'
  );
  assert.equal(
    routeKwfRunner(issueComment, { event: 'issue_comment', vars: disabledKwfLabels }),
    'ubuntu-latest',
    'issue_comment falls back when the KWF labels are unset'
  );
  assert.equal(
    workflow('meta-janitor-approve').jobs.approve['runs-on'],
    issueComment,
    'meta-janitor-approve.yml:approve uses the issue_comment KWF fast runner'
  );
});

// The upload's predeploy, skipped when the bundle gate already built the entry
// (a Pages Worker's `predeploy` is its `build`, so a repeat would double it).
const PREDEPLOY =
  'if [ "$(jq -r \'.scripts.predeploy // empty\' package.json)" != "" ] && ' +
  '[ "${{ steps.bundle.outputs.prebuilt }}" != "true" ]; then pnpm run predeploy; fi';

test('Cloud Agent source maps stage for the STS uploader without masking build or deploy failures', () => {
  const job = workflow('deploy-cloud-agent-next').jobs.deploy;
  const steps = job.steps;
  const deploy = steps.find(step => step.id === 'deploy-cloud-agent');
  const retry = steps.find(step => step.name?.endsWith('(retry)'));
  const stage = steps.find(step => step.id === 'sentry-stage');
  assert.equal(
    steps.some(step => step.name === 'Upload Cloud Agent Sentry source maps'),
    false,
    'deploy-cloud-agent-next keeps no legacy Sentry upload'
  );
  assert.equal(stage['continue-on-error'], true);
  assert.equal(stage.if, "github.ref == 'refs/heads/main' && inputs.pinned_version_id == ''");
  assert.doesNotMatch(stage.if ?? '', /always\(|failure\(/);
  assert.ok(steps.indexOf(stage) > steps.indexOf(retry));
  assert.match(stage.run, /pnpm run sentry:sourcemaps "\$stage"/);
  assert.doesNotMatch(JSON.stringify(stage), /SENTRY_AUTH_TOKEN|secrets\./);
  assert.equal(retry.if, `steps.${deploy.id}.outcome == 'failure'`);
  assert.equal(retry['continue-on-error'], undefined);
  assert.equal(deploy['continue-on-error'], true);
  assert.equal(job['continue-on-error'], undefined);
  assert.equal(retry.with.command, deploy.with.command);
  for (const upload of [deploy, retry]) {
    assert.equal(upload.env.CLOUD_AGENT_DEPLOY_ENVIRONMENT, '${{ inputs.target_environment }}');
    assert.equal(upload.with.preCommands.trim(), PREDEPLOY);
  }
});

test('only the isolated upload job reads the Cloud Agent Sentry bundle', () => {
  const file = 'cloud-agent-sentry-sourcemaps.yml';
  const jobs = Object.keys(workers.jobs).filter(id =>
    /^(?:deploy-cloud-agent-next-sts|deploy-cloud-agent-after-dependencies-sts)$/.test(id)
  );
  assert.equal(jobs.length, 2);
  const callers = readdirSync(new URL('../.github/workflows/', import.meta.url))
    .filter(name => /\.ya?ml$/.test(name))
    .flatMap(name => {
      const parsed = load(
        readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8')
      );
      return Object.entries(parsed.jobs).flatMap(([id, job]) =>
        job.uses?.includes(`/.github/workflows/${file}`) ? [`${name}:${id}`] : []
      );
    });
  assert.deepEqual(callers, ['deploy-workers.yml:upload-cloud-agent-sentry']);
  const caller = workers.jobs['upload-cloud-agent-sentry'];
  assert.deepEqual(caller.needs.toSorted(), ['admit-manual', ...jobs].toSorted());
  assert.ok(caller.if.includes("github.ref == 'refs/heads/main' &&"));
  assert.doesNotMatch(caller.if, /SENTRY_CI_SECRET_SOURCE|secrets\./);
  assert.equal(caller.secrets, undefined);
  {
    const { steps } = workflow('deploy-cloud-agent-next').jobs.deploy;
    const stage = steps.find(step => step.id === 'sentry-stage');
    const handoff = steps.find(step => step.name === 'Hand over Cloud Agent Sentry source maps');
    assert.match(stage.if, /^github\.ref == 'refs\/heads\/main'/);
    assert.doesNotMatch(stage.if, /SENTRY_CI_SECRET_SOURCE/);
    assert.match(stage.run, /pnpm run sentry:sourcemaps "\$stage"/);
    assert.match(stage.run, /GITHUB_RUN_ID.*GITHUB_RUN_ATTEMPT.*SOURCE_SHA/);
    assert.doesNotMatch(JSON.stringify(stage), /SENTRY_AUTH_TOKEN|sts-bundle/);
    assert.equal(handoff.if, "steps.sentry-stage.outcome == 'success'");
    assert.equal(handoff.with.name, 'cloud-agent-sentry-${{ github.run_attempt }}');
  }
  const { upload } = workflow('cloud-agent-sentry-sourcemaps').jobs;
  assert.deepEqual(upload.environment, {
    name: '${{ inputs.target_environment }}',
    deployment: false,
  });
  assert.equal(upload.permissions['id-token'], 'write');
  assert.equal(upload['continue-on-error'], true);
  assert.equal(caller.with.manual, "${{ inputs.worker != '' }}");
  // The deploy gate steps (classify, trusted checkout, require) sit between the
  // hand-off checkout and the bundle read; the remaining steps keep this order.
  const [authorize, lookup, checkout, bundle, consume, warn] = upload.steps.filter(
    step =>
      ![
        'Classify deploy gate mode',
        'Checkout trusted deploy gate reader',
        'Require deploy gate admission',
      ].includes(step.name)
  );
  assert.equal(authorize.name, 'Authorize manual deployment operator');
  assert.equal(authorize.if, 'inputs.manual');
  assert.equal(lookup.id, 'handoff');
  assert.equal(checkout.with['persist-credentials'], false);
  assert.equal(checkout.with.ref, undefined, 'trust the workflow commit, not the deployed ref');
  assert.equal(bundle.uses, './.github/actions/sts-bundle');
  assert.equal(bundle.with.secrets, 'SENTRY_AUTH_TOKEN');
  assert.equal(consume.env.SENTRY_AUTH_TOKEN, '${{ steps.sts.outputs.SENTRY_AUTH_TOKEN }}');
  assert.match(consume.run, /unzip -p.*cloud-agent-sentry\.tgz/);
  assert.match(consume.run, /\[\[ \$actual == "\$integrity" \]\]/);
  assert.match(consume.run, /os\.execve\(cli, \[cli, \*argv\], \{/);
  assert.match(consume.run, /'SENTRY_URL': 'https:\/\/sentry\.io\/'/);
  assert.equal(warn.if, 'failure()');
  assert.match(warn.run, /::warning::Cloud Agent Sentry source map upload failed/);
});

test('Cloud Agent source maps still upload when a sibling matrix deployment fails', () => {
  const caller = workers.jobs['upload-cloud-agent-sentry'];
  assert.equal(
    evaluateExpression(caller.if, {
      cancelled: false,
      github: { repository: 'Kilo-Org/cloud', ref: 'refs/heads/main' },
      inputs: {
        worker: '',
        target_environment: 'production',
        worker_matrix: '["services/cloud-agent-next","services/kilo-chat"]',
      },
      needs: {
        'admit-manual': { result: 'skipped' },
        'deploy-changed-sts': { result: 'failure' },
      },
    }),
    true
  );
  const [, lookup, checkout, bundle, consume] = workflow(
    'cloud-agent-sentry-sourcemaps'
  ).jobs.upload.steps.filter(
    step =>
      ![
        'Classify deploy gate mode',
        'Checkout trusted deploy gate reader',
        'Require deploy gate admission',
      ].includes(step.name)
  );
  const dir = mkdtempSync(join(tmpdir(), 'sentry-matrix-'));
  try {
    const output = join(dir, 'output');
    const check = (artifacts, admission = '') => {
      writeFileSync(output, '');
      const result = spawnSync(
        'bash',
        ['-c', `gh() { printf '%s' "$ARTIFACTS"; }\n${lookup.run}`],
        {
          env: {
            ...process.env,
            ARTIFACTS: JSON.stringify({ artifacts }),
            ADMISSION: admission,
            GITHUB_RUN_ATTEMPT: '2',
            GITHUB_RUN_ID: '23',
            GITHUB_REPOSITORY: 'Kilo-Org/cloud',
            GITHUB_OUTPUT: output,
          },
        }
      );
      assert.equal(result.status, 0, result.stderr.toString());
      const id = readFileSync(output, 'utf8').match(/^artifact_id=(\d+)\n$/)?.[1] ?? '';
      if (!id) {
        assert.match(
          result.stdout.toString(),
          admission ? /re-run all jobs/ : /rerun the Cloud Agent deploy leg/
        );
      }
      return id;
    };
    const earlier = { name: 'cloud-agent-sentry-1', id: 120, expired: false };
    const current = { name: 'cloud-agent-sentry-2', id: 127, expired: false };
    const selected = check([earlier, current]);
    assert.equal(selected, '127', 'the successful Cloud Agent leg can upload its own maps');
    const absent = check([earlier]);
    assert.equal(absent, '', 'an earlier run attempt is not a handoff for this one');
    assert.equal(check([earlier], 'admitted'), '');
    for (const step of [checkout, bundle, consume]) {
      const stepRuns = artifact_id =>
        evaluateExpression(step.if, { steps: { handoff: { outputs: { artifact_id } } } });
      assert.equal(stepRuns(selected), true, step.name);
      assert.equal(stepRuns(absent), false, step.name);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the Sentry hand-off permits maps and a fixed upload command only', () => {
  const root = mkdtempSync(join(tmpdir(), 'sentry-handoff-'));
  const check = (...args) => spawnSync('bash', ['scripts/ci/check-sentry-handoff.sh', ...args]);
  try {
    const stage = join(root, 'stage');
    mkdirSync(join(stage, '0'), { recursive: true });
    const upload = [
      'sourcemaps',
      'upload',
      '--org',
      'anaconda-nq',
      '--project',
      'kilo-cloud-agent',
      '--strict',
      '--validate',
      '--no-rewrite',
      '--wait-for',
      '120',
      '0/index.js',
      '0/index.js.map',
    ];
    writeFileSync(join(stage, '0', 'index.js'), 'code');
    writeFileSync(join(stage, '0', 'index.js.map'), '{}');
    writeFileSync(join(stage, 'handoff.json'), '{}');
    writeFileSync(join(stage, 'uploads.json'), JSON.stringify([upload]));
    const archive = join(root, 'maps.tgz');
    const pack = () => execFileSync('tar', ['-czf', archive, '-C', stage, '.']);
    pack();
    assert.equal(check(archive).status, 0);
    assert.equal(check('--workdir', stage).status, 0);
    assert.equal(check('--upload-args', stage, '0').status, 0);
    writeFileSync(join(stage, 'uploads.json'), JSON.stringify([upload.with(3, 'kilo-code')]));
    assert.notEqual(check('--upload-args', stage, '0').status, 0);
    for (const suffix of [
      ['--url', 'https://example.invalid'],
      ['0/../index.js'],
      ['--release', 'bad'],
      ['0/index.js\u0000x'],
    ]) {
      writeFileSync(join(stage, 'uploads.json'), JSON.stringify([[...upload, ...suffix]]));
      assert.notEqual(check('--upload-args', stage, '0').status, 0);
    }
    symlinkSync('index.js', join(stage, '0', 'link.js'));
    pack();
    assert.notEqual(check(archive).status, 0, 'links cannot be extracted');
    rmSync(join(stage, '0', 'link.js'));
    writeFileSync(join(stage, '.sentryclirc'), '[defaults]');
    pack();
    assert.notEqual(check(archive).status, 0, 'config cannot be extracted');
    assert.notEqual(check('--workdir', stage).status, 0, 'config cannot be loaded');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('both Worker deployment paths prepare usage queues before direct consumer deployment', () => {
  for (const [job, selector] of [
    ['deploy-manual-sts', 'inputs.worker'],
    ['deploy-changed-sts', 'matrix.worker'],
  ]) {
    const steps = workers.jobs[job].steps;
    const checkIndex = steps.findIndex(step => step.id === 'usage_queues');
    const consumerIndex = steps.findIndex(step => step.name === 'Deploy to Cloudflare Workers');
    assert.ok(checkIndex > steps.findIndex(step => step.name === 'Install dependencies'));
    const prepareIndex = steps.findIndex(step => step.name === 'Prepare usage queues');
    assert.ok(checkIndex < prepareIndex && prepareIndex < consumerIndex);
    assert.equal(steps[prepareIndex].if, "steps.usage_queues.outputs.prepare_required == 'true'");
    assert.equal(steps[prepareIndex].env.CLOUDFLARE_API_TOKEN, '${{ steps.sts.outputs.token }}');
    assert.equal(steps[prepareIndex].env.TARGET_ENVIRONMENT, '${{ inputs.target_environment }}');
    assert.equal(
      steps[prepareIndex].run,
      'node scripts/provision-queues.mjs "$TARGET_ENVIRONMENT"'
    );
    assert.equal(steps[checkIndex].if, `${selector} == 'services/usage-ingest'`);
    assert.equal(steps[checkIndex]['working-directory'], 'services/usage-ingest');
    assert.equal(steps[checkIndex]['continue-on-error'], undefined);
    for (const [worker, expected] of [
      ['services/usage-ingest', true],
      ['services/other-worker', false],
    ]) {
      assert.equal(
        runInNewContext(steps[checkIndex].if, {
          inputs: { worker },
          matrix: { worker },
        }),
        expected
      );
    }
    assert.equal(
      steps.some(step => step.with?.command?.includes('wrangler.writer-relay.jsonc')),
      false
    );
    assert.doesNotMatch(steps[consumerIndex].if, /always\(|failure\(/);
    assert.equal(
      steps[consumerIndex].with.command,
      "deploy ${{ steps.bundle.outputs.hash != '' && format('--tag {0}', steps.bundle.outputs.hash) || '' }} " +
        "${{ steps.usage_queues.outputs.queues_required == 'true' && '--experimental-provision=false' || '' }}"
    );
  }
});

test('both upload attempts preserve prepared commands and append artifacts only for Cloud Agent', () => {
  const uploads = workflow('deploy-cloud-agent-next').jobs.deploy.steps.filter(step =>
    step.uses?.startsWith('cloudflare/wrangler-action@')
  );
  assert.equal(uploads.length, 2);
  for (const step of uploads) {
    const expression = step.with.command.match(/^\$\{\{ (.*?) \}\}/)[1];
    for (const prepared of [undefined, 'deploy --config prepared.jsonc']) {
      const actual = runInNewContext(expression, {
        steps: { runtime: { outputs: { command: prepared } } },
        format: (template, ...values) =>
          template.replace(/\{(\d+)\}/g, (_, index) => values[Number(index)]),
      });
      const command = prepared || 'deploy';
      assert.equal(actual, `${command} dist/worker/index.js --no-bundle --upload-source-maps`);
    }
  }
  // The shared jobs no longer special-case Cloud Agent: their uploads are a plain deploy.
  for (const job of ['deploy-manual-sts', 'deploy-changed-sts']) {
    for (const step of workers.jobs[job].steps.filter(candidate =>
      candidate.uses?.startsWith('cloudflare/wrangler-action@')
    )) {
      assert.ok(step.with.command.startsWith('deploy '), `${job}: ${step.name}`);
      assert.doesNotMatch(step.with.command, /cloud-agent|runtime\.outputs/);
    }
  }
});

test('both upload attempts disable native provisioning only when EU preparation is required', () => {
  for (const job of ['deploy-manual-sts', 'deploy-changed-sts']) {
    const uploads = workers.jobs[job].steps.filter(step =>
      step.name?.startsWith('Deploy to Cloudflare Workers')
    );
    assert.equal(uploads.length, 2);
    for (const step of uploads) {
      const expression = step.with.command.match(/\$\{\{ (steps\.usage_queues.*?) \}\}$/)[1];
      for (const required of ['true', 'false', undefined]) {
        assert.equal(
          runInNewContext(expression, {
            steps: { usage_queues: { outputs: { queues_required: required } } },
          }),
          required === 'true' ? '--experimental-provision=false' : ''
        );
      }
    }
  }
});

test('selected source prepares queues and rejects retired relay sources before deployment', () => {
  const directory = mkdtempSync(join(tmpdir(), 'usage-queues-selected-source-'));
  try {
    // The selected source has no new helper script. Resolve only its pre-existing
    // Wrangler dependency, just as the workflow does after installing dependencies.
    symlinkSync(
      fileURLToPath(new URL('../services/usage-ingest/node_modules', import.meta.url)),
      join(directory, 'node_modules')
    );
    mkdirSync(join(directory, 'scripts'));
    const output = join(directory, 'output');
    const calls = join(directory, 'calls');
    for (const job of ['deploy-manual-sts', 'deploy-changed-sts']) {
      const check = workers.jobs[job].steps.find(step => step.id === 'usage_queues');
      const prepare = workers.jobs[job].steps.find(step => step.name === 'Prepare usage queues');
      for (const scenario of [
        'direct',
        'direct-unused-file',
        'historical-relay',
        'historical-relay-with-file',
        'eu',
        'eu-failure',
        'eu-missing-helper',
        'global',
        'global-failure',
        'renamed-failure',
      ]) {
        const eu = scenario.startsWith('eu');
        const prepared = eu || scenario.startsWith('global') || scenario === 'renamed-failure';
        const historicalRelay = scenario.startsWith('historical-relay');
        writeFileSync(
          join(directory, 'wrangler.jsonc'),
          JSON.stringify({
            name: 'usage-ingest',
            compatibility_date: '2026-09-18',
            ...(prepared
              ? {
                  queues: {
                    producers: [
                      {
                        binding: 'QUEUE',
                        queue: eu
                          ? 'test-eu'
                          : scenario === 'renamed-failure'
                            ? 'usage-ingest-renamed'
                            : 'usage-ingest-processing',
                      },
                    ],
                  },
                }
              : {}),
            ...(historicalRelay
              ? {
                  services: [{ binding: 'USAGE_WRITER_RELAY', service: 'usage-writer-relay' }],
                }
              : {}),
          })
        );
        rmSync(join(directory, 'wrangler.writer-relay.jsonc'), { force: true });
        if (scenario === 'historical-relay-with-file' || scenario === 'direct-unused-file') {
          writeFileSync(join(directory, 'wrangler.writer-relay.jsonc'), '{}');
        }
        for (const path of ['scripts/provision-queues.mjs'])
          rmSync(join(directory, path), { force: true });
        if (prepared && scenario !== 'eu-missing-helper')
          writeFileSync(
            join(directory, 'scripts/provision-queues.mjs'),
            `
          import { appendFileSync } from 'node:fs';
          export const supportedEnvironments = ['production'];
          if (process.argv[1]) appendFileSync(process.env.DEPLOY_CALLS, 'prepare\\n');
        `
          );
        if (['eu-failure', 'global-failure', 'renamed-failure'].includes(scenario))
          writeFileSync(
            join(directory, 'scripts/provision-queues.mjs'),
            readFileSync(
              new URL('../services/usage-ingest/scripts/provision-queues.mjs', import.meta.url)
            )
          );
        writeFileSync(output, '');
        writeFileSync(calls, '');
        // Commands are local stand-ins for the pinned action's Wrangler calls.
        // Execute the workflow's actual check, preserving fail-fast sequencing.
        const result = spawnSync(
          'bash',
          [
            '-e',
            '-c',
            `
          wrangler() {
            printf '%s\\n' "$*" >> "$DEPLOY_CALLS"
          }
          ${check.run}
          if grep -q '^prepare_required=true$' "$GITHUB_OUTPUT"; then ${prepare.run}; fi
          wrangler deploy
        `,
          ],
          {
            cwd: directory,
            encoding: 'utf8',
            env: {
              ...process.env,
              GITHUB_OUTPUT: output,
              TARGET_ENVIRONMENT: 'production',
              DEPLOY_CALLS: calls,
              WRANGLER_SEND_METRICS: 'false',
              WRANGLER_LOG_PATH: join(directory, 'wrangler.log'),
            },
          }
        );
        const deployed = readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean);
        if (
          ['eu-failure', 'eu-missing-helper', 'global-failure', 'renamed-failure'].includes(
            scenario
          )
        ) {
          assert.notEqual(result.status, 0, `${job} ${scenario}: preparation must stop upload`);
          assert.deepEqual(deployed, []);
        } else if (historicalRelay) {
          assert.notEqual(result.status, 0, `${job}: retired relay source must fail`);
          assert.match(result.stderr, /requires the retired usage writer relay/);
          assert.deepEqual(deployed, []);
        } else {
          assert.equal(result.status, 0, `${job} ${scenario}: ${result.stderr}`);
          assert.deepEqual(deployed, [...(prepared ? ['prepare'] : []), 'deploy']);
        }
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('production EU preparation, rollback and historical source use the selected helper capability', () => {
  const directory = mkdtempSync(join(tmpdir(), 'usage-production-selected-source-'));
  try {
    symlinkSync(
      fileURLToPath(new URL('../services/usage-ingest/node_modules', import.meta.url)),
      join(directory, 'node_modules')
    );
    mkdirSync(join(directory, 'scripts'));
    const output = join(directory, 'output');
    const calls = join(directory, 'calls');
    const helper = join(directory, 'scripts/provision-queues.mjs');
    for (const job of ['deploy-manual-sts', 'deploy-changed-sts']) {
      const check = workers.jobs[job].steps.find(step => step.id === 'usage_queues');
      const prepare = workers.jobs[job].steps.find(step => step.name === 'Prepare usage queues');
      for (const scenario of [
        'legacy-missing',
        'historical-helper',
        'legacy-retired-relay',
        'eu',
        'global-rollback',
        'eu-missing',
        'eu-invalid',
        'renamed-invalid',
      ]) {
        const eu = scenario.startsWith('eu');
        const current = ['eu', 'global-rollback', 'eu-invalid', 'renamed-invalid'].includes(
          scenario
        );
        writeFileSync(
          join(directory, 'wrangler.jsonc'),
          JSON.stringify({
            name: 'usage-ingest',
            compatibility_date: '2026-09-18',
            ...(scenario === 'legacy-retired-relay'
              ? {
                  services: [{ binding: 'USAGE_WRITER_RELAY', service: 'usage-writer-relay' }],
                }
              : {}),
            queues: {
              producers: [
                {
                  binding: 'USAGE_INGEST_QUEUE',
                  queue: eu
                    ? 'usage-ingest-processing-eu'
                    : scenario === 'renamed-invalid'
                      ? 'usage-ingest-renamed'
                      : 'usage-ingest-processing',
                },
              ],
            },
          })
        );
        rmSync(helper, { force: true });
        if (current)
          writeFileSync(
            helper,
            `
          import { appendFileSync } from 'node:fs';
          export const supportedEnvironments = ['production'];
          if (process.argv[1]) appendFileSync(process.env.DEPLOY_CALLS, 'prepare production\\n');
        `
          );
        if (scenario === 'historical-helper')
          writeFileSync(
            helper,
            `
          export async function prepareQueues() {}
        `
          );
        if (scenario.endsWith('invalid'))
          writeFileSync(
            helper,
            readFileSync(
              new URL('../services/usage-ingest/scripts/provision-queues.mjs', import.meta.url)
            )
          );
        writeFileSync(output, '');
        writeFileSync(calls, '');
        const result = spawnSync(
          'bash',
          [
            '-e',
            '-c',
            `
          wrangler() { printf '%s\\n' "$*" >> "$DEPLOY_CALLS"; }
          ${check.run}
          if grep -q '^prepare_required=true$' "$GITHUB_OUTPUT"; then ${prepare.run}; fi
          flag=''
          if grep -q '^queues_required=true$' "$GITHUB_OUTPUT"; then flag='--experimental-provision=false'; fi
          wrangler deploy $flag
        `,
          ],
          {
            cwd: directory,
            encoding: 'utf8',
            env: {
              ...process.env,
              TARGET_ENVIRONMENT: 'production',
              GITHUB_OUTPUT: output,
              DEPLOY_CALLS: calls,
              WRANGLER_SEND_METRICS: 'false',
              WRANGLER_LOG_PATH: join(directory, 'wrangler.log'),
            },
          }
        );
        const deployed = readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean);
        if (
          ['eu-missing', 'eu-invalid', 'renamed-invalid', 'legacy-retired-relay'].includes(scenario)
        ) {
          assert.notEqual(result.status, 0, `${job} ${scenario}: must fail before upload`);
          assert.deepEqual(deployed, []);
        } else {
          assert.equal(result.status, 0, `${job} ${scenario}: ${result.stderr}`);
          assert.deepEqual(deployed, [
            ...(current ? ['prepare production'] : []),
            `deploy${eu ? ' --experimental-provision=false' : ''}`,
          ]);
          assert.doesNotMatch(
            readFileSync(output, 'utf8'),
            /^required=/m,
            'retired relay output is absent'
          );
        }
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the deploy uses the coalesced 10-minute schedule and manual dispatch on canonical main', () => {
  for (const [name, deployment] of [['production', production]]) {
    assert.equal(deployment.on.push, undefined, `${name} must not deploy on every merge`);
    assert.equal(
      deployment.on.workflow_run,
      undefined,
      `${name} must not trigger per-push workflow_run fan-in`
    );
    assert.deepEqual(deployment.on.schedule, [{ cron: '3-59/10 * * * *' }]);
    assert.ok(Object.hasOwn(deployment.on, 'workflow_dispatch'));
    assert.equal(deployment.concurrency['cancel-in-progress'], false);
    assert.equal(
      deployment.concurrency.queue,
      'max',
      `${name} queues ticks instead of cancelling the pending scheduled run`
    );
    assert.equal(deployment.jobs['check-changes'].with.workflow_file, `deploy-${name}.yml`);
    // One runner reservation per run: the admission guard lives on the job that
    // does the candidate lookup, so no guard-only job reserves a runner first.
    assert.equal(deployment.jobs['check-changes'].needs, undefined);
    assert.equal(
      Object.hasOwn(deployment.jobs, 'admit'),
      false,
      `${name} must not reserve a runner to evaluate the guard`
    );
    const admitted = (eventName, repository = 'Kilo-Org/cloud', vars = {}) =>
      runInNewContext(deployment.jobs['check-changes'].if, {
        github: {
          repository,
          event_name: eventName,
        },
        vars,
      });
    assert.equal(admitted('schedule'), true);
    assert.equal(
      admitted('schedule', 'Kilo-Org/cloud', { DEPLOY_RECONCILER_PAUSED: 'true' }),
      false
    );
    assert.equal(admitted('workflow_dispatch'), true);
    assert.equal(
      admitted('workflow_dispatch', 'Kilo-Org/cloud', { DEPLOY_RECONCILER_PAUSED: 'true' }),
      true
    );
    for (const eventName of ['schedule', 'workflow_dispatch']) {
      assert.equal(
        admitted(eventName, 'fork/cloud'),
        false,
        `${name} must skip a fork's ${eventName}`
      );
    }
    // Every deploy job reaches the guarded job through `needs`, so a skipped
    // admission skips the whole chain exactly as the separate job did.
    const reachesCheckChanges = id => {
      const seen = new Set([id]);
      const pending = [deployment.jobs[id]];
      while (pending.length > 0) {
        for (const dependency of [pending.pop().needs ?? []].flat()) {
          if (dependency === 'check-changes') return true;
          if (seen.has(dependency)) continue;
          seen.add(dependency);
          pending.push(deployment.jobs[dependency]);
        }
      }
      return false;
    };
    assert.deepEqual(
      Object.entries(deployment.jobs)
        .filter(([, job]) => job.needs === undefined)
        .map(([id]) => id),
      ['check-changes'],
      `${name} must admit the trigger in the job that starts the candidate lookup`
    );
    for (const id of Object.keys(deployment.jobs).filter(id => id !== 'check-changes')) {
      assert.ok(reachesCheckChanges(id), `${id} must run only after the guarded lookup`);
    }
    assert.doesNotMatch(
      JSON.stringify(deployment.jobs),
      /workflow_run\.head_sha/,
      `${name} must not deploy a SHA taken from the event payload`
    );
  }
});

test('deploy jobs use the pinned Blacksmith checkout and keep its required options', () => {
  const stage = workflow('stage-vercel-deployment');
  const mobile = workflow('kilo-app-release');
  for (const document of [
    production,
    workers,
    stage,
    workflow('cloud-agent-runtime-publish'),
    workflow('kilo-mcp-release'),
    workflow('deploy-sts'),
    workflow('deploy-uts'),
    workflow('deploy-uts-feed'),
    workflow('deploy-audit-relay'),
    workflow('deploy-internal-read-proxy'),
    workflow('deploy-cloud-agent-next'),
    workflow('deploy-github-egress'),
    mobile,
    workflow('sts-deployment-watch'),
  ]) {
    for (const [name, job] of Object.entries(document.jobs)) {
      for (const step of job.steps ?? []) {
        if (!step.uses?.includes('/checkout@')) continue;
        assert.equal(step.uses, blacksmithCheckout, `${document.name} / ${name}`);
        assert.equal(step.env?.BLACKSMITH_VM_ID, '', `${document.name} / ${name} skips the mirror`);
      }
    }
  }
  const checkout = stage.jobs.stage.steps.find(step => step.name === 'Checkout code');
  assert.deepEqual(
    checkout.with,
    { lfs: true, ref: '${{ inputs.source_sha || github.sha }}', 'persist-credentials': false },
    'The Vercel stage needs an unfiltered LFS checkout of the selected source'
  );
  const preflight = mobile.jobs.preflight.steps.filter(step => step.uses?.includes('/checkout@'));
  // The candidate checkout plus the trusted deploy-gate side checkout: exactly
  // these two, and the candidate checkout keeps its exact settings.
  assert.equal(
    preflight.length,
    2,
    'mobile preflight checks out the candidate and the trusted gate reader'
  );
  assert.equal(preflight[1].with.lfs, true, 'mobile preflight still needs Git LFS objects');
  assert.equal(preflight[0].name, 'Checkout trusted deploy gate reader');
  assert.deepEqual(preflight[0].with, {
    ref: '${{ github.sha }}',
    path: '.deploy-gate-trusted',
    'fetch-depth': 0,
    filter: 'blob:none',
    'persist-credentials': false,
    'sparse-checkout-cone-mode': false,
    'sparse-checkout':
      '/.github/actions/require-deploy-gate/\n' +
      '/scripts/ci/deploy-candidate.mjs\n' +
      '/scripts/ci/deploy-identical-inputs.mjs\n' +
      '/scripts/ci/deploy-hold.jq\n',
  });
});

test('firewall verifier retries bounded setup once before requesting credentials', () => {
  const verifyJob = workflow('check-vercel-firewall-rules').jobs.verify;
  const { steps, permissions } = verifyJob;
  assert.deepEqual(permissions, { contents: 'read', 'id-token': 'write' });
  assert.equal(verifyJob['timeout-minutes'], 8);
  const checkout = steps.filter(step => step.uses?.includes('/checkout@'));
  const setup = steps.filter(step => step.uses?.includes('/setup-node@'));
  for (const step of checkout) {
    assert.equal(step.uses, blacksmithCheckout);
    assert.deepEqual(step.with, {
      ref: 'main',
      'fetch-depth': 1,
      filter: 'blob:none',
      'sparse-checkout-cone-mode': false,
      'sparse-checkout':
        '/.nvmrc\n/scripts/vercel-firewall-rules.mjs\n/.github/actions/vercel-oidc-token/\n',
      'persist-credentials': false,
    });
    assert.equal(step.env.BLACKSMITH_VM_ID, '');
  }
  for (const pair of [checkout, setup]) {
    assert.equal(pair.length, 2);
    assert.equal(pair[0].uses, pair[1].uses);
    assert.deepEqual(pair[0].with, pair[1].with);
    assert.equal(pair[0]['continue-on-error'], true);
    for (const step of pair) assert.equal(step['timeout-minutes'], 1);
  }
  // Worst passing path (~532s if every retry and request runs to its limit)
  // exceeds the 480s job limit and then fails closed as cancelled; what must
  // always fit is the retry itself: two attempts at 60s plus stop grace.
  const jobSeconds = verifyJob['timeout-minutes'] * 60;
  const retryWorstSeconds = checkout.reduce(
    (sum, step) => sum + step['timeout-minutes'] * 60 + 10,
    0
  );
  assert.ok(
    retryWorstSeconds < jobSeconds,
    `checkout retry worst case ${retryWorstSeconds}s fits the ${jobSeconds}s job limit`
  );
  const manifest = steps.find(step => step.env?.SOURCE_SHA);
  const exchange = steps.find(step => step.uses === './.github/actions/vercel-oidc-token');
  const verify = steps.find(step => step.env?.MANIFEST_PATH);
  const report = steps.find(step => step.name === 'Report failed verifier checkout');
  const normal = [checkout[0], setup[0], manifest, exchange, verify];
  for (const [failures, expected, shouldFail] of [
    [[], normal, false],
    [[checkout[0], setup[0]], [...checkout, ...setup, manifest, exchange, verify], false],
    [checkout, [...checkout, report], true],
    [setup, [checkout[0], ...setup], true],
    [[manifest], normal.slice(0, 3), true],
    [[exchange], normal.slice(0, 4), true],
    [[verify], normal, true],
  ]) {
    const outcomes = {};
    let failed = false;
    const calls = [];
    for (const step of steps) {
      if (failed && !step.if?.includes('failure()')) continue;
      if (step.if && !runInNewContext(step.if, { steps: outcomes, failure: () => failed }))
        continue;
      calls.push(step);
      const failure = failures.includes(step);
      if (step.id) outcomes[step.id] = { outcome: failure ? 'failure' : 'success' };
      if (failure && !step['continue-on-error']) failed = true;
    }
    assert.deepEqual(calls, expected);
    assert.equal(failed, shouldFail);
  }
  const result = spawnSync('bash', ['-e', '-c', report.run], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /::error::.*trusted main firewall verifier after two attempts/);
});

test('firewall manifest fetch retries network errors but reads candidate data only once', () => {
  const step = workflow('check-vercel-firewall-rules').jobs.verify.steps.find(
    s => s.env?.SOURCE_SHA
  );
  assert.equal(step.env.SOURCE_SHA, '${{ inputs.source_sha }}');
  assert.equal(step['timeout-minutes'], 1);
  const sha = 'a'.repeat(40);
  const dir = mkdtempSync(join(tmpdir(), 'firewall-fetch-'));
  const fetch = `--kill-after=5s 20s git fetch --no-tags --filter=blob:none --depth=1 origin ${sha}`;
  const show = `--kill-after=5s 20s git show ${sha}:packages/web-shared/src/lib/vercel-firewall-rules.json`;
  try {
    for (const [mode, status, expected] of [
      ['ok', 0, [fetch, show]],
      ['timeout', 0, [fetch, fetch, show]],
      ['show-timeout', 0, [fetch, show, fetch, show]],
      ['unavailable', 1, [fetch, fetch]],
      ['missing', 1, [fetch, show, fetch, show]],
      ['invalid', 1, []],
    ]) {
      const result = spawnSync(
        'bash',
        [
          '-eo',
          'pipefail',
          '-c',
          `
        timeout() {
          echo "$*" >&3
          if [[ "$*" == *" git fetch "* ]]; then
            if [[ "$MODE" == timeout && "$attempt" == 1 ]]; then return 124; fi
            [[ "$MODE" != unavailable ]]
            return
          fi
          if [[ "$MODE" == show-timeout && "$attempt" == 1 ]]; then return 124; fi
          [[ "$MODE" != missing ]] || return 1
          echo '{"rules":[]}'
        }
        exec 3>&1
        ${step.run}
      `,
        ],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH,
            SOURCE_SHA: mode === 'invalid' ? 'main' : sha,
            MODE: mode,
            RUNNER_TEMP: dir,
          },
        }
      );
      assert.equal(result.status, status, mode + result.stderr);
      assert.deepEqual(result.stdout.trim().split('\n').filter(Boolean), expected, mode);
      if (mode === 'unavailable') assert.match(result.stderr, /::error::.*after two attempts/);
      if (!status)
        assert.equal(
          readFileSync(join(dir, 'vercel-firewall-rules.json'), 'utf8'),
          '{"rules":[]}\n'
        );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('change-detection gates keep blobs lazy with shallow CI checkouts', () => {
  // The deployment gates diff a candidate against a base the run does not own,
  // so they need every commit and keep the mirror off to stay within budget: a
  // shallow clone makes `git merge-base --is-ancestor` unresolvable there, which
  // for the deploy gate leaves target_sha empty and silently stops every
  // deployment. The CI change detectors are read-only and use the mirror.
  // CI `changes` uses an unfiltered depth-2 checkout (avoiding a 24s+10s
  // promisor blob fetch across 23k files); the other gates leave blobs lazy.
  // Worker detection diffs tree-only between two depth-1 commits, fetching the
  // base commit on demand, so it needs neither full history nor merge-base.
  const kiloAppCi = workflow('kilo-app-ci');
  for (const [workflow, job, expectedDepth, expectedCheckout, mirrorFree, expectedFilter] of [
    [gate, 'check', 0, blacksmithCheckout, true, 'blob:none'],
    [workers, 'detect-changes', 1, blacksmithCheckout, true, 'blob:none'],
    [ci, 'changes', 2, mirrorCheckout, false, undefined],
    [extensionCi, 'changes', 2, mirrorCheckout, false, 'blob:none'],
    [kiloAppCi, 'mobile-changes', 2, mirrorCheckout, false, 'blob:none'],
  ]) {
    const name = `${workflow.name} ${job}`;
    const steps = workflow.jobs[job].steps;
    const checkouts = steps.filter(step => step.uses?.includes('checkout@'));
    assert.equal(checkouts.length, 1, `${name} must check out once`);
    const [checkout] = checkouts;
    assert.equal(checkout.uses, expectedCheckout, `${name} must use the pinned checkout`);
    if (mirrorFree) {
      assert.equal(checkout.env?.BLACKSMITH_VM_ID, '', `${name} must not refresh the mirror`);
    } else {
      assert.equal(checkout.env?.BLACKSMITH_VM_ID, undefined, `${name} uses the git mirror`);
    }
    assert.equal(checkout.with['fetch-depth'], expectedDepth, `${name} fetch-depth`);
    assert.equal(checkout.with.filter, expectedFilter, `${name} checkout filter`);
    assert.equal(checkout.with['persist-credentials'], false, `${name} never pushes`);
    assert.ok(
      workflow.jobs[job]['timeout-minutes'] >= 10,
      `${name} must leave room for the checkout's work`
    );
  }
});

test('Worker detection fetches the base shallowly and installs only for dependency inputs', t => {
  const steps = workers.jobs['detect-changes'].steps;
  const checkout = steps.find(step => step.name === 'Checkout code');
  const resolve = steps.find(step => step.name === 'Resolve base commit and dependency inputs');
  assert.ok(resolve, 'the base commit resolution step must exist');
  assert.equal(resolve.id, 'base');
  assert.deepEqual(resolve.env, { BASE_SHA: '${{ inputs.base_sha }}' });
  assert.match(resolve.run, /git fetch --no-tags --filter=blob:none --depth=1 origin "\$BASE_SHA"/);
  assert.match(resolve.run, /isDependencyInput/);
  assert.ok(
    steps.indexOf(resolve) > steps.indexOf(checkout),
    'base resolution follows the shallow checkout'
  );
  for (const name of ['Setup pnpm', 'Mount pnpm store', 'Install root dependencies']) {
    const step = steps.find(candidate => candidate.name === name);
    assert.ok(step, `${name} must exist`);
    assert.equal(
      step.if,
      "steps.base.outputs.needs_install == 'true'",
      `${name} runs only when a dependency input changed`
    );
    assert.ok(steps.indexOf(step) > steps.indexOf(resolve), `${name} runs after base resolution`);
  }
  const detect = steps.find(step => step.id === 'set-matrix');
  assert.match(detect.run, /workspaceDirs\(\)/);
  assert.doesNotMatch(detect.run, /pnpm ls -r/);

  const root = mkdtempSync(join(tmpdir(), 'worker-detect-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const upstream = join(root, 'upstream');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const write = (file, contents) => {
    mkdirSync(join(upstream, file, '..'), { recursive: true });
    writeFileSync(join(upstream, file), contents);
  };
  mkdirSync(upstream);
  git(upstream, 'init', '-q', '-b', 'main');
  git(upstream, 'config', 'user.name', 'Test');
  git(upstream, 'config', 'user.email', 'test@example.com');
  git(upstream, 'config', 'uploadpack.allowFilter', 'true');
  git(upstream, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const manifest = name => JSON.stringify({ name, scripts: { test: 'node -e 0' } });
  write('pnpm-workspace.yaml', "packages:\n  - 'services/*'\n");
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-qm', 'pre-base');
  const preBaseSha = git(upstream, 'rev-parse', 'HEAD');
  for (const name of ['alpha', 'beta']) {
    write(`services/${name}/package.json`, manifest(name));
    write(`services/${name}/wrangler.jsonc`, `{"name":"${name}"}\n`);
    write(`services/${name}/src/index.ts`, 'export const value = 0;\n');
  }
  write(
    'scripts/affected-workspaces.mjs',
    readFileSync(fileURLToPath(new URL('./affected-workspaces.mjs', import.meta.url)))
  );
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-qm', 'base');
  const baseSha = git(upstream, 'rev-parse', 'HEAD');
  git(upstream, 'branch', 'base-ref', baseSha);
  write('services/alpha/src/one.ts', 'export const one = 1;\n');
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-qm', 'one');
  write('services/alpha/src/two.ts', 'export const two = 2;\n');
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-qm', 'two');
  git(upstream, 'checkout', '-q', '-b', 'lockfile-change', baseSha);
  write('pnpm-lock.yaml', "lockfileVersion: '9.0'\n");
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-qm', 'lockfile');
  git(upstream, 'checkout', '-q', 'main');

  const clone = (name, branch) => {
    const directory = join(root, name);
    execFileSync(
      'git',
      [
        'clone',
        '-q',
        '--filter=blob:none',
        '--depth=1',
        '--branch',
        branch,
        `file://${upstream}`,
        directory,
      ],
      { encoding: 'utf8' }
    );
    return directory;
  };
  const outputs = join(root, 'outputs');
  mkdirSync(outputs);
  let outputIndex = 0;
  const runStep = (name, cwd, sha) => {
    const step = workers.jobs['detect-changes'].steps.find(candidate => candidate.name === name);
    const output = join(outputs, `${name.replace(/\W+/g, '-')}-${outputIndex++}`);
    writeFileSync(output, '');
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, BASE_SHA: sha, GITHUB_OUTPUT: output, PWD: cwd },
    });
    const written = Object.fromEntries(
      readFileSync(output, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => {
          const separator = line.indexOf('=');
          return [line.slice(0, separator), line.slice(separator + 1)];
        })
    );
    return { ...result, outputs: written };
  };

  // A multi-commit non-lockfile change on a shallow checkout: the base commit is
  // fetched on demand and no install runs. affected-workspaces.mjs must run
  // without node_modules (js-yaml) because no dependency input changed.
  const shallow = clone('shallow', 'main');
  assert.notEqual(
    spawnSync('git', ['cat-file', '-e', `${baseSha}^{commit}`], {
      cwd: shallow,
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    }).status,
    0,
    'the shallow partial clone starts without the base commit'
  );
  const resolveStep = runStep('Resolve base commit and dependency inputs', shallow, baseSha);
  assert.equal(resolveStep.status, 0, resolveStep.stderr);
  assert.equal(resolveStep.outputs.base_valid, 'true', resolveStep.stderr);
  assert.equal(resolveStep.outputs.needs_install, 'false');
  assert.notEqual(
    spawnSync('git', ['cat-file', '-e', `${preBaseSha}^{commit}`], {
      cwd: shallow,
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    }).status,
    0,
    'base resolution must stay shallow (--depth=1) and never lazily download ancestor commits'
  );
  assert.ok(!existsSync(join(shallow, 'node_modules')), 'the fixture has no node_modules');
  const affected = spawnSync('node', ['scripts/affected-workspaces.mjs', baseSha], {
    cwd: shallow,
    encoding: 'utf8',
  });
  assert.equal(affected.status, 0, affected.stderr);
  const selection = JSON.parse(affected.stdout);
  assert.equal(selection.full, false, affected.stdout);
  assert.ok(selection.deploy_dirs.includes('services/alpha'), affected.stdout);
  assert.ok(!selection.deploy_dirs.includes('services/beta'), affected.stdout);
  const matrix = runStep('Find changed workers', shallow, baseSha);
  assert.equal(matrix.status, 0, matrix.stderr);
  assert.deepEqual(JSON.parse(matrix.outputs.matrix), ['services/alpha']);

  // A lockfile change requires the root install that provides js-yaml.
  const lockfile = clone('lockfile', 'lockfile-change');
  const lockfileStep = runStep('Resolve base commit and dependency inputs', lockfile, baseSha);
  assert.equal(lockfileStep.status, 0, lockfileStep.stderr);
  assert.equal(lockfileStep.outputs.base_valid, 'true', lockfileStep.stderr);
  assert.equal(lockfileStep.outputs.needs_install, 'true');

  // Missing or invalid base fails closed: install stays on and every deployable
  // Worker is selected.
  for (const invalid of ['', 'not-a-sha']) {
    const missing = runStep('Resolve base commit and dependency inputs', shallow, invalid);
    assert.equal(missing.status, 0, missing.stderr);
    assert.equal(missing.outputs.base_valid, 'false');
    assert.equal(missing.outputs.needs_install, 'true');
  }
  const fallback = runStep('Find changed workers', shallow, '');
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.deepEqual(JSON.parse(fallback.outputs.matrix), ['services/alpha', 'services/beta']);
});

test('successful main CI selects the tested deployment SHA', () => {
  const check = gate.jobs.check.steps.find(step => step.id === 'changes');
  assert.match(check.run, /find_latest_successful_main_push\(\)/);
  assert.match(
    check.run,
    /local args=\(--repo "\$GITHUB_REPOSITORY" --workflow "\$workflow_file"\)/
  );
  const nativeCheckRequireRe =
    /if \[ "\$workflow_file" = "ci\.yml" \]; then\s+args\+=\(--check-name kwf\/ci\)\s+if \[ "\$\{CI_LEGACY_GHA_SHARDS:-\}" != "true" \]; then args\+=\(--require-check-name\); fi\s+fi/;
  assert.match(check.run, nativeCheckRequireRe);
  assert.equal(
    check.env.CI_LEGACY_GHA_SHARDS,
    '${{ vars.CI_LEGACY_GHA_SHARDS }}',
    'the deploy gate passes the legacy-shard rollback switch to the selector'
  );
  assert.match(check.run, /node scripts\/ci\/find-green-main-sha\.mjs "\$\{args\[@\]\}"/);
  const workersSelect = workers.jobs['admit-manual'].steps.find(step => step.id === 'select');
  assert.ok(workersSelect, 'deploy-workers.yml admit-manual has a select step');
  assert.match(workersSelect.run, nativeCheckRequireRe);
  assert.equal(
    workersSelect.env.CI_LEGACY_GHA_SHARDS,
    '${{ vars.CI_LEGACY_GHA_SHARDS }}',
    'deploy-workers.yml admit-manual passes the legacy-shard rollback switch to the selector'
  );
  assert.match(workersSelect.run, /node scripts\/ci\/find-green-main-sha\.mjs "\$\{args\[@\]\}"/);
  const selector = readFileSync(findGreenMainShaScript, 'utf8');
  assert.match(selector, /per_page=100&page=\$\{page\}/);
  assert.match(selector, /head_branch === 'main'/);
  assert.match(selector, /KWF_PUBLISHER_APP_ID = 6230287/);
  assert.match(selector, /maxBuffer: MAX_GH_BUFFER/);
  assert.match(selector, /head_sha=\$\{sha\}&event=push&per_page=100/);
  assert.match(
    check.run,
    /if \[ "\$\{GITHUB_EVENT_NAME:-\}" = schedule \]; then\s+candidate_ref=refs\/remotes\/origin\/main/
  );
  assert.match(check.run, /find_latest_successful_main_push ci\.yml "\$candidate_ref"/);
  assert.match(check.run, /find_latest_successful_main_push "\$WORKFLOW_FILE"/);
  assert.doesNotMatch(check.run, /gh run list/);
  assert.doesNotMatch(check.run, /--branch main/);
  assert.doesNotMatch(check.run, /--event push/);
  assert.doesNotMatch(check.run, /--status success/);
  assert.match(check.run, /git hash-object -t tree \/dev\/null/);
  assert.match(check.run, /git merge-base --is-ancestor "\$base_sha" "\$target_sha"/);
  const predicate = check.run.replace(/\\\n\s*/g, ' ');
  assert.ok(
    predicate.includes('git diff --no-renames --quiet "$base_sha" "$target_sha" -- .'),
    'the deploy predicate must diff the whole tree without rename detection'
  );
  for (const excluded of [
    'apps/mobile',
    'apps/extension',
    'apps/storybook',
    '.github',
    'dev',
    'tools',
    'scripts',
    'script',
    'docs',
    '.specs',
    '.agents',
    '.kilo',
    '.kfab',
    '.vscode',
    '.cursor',
    '.husky',
    '.plans',
    '(glob)*.md',
  ]) {
    assert.ok(
      predicate.includes(
        `':(exclude${excluded === '(glob)*.md' ? ',glob' : ''})${excluded === '(glob)*.md' ? '*.md' : excluded}'`
      ),
      `the deploy predicate must exclude ${excluded}`
    );
  }
  assert.match(check.run, /should_deploy=false/);
  assert.match(
    check.run,
    /CI-green candidate \\`\$target_sha\\` is already included in last completed release \\`\$base_sha\\`/
  );
  assert.equal(gate.on.workflow_call.outputs.base_sha.value, '${{ jobs.check.outputs.base_sha }}');
  assert.equal(
    gate.on.workflow_call.outputs.target_sha.value,
    '${{ jobs.check.outputs.target_sha }}'
  );
  assert.equal(ci.concurrency['cancel-in-progress'], "${{ github.event_name == 'pull_request' }}");

  assert.equal(production.jobs['db-gate'].needs, 'check-changes');
  for (const job of ['stage-app', 'stage-ai-gateway']) {
    assert.ok([production.jobs[job].needs].flat().includes('check-changes'), job);
    assert.ok([production.jobs[job].needs].flat().includes('decide-apps'), job);
    assert.match(production.jobs[job].if, /should_deploy == 'true'/);
  }
});

const DEPLOY_GATE_NONLEGACY_IF = "${{ steps.deploy_gate_mode.outputs.gate == 'on' }}";

test('deploy gate replaces the success-only lookup outside legacy modes and rechecks the baseline', () => {
  const check = gate.jobs.check.steps.find(step => step.id === 'changes');
  assert.equal(check.env.CI_DEPLOY_GATE, '${{ vars.CI_DEPLOY_GATE }}');
  assert.equal(check.env.DEPLOY_GATE_PATH, '${{ steps.deploy_gate_mode.outputs.gate }}');
  assert.match(
    check.run,
    /if \[ "\$DEPLOY_GATE_PATH" = legacy \]; then\s+candidate_ref=HEAD\s+if \[ "\$\{GITHUB_EVENT_NAME:-\}" = schedule \]; then\s+candidate_ref=refs\/remotes\/origin\/main\s+fi\s+if ! target_sha=\$\(find_latest_successful_main_push ci\.yml "\$candidate_ref"\)/
  );
  const refresh = gate.jobs.check.steps.find(
    step => step.name === 'Refresh main for a queued scheduled tick'
  );
  assert.ok(refresh, 'scheduled legacy ticks refresh origin/main before selection');
  assert.equal(
    evaluateExpression(refresh.if, {
      github: { event_name: 'schedule' },
      steps: { deploy_gate_mode: { outputs: { gate: 'legacy' } } },
    }),
    true
  );
  assert.equal(
    evaluateExpression(refresh.if, {
      github: { event_name: 'workflow_dispatch' },
      steps: { deploy_gate_mode: { outputs: { gate: 'legacy' } } },
    }),
    false
  );
  assert.match(
    refresh.run,
    /git fetch --no-tags --filter=blob:none origin main:refs\/remotes\/origin\/main/
  );
  assert.ok(gate.jobs.check.steps.indexOf(refresh) < gate.jobs.check.steps.indexOf(check));
  assert.equal(
    gate.on.workflow_call.outputs.admission.value,
    '${{ jobs.check.outputs.admission }}'
  );
  assert.equal(gate.jobs.check.outputs.admission, '${{ steps.changes.outputs.admission }}');
});

const productionRef = 'Kilo-Org/cloud/.github/workflows/deploy-production.yml@refs/heads/main';
const deploymentContext = {
  GITHUB_REPOSITORY: 'Kilo-Org/cloud',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_WORKFLOW_REF: productionRef,
  GITHUB_RUN_ID: '123456789012',
  GITHUB_RUN_ATTEMPT: '2',
  GITHUB_WORKFLOW_SHA: 'c'.repeat(40),
  GITHUB_SHA: 'c'.repeat(40),
  GITHUB_EVENT_NAME: 'schedule',
};

const gatedJobs = [
  production.jobs['db-gate'],
  production.jobs['deploy-github-app-relay'],
  workers.jobs['admit-manual'],
];

const modeCases = [
  ['', 'legacy'],
  ['off', 'legacy'],
  ['shadow', 'legacy'],
  ['enforce', 'on'],
  ['hold', 'on'],
  ['bogus', null],
  ['OFF', null],
  ['Off', null],
  ['SHADOW', null],
  ['Shadow', null],
  ['ENFORCE', null],
  ['Enforce', null],
  [' enforce', null],
  ['Hold', null],
  ['off ', null],
  ['shadow\n', null],
];
function runClassifier(mode, value, expected, directory, output, admission = '') {
  writeFileSync(output, '');
  const result = spawnSync('/bin/bash', ['-eo', 'pipefail', '-c', mode.run], {
    cwd: directory,
    encoding: 'utf8',
    env: { PATH: '', GITHUB_OUTPUT: output, CI_DEPLOY_GATE: value, ADMISSION: admission },
  });
  assert.equal(result.status, expected === null ? 1 : 0, `${value}: ${result.stderr}`);
  const actual = readFileSync(output, 'utf8');
  assert.equal(actual, expected === null ? '' : `gate=${expected}\n`);
  return actual.trim().split('=')[1];
}

test('deploy gate legacy differential and invalid cases execute every classifier before selection or checkout', () => {
  const directory = mkdtempSync(join(tmpdir(), 'deploy-gate-mode-'));
  const output = join(directory, 'output');
  try {
    for (const job of [gate.jobs.check, ...gatedJobs]) {
      const mode = job.steps.find(step => step.id === 'deploy_gate_mode');
      assert.equal(mode.name, 'Classify deploy gate mode');
      assert.equal(mode.if, undefined);
      assert.equal(mode.env.CI_DEPLOY_GATE, '${{ vars.CI_DEPLOY_GATE }}');
      const index = job.steps.indexOf(mode);
      assert.ok(index > job.steps.findIndex(step => step.name === 'Verify main branch'));
      assert.ok(index < job.steps.findIndex(step => step.uses === blacksmithCheckout));
      const gated = job.steps.filter(step => step.name?.includes('deploy gate') && step !== mode);
      assert.equal(
        gated.length,
        job === gate.jobs.check ? 0 : job === workers.jobs['admit-manual'] ? 2 : 4
      );
      for (const [value, expected] of modeCases) {
        const gateValue = runClassifier(mode, value, expected, directory, output);
        for (const step of gated) {
          assert.equal(step.if, DEPLOY_GATE_NONLEGACY_IF);
          const context = {
            steps: { deploy_gate_mode: { outputs: { gate: gateValue } } },
          };
          assert.equal(evaluateExpression(step.if.slice(3, -2), context), expected === 'on', value);
        }
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('inline production admission cannot fall back to legacy after selection', () => {
  const dir = mkdtempSync(join(tmpdir(), 'inline-admission-'));
  const output = join(dir, 'output');
  try {
    for (const id of ['db-gate', 'deploy-github-app-relay', 'record-deployment']) {
      const [classifier] = production.jobs[id].steps;
      assert.equal(classifier.id, 'deploy_gate_mode', id);
      assert.equal(classifier.env.ADMISSION, '${{ needs.check-changes.outputs.admission }}', id);
      for (const [mode, expected] of modeCases) {
        runClassifier(classifier, mode, expected, dir, output);
        runClassifier(classifier, mode, mode === 'enforce' ? 'on' : null, dir, output, 'supplied');
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy gate reads only Actions and contents before any candidate checkout or execution', () => {
  for (const job of gatedJobs) {
    const manual = job === workers.jobs['admit-manual'];
    assert.deepEqual(
      job.permissions,
      manual
        ? { actions: 'read', checks: 'read', contents: 'read' }
        : { actions: 'read', contents: 'read', 'id-token': 'write' }
    );
    const steps = job.steps.filter(
      step => step.if !== "${{ steps.deploy_gate_mode.outputs.gate == 'legacy' }}"
    );
    const start = steps.findIndex(step => step.id === 'deploy_gate_mode');
    const end = steps.findIndex(step => step.name === 'Require deploy gate admission');
    assert.equal(start, manual ? 2 : 0);
    assert.deepEqual(
      steps.slice(start, end).map(step => step.name),
      [
        'Classify deploy gate mode',
        ...(!manual ? ['Check reader destination'] : []),
        'Checkout trusted deploy gate reader',
      ]
    );
    const checkout = steps.find(step => step.name === 'Checkout trusted deploy gate reader');
    assert.equal(checkout.uses, blacksmithCheckout);
    assert.equal(checkout.with.ref, '${{ github.sha }}');
    assert.deepEqual(steps[start].env, {
      CI_DEPLOY_GATE: '${{ vars.CI_DEPLOY_GATE }}',
      ADMISSION: manual
        ? '${{ inputs.admission }}'
        : '${{ needs.check-changes.outputs.admission }}',
    });
    if (!manual) {
      assert.equal(steps[end + 1].with.ref, steps[end].with.sha);
      const persist = steps[end + 1].with['persist-credentials'];
      if (job === production.jobs['db-gate']) {
        for (const gate of ['legacy', 'on']) {
          const context = { steps: { deploy_gate_mode: { outputs: { gate } } } };
          assert.equal(evaluateExpression(persist.slice(3, -2), context), gate === 'legacy');
        }
      } else assert.equal(persist, false);
      for (const step of job.steps)
        assert.doesNotMatch(JSON.stringify(step), /github\.token|secrets\.GITHUB_TOKEN/i);
    }
  }
});

test('quiet scheduled entries leave all production and mobile consumers skipped', () => {
  for (const [doc, entry, outputs] of [
    [
      production,
      'check-changes',
      {
        should_deploy: 'false',
        github_app_relay_changed: 'false',
        has_env_manifest: 'false',
        github_egress_changed: 'false',
      },
    ],
    [workflow('kilo-app-release'), 'check-changes', {}],
  ]) {
    const needs = Object.fromEntries(
      Object.keys(doc.jobs).map(name => [
        name,
        name === entry ? { result: 'success', outputs } : { result: 'skipped', outputs: {} },
      ])
    );
    for (const [name, job] of Object.entries(doc.jobs)) {
      if (name === entry) continue;
      const dependencies = Object.fromEntries([job.needs].flat().map(key => [key, needs[key]]));
      const run = evaluateJobCondition(job.if.replace(/^\$\{\{|\}\}$/g, ''), {
        needs: dependencies,
        cancelled: false,
        failure: false,
        vars: { BYOC_PROXY_RELEASE_ENABLED: 'true', ENV_SYNC_VERCEL_OIDC_POLICY_ID: 'configured' },
        github: { repository: 'Kilo-Org/cloud', ref: 'refs/heads/main', event_name: 'schedule' },
      });
      assert.equal(run, false, doc.name + '/' + name);
    }
  }
});

function installHoldFilter(dir) {
  mkdirSync(join(dir, 'scripts/ci'), { recursive: true });
  writeFileSync(
    join(dir, 'scripts/ci/deploy-hold.jq'),
    readFileSync(new URL('./ci/deploy-hold.jq', import.meta.url))
  );
}

test('scheduled entry skips explicit holds; manual entry skips only no-new-admitted-commit', () => {
  const script = gate.jobs.check.steps.find(step => step.id === 'changes').run;
  const dir = mkdtempSync(join(tmpdir(), 'selector-'));
  const sha = 'a'.repeat(40),
    base = 'b'.repeat(40),
    output = join(dir, 'output');
  const cases = [
    'deploy-gate-hold',
    'verdict-pending',
    'newer-or-equal-main-run-is-red',
    'no-new-admitted-commit',
    'no-admitted-sha-on-main-first-parent-chain',
  ];
  try {
    installHoldFilter(dir);
    for (const event of ['schedule', 'workflow_dispatch'])
      for (const answer of [
        ...cases,
        'unknown-reason',
        'multiline-sha',
        'malformed-noop',
        'recover',
        'crash',
        'error',
        'invalid',
        'wrong-exit',
        'unexpected',
        'admit',
      ]) {
        writeFileSync(output, '');
        const result = spawnSync(
          'bash',
          [
            '-eo',
            'pipefail',
            '-c',
            `
        sleep(){ :; }
        git(){ case "$1" in hash-object) echo empty;; diff) [[ " $* " == *" .github "* ]] && return 0; return 1;; esac; return 0; }
        gh(){ if [[ "$2" = */statuses* ]];then echo success;else printf '1\\t%s\\n' "$BASE";fi; }
        node(){
          if [[ "$1" == -e ]]; then echo false;return;fi
          [[ "$2" == --entry ]] || return 99
          [[ "$*" == "scripts/ci/deploy-candidate.mjs --entry latest --baseline $BASE" ]] || return 99
          echo call >&2
          case "$ANSWER" in
            admit) echo "$SHA";return;;
            recover) if [[ "$attempt" == 3 ]];then echo "$SHA";return 0;fi;return 2;;
            crash) echo 'held: main-run-pending' >&2;return 1;;
            error) echo 'error: github-api-status-502' >&2;return 2;;
            wrong-exit) echo '{"kind":"held","reason":"verdict-pending","sha":"${sha}"}';return 2;;
            multiline-sha) echo '{"kind":"held","reason":"verdict-pending","sha":"\\n${sha}"}';return 1;;
            malformed-noop) echo '{"kind":"held","reason":"no-new-admitted-commit","sha":"${sha}"';return 1;;
            invalid) echo '{"kind":"error"}';return 1;;
            unexpected) return 127;;
            *) printf '{"kind":"held","reason":"%s","sha":"%s"}' "$ANSWER" "$SHA";return 1;;
          esac
        }
        ${script}`,
          ],
          {
            cwd: dir,
            encoding: 'utf8',
            env: {
              PATH: process.env.PATH,
              CI_DEPLOY_GATE: 'enforce',
              DEPLOY_GATE_PATH: 'on',
              ...deploymentContext,
              GITHUB_EVENT_NAME: event,
              SHA: sha,
              BASE: base,
              ANSWER: answer,
              GITHUB_REPOSITORY: 'Kilo-Org/cloud',
              GITHUB_OUTPUT: output,
              GITHUB_STEP_SUMMARY: join(dir, 'summary'),
              WORKFLOW_FILE: 'deploy-production.yml',
            },
          }
        );
        const admitted = ['recover', 'admit'].includes(answer);
        const skip =
          (event === 'schedule' && cases.includes(answer)) ||
          (event === 'workflow_dispatch' && answer === 'no-new-admitted-commit');
        const attempts = ['recover', 'error', 'wrong-exit'].includes(answer) ? 3 : 1;
        assert.equal(
          result.stderr.split('\n').filter(line => line === 'call').length,
          attempts,
          answer
        );
        assert.equal(
          result.status,
          skip || admitted ? 0 : 1,
          [event, answer, result.stderr].join('/')
        );
        const values = Object.fromEntries(
          readFileSync(output, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map(line => line.split('='))
        );
        assert.equal(
          values.admission,
          admitted ? 'v1:' + deploymentContext.GITHUB_SHA + ':123456789012:2:' + sha : undefined
        );
        if (skip)
          assert.deepEqual(values, {
            should_deploy: 'false',
            github_app_relay_changed: 'false',
            has_env_manifest: 'false',
            github_egress_changed: 'false',
          });
        else assert.equal(values.should_deploy, admitted ? 'true' : undefined);
      }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the local release admission helper requires every context field and the exact tuple', () => {
  const helper = fileURLToPath(
    new URL('../.github/actions/require-deploy-gate/validate-release.sh', import.meta.url)
  );
  const sha = 'a'.repeat(40);
  const env = {
    ...deploymentContext,
    CI_DEPLOY_GATE: 'enforce',
    ADMISSION: 'v1:' + deploymentContext.GITHUB_SHA + ':123456789012:2:' + sha,
    INPUT_SHA: sha,
    BOUND_SHA: sha,
  };
  const run = override =>
    spawnSync('/bin/bash', [helper], { env: { ...env, ...override }, encoding: 'utf8' });
  assert.equal(run({}).status, 0);
  assert.equal(run({ GITHUB_EVENT_NAME: 'workflow_dispatch' }).status, 0);
  for (const field of Object.keys(env))
    for (const value of [undefined, '', 'bad'])
      assert.notEqual(run({ [field]: value }).status, 0, field);
  for (const value of ['0', '00', '-1', '1a']) {
    assert.notEqual(
      run({ GITHUB_RUN_ATTEMPT: value, ADMISSION: env.ADMISSION.replace(':2:', ':' + value + ':') })
        .status,
      0
    );
    assert.notEqual(
      run({ GITHUB_RUN_ID: value, ADMISSION: env.ADMISSION.replace('123456789012', value) }).status,
      0
    );
  }
});

function withReleaseReplay(replay) {
  const dir = mkdtempSync(join(tmpdir(), 'release-admission-'));
  const root = join(dir, '.deploy-gate-trusted');
  const output = join(dir, 'output');
  const calls = join(dir, 'calls');
  const target = 'a'.repeat(40);
  const other = 'b'.repeat(40);
  const action = load(
    readFileSync(
      new URL('../.github/actions/require-deploy-gate/action.yml', import.meta.url),
      'utf8'
    )
  );
  const [reader] = action.runs.steps;
  const gitEnv = {
    PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_DATE: '2025-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2025-01-01T00:00:00Z',
  };
  function checkout(cwd) {
    const git = (...args) =>
      execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim();
    mkdirSync(join(cwd, 'scripts/ci'), { recursive: true });
    git('init', '-q');
    git(
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-qm',
      'trusted',
      '--allow-empty'
    );
    writeFileSync(
      join(cwd, 'scripts/ci/deploy-candidate.mjs'),
      `
      import {appendFileSync} from 'node:fs';
      appendFileSync(process.env.CALLS,process.argv.slice(2).join(' ')+'\\n');
      console.log(process.env.ANSWER);
      process.exitCode=Number(process.env.STATUS);
    `
    );
    return git('rev-parse', 'HEAD');
  }
  try {
    const head = checkout(dir);
    installHoldFilter(dir);
    const runner = {
      ...gitEnv,
      ...deploymentContext,
      GITHUB_SHA: head,
      GITHUB_WORKFLOW_SHA: head,
      GITHUB_WORKSPACE: dir,
      GITHUB_ACTION_PATH: join(root, '.github/actions/require-deploy-gate'),
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: join(dir, 'summary'),
      CALLS: calls,
      WORKFLOW_FILE: 'deploy-production.yml',
      STATUS: '0',
      ANSWER: target,
    };
    const vars = {
      CI_DEPLOY_GATE: 'enforce',
      BYOC_PROXY_RELEASE_ENABLED: 'true',
      ENV_SYNC_VERCEL_OIDC_POLICY_ID: 'fixture',
      VERCEL_ORG_ID: 'fixture',
    };
    const github = {
      repository: 'Kilo-Org/cloud',
      repository_owner: 'Kilo-Org',
      ref: runner.GITHUB_REF,
      workflow_ref: productionRef,
      event_name: 'schedule',
      sha: head,
      token: 'fixture',
      event: {},
    };
    const run = (source, env = {}) => {
      writeFileSync(output, '');
      return spawnSync('bash', ['-eo', 'pipefail', '-c', source], {
        cwd: dir,
        env: { ...runner, ...env },
        encoding: 'utf8',
      });
    };
    const data = () =>
      Object.fromEntries(
        readFileSync(output, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map(line => line.split('='))
      );
    const resolve = (value, context) =>
      typeof value === 'string' && value.startsWith('${{')
        ? evaluateExpression(value.slice(3, -2), context)
        : value;
    const fields = (values, context) =>
      Object.fromEntries(Object.entries(values).map(([k, v]) => [k, resolve(v, context)]));
    const defaults = inputs =>
      Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.default ?? '']));
    const select = (override = {}) => {
      writeFileSync(calls, '');
      const selector = gate.jobs.check.steps.find(step => step.id === 'changes');
      const result = run(
        `sleep(){ :; }
        git(){ case "$1" in hash-object) echo empty;; diff) [[ " $* " == *" .github "* ]] && return 0; return 1;; esac; return 0; }
        gh(){ if [[ "$2" = */statuses* ]];then echo success;else printf '1\\t%s\\n' '${other}';fi; }
        node(){ if [[ "$1" == -e ]];then echo true;else command node "$@";fi; }
        ${selector.run}`,
        { DEPLOY_GATE_PATH: 'on', CI_DEPLOY_GATE: 'enforce', ...override }
      );
      const outputs = fields(gate.jobs.check.outputs, { steps: { changes: { outputs: data() } } });
      const selected = fields(
        Object.fromEntries(
          Object.entries(gate.on.workflow_call.outputs).map(([k, v]) => [k, v.value])
        ),
        { jobs: { check: { outputs } } }
      );
      return { result, selected };
    };
    const validator = new URL(
      '../.github/actions/require-deploy-gate/validate-release.sh',
      import.meta.url
    );
    function validate(inputs, override = {}, envStep) {
      assert.equal(checkout(root), head);
      mkdirSync(runner.GITHUB_ACTION_PATH, { recursive: true });
      copyFileSync(validator, join(runner.GITHUB_ACTION_PATH, 'validate-release.sh'));
      const args = envStep
        ? inputs
        : fields(reader.env, { inputs: { ...defaults(action.inputs), ...inputs }, github });
      const result = run(envStep?.run ?? reader.run, { ...args, ...override });
      if (envStep && override.GITHUB_SHA && override.GITHUB_SHA !== head)
        rmSync(root, { recursive: true, force: true });
      assert.equal(existsSync(root), false);
      return result;
    }
    return replay({
      select,
      validate,
      vars,
      github,
      fields,
      resolve,
      defaults,
      run,
      data,
      head,
      target,
      other,
      calls,
      runner,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('production admission replays ordered and direct Cloud Agent releases without downstream decisions', () => {
  withReleaseReplay(fixture => {
    const {
      select,
      validate,
      vars,
      github,
      fields,
      resolve,
      defaults,
      run,
      data,
      head,
      target,
      other,
      calls,
    } = fixture;
    const release = ({ optional = false, afterSync = false, afterIngest = false }) => {
      const { result, selected } = select();
      assert.equal(result.status, 0, result.stderr);
      assert.equal(selected.should_deploy, 'true');
      assert.equal(selected.target_sha, target);
      const matrix = deployableWorkers()
        .map(w => w.dir)
        .filter(
          dir =>
            ![
              'sts',
              'uts',
              'uts-feed',
              'audit-relay',
              'internal-read-proxy',
              'cloud-agent-next',
              'session-sync',
              ...(afterIngest ? ['session-ingest'] : []),
            ].includes(dir.slice(9))
        );
      assert.equal(matrix.length, afterIngest ? 26 : 27);
      const detection = {
        matrix: JSON.stringify(matrix),
        'deploy-cloud-agent-after-session-ingest': String(afterIngest),
        'deploy-cloud-agent-after-session-sync': String(afterSync),
        'deploy-cloud-agent-next': 'true',
        'deploy-sts-first': 'true',
        'deploy-uts': 'true',
        'deploy-uts-feed': 'true',
        'deploy-audit-relay': 'true',
        'deploy-internal-read-proxy': 'true',
      };
      const available = {
        'check-changes': selected,
        'detect-workers': detection,
        'decide-apps': { app: 'true', ai_gateway: 'true' },
        'stage-app': { source_sha: target },
        'stage-ai-gateway': { source_sha: target },
        build: { resolved_sha: target },
        prepare: { release: 'true' },
      };
      const reached = [];
      let local = 0;
      function visit(doc, id, inputs = {}, path = id) {
        const job = doc.jobs[id];
        assert.ok(job, path);
        const needs = Object.fromEntries(
          [job.needs ?? []]
            .flat()
            .map(key => [key, { result: 'success', outputs: available[key] ?? {} }])
        );
        const context = {
          inputs,
          vars,
          github,
          needs,
          cancelled: false,
          steps: { handoff: { outputs: { artifact_id: '1' } } },
        };
        if (job.if)
          assert.equal(
            evaluateExpression(job.if.replace(/^\$\{\{|\}\}$/g, ''), context),
            true,
            path
          );
        if (job.uses) {
          const child = workflow(job.uses.split('/').at(-1).slice(0, -4));
          const params = {
            ...defaults(child.on.workflow_call.inputs),
            ...fields(job.with, context),
          };
          assert.equal(params.admission, selected.admission, path);
          assert.equal(params.source_sha, target, path);
          if (id === 'deploy-workers') {
            for (const worker of JSON.parse(params.worker_matrix))
              visit(child, 'deploy-changed-sts', params, worker);
            for (const job of [
              'deploy-sts-first-sts',
              'deploy-uts-sts',
              'deploy-uts-feed-after-uts-sts',
              'deploy-audit-relay-sts',
              'deploy-internal-read-proxy-sts',
              ...(afterIngest ? ['deploy-session-ingest-sts'] : []),
              ...(afterSync ? ['deploy-session-sync-sts'] : []),
              afterSync || afterIngest
                ? 'deploy-cloud-agent-after-dependencies-sts'
                : 'deploy-cloud-agent-next-sts',
              'upload-cloud-agent-sentry',
            ])
              visit(child, job, params, job);
          } else {
            for (const [key, inner] of Object.entries(child.jobs))
              if (gatePairs(inner).length) visit(child, key, params, path + '/' + key);
          }
          return;
        }
        const mode = job.steps.find(s => s.id === 'deploy_gate_mode');
        const classified = run('gh(){ echo identical; }\n' + mode.run, fields(mode.env, context));
        assert.equal(classified.status, 0, path + classified.stderr);
        context.steps.deploy_gate_mode = { outputs: data() };
        const pairs = gatePairs(job);
        assert.ok(pairs.length, path);
        for (const pair of pairs) {
          assert.equal(resolve(pair.require.if, context), true, path);
          const localStep = path.startsWith('sync-vercel-env/') ? pair.require : undefined;
          const args = fields(localStep?.env ?? pair.require.with, context);
          if (id === 'stage' || id === 'promote') assert.equal(args.select, 'require', path);
          assert.equal(localStep ? args.INPUT_SHA : args.sha, target, path);
          assert.equal(localStep ? args.BOUND_SHA : args['bound-sha'], target, path);
          const proof = validate(args, {}, localStep);
          assert.equal(proof.status, 0, path + proof.stderr);
          if (optional) {
            if (id === 'stage') {
              const substituted = fields(pair.require.with, {
                ...context,
                inputs: {
                  ...inputs,
                  source_sha: '',
                  admission: `v1:${head}:123456789012:2:${head}`,
                },
              });
              assert.notEqual(validate(substituted).status, 0, 'no production fallback');
              assert.notEqual(
                validate(args, {
                  GITHUB_WORKFLOW_REF:
                    'Kilo-Org/cloud/.github/workflows/redeploy-web.yml@refs/heads/main',
                }).status,
                0,
                'different stage caller'
              );
            }
            if (id === 'promote') {
              assert.notEqual(
                validate(
                  fields(pair.require.with, {
                    ...context,
                    inputs: { ...inputs, staged_sha: other },
                  })
                ).status,
                0,
                'stage output'
              );
            }
            if (path === 'deploy-github-egress/deploy') {
              const changed = {
                ...context,
                needs: { build: { result: 'success', outputs: { resolved_sha: other } } },
              };
              assert.notEqual(
                validate(fields(pair.require.with, changed)).status,
                0,
                'egress build output'
              );
            }
            if (path.startsWith('sync-vercel-env/')) {
              assert.notEqual(
                validate(args, { GITHUB_RUN_ATTEMPT: '3' }, localStep).status,
                0,
                'inherited engine preparation'
              );
              assert.notEqual(
                validate(
                  fields(localStep.env, { ...context, inputs: { ...inputs, engine_ref: other } }),
                  {},
                  localStep
                ).status,
                0,
                'env engine'
              );
              assert.notEqual(
                validate({ ...args, ADMISSION: '' }, {}, localStep).status,
                0,
                'missing production admission'
              );
              const wrongHead = validate(
                args,
                {
                  GITHUB_SHA: other,
                  GITHUB_WORKFLOW_SHA: other,
                  ADMISSION: 'v1:' + other + ':123456789012:2:' + target,
                },
                localStep
              );
              assert.notEqual(wrongHead.status, 0, 'untrusted env checkout');
              for (const value of ['', 'shadow', 'off']) {
                const independent = run('gh(){ echo identical; }\n' + mode.run, {
                  ...fields(mode.env, context),
                  CI_DEPLOY_GATE: value,
                  ADMISSION: '',
                });
                assert.equal(independent.status, 0, independent.stderr);
                assert.ok(!data().gate);
              }
              const external = run('gh(){ echo identical; }\n' + mode.run, {
                ...fields(mode.env, context),
                GITHUB_WORKFLOW_REF:
                  'Kilo-Org/cloud/.github/workflows/sync-env-vars.yml@refs/heads/main',
                ADMISSION: '',
              });
              assert.equal(external.status, 0, external.stderr);
              assert.ok(!data().gate);
            }
          }
          local++;
        }
        reached.push(path);
      }
      for (const id of [
        'db-gate',
        'deploy-github-app-relay',
        'deploy-github-egress',
        'sync-vercel-env',
        'stage-app',
        'stage-ai-gateway',
        'promote-ai-gateway',
        'promote-app',
        'deploy-workers',
        'record-deployment',
        ...(optional ? ['kilo-mcp-release', 'byoc-proxy-release'] : []),
      ])
        visit(production, id);
      for (const name of matrix) assert.ok(reached.includes(name), name);
      assert.equal(local, (optional ? 54 : 48) - (afterSync ? 0 : 1));
      assert.equal(readFileSync(calls, 'utf8'), '--entry latest --baseline ' + other + '\n');
      return selected;
    };
    release({});
    release({ afterSync: true });
    const selected = release({ optional: true, afterSync: true, afterIngest: true });
    const args = {
      mode: 'enforce',
      sha: target,
      'bound-sha': target,
      admission: selected.admission,
    };
    const reconcile = workflow('reconcile-env-vars');
    for (const job of ['prepare-engine', 'reconcile']) {
      const direct = reconcile.jobs[job].steps.find(
        step => step.name === 'Require deploy gate admission'
      );
      for (const mode of ['', 'off', 'shadow', 'hold', 'enforce']) {
        for (const event of ['schedule', 'workflow_dispatch']) {
          const override = { GITHUB_EVENT_NAME: event };
          const result = validate({ ...args, mode }, override);
          const expected = { status: result.status, outputs: data() };
          const env = fields(direct.env, {
            vars: { CI_DEPLOY_GATE: mode },
            inputs: { admission: selected.admission, source_sha: target, engine_ref: target },
          });
          const actual = validate(env, override, direct);
          assert.deepEqual(
            { status: actual.status, outputs: data() },
            expected,
            `${job}/${mode}/${event}`
          );
          assert.equal(actual.status, mode === 'enforce' ? 0 : 1);
        }
      }
    }
    for (const conflict of [{ baseline: other }, { 'scheduled-entry': 'true' }]) {
      const result = validate({ ...args, ...conflict });
      assert.equal(result.status, 1);
      assert.match(
        result.stderr,
        /::error::Production release admission cannot use scheduled-entry or baseline/
      );
    }
    const otherCaller = 'Kilo-Org/cloud/.github/workflows/redeploy-web.yml@refs/heads/main';
    for (const override of [
      { GITHUB_RUN_ID: '123' },
      { GITHUB_RUN_ATTEMPT: '3' },
      { GITHUB_WORKFLOW_SHA: other },
      { GITHUB_WORKFLOW_REF: otherCaller },
      { GITHUB_WORKFLOW_REF: '' },
      { GITHUB_RUN_ID: '' },
      { GITHUB_RUN_ATTEMPT: '' },
      { GITHUB_EVENT_NAME: 'push' },
    ]) {
      assert.notEqual(validate(args, override).status, 0, JSON.stringify(override));
    }
    for (const fields of [
      { admission: '' },
      { admission: 'true' },
      { sha: '' },
      { sha: other },
      { 'bound-sha': '' },
      { 'bound-sha': other },
      { mode: 'hold' },
      { mode: 'Enforce' },
    ])
      assert.notEqual(validate({ ...args, ...fields }).status, 0, JSON.stringify(fields));
    assert.equal(readFileSync(calls, 'utf8'), '--entry latest --baseline ' + other + '\n');
    assert.equal(
      validate({ ...args, admission: '' }, { GITHUB_WORKFLOW_REF: otherCaller }).status,
      0
    );
    assert.equal(
      readFileSync(calls, 'utf8'),
      '--entry latest --baseline ' + other + '\nrequire --sha ' + target + '\n'
    );
    for (const override of [
      { ANSWER: '' },
      { STATUS: '2' },
      {
        CI_DEPLOY_GATE: 'hold',
        STATUS: '1',
        ANSWER: JSON.stringify({ kind: 'held', sha: target, reason: 'deploy-gate-hold' }),
      },
      { CI_DEPLOY_GATE: 'bogus' },
      { GITHUB_WORKFLOW_REF: otherCaller },
    ]) {
      const { selected } = select(override);
      assert.notEqual(selected.should_deploy, 'true');
      assert.ok(!selected.admission);
    }
  });
});

test('production re-verifies admission from a trusted main checkout before the migration lease and the relay deploy', () => {
  for (const [jobName, firstMutation] of [
    ['db-gate', 'Issue DB migration lease from STS'],
    ['deploy-github-app-relay', 'Authenticate to Google Cloud'],
  ]) {
    const names = production.jobs[jobName].steps.map(step => step.name);
    const pairs = gatePairs(production.jobs[jobName]);
    assert.equal(pairs.length, 2);
    const fresh = pairs[1];
    assert.ok(fresh.checkoutIndex > names.indexOf('Checkout code'));
    assert.equal(fresh.checkoutIndex + 1, fresh.requireIndex);
    assert.equal(fresh.requireIndex + 1, names.indexOf(firstMutation));
    assertGatePair(fresh, { sha: '${{ needs.check-changes.outputs.target_sha }}' });
    const checkout = names.indexOf('Checkout trusted deploy gate reader');
    const requireStep = names.indexOf('Require deploy gate admission');
    assert.ok(
      checkout > -1 &&
        checkout < requireStep &&
        requireStep < names.indexOf('Checkout code') &&
        names.indexOf('Checkout code') < names.indexOf(firstMutation),
      jobName
    );
    const checkoutStep = production.jobs[jobName].steps[checkout];
    assert.equal(checkoutStep.with.ref, '${{ github.sha }}');
    assert.equal(checkoutStep.with.path, '.deploy-gate-trusted');
    assert.equal(checkoutStep.with['fetch-depth'], 0);
    assert.equal(checkoutStep.with['persist-credentials'], false);
    const admission = production.jobs[jobName].steps[requireStep];
    assert.equal(admission.uses, './.deploy-gate-trusted/.github/actions/require-deploy-gate');
    assert.equal(admission.with.sha, '${{ needs.check-changes.outputs.target_sha }}');
  }
});

test('manual Worker and egress entries bind the selected source through same-attempt deployment', () => {
  withReleaseReplay(fixture => {
    const { validate, fields, resolve, defaults, data, head, target, calls, runner, vars } =
      fixture;
    for (const [file, doc, jobId] of [
      ['deploy-workers', workers, 'admit-manual'],
      ['deploy-github-egress', workflow('deploy-github-egress'), 'build'],
    ]) {
      const job = doc.jobs[jobId];
      const ref = productionRef.replace('deploy-production', file);
      const github = { ...fixture.github, event_name: 'workflow_dispatch', workflow_ref: ref };
      const env = {
        GITHUB_WORKFLOW_REF: ref,
        GITHUB_EVENT_NAME: github.event_name,
        GITHUB_JOB: jobId,
      };
      const [pair] = gatePairs(job);
      for (const requested of ['', target]) {
        const inputs = { ...defaults(doc.on.workflow_call.inputs), source_sha: requested };
        const steps = { deploy_gate_mode: { outputs: { gate: 'on' } } };
        const ctx = { inputs, steps, vars, github };
        if (jobId === 'admit-manual') {
          for (const step of job.steps.filter(
            s => s.id === 'select' || s.name === 'Checkout code'
          )) {
            assert.equal(resolve(step.if, ctx), false);
          }
        }
        const args = fields(pair.require.with, ctx);
        writeFileSync(calls, '');
        writeFileSync(runner.GITHUB_STEP_SUMMARY, '');
        const entry = validate(args, env);
        assert.equal(entry.status, 0, entry.stderr);
        steps[pair.require.id] = { outputs: data() };
        const summary = readFileSync(runner.GITHUB_STEP_SUMMARY, 'utf8');
        assert.ok(summary.includes(head) && summary.includes(target), file);
        const tuple = `v1:${head}:${runner.GITHUB_RUN_ID}:${runner.GITHUB_RUN_ATTEMPT}:${target}`;
        const outputs = fields(job.outputs, ctx);
        assert.equal(outputs.admission, tuple, file);
        const continuation = (gate, context, name) => {
          const values = fields(gate.with, context);
          const replay = (overrides = {}, change = {}) =>
            validate(
              { ...values, ...change },
              { ...env, STATUS: '1', GITHUB_JOB: name, ...overrides }
            );
          const success = replay();
          assert.equal(success.status, 0, `${name}: ${success.stderr}`);
          assert.equal(data()['source-sha'], target, name);
          assert.notEqual(replay({ GITHUB_RUN_ATTEMPT: '3' }).status, 0, name);
          assert.notEqual(replay({}, { admission: '' }).status, 0, name);
          assert.notEqual(replay({}, { 'bound-sha': head }).status, 0, name);
        };
        if (jobId === 'build') {
          const checkout = job.steps.find(step => step.name === 'Checkout code');
          assert.equal(resolve(checkout.with.ref, ctx), target);
          assert.equal(
            resolve(job.steps.find(step => step.id === 'resolve').env.SOURCE_SHA, ctx),
            target
          );
          assert.equal(outputs.selected_sha, target);
          const deploy = doc.jobs.deploy;
          const [deployPair] = gatePairs(deploy);
          const resolved = sha => ({
            ...ctx,
            needs: {
              build: {
                outputs: fields(job.outputs, {
                  ...ctx,
                  steps: { ...steps, resolve: { outputs: { sha } } },
                }),
              },
            },
          });
          continuation(deployPair.require, resolved(target), 'deploy');
          const wrong = fields(deployPair.require.with, resolved(head));
          assert.notEqual(validate(wrong, env).status, 0, 'egress resolved a different source');
        } else {
          assert.equal(outputs.source_sha, target);
          const needs = { 'admit-manual': { result: 'success', outputs } };
          const shared = workers.jobs['deploy-manual-sts'];
          continuation(gatePairs(shared)[0].require, { ...ctx, needs }, 'deploy-manual-sts');
          for (const [id, call] of Object.entries(workers.jobs)) {
            if (!call.uses || !call.with.manual) continue;
            const worker =
              id === 'upload-cloud-agent-sentry'
                ? 'services/cloud-agent-next'
                : call.uses
                    .split('/')
                    .at(-1)
                    .replace(/^deploy-/, 'services/')
                    .replace(/\.yml$/, '');
            const child = workflow(call.uses.split('/').at(-1).slice(0, -4));
            const passed = fields(call.with, { ...ctx, needs, inputs: { ...inputs, worker } });
            assert.equal(passed.manual, true, id);
            assert.equal(passed.admission, tuple, id);
            assert.equal(passed.source_sha, target, id);
            const childJob = child.jobs.deploy ?? child.jobs.upload;
            const [childPair] = gatePairs(childJob);
            const childCtx = {
              ...ctx,
              inputs: { ...defaults(child.on.workflow_call.inputs), ...passed },
              steps: { ...steps, handoff: { outputs: { artifact_id: '42' } } },
            };
            assert.equal(resolve(childPair.require.if, childCtx), true, id);
            continuation(childPair.require, childCtx, id);
          }
        }
        assert.equal(
          readFileSync(calls, 'utf8'),
          requested ? `require --sha ${requested}\n` : 'latest\n',
          file
        );
        assert.notEqual(validate(args, { ...env, STATUS: '1' }).status, 0);
        if (requested) assert.notEqual(validate(args, { ...env, ANSWER: head }).status, 0);
      }
    }
  });
});

test('production egress checks out and verifies the caller source without an entry output', () => {
  withReleaseReplay(({ github, target, resolve }) => {
    const { build } = workflow('deploy-github-egress').jobs;
    const context = { github, inputs: { source_sha: target }, steps: { entry: { outputs: {} } } };
    assert.notEqual(github.sha, target);
    const checkout = build.steps.find(step => step.name === 'Checkout code');
    const ancestry = build.steps.find(step => step.id === 'resolve');
    assert.equal(resolve(checkout.with.ref, context), target, 'production checkout');
    assert.equal(resolve(ancestry.env.SOURCE_SHA, context), target, 'production ancestry');
  });
});

test('manual Worker and egress classifiers refuse inherited admissions outside enforcement', () => {
  withReleaseReplay(({ fields, run, data }) => {
    for (const [job, upstream] of [
      [workers.jobs['deploy-manual-sts'], 'admit-manual'],
      [workflow('deploy-github-egress').jobs.deploy, 'build'],
    ]) {
      const [classifier] = classifySteps(job);
      for (const mode of ['', 'off', 'shadow', 'hold', 'enforce']) {
        const env = fields(classifier.env, {
          vars: { CI_DEPLOY_GATE: mode },
          inputs: { admission: '' },
          needs: { [upstream]: { outputs: { admission: 'selected' } } },
        });
        const result = run(classifier.run, env);
        assert.equal(result.status, mode === 'enforce' ? 0 : 1, `${upstream}/${mode}`);
        assert.deepEqual(data(), mode === 'enforce' ? { gate: 'on' } : {});
      }
    }
  });
});

test('manual Worker deployment rejects an external admission before selection or deployment', () => {
  assert.ok([workers.jobs['deploy-manual-sts'].needs].flat().includes('admit-manual'));
  for (const id of ['admit-manual', 'deploy-manual-sts']) {
    const [classifier] = classifySteps(workers.jobs[id]);
    assert.equal(classifier.env.ADMISSION, '${{ inputs.admission }}');
    const result = spawnSync('bash', ['-e', '-c', classifier.run], {
      encoding: 'utf8',
      env: { CI_DEPLOY_GATE: 'enforce', ADMISSION: 'supplied', GITHUB_OUTPUT: '/dev/null' },
    });
    assert.equal(result.status, 1, id);
    assert.match(result.stderr, /Manual Worker deployments cannot use a release admission/);
  }
});

async function withGateCheckout(replay) {
  const { verifyRuntimeSourceCheckout } =
    await import('../services/cloud-agent-next/scripts/runtime-source.ts');
  const action = load(
    readFileSync(
      new URL('../.github/actions/require-deploy-gate/action.yml', import.meta.url),
      'utf8'
    )
  );
  assert.equal(action.runs.using, 'composite');
  assert.equal(action.inputs.sha.required, true);
  assert.equal(action.inputs.mode.required, true);
  assert.doesNotMatch(JSON.stringify(action.runs), /\bvars\./);
  const [step] = action.runs.steps;
  assert.equal(step.if, undefined);
  assert.doesNotMatch(step.run, /\$\{\{/);
  const cwd = mkdtempSync(join(tmpdir(), 'admission-action-'));
  const root = join(cwd, '.deploy-gate-trusted');
  const actionPath = join(root, '.github/actions/require-deploy-gate');
  const receipt = join(cwd, '.git/receipt');
  const sha = 'a'.repeat(40);
  const baseline = 'b'.repeat(40);
  const init = (directory, file, files = []) => {
    const git = (...args) =>
      execFileSync('git', args, {
        cwd: directory,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_CONFIG_SYSTEM: '/dev/null',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
          GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
        },
      }).trim();
    git('init', '-q');
    for (const name of files) {
      mkdirSync(join(directory, name, '..'), { recursive: true });
      writeFileSync(join(directory, name), file);
    }
    if (file) {
      writeFileSync(join(directory, file), 'fixture');
      git('add', file, ...files);
    }
    git(
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-qm',
      'reader',
      '--allow-empty'
    );
    return git('rev-parse', 'HEAD');
  };
  try {
    const source = init(cwd);
    for (const job of gatedJobs) {
      const checkout = job.steps.find(s => s.name === 'Checkout trusted deploy gate reader');
      const admission = job.steps.find(s => s.name === 'Require deploy gate admission');
      assert.equal(checkout.with.ref, '${{ github.sha }}');
      assert.equal(checkout.with.path, '.deploy-gate-trusted');
      assert.equal(checkout.with['persist-credentials'], false);
      assert.equal(admission.uses, `./${checkout.with.path}/.github/actions/require-deploy-gate`);
      assert.equal(admission.with.mode, '${{ vars.CI_DEPLOY_GATE }}');
      const target =
        job === workers.jobs['admit-manual']
          ? '${{ inputs.source_sha || github.sha }}'
          : '${{ needs.check-changes.outputs.target_sha }}';
      assert.equal(admission.with.sha, target);
    }
    const execute = (
      verdicts,
      overrides = {},
      mode = 'enforce',
      path = action.inputs['checkout-path']?.default,
      configure,
      { files, changed } = {}
    ) => {
      mkdirSync(actionPath, { recursive: true });
      mkdirSync(join(root, 'scripts/ci'), { recursive: true });
      const parent = init(root, configure && 'same', files);
      const head = configure ? init(root, 'changed', changed) : parent;
      if (configure) {
        copyFileSync(
          new URL('../.github/actions/require-deploy-gate/validate-release.sh', import.meta.url),
          join(actionPath, 'validate-release.sh')
        );
        const helper = new URL('./ci/deploy-identical-inputs.mjs', import.meta.url);
        if (existsSync(helper))
          copyFileSync(helper, join(root, 'scripts/ci/deploy-identical-inputs.mjs'));
      }
      installHoldFilter(root);
      writeFileSync(
        join(root, 'scripts/ci/deploy-candidate.mjs'),
        `
        import { appendFileSync, readFileSync } from 'node:fs';
        const index = readFileSync(process.env.RECEIPT, 'utf8').trim().split('\\n').filter(Boolean).length;
        appendFileSync(process.env.RECEIPT, JSON.stringify({
          args: process.argv.slice(2), mode: process.env.CI_DEPLOY_GATE, token: process.env.GITHUB_TOKEN,
        }) + '\\n');
        process.stderr.write((process.env.READER_REASON ?? 'reason-' + (index + 1)) + '\\n');
        process.exitCode = Number(process.env.VERDICTS[index] ?? '9');
        if(process.exitCode===0) console.log(process.env.RETURN_SHA??'${sha}');
        if(process.argv[2]==='--entry' && process.exitCode===1) console.log(JSON.stringify({kind:'held',reason:process.env.HOLD_REASON??'deploy-gate-hold',sha:'${sha}'}));
      `
      );
      assert.throws(() => verifyRuntimeSourceCheckout(source, cwd), /dirty/);
      writeFileSync(receipt, '');
      const inputs = {
        ...Object.fromEntries(Object.entries(action.inputs).map(([k, v]) => [k, v.default ?? ''])),
        sha,
        mode,
        baseline: verdicts === '0' ? baseline : action.inputs.baseline.default,
        'checkout-path': path,
        'scheduled-entry': action.inputs['scheduled-entry'].default,
        admission: '',
        'bound-sha': '',
        ...configure?.(head, parent),
      };
      const context = { inputs, github: { token: 'fixture' } };
      const env = Object.fromEntries(
        Object.entries(step.env).map(([name, expression]) => [
          name,
          evaluateExpression(expression.slice(3, -2), context),
        ])
      );
      const result = spawnSync(
        '/bin/bash',
        ['-eo', 'pipefail', '-c', `sleep() { :; }\n${step.run}`],
        {
          cwd,
          encoding: 'utf8',
          env: {
            ...process.env,
            ...env,
            GITHUB_REPOSITORY: 'Kilo-Org/cloud',
            GITHUB_REF: 'refs/heads/main',
            GITHUB_SHA: head,
            GITHUB_WORKFLOW_SHA: head,
            GITHUB_WORKSPACE: cwd,
            GITHUB_ACTION_PATH: actionPath,
            RECEIPT: receipt,
            VERDICTS: verdicts,
            RETURN_SHA: configure ? parent : sha,
            ...overrides,
          },
        }
      );
      const calls = readFileSync(receipt, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line));
      return { result, calls, head, parent };
    };
    await replay({
      execute,
      action,
      cwd,
      root,
      source,
      sha,
      baseline,
      receipt,
      verifyRuntimeSourceCheckout,
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test('nested checkout replay retries only evidence errors and restores a clean runtime source', async () => {
  await withGateCheckout(async fixture => {
    const {
      execute,
      action,
      cwd,
      root,
      source,
      sha,
      baseline,
      receipt,
      verifyRuntimeSourceCheckout,
    } = fixture;
    const [step] = action.runs.steps;
    for (const job of [
      workflow('cloud-agent-runtime-publish').jobs['publish-sts'],
      workflow('deploy-cloud-agent-next').jobs.deploy,
    ]) {
      const [pair] = gatePairs(job);
      assert.ok(
        pair.requireIndex <
          job.steps.findIndex(step => step.uses?.includes('/checkout@') && !step.with?.path)
      );
      const { result } = execute('0', {}, 'enforce', pair.require.with['checkout-path']);
      assert.equal(result.status, 0, result.stderr);
      verifyRuntimeSourceCheckout(source, cwd);
    }
    for (const job of [production.jobs['db-gate'], production.jobs['deploy-github-app-relay']]) {
      const envFile = join(cwd, '.git/reader-env');
      writeFileSync(envFile, '');
      const tools = {};
      for (const [index, pair] of gatePairs(job).entries()) {
        const guard = job.steps[pair.checkoutIndex - 1];
        assert.equal(guard.name, 'Check reader destination');
        assert.equal(guard.if, DEPLOY_GATE_NONLEGACY_IF);
        assert.equal(guard['continue-on-error'], undefined);
        const check = () =>
          spawnSync('/bin/bash', ['-eo', 'pipefail', '-c', guard.run], {
            cwd,
            encoding: 'utf8',
            env: {
              ...process.env,
              GITHUB_WORKSPACE: cwd,
              GITHUB_OUTPUT: receipt,
              GITHUB_ENV: envFile,
            },
          });
        mkdirSync(root);
        assert.equal(check().status, 1);
        rmSync(root, { recursive: true });
        symlinkSync(join(cwd, 'missing'), root);
        assert.equal(check().status, 1);
        rmSync(root);
        writeFileSync(receipt, '');
        assert.equal(check().status, 0);
        if (index === 0) {
          assert.equal(guard.id, 'reader_tools');
          assert.deepEqual(readFileSync(envFile, 'utf8').trim().split('\n'), [
            'pnpm_config_ignore_pnpmfile=true',
            'pnpm_config_verify_deps_before_run=false',
          ]);
          for (const row of readFileSync(receipt, 'utf8').trim().split('\n')) {
            const [name, path] = row.split('=');
            assert.ok(path.startsWith('/'));
            tools[name] = path;
          }
        }
        const pinned = Object.fromEntries(
          Object.entries(pair.require.env).map(([name, value]) => [
            name,
            evaluateExpression(value.slice(3, -2), { steps: { reader_tools: { outputs: tools } } }),
          ])
        );
        const isolated = execute('0', { ...pinned, PATH: '/nonexistent' });
        assert.equal(isolated.result.status, 0, isolated.result.stderr);
        verifyRuntimeSourceCheckout(source, cwd);
      }
    }
    const catalogWriter = workflow('kilo-mcp-catalog').jobs['catalog-index-sts'];
    const catalogPairs = gatePairs(catalogWriter);
    assert.equal(catalogPairs.length, 2);
    const [entry, final] = catalogPairs;
    assert.ok(entry.requireIndex < stepIndex(catalogWriter, 'Get a deploy token from STS'));
    assert.equal(
      final.checkoutIndex,
      stepIndex(catalogWriter, 'Wait for Workers AI authentication') + 1
    );
    const upsertIndex = stepIndex(
      catalogWriter,
      'Upsert Vectorize index and prune removed procedures'
    );
    assert.equal(final.requireIndex + 1, upsertIndex);
    const { decideAdmission, CANONICAL_REPOSITORY, CANONICAL_WORKFLOW_PATH } =
      await import('./ci/deploy-candidate.mjs');
    const newer = 'c'.repeat(40);
    const repository = { full_name: CANONICAL_REPOSITORY };
    const decision = decideAdmission({
      sha,
      mode: 'enforce',
      evidence: {
        workflow: { id: 1, path: CANONICAL_WORKFLOW_PATH },
        firstParentChain: [newer, sha],
        runsComplete: true,
        runs: [
          {
            id: 2,
            workflow_id: 1,
            path: CANONICAL_WORKFLOW_PATH,
            repository,
            head_repository: repository,
            event: 'push',
            head_branch: 'main',
            head_sha: newer,
            run_attempt: 1,
            status: 'completed',
            conclusion: 'failure',
          },
        ],
      },
    });
    assert.deepEqual(decision, {
      kind: 'held',
      reason: 'newer-or-equal-main-run-is-red',
      sha: newer,
      runId: 2,
    });
    const context = {
      steps: {
        deploy_gate_mode: { outputs: { gate: 'on' } },
        index_gate: { outputs: { needs_upsert: 'true' } },
      },
    };
    assert.equal(execute('0').result.status, 0);
    assert.equal(evaluateExpression(final.require.if.slice(3, -2), context), true);
    const rejection = execute('1');
    assert.equal(rejection.result.status, 1);
    verifyRuntimeSourceCheckout(source, cwd);
    assert.equal(
      evaluateJobCondition(catalogWriter.steps[upsertIndex].if, context, ['failure']),
      false
    );
    context.steps.index_gate.outputs.needs_upsert = 'false';
    assert.equal(evaluateExpression(final.require.if.slice(3, -2), context), false);
    const mobile = workflow('kilo-app-release').jobs['check-changes'];
    const [pair] = gatePairs(mobile);
    const entryStep = pair.require;
    assert.equal(entryStep.id, 'entry');
    assert.equal(action.outputs.admitted.value, '${{ steps.reader.outputs.admitted }}');
    assert.equal(step.id, 'reader');
    const gateOutput = join(cwd, '.git/entry');
    for (const [
      event,
      verdict,
      expectedStatus,
      expectedOutput,
      allow,
      reason = 'deploy-gate-hold',
    ] of [
      ['schedule', '0', 0, 'admitted=true', true],
      ['schedule', '1', 0, 'admitted=false', false],
      ['schedule', '1', 1, '', false, 'unknown-reason'],
      ['schedule', '10', 0, 'admitted=true', true, 'verdict-pending'],
      ['schedule', '11', 0, 'admitted=false', false, 'verdict-pending'],
      ['schedule', '222', 2, '', false],
      ['schedule', '9', 9, '', false],
      ['workflow_dispatch', '1', 1, '', false],
      ['workflow_dispatch', '0', 0, '', true],
    ]) {
      writeFileSync(gateOutput, '');
      const opt = evaluateExpression(entryStep.with['scheduled-entry'].slice(3, -2), {
        github: { event_name: event },
      });
      const { result, calls } = execute(verdict, {
        HOLD_REASON: reason,
        GITHUB_STEP_SUMMARY: join(cwd, '.git/summary'),
        SCHEDULED_ENTRY: String(opt),
        GITHUB_EVENT_NAME: event,
        GITHUB_JOB: 'check-changes',
        GITHUB_WORKFLOW_REF:
          'Kilo-Org/cloud/.github/workflows/kilo-app-release.yml@refs/heads/main',
        GITHUB_OUTPUT: gateOutput,
      });
      assert.equal(result.status, expectedStatus, result.stderr);
      assert.equal(calls.length, verdict.length);
      const value = readFileSync(gateOutput, 'utf8').trim();
      assert.equal(value, expectedOutput);
      const context = {
        github: { event_name: event },
        steps: {
          deploy_gate_mode: { outputs: { gate: 'on' } },
          entry: { outputs: { admitted: value.split('=')[1] } },
        },
      };
      for (const candidate of mobile.steps.slice(pair.requireIndex + 1, pair.requireIndex + 3))
        assert.equal(
          evaluateJobCondition(candidate.if, context, result.status ? ['failure'] : []),
          allow
        );
    }
    for (const RETURN_SHA of ['', 'f'.repeat(40)]) {
      const { result } = execute('0', { RETURN_SHA });
      assert.equal(result.status, 1);
      assert.match(
        result.stderr,
        /^::error::Deploy gate reader did not return the requested SHA$/m
      );
    }
    const runnerPath = `${cwd}/./.deploy-gate-trusted/.github/actions/require-deploy-gate`;
    const replay = execute('0', { GITHUB_ACTION_PATH: runnerPath });
    assert.equal(replay.result.status, 0, replay.result.stderr);
    assert.equal(replay.calls.length, 1);
    verifyRuntimeSourceCheckout(source, cwd);
    const wrongPath = execute('0', {
      GITHUB_ACTION_PATH: `${root}/../.deploy-gate-trusted/.github/actions/require-deploy-gate`,
    });
    assert.equal(wrongPath.result.status, 1);
    assert.deepEqual(wrongPath.calls, []);
    assert.ok(existsSync(root));
    rmSync(root, { recursive: true });
    for (const [verdicts, expected, mode] of [
      ['0', 0, 'enforce'],
      ['1', 1, 'hold'],
      ['1', 1, 'enforce'],
      ['20', 0, 'enforce'],
      ['222', 2, 'enforce'],
      ['21', 1, 'enforce'],
      ['9', 9, 'enforce'],
    ]) {
      const { result, calls } = execute(verdicts, {}, mode);
      assert.equal(result.status, expected, result.stderr);
      assert.equal(calls.length, verdicts.length);
      assert.match(result.stderr, new RegExp(`reason-${verdicts.length}`));
      for (const call of calls)
        assert.deepEqual(call, {
          mode,
          token: 'fixture',
          args: ['require', '--sha', sha, ...(verdicts === '0' ? ['--baseline', baseline] : [])],
        });
      assert.equal(existsSync(root), false);
      verifyRuntimeSourceCheckout(source, cwd);
    }
    for (const wrong of [
      { GITHUB_REF: 'refs/heads/feature' },
      { GITHUB_REPOSITORY: 'fork/cloud' },
      { GITHUB_SHA: sha },
      { INPUT_SHA: 'not-a-commit' },
    ]) {
      const { result, calls } = execute('0', wrong);
      assert.equal(result.status, 1);
      assert.deepEqual(calls, []);
      verifyRuntimeSourceCheckout(source, cwd);
    }
    for (const path of ['.', '../other', root, '.deploy-gate-trusted/']) {
      const { result, calls } = execute('0', {}, 'enforce', path);
      assert.notEqual(result.status, 0);
      assert.deepEqual(calls, []);
      assert.equal(existsSync(root), true);
      rmSync(root, { recursive: true });
    }
    const target = join(cwd, '.git/other');
    mkdirSync(target);
    symlinkSync(target, root);
    const { result, calls } = execute('0');
    assert.notEqual(result.status, 0);
    assert.deepEqual(calls, []);
    assert.ok(existsSync(join(target, 'scripts/ci/deploy-candidate.mjs')));
  });
});

const releaseOrigins = {
  'redeploy-web': 'verify-main',
  'deploy-ai-gateway-secure-proxy': 'verify-main',
  'deploy-workers': 'admit-manual',
  'deploy-github-egress': 'build',
  'kilo-app-release': 'check-changes',
  'extension-store-release': 'build-artifacts',
};

test('release origin issuers exist and every selecting or issuing job can read Actions', () => {
  const workflows = allWorkflows();
  const gate = './.deploy-gate-trusted/.github/actions/require-deploy-gate';
  const validator = fileURLToPath(
    new URL('../.github/actions/require-deploy-gate/validate-release.sh', import.meta.url)
  );
  for (const [file, issuer] of Object.entries(releaseOrigins)) {
    const job = workflows.get(`${file}.yml`)?.jobs[issuer];
    assert.ok(job, `${file}/${issuer}: missing issuer job`);
    assert.ok(
      job.steps?.some(step => step.uses === gate),
      `${file}/${issuer}: missing gate`
    );
    assert.equal(job.permissions?.actions, 'read', `${file}/${issuer}: issuer needs actions: read`);
  }
  const {
    GITHUB_WORKFLOW_SHA: sha,
    GITHUB_RUN_ID: run,
    GITHUB_RUN_ATTEMPT: attempt,
  } = deploymentContext;
  for (const [file, doc] of workflows) {
    const result = spawnSync('/bin/bash', [validator, 'validate'], {
      env: {
        ...deploymentContext,
        GITHUB_WORKFLOW_REF: productionRef.replace('deploy-production.yml', file),
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        CI_DEPLOY_GATE: 'enforce',
        ADMISSION: `v1:${sha}:${run}:${attempt}:${sha}`,
        INPUT_SHA: sha,
        BOUND_SHA: sha,
      },
    });
    const listed =
      file === 'deploy-production.yml' || Object.hasOwn(releaseOrigins, file.replace(/\.yml$/, ''));
    assert.equal(result.status, listed ? 0 : 1, `${file}: unexpected release origin policy`);
    for (const [id, job] of Object.entries(doc.jobs)) {
      for (const step of job.steps ?? []) {
        if (!step.uses?.endsWith('/require-deploy-gate')) continue;
        const select = step.with?.select ?? 'require';
        const issue = step.with?.['issue-admission'] ?? 'false';
        if (['require', 'validate'].includes(select) && String(issue) === 'false') continue;
        assert.equal(
          job.permissions?.actions,
          'read',
          `${file}/${id}: selection needs actions: read`
        );
      }
    }
  }
});

function releaseReplay({ execute, cwd, action, root }) {
  const output = join(cwd, '.git/output');
  const summary = join(cwd, '.git/summary');
  return ({
    workflow = 'redeploy-web',
    event = 'workflow_dispatch',
    job = releaseOrigins[workflow],
    tree,
    verdicts = '0',
    inputs = {},
    env = {},
    mode = 'enforce',
  } = {}) => {
    writeFileSync(output, '');
    writeFileSync(summary, '');
    const select = inputs.select ?? 'latest';
    const { result, calls, head, parent } = execute(
      verdicts,
      {
        GITHUB_JOB: job,
        GITHUB_EVENT_NAME: event,
        GITHUB_WORKFLOW_REF: productionRef.replace('deploy-production', workflow),
        GITHUB_RUN_ID: '42',
        GITHUB_RUN_ATTEMPT: '2',
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        ...env,
      },
      mode,
      undefined,
      dispatch => ({
        select,
        baseline: '',
        'no-baseline': String(select === 'latest' || select === 'latest-identical'),
        sha: dispatch,
        ...inputs,
      }),
      tree
    );
    assert.equal(existsSync(root), false);
    const raw = readFileSync(output, 'utf8').trim();
    if (result.status !== 0) assert.equal(raw, '');
    const values = Object.fromEntries(
      raw
        .split('\n')
        .filter(Boolean)
        .map(line => line.split('='))
    );
    const outputs = {};
    for (const [name, { value }] of Object.entries(action.outputs)) {
      const field = evaluateExpression(value.slice(3, -2), {
        steps: { reader: { outputs: values } },
      });
      if (field) outputs[name] = field;
    }
    return {
      ...result,
      calls: calls.map(call => call.args),
      head,
      parent,
      outputs,
      summary: readFileSync(summary, 'utf8'),
    };
  };
}

test('release origin restricts admission issuance and continuation to trusted workflows and events', async () => {
  await withGateCheckout(fixture => {
    const run = releaseReplay(fixture);
    for (const [workflow, job] of Object.entries(releaseOrigins)) {
      const entry = run({ workflow });
      assert.equal(entry.status, 0, `${workflow}/${job}: ${entry.stderr}`);
      assert.deepEqual(entry.calls, [['latest']]);
      assert.deepEqual(entry.outputs, {
        'source-sha': entry.parent,
        admitted: 'true',
        admission: `v1:${entry.head}:42:2:${entry.parent}`,
      });
      assert.ok(entry.summary.includes(entry.head) && entry.summary.includes(entry.parent));
      const inputs = {
        select: 'validate',
        admission: entry.outputs.admission,
        sha: entry.parent,
        'bound-sha': entry.parent,
      };
      const next = run({ workflow, inputs, job: 'publish', verdicts: '1' });
      assert.equal(next.status, 0, next.stderr);
      assert.deepEqual(next.calls, []);
      assert.deepEqual(next.outputs, { 'source-sha': entry.parent, admitted: 'true' });
      const unauthorized = run({ workflow, job: 'publish' });
      assert.notEqual(unauthorized.status, 0);
      assert.match(unauthorized.stderr, /unauthorized release admission/);
      // The old action interface must not let an independent caller use a tuple.
      assert.notEqual(run({ workflow, inputs: { ...inputs, select: 'require' } }).status, 0);
      const exact = run({ workflow, inputs: { select: 'require', sha: entry.parent } });
      assert.equal(exact.status, 0);
      assert.deepEqual(exact.outputs, {});
      if (workflow !== 'kilo-app-release') {
        assert.notEqual(run({ workflow, event: 'schedule' }).status, 0);
        assert.notEqual(run({ workflow, inputs, event: 'schedule' }).status, 0);
      }
    }
  });
});

test('release admission validates the original attempt and binding without a reader fallback', async () => {
  await withGateCheckout(fixture => {
    const run = releaseReplay(fixture);
    const entry = run();
    const inputs = {
      select: 'validate',
      sha: entry.parent,
      'bound-sha': entry.parent,
      admission: `v1:${entry.head}:42:2:${entry.parent}`,
    };
    for (const conflict of [
      { admission: '' },
      { admission: '', 'bound-sha': '', sha: entry.head },
      { admission: 'bad' },
      { 'bound-sha': '' },
      { 'bound-sha': entry.head },
      { sha: entry.head },
      { baseline: entry.parent },
      { 'scheduled-entry': 'true' },
      { select: 'latest' },
      { paths: 'same' },
      { 'issue-admission': 'true' },
      { 'no-baseline': 'true' },
    ]) {
      const next = run({ inputs: { ...inputs, ...conflict } });
      if (conflict['issue-admission']) assert.match(next.stderr, /validation cannot issue/);
      assert.deepEqual(next.calls, [], JSON.stringify(conflict));
      assert.notEqual(next.status, 0, JSON.stringify(conflict));
    }
    for (const env of [
      { GITHUB_RUN_ATTEMPT: '3' },
      { GITHUB_RUN_ID: '123' },
      { GITHUB_WORKFLOW_SHA: entry.parent },
      { GITHUB_WORKFLOW_REF: 'prefix/' + productionRef },
      { GITHUB_WORKFLOW_REF: productionRef + '-extra' },
      ...['workflow_run', 'pull_request', 'merge_group', 'push'].map(GITHUB_EVENT_NAME => ({
        GITHUB_EVENT_NAME,
      })),
      ...[
        'byoc-image-release',
        'uts-production-migrations',
        'cloud-agent-runtime-publish',
        'kilo-mcp-catalog-publish',
        'reconcile-env-vars',
      ].map(workflow => ({
        GITHUB_WORKFLOW_REF: productionRef.replace('deploy-production', workflow),
      })),
    ]) {
      assert.notEqual(run({ inputs, env }).status, 0, JSON.stringify(env));
      // A fresh run or attempt can issue a new admission, never reuse the old one.
      if (!env.GITHUB_RUN_ATTEMPT && !env.GITHUB_RUN_ID)
        assert.notEqual(run({ env }).status, 0, JSON.stringify(env));
    }
    for (const mode of ['', 'off', 'shadow', 'hold', 'Enforce']) {
      assert.notEqual(run({ inputs, mode }).status, 0);
      assert.notEqual(run({ mode }).status, 0);
    }
    const valid = run({ inputs, verdicts: '1' });
    assert.equal(valid.status, 0, valid.stderr);
    assert.deepEqual(valid.calls, []);
  });
});

test('release admission selects latest, checks exact egress and rejects invalid reader evidence', async () => {
  await withGateCheckout(fixture => {
    const run = releaseReplay(fixture);
    const latest = run({ verdicts: '220' });
    assert.deepEqual(latest.calls, [['latest'], ['latest'], ['latest']]);
    assert.equal(latest.status, 0, latest.stderr);
    const bounded = run({
      inputs: { select: 'latest', baseline: latest.parent, 'no-baseline': 'false' },
    });
    assert.equal(bounded.status, 0, bounded.stderr);
    assert.deepEqual(bounded.calls, [['latest', '--baseline', latest.parent]]);
    for (const select of ['latest', 'latest-identical']) {
      const paths = select === 'latest' ? '' : 'same';
      for (const policy of [
        { 'no-baseline': 'false' },
        { 'no-baseline': 'yes' },
        { 'no-baseline': 'true', baseline: latest.parent },
        { 'no-baseline': 'false', baseline: 'bad' },
      ]) {
        const refused = run({ inputs: { select, paths, ...policy } });
        assert.notEqual(refused.status, 0);
        assert.deepEqual(refused.calls, []);
      }
    }
    const exact = {
      workflow: 'deploy-github-egress',
      inputs: { select: 'require', sha: latest.parent, 'issue-admission': 'true' },
    };
    const accepted = run(exact);
    assert.deepEqual(accepted.calls, [['require', '--sha', latest.parent]]);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(accepted.outputs.admission, `v1:${latest.head}:42:2:${latest.parent}`);
    assert.notEqual(run({ ...exact, env: { RETURN_SHA: latest.head } }).status, 0);
    for (const RETURN_SHA of [
      '',
      'not-a-sha',
      latest.parent + '\n',
      latest.parent + '\n' + latest.head,
    ]) {
      assert.notEqual(run({ env: { RETURN_SHA } }).status, 0);
    }
    for (const inputs of [
      { select: 'typo' },
      { select: '' },
      { select: 'require', 'issue-admission': 'yes', sha: latest.parent },
      { select: 'require', 'no-baseline': 'true', sha: latest.parent },
      { paths: 'same' },
      { select: 'latest-identical' },
      { sha: latest.parent },
      { 'bound-sha': latest.parent },
    ]) {
      const refusal = run({ inputs });
      assert.notEqual(refusal.status, 0, JSON.stringify(inputs));
      assert.deepEqual(refusal.calls, []);
    }
    assert.notEqual(run({ workflow: 'deploy-production' }).status, 0);
    assert.equal(run({ verdicts: '1' }).status, 1);
    assert.equal(run({ verdicts: '222' }).status, 2);
    const mobile = {
      workflow: 'kilo-app-release',
      event: 'schedule',
      inputs: { 'scheduled-entry': 'true' },
    };
    const held = run({ ...mobile, verdicts: '1' });
    assert.equal(held.status, 0);
    assert.deepEqual(held.outputs, { admitted: 'false' });
    const retry = run({ ...mobile, verdicts: '10', env: { HOLD_REASON: 'verdict-pending' } });
    assert.equal(retry.status, 0, retry.stderr);
    assert.deepEqual(retry.calls, [
      ['--entry', 'latest'],
      ['--entry', 'latest'],
    ]);
    assert.equal(retry.outputs['source-sha'], retry.parent);
    assert.notEqual(run({ ...mobile, event: 'workflow_dispatch' }).status, 0);
  });
});

test('identical inputs gate admission on the trusted comparison before emitting any outputs', async () => {
  await withGateCheckout(fixture => {
    const run = releaseReplay(fixture);
    const compare = paths => run({ inputs: { select: 'latest-identical', paths } });
    const same = compare('same\n');
    assert.equal(same.status, 0, same.stderr);
    assert.equal(same.outputs['source-sha'], same.parent);
    assert.equal(same.outputs.admission, `v1:${same.head}:42:2:${same.parent}`);
    assert.match(same.summary, /dispatch revision uses the same declared inputs/);
    const changed = compare('same\nchanged');
    assert.equal(changed.status, 1);
    assert.match(changed.stderr, /"changed"/);
    assert.equal(compare('../same').status, 2);
    assert.equal(compare('missing').status, 2);
  });
});

// Remaining production consumers of the deploy gate. Each row pins one gate
// pair (trusted side checkout + require) ahead of the first credential mint or
// mutation in its job, admitting the same SHA expression the deploy then uses.
const NONLEGACY = "steps.deploy_gate_mode.outputs.gate == 'on'";

function classifySteps(job) {
  return (job.steps ?? []).filter(step => step.name === 'Classify deploy gate mode');
}

function assertClassifier(job, label) {
  const found = classifySteps(job);
  assert.equal(found.length, 1, `${label}: exactly one classify step`);
  const step = found[0];
  assert.equal(step.id, 'deploy_gate_mode', label);
  assert.equal(step.env.CI_DEPLOY_GATE, '${{ vars.CI_DEPLOY_GATE }}', label);
  assert.match(step.run, /''\|off\|shadow\) echo ['"]gate=legacy['"]/, label);
  assert.match(step.run, /enforce\|hold\) echo ['"]gate=on['"]/, label);
  assert.match(step.run, /\*\) echo ['"]::error::[^'"]*['"] >&2; exit 1/, label);
  assert.equal(step.if, undefined, label);
  assert.equal(step['continue-on-error'], undefined, label);
  return (job.steps ?? []).indexOf(step);
}

function gatePairs(job) {
  const steps = job.steps ?? [];
  const pairs = [];
  steps.forEach((step, index) => {
    if (step.name === 'Require deploy gate admission') {
      const checkoutIndex = steps
        .slice(0, index)
        .findLastIndex(s => s.name === 'Checkout trusted deploy gate reader');
      pairs.push({
        require: step,
        requireIndex: index,
        checkout: steps[checkoutIndex],
        checkoutIndex,
      });
    }
  });
  return pairs;
}

function assertGatePair(pair, { file, sha, extraIf = '' }) {
  assert.ok(pair, 'gate pair present');
  assert.equal(pair.checkout?.name, 'Checkout trusted deploy gate reader');
  assert.equal(pair.checkout.with.ref, '${{ github.sha }}');
  assert.equal(pair.checkout.with.path, '.deploy-gate-trusted');
  assert.equal(pair.checkout.with['fetch-depth'], 0);
  assert.equal(pair.checkout.with.filter, 'blob:none');
  assert.equal(pair.checkout.uses, blacksmithCheckout);
  assert.equal(pair.checkout['continue-on-error'], undefined);
  assert.equal(pair.require['continue-on-error'], undefined);
  assert.equal(pair.checkout.with['persist-credentials'], false);
  assert.equal(pair.checkout.with['sparse-checkout-cone-mode'], false);
  assert.deepEqual(pair.checkout.with['sparse-checkout'].trim().split('\n'), [
    '/.github/actions/require-deploy-gate/',
    '/scripts/ci/deploy-candidate.mjs',
    '/scripts/ci/deploy-identical-inputs.mjs',
    '/scripts/ci/deploy-hold.jq',
  ]);
  assert.equal(pair.require.uses, './.deploy-gate-trusted/.github/actions/require-deploy-gate');
  assert.equal(pair.require.with.sha, sha);
  if (sha === '${{ steps.entry.outputs.source-sha }}') {
    assert.equal(pair.require.with.select, 'validate');
    assert.equal(pair.require.with.admission, '${{ steps.entry.outputs.admission }}');
    assert.equal(pair.require.with['bound-sha'], sha);
  } else if (file === 'deploy-github-egress') {
    const context = {
      github: { workflow_ref: productionRef },
      inputs: { admission: 'selector', source_sha: 'selected' },
      needs: { build: { outputs: { selected_sha: 'other', admission: 'other' } } },
    };
    assert.equal(evaluateExpression(pair.require.with.admission.slice(3, -2), context), 'selector');
    assert.equal(
      evaluateExpression(pair.require.with['bound-sha'].slice(3, -2), context),
      'selected'
    );
  } else if (
    file === 'deploy-workers' &&
    sha === '${{ inputs.source_sha || github.sha }}' &&
    pair.require.id === 'entry'
  ) {
    assert.equal(pair.require.with.admission, undefined);
  } else if (sha === '${{ needs.admit-manual.outputs.source_sha }}') {
    assert.equal(pair.require.with.admission, '${{ needs.admit-manual.outputs.admission }}');
    assert.equal(pair.require.with['bound-sha'], sha);
  } else if (sha === '${{ needs.check-changes.outputs.target_sha }}') {
    assert.equal(pair.require.with.admission, '${{ needs.check-changes.outputs.admission }}');
    assert.equal(pair.require.with['bound-sha'], sha);
  } else if (
    [
      '${{ inputs.source_sha }}',
      '${{ inputs.source_sha || github.sha }}',
      '${{ needs.build.outputs.resolved_sha }}',
    ].includes(sha)
  ) {
    assert.equal(pair.require.with.admission, '${{ inputs.admission }}', file);
    assert.equal(
      pair.require.with['bound-sha'],
      file === 'promote-vercel-deployment'
        ? '${{ inputs.staged_sha }}'
        : '${{ inputs.source_sha }}',
      file
    );
  } else {
    assert.equal(pair.require.with.admission, undefined, file);
    assert.equal(pair.require.with['bound-sha'], undefined, file);
  }
  assert.equal(pair.require.with.mode, '${{ vars.CI_DEPLOY_GATE }}');
  const expectedIf = `\${{ ${NONLEGACY}${extraIf} }}`;
  assert.equal(pair.checkout.if, expectedIf);
  assert.equal(pair.require.if, expectedIf);
}

function stepIndex(job, name) {
  return (job.steps ?? []).findIndex(step => step.name === name);
}

const exemptions = {
  'cancel-destroyed-merge-group/cancel': 'Cancels obsolete merge queue runs',
  'codeql/analyze': 'Uploads security analysis results',

  'kilo-mcp-catalog-publish/comment-on-fork': 'Comments on a fork pull request',
  'notify-main-failure/notify': 'Sends main failure notifications',
  'notify-production-deploy-failure/notify': 'Sends deployment failure notifications',
  'setup-smoke/notify-failure': 'Files setup failure reports',
  'stale-prs/stale': 'Labels and closes stale pull requests',
  'sts-deployment-watch-health/health': 'Reports missing deployment monitoring',
  'sts-deployment-watch/watch': 'Reports deployment health',
  'byoc-proxy-release/release:recover':
    'Restore the signed prior journal without promoting new bytes',
  'uts-production-migrations/migrate:ci-or-status':
    'From CI the caller gates it (direct before any verdict outside enforce and hold, gated after the verdict); status only reads the ledger; a manual apply carries the admission pair',
  'reconcile-env-vars/reconcile:independent':
    'Fixed external caller ceiling; code owners review configuration and the workflow verifies manifest ancestry',
  'check-vercel-firewall-rules/verify': 'Read-only firewall comparison',
  'ci/vercel-firewall-rules': 'Read-only firewall comparison',
  'ci/uts-migrations': 'Automatic migrations are part of CI itself, before the verdict',
  'ci/uts-migrations-gated':
    'Runs only after the verdict of the same run and attempt; the reader requires the gate job that waits for it',
  'decide-vercel-apps/verify': 'Reads deployment metadata only',
  'deploy-ai-gateway-secure-proxy/sync-vercel-env':
    'Uses the shared manifest reconciler with ancestry checks',
  'deploy-ai-gateway-secure-proxy/stage-secure-proxy':
    'Delegates admission to stage-vercel-deployment.yml',
  'deploy-ai-gateway-secure-proxy/promote-secure-proxy':
    'Delegates admission to promote-vercel-deployment.yml',
  'deploy-production/decide-apps': 'Reads deployment metadata only',
  'deploy-production/firewall-gate': 'Read-only firewall comparison',
  'deploy-production/sync-vercel-env': 'Uses the shared manifest reconciler with ancestry checks',
  'deploy-production/stage-app': 'Delegates admission to stage-vercel-deployment.yml',
  'deploy-production/stage-ai-gateway': 'Delegates admission to stage-vercel-deployment.yml',
  'deploy-production/promote-app': 'Delegates admission to promote-vercel-deployment.yml',
  'deploy-production/promote-ai-gateway': 'Delegates admission to promote-vercel-deployment.yml',
  'deploy-production/detect-workers': 'Delegates admission to deploy-workers.yml',
  'deploy-production/deploy-github-egress': 'Delegates admission to deploy-github-egress.yml',
  'deploy-production/deploy-workers': 'Delegates admission to deploy-workers.yml',
  'deploy-production/kilo-mcp-release': 'Delegates admission to kilo-mcp-release.yml',
  'deploy-production/byoc-proxy-release': 'Delegates admission to byoc-proxy-release.yml',
  'deploy-workers/deploy-pinned-version': 'Operator recovery selects an existing Worker version',
  'deploy-workers/upload-cloud-agent-sentry':
    'Delegates admission to cloud-agent-sentry-sourcemaps.yml',
  'deploy-workers/deploy-cloud-agent-after-dependencies-sts':
    'Delegates admission to deploy-cloud-agent-next.yml',
  'deploy-workers/deploy-sts-first-sts': 'Delegates admission to deploy-sts.yml',
  'deploy-workers/deploy-uts-sts': 'Delegates admission to deploy-uts.yml',
  'deploy-workers/deploy-uts-feed-after-uts-sts': 'Delegates admission to deploy-uts-feed.yml',
  'deploy-workers/deploy-audit-relay-sts': 'Delegates admission to deploy-audit-relay.yml',
  'deploy-workers/deploy-internal-read-proxy-sts':
    'Delegates admission to deploy-internal-read-proxy.yml',
  'deploy-workers/deploy-cloud-agent-next-sts':
    'Delegates admission to deploy-cloud-agent-next.yml',
  'explorer-ios-release/probe': 'Simulator artifact for a test tool, not a store release',
  'explorer-ios-release/upload': 'Simulator artifact for a test tool, not a store release',
  'extension-store-release/bump-version': 'Post-release branch, PR or annotation only',
  'extension-store-release/open-pr': 'Post-release branch, PR or annotation only',
  'extension-store-release/annotate-release': 'Post-release branch, PR or annotation only',

  'kilo-app-changelog-history/rewrite': 'Changelog PR only',
  'kilo-app-changelog-history/open-pr': 'Changelog PR only',
  'kilo-app-release/changelog': 'Post-release changelog, PR or annotation only',
  'kilo-app-release/open-pr': 'Post-release changelog, PR or annotation only',
  'kilo-app-release/publish-kwf-e2e-apk': 'Test automation APK, not store distribution',
  'kilo-app-release/annotate-release': 'Post-release changelog, PR or annotation only',
  'kilo-mcp-catalog-publish/commit-catalog': 'Updates PR branches only',
  'kilo-mcp-catalog/catalog-verify':
    'Protected main pushes only: the internal catalog route issues a one-hour benchmarking bot API token with organization role and gateway inference for summary generation. Required drift verification precedes index admission; this token cannot write the index.',
  'kilo-mcp-release/open-pr': 'Changelog PR only',
  'meta-janitor-approve/approve': 'Repository review automation only',
  'prod-operator-script/run-read-only':
    'Operator diagnostics and incident response; no source deployment',
  'prod-operator-script/run-write':
    'Operator diagnostics and incident response; no source deployment',
  'prod-operator-script/run-http-read':
    'Operator diagnostics and incident response; no source deployment',
  'prod-operator-script/run-http-write':
    'Operator diagnostics and incident response; no source deployment',
  'publish-ci-pnpm-seed/publish': 'CI dependency cache only',
  'redeploy-web/stage-app': 'Delegates admission to stage-vercel-deployment.yml',
  'redeploy-web/promote-app': 'Delegates admission to promote-vercel-deployment.yml',
  'sbom/source-sbom': 'Signs a source inventory only',
  'sync-env-vars/sync-github': 'Administrative variable sync or drift plan; no Vercel apply',
  'sync-env-vars/sync-eas': 'Administrative variable sync or drift plan; no Vercel apply',
  'sync-env-vars/drift-vercel': 'Administrative variable sync or drift plan; no Vercel apply',
  'worker-version-deploy/deploy': 'Operator recovery selects an existing Worker version',
  'worker-version-deploy/deploy-uts': 'Operator recovery selects an existing Worker version',
  'worker-version-deploy/deploy-uts-feed': 'Operator recovery selects an existing Worker version',
  'worker-version-deploy/deploy-audit-relay':
    'Operator recovery selects an existing Worker version',
  'worker-version-deploy/deploy-internal-read-proxy':
    'Operator recovery selects an existing Worker version',
  'worker-version-deploy/deploy-cloud-agent-next':
    'Operator recovery selects an existing Worker version',
  'worker-version-deploy/deploy-sts': 'Operator recovery selects an existing Worker version',
};

function allWorkflows() {
  const dir = new URL('../.github/workflows/', import.meta.url);
  return new Map(
    readdirSync(dir).map(file => [file, load(readFileSync(new URL(file, dir), 'utf8'))])
  );
}

function localCallee(workflows, uses) {
  if (!uses) return;
  const path = uses.replace(/^Kilo-Org\/cloud\//, './').split('@')[0];
  if (!path.startsWith('./.github/workflows/')) return;
  const called = workflows.get(path.slice('./.github/workflows/'.length));
  assert.ok(called, 'Unknown reusable workflow: ' + uses);
  return called;
}

function checkCeiling(caller, requested, label) {
  const level = (permissions, scope) => {
    if (permissions === 'write-all') return 2;
    if (permissions === 'read-all') return scope === 'id-token' ? 0 : 1;
    return { read: 1, write: 2 }[permissions?.[scope]] ?? 0;
  };
  if (typeof requested === 'string') {
    assert.ok(caller === 'write-all' || caller === requested, label);
    return;
  }
  for (const scope of Object.keys(requested)) {
    assert.ok(
      level(caller, scope) >= level(requested, scope),
      label + ' lacks ' + scope + ': ' + requested[scope]
    );
  }
}

test('production uploads distinguish attempts or explicitly overwrite the previous artifact', () => {
  const workflows = allWorkflows();
  const reachable = new Set([workflows.get('deploy-production.yml')]);
  for (const doc of reachable) {
    for (const [id, job] of Object.entries(doc.jobs)) {
      const called = localCallee(workflows, job.uses);
      if (called) reachable.add(called);
      for (const step of job.steps ?? []) {
        if (!step.uses?.startsWith('actions/upload-artifact@') || step.with?.overwrite === true)
          continue;
        const upload = step.with;
        const label = `${doc.name}/${id}: ${upload?.name}`;
        if (
          upload?.name === '${{ steps.pack.outputs.artifact_name }}' &&
          upload.archive !== false
        ) {
          const pack = job.steps.find(s => s.id === 'pack');
          assert.match(pack.run, /^\s*artifact_name=.*\$\{GITHUB_RUN_ATTEMPT\}/m, label);
        } else {
          const name = upload?.archive === false ? upload.path.split('/').at(-1) : upload?.name;
          assert.ok(name?.includes('${{ github.run_attempt }}'), label);
        }
      }
    }
  }
});

test('every in-repository reusable call grants every scope requested by every job', () => {
  const workflows = allWorkflows();
  for (const [file, doc] of workflows) {
    for (const [name, job] of Object.entries(doc.jobs)) {
      const called = localCallee(workflows, job.uses);
      if (!called) continue;
      for (const [childName, child] of Object.entries(called.jobs)) {
        checkCeiling(
          job.permissions ?? doc.permissions,
          child.permissions ?? called.permissions,
          file + '/' + name + ' -> ' + job.uses + '/' + childName
        );
      }
    }
  }
});

test('known external main callers grant every scope used by configuration reconciliation', () => {
  const called = workflow('reconcile-env-vars');
  const permissions = { contents: 'read', 'id-token': 'write' };
  const callers = [
    'Kilo-Org/kilocode/sync-vercel',
    'Kilo-Org/kilocode/drift-vercel',
    'Kilo-Org/kilocode-landing/sync-vercel',
    'Kilo-Org/kilocode-landing/drift-vercel',
    'Kilo-Org/bouncer/sync-github',
  ];
  for (const caller of callers) {
    for (const [name, job] of Object.entries(called.jobs)) {
      checkCeiling(
        permissions,
        job.permissions ?? called.permissions,
        caller + ' -> reconcile-env-vars/' + name
      );
      const pairs = gatePairs(job);
      assert.equal(pairs.length, 1);
      assert.equal(pairs[0].require.uses, undefined);
    }
  }
});

function referencesSecret(value, key) {
  if (typeof value === 'string') {
    if (key !== 'if' && !value.includes('${{')) return false;
    return /(?<![\w-])secrets\b(?!\s*(?:\.GITHUB_TOKEN\b|\[\s*['"]GITHUB_TOKEN['"]\s*\]))/i.test(
      value
    );
  }
  return (
    value !== null &&
    typeof value === 'object' &&
    Object.entries(value).some(([field, item]) => referencesSecret(item, field))
  );
}

function needsAdmission(job, doc) {
  const permissions = job.permissions ?? doc.permissions;
  if (
    permissions === 'write-all' ||
    Object.values(permissions ?? {}).includes('write') ||
    job.environment !== undefined ||
    job.secrets ||
    (job.uses && !job.uses.startsWith('./'))
  )
    return true;
  if (referencesSecret(doc.env) || referencesSecret(job)) return true;
  const mutation =
    /\b(?:wrangler\s+deploy|vercel\s+(?:deploy|promote)|(?:terraform|tofu)\s+apply|eas\s+submit|docker\s+push|npm\s+publish)\b/i;
  return job.steps?.some(step =>
    step.run
      ?.replaceAll(/\\\n/g, ' ')
      .split('\n')
      .some(line =>
        line
          .replace(/(^|\s)#.*/, '')
          .split(/&&|\|\||;/)
          .some(command => command.match(mutation) && !/--dry-run(?:\s|$)/.test(command))
      )
  );
}

function requireExemption(key, job, doc) {
  if (!needsAdmission(job, doc)) return false;
  assert.ok(
    exemptions[key]?.trim(),
    key + ': add a deploy gate pair with a source row or an exemption with a reason'
  );
  return true;
}

test('secret consumers, external calls and non-production-looking environments require review', () => {
  const token = '${{ secrets.RELEASE }}';
  for (const job of [
    { uses: './.github/workflows/release.yml', secrets: 'inherit' },
    { uses: 'example/release/.github/workflows/deploy.yml@main' },
    { steps: [{ uses: './.github/actions/publish', with: { token } }] },
    { steps: [{ run: 'pnpm run deploy', env: { token } }] },
    {
      steps: [
        { run: 'pnpm run deploy', env: { auth: "${{ format('Bearer {0}', secrets.RELEASE) }}" } },
      ],
    },
    { steps: [{ run: 'publish', env: { auth: "${{ secrets['RELEASE'] }}" } }] },
    { environment: 'release' },
    { steps: [{ run: 'wrangler deploy' }] },
  ])
    assert.throws(() => requireExemption('unknown/job', job, {}), /deploy gate pair.*exemption/);
  assert.equal(
    requireExemption(
      'unknown/job',
      {
        steps: [
          {
            run: '# docker push image\nwrangler deploy --dry-run',
            env: { token: '${{ secrets.GITHUB_TOKEN }}' },
          },
        ],
      },
      {}
    ),
    false
  );
});

test('reader probe only measures canonical main on dispatch with read access', () => {
  const probe = workflow('deploy-reader-probe');
  assert.deepEqual(Object.keys(probe.on), ['workflow_dispatch']);
  assert.deepEqual(probe.permissions, {});
  assert.deepEqual(Object.keys(probe.jobs).sort(), ['control', 'measure']);
  for (const [name, job] of Object.entries(probe.jobs)) {
    assert.equal(job.environment, undefined);
    assert.deepEqual(job.permissions, {
      actions: 'read',
      contents: 'read',
      ...(name === 'measure' ? { checks: 'read' } : {}),
    });
    for (const [repository, ref, expected] of [
      ['Kilo-Org/cloud', 'refs/heads/main', true],
      ['fork/cloud', 'refs/heads/main', false],
      ['Kilo-Org/cloud', 'refs/heads/topic', false],
    ]) {
      assert.equal(
        evaluateExpression(job.if, {
          github: { repository, ref },
          cancelled: false,
          needs: { measure: { outputs: { sample: 'present' } } },
        }),
        expected
      );
    }
    const checkout = job.steps.find(step => step.uses === blacksmithCheckout);
    assert.equal(checkout.with['persist-credentials'], false);
    assert.equal(checkout.with.ref, '${{ github.sha }}');
  }
});

test('every privileged workflow job admits its source or has a current exemption', () => {
  const workflows = allWorkflows();
  const unused = new Set(Object.keys(exemptions));
  const rows = new Map(
    admissionRows().map(([file, job, sha, , extraIf]) => [file + '/' + job, { file, sha, extraIf }])
  );
  for (const [file, doc] of workflows) {
    for (const [name, job] of Object.entries(doc.jobs)) {
      const key = file.replace(/\.ya?ml$/, '') + '/' + name;
      const pairs = gatePairs(job);
      const called = localCallee(workflows, job.uses);
      if (file === 'reconcile-env-vars.yml') {
        assert.ok(['prepare-engine', 'reconcile'].includes(name));
        assert.equal(pairs.length, 1);
        const pair = pairs[0];
        assert.equal(pair.checkout.uses, blacksmithCheckout);
        assert.equal(pair.checkout.with.ref, '${{ github.sha }}');
        assert.equal(pair.checkout.with.path, '.deploy-gate-trusted');
        assert.equal(pair.checkout.with['persist-credentials'], false);
        assert.equal(pair.checkout.with['fetch-depth'], 0);
        assert.equal(pair.checkout.with.filter, 'blob:none');
        assert.equal(pair.checkout.with['sparse-checkout-cone-mode'], false);
        assert.equal(
          pair.checkout.with['sparse-checkout'],
          '/.github/actions/require-deploy-gate/\n' +
            '/scripts/ci/deploy-candidate.mjs\n' +
            '/scripts/ci/deploy-identical-inputs.mjs\n' +
            '/scripts/ci/deploy-hold.jq\n'
        );
        assert.equal(pair.checkout.if, DEPLOY_GATE_NONLEGACY_IF);
        assert.equal(pair.require.if, pair.checkout.if);
        assert.equal(pair.require['continue-on-error'], undefined);
        assert.equal(pair.checkout['continue-on-error'], undefined);
        assert.equal(pairs[0].checkoutIndex, 1);
        assert.equal(pairs[0].requireIndex, 2);
        assert.equal(pair.require.env.BOUND_SHA, '${{ inputs.engine_ref }}');
        if (name === 'reconcile') {
          assert.ok(exemptions[key + ':independent']?.trim());
          unused.delete(key + ':independent');
        }
        continue;
      }
      if (pairs.length) {
        assert.equal(job.permissions?.actions, 'read', key);
        assert.ok(['read', 'write'].includes(job.permissions?.contents), key);
        const row = rows.get(key);
        assert.ok(row, key + ': add an admitted SHA row');
        rows.delete(key);
        for (const [index, pair] of pairs.entries()) {
          if (key !== 'kilo-app-release/check-changes')
            assert.equal(pair.require.with['scheduled-entry'], undefined, key);
          assertGatePair(
            pair,
            key === 'kilo-mcp-catalog/catalog-index-sts' && index === 1
              ? { ...row, extraIf: " && steps.index_gate.outputs.needs_upsert == 'true'" }
              : row
          );
        }
        const exception = {
          'byoc-proxy-release/release': 'recover',
          'uts-production-migrations/migrate': 'ci-or-status',
        }[key];
        if (exception) {
          const entry = key + ':' + exception;
          assert.ok(exemptions[entry]?.trim(), entry);
          unused.delete(entry);
        }
        assert.ok(assertClassifier(job, key) < pairs[0].checkoutIndex, key);
        if (key !== 'deploy-workers/admit-manual') {
          const before = job.steps.slice(0, pairs[0].checkoutIndex);
          for (const step of before) {
            assert.ok(
              [
                'Classify deploy gate mode',
                ...([
                  'deploy-production/db-gate',
                  'deploy-production/deploy-github-app-relay',
                ].includes(key)
                  ? ['Check reader destination']
                  : []),
                ...(key === 'uts-production-migrations/migrate'
                  ? ['Refuse an automatic apply under a production hold']
                  : []),
                'Verify main branch',
                'Authorize pinned deployment operator',
                'Authorize manual deployment operator',
                "Find this attempt's map handoff",
                'Validate source_sha input format',
              ].includes(step.name),
              key + ': ' + step.name
            );
          }
          for (const pair of pairs) {
            assert.equal(pair.checkoutIndex + 1, pair.requireIndex, key);
            assert.equal(
              pair.require.uses,
              './.deploy-gate-trusted/.github/actions/require-deploy-gate',
              key
            );
            assert.equal(pair.checkout.with.path, '.deploy-gate-trusted', key);
            assert.equal(pair.require.if, pair.checkout.if, key);
            assert.equal(
              pair.require.with['checkout-path'] ?? '.deploy-gate-trusted',
              pair.checkout.with.path,
              key
            );
          }
        }
        continue;
      }
      if (requireExemption(key, job, doc)) {
        if (exemptions[key].startsWith('Delegates'))
          assert.ok(
            Object.values(called.jobs).some(child => gatePairs(child).length),
            key
          );
        unused.delete(key);
      }
    }
  }
  assert.deepEqual([...unused], []);
  assert.deepEqual([...rows.keys()], []);
});

function admissionRows() {
  const rows = [
    // [workflow, job, admitted SHA, first mint/mutation step, extra if conjunct]
    ['redeploy-web', 'verify-main', '${{ github.sha }}', null, ''],
    ['deploy-ai-gateway-secure-proxy', 'verify-main', '${{ github.sha }}', null, ''],
    [
      'stage-vercel-deployment',
      'stage',
      '${{ inputs.source_sha || github.sha }}',
      'Exchange the GitHub OIDC token for a Vercel token',
      '',
    ],
    [
      'promote-vercel-deployment',
      'promote',
      '${{ inputs.source_sha }}',
      'Exchange the GitHub OIDC token for a Vercel token',
      '',
    ],
    [
      'deploy-github-egress',
      'build',
      '${{ inputs.source_sha || github.sha }}',
      'Build and verify GitHub egress bundle',
      '',
    ],
    [
      'deploy-github-egress',
      'deploy',
      '${{ needs.build.outputs.resolved_sha }}',
      'Configure AWS credentials via GitHub OIDC',
      '',
    ],
    [
      'deploy-workers',
      'deploy-manual-sts',
      '${{ needs.admit-manual.outputs.source_sha }}',
      'Get a deploy token from STS',
      '',
    ],
    [
      'deploy-workers',
      'deploy-changed-sts',
      '${{ inputs.source_sha || github.sha }}',
      'Get a deploy token from STS',
      '',
    ],
    [
      'cloud-agent-sentry-sourcemaps',
      'upload',
      '${{ inputs.source_sha || github.sha }}',
      'Read the Sentry token from STS',
      " && steps.handoff.outputs.artifact_id != ''",
    ],
    [
      'deploy-workers',
      'deploy-session-ingest-sts',
      '${{ inputs.source_sha || github.sha }}',
      'Get a deploy token from STS',
      '',
    ],
    [
      'deploy-workers',
      'deploy-session-sync-sts',
      '${{ inputs.source_sha || github.sha }}',
      'Get a deploy token from STS',
      '',
    ],
    [
      'cloud-agent-runtime-publish',
      'publish-sts',
      '${{ needs.admit.outputs.source_sha }}',
      'Get a deploy token from STS',
      '',
    ],
    ['byoc-proxy-release', 'build', '${{ inputs.source_sha }}', null, ''],
    ['kilo-mcp-release', 'tag', '${{ inputs.source_sha }}', 'Mint the release tag token', ''],
    ['kilo-app-release', 'preflight', '${{ github.sha }}', 'Read EXPO_TOKEN from STS', ''],
    [
      'kilo-app-release',
      'bump-version',
      '${{ github.sha }}',
      'Commit the bump through the API',
      '',
    ],
    [
      'extension-store-release',
      'build-artifacts',
      '${{ github.sha }}',
      'Read version, guard against a pending bump',
      " && github.ref == 'refs/heads/main'",
    ],
    ['extension-store-release', 'release', '${{ github.sha }}', 'Mint the release tag token', ''],

    [
      'byoc-proxy-release',
      'release',
      '${{ inputs.source_sha }}',
      null,
      " && needs.build.result == 'success'",
    ],
    ['kilo-mcp-release', 'publish', '${{ inputs.source_sha }}', null, ''],
    ['kilo-app-release', 'check-changes', '${{ github.sha }}', null, ''],
    ['kilo-mcp-catalog', 'catalog-index-sts', '${{ github.sha }}', null, ''],
    [
      'uts-production-migrations',
      'migrate',
      '${{ github.sha }}',
      null,
      " && github.event_name == 'workflow_dispatch' && inputs.mode == 'apply'",
    ],
    [
      'deploy-production',
      'record-deployment',
      '${{ needs.check-changes.outputs.target_sha }}',
      'Record fully deployed production SHA',
      '',
    ],
  ];
  for (const name of [
    'deploy-sts',
    'deploy-uts',
    'deploy-uts-feed',
    'deploy-audit-relay',
    'deploy-internal-read-proxy',
  ]) {
    rows.push([
      name,
      'deploy',
      '${{ inputs.source_sha || github.sha }}',
      'Get a deploy token from STS',
      " && inputs.pinned_version_id == ''",
    ]);
  }
  rows.push([
    'deploy-cloud-agent-next',
    'deploy',
    '${{ inputs.source_sha || github.sha }}',
    'Get a runtime token from STS',
    " && inputs.pinned_version_id == ''",
  ]);

  rows.push(
    ['byoc-image-release', 'bake', '${{ github.sha }}', null, ''],
    ['byoc-image-release', 'publish', '${{ github.sha }}', null, ''],
    ['kilo-app-release', 'build-and-submit', '${{ github.sha }}', null, ''],
    ['deploy-production', 'db-gate', '${{ needs.check-changes.outputs.target_sha }}', null, ''],
    [
      'deploy-production',
      'deploy-github-app-relay',
      '${{ needs.check-changes.outputs.target_sha }}',
      null,
      '',
    ],
    ['deploy-workers', 'admit-manual', '${{ inputs.source_sha || github.sha }}', null, '']
  );
  return rows;
}

test('remaining consumers admit the deployed SHA before their first credential mint or mutation', () => {
  for (const [file, jobName, sha, firstMint, extraIf] of admissionRows()) {
    const job = workflow(file).jobs[jobName];
    assert.ok(job, `${file}:${jobName}`);
    const pairs = gatePairs(job);
    assert.ok(pairs.length >= 1, `${file}:${jobName} has a gate pair`);
    assertGatePair(pairs[0], { file, sha, extraIf });
    assert.ok(
      assertClassifier(job, `${file}:${jobName}`) < pairs[0].checkoutIndex,
      `${file}:${jobName} classify precedes gate`
    );
    if (firstMint) {
      assert.ok(
        pairs[0].requireIndex < stepIndex(job, firstMint),
        `${file}:${jobName} gate precedes ${firstMint}`
      );
    }
  }

  // byoc-image mints through unnamed aws-actions steps in both privileged jobs.
  const byocImage = workflow('byoc-image-release');
  for (const jobName of ['bake', 'publish']) {
    const job = byocImage.jobs[jobName];
    const pairs = gatePairs(job);
    assertGatePair(pairs[0], { sha: '${{ github.sha }}' });
    const mint = job.steps.findIndex(step =>
      step.uses?.startsWith('aws-actions/configure-aws-credentials')
    );
    assert.ok(pairs[0].requireIndex < mint, `byoc-image:${jobName} gate precedes AWS mint`);
  }

  // The admitted SHA is the checked-out/deployed SHA, never a substitute.
  const stage = workflow('stage-vercel-deployment').jobs.stage;
  assert.equal(
    stage.steps[stepIndex(stage, 'Checkout code')].with.ref,
    '${{ inputs.source_sha || github.sha }}'
  );
  const egressDeploy = workflow('deploy-github-egress').jobs.deploy;
  assert.equal(
    egressDeploy.steps[
      stepIndex(egressDeploy, 'Checkout CloudFormation template from candidate revision')
    ].with.ref,
    '${{ needs.build.outputs.resolved_sha }}'
  );
  const runtime = workflow('cloud-agent-runtime-publish').jobs['publish-sts'];
  assert.equal(
    runtime.steps.find(step => step.uses?.includes('/checkout@') && !step.with?.path).with.ref,
    '${{ needs.admit.outputs.source_sha }}'
  );
  const proxyBuild = workflow('byoc-proxy-release').jobs.build;
  const proxyCheckout = proxyBuild.steps.findIndex(
    step => step.with?.ref === '${{ inputs.source_sha }}'
  );
  assert.ok(
    gatePairs(proxyBuild)[0].requireIndex < proxyCheckout,
    'byoc-proxy gate precedes candidate checkout'
  );
  for (const name of [
    'deploy-sts',
    'deploy-uts',
    'deploy-uts-feed',
    'deploy-audit-relay',
    'deploy-internal-read-proxy',
    'deploy-cloud-agent-next',
  ]) {
    const job = workflow(name).jobs.deploy;
    assert.equal(
      job.steps[stepIndex(job, 'Checkout code')].with.ref,
      '${{ inputs.source_sha || github.sha }}',
      name
    );
  }
});

test('automatic UTS apply refuses a hold before issuing a lease', () => {
  const job = workflow('uts-production-migrations').jobs.migrate;
  const refusal = stepIndex(job, 'Refuse an automatic apply under a production hold');
  const lease = stepIndex(job, 'Issue UTS migration lease from STS');
  assert.ok(refusal >= 0 && refusal < lease);
  const step = job.steps[refusal];
  assert.equal(step['continue-on-error'], undefined);
  assert.equal(spawnSync('bash', ['-eo', 'pipefail', '-c', step.run]).status, 1);
  for (const [mode, event, runMigrate, expected] of [
    ['hold', 'push', 'true', true],
    ['hold', 'push', '', true],
    ['hold', 'workflow_dispatch', 'true', false],
    ['hold', 'push', 'false', false],
    ['shadow', 'push', 'true', false],
    ['enforce', 'push', 'true', false],
  ]) {
    assert.equal(
      evaluateExpression(step.if.slice(3, -2), {
        vars: { CI_DEPLOY_GATE: mode },
        github: { event_name: event },
        needs: { build: { outputs: { run_migrate: runMigrate } } },
      }),
      expected,
      mode + ':' + event + ':' + runMigrate
    );
  }
});

test('deployment conditions consume the exact gate classification', () => {
  // The CI selection matrix is exercised in typecheck-ci.test.mjs.
  const selection = new Set([
    'ci.yml/uts-migrations',
    'extension-ci.yml/changes',
    'extension-ci.yml/e2e-chrome',
    'kilo-app-ci.yml/mobile-changes',
    'kilo-app-ci.yml/mobile-test-result',
    // Notification only: the payload step rechecks the exact mode before reading jobs or sending.
    'notify-main-failure.yml/notify',
  ]);
  for (const [file, doc] of allWorkflows())
    for (const [name, job] of Object.entries(doc.jobs)) {
      if (!selection.has(file + '/' + name))
        assert.doesNotMatch(job.if ?? '', /CI_DEPLOY_GATE/i, file + '/' + name);
      for (const step of job.steps ?? []) {
        if (
          file === 'ci.yml' &&
          name === 'changes' &&
          step.name === 'Compute full inventory in shadow' &&
          step.if === "${{ vars.CI_DEPLOY_GATE != '' && env.FORCE_FULL != 'true' }}"
        )
          continue;
        if (
          file === 'uts-production-migrations.yml' &&
          name === 'migrate' &&
          step.name === 'Refuse an automatic apply under a production hold'
        )
          continue;
        assert.doesNotMatch(step.if ?? '', /CI_DEPLOY_GATE/i, file + '/' + name + '/' + step.name);
      }
    }
  const detect = workflow('kilo-mcp-catalog').jobs['catalog-detect'];
  const verify = secureProxy.jobs['verify-main'];
  const dir = mkdtempSync(join(tmpdir(), 'consumer-jobs-'));
  try {
    for (const job of [detect, verify]) {
      assert.equal(job.outputs.gate, '${{ steps.deploy_gate_mode.outputs.gate }}');
      const classifier = job.steps.find(step => step.id === 'deploy_gate_mode');
      assert.equal(classifier.env.CI_DEPLOY_GATE, '${{ vars.CI_DEPLOY_GATE }}');
      for (const [value, expected] of modeCases)
        runClassifier(classifier, value, expected, dir, join(dir, 'output'));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manual web and secure proxy releases carry one admission through every credential job', () => {
  withReleaseReplay(fixture => {
    const { validate, fields, resolve, defaults, run, data, head, target, calls, runner } = fixture;
    for (const [file, doc, app] of [
      ['redeploy-web', redeploy, 'app'],
      ['deploy-ai-gateway-secure-proxy', secureProxy, 'secure-proxy'],
    ]) {
      const ref = productionRef.replace('deploy-production', file);
      const github = { ...fixture.github, event_name: 'workflow_dispatch', workflow_ref: ref };
      const env = {
        GITHUB_WORKFLOW_REF: ref,
        GITHUB_EVENT_NAME: github.event_name,
        GITHUB_JOB: 'verify-main',
      };
      for (const mode of ['', 'off', 'shadow', 'enforce']) {
        const enforce = mode === 'enforce';
        const expected = enforce ? target : head;
        const vars = { ...fixture.vars, CI_DEPLOY_GATE: mode };
        const steps = {};
        const verify = doc.jobs['verify-main'];
        const [entry] = gatePairs(verify);
        const context = { github, vars, steps, needs: {}, cancelled: false };
        const classify = (job, ctx, overrides = {}) => {
          const classifier = job.steps.find(step => step.id === 'deploy_gate_mode');
          return run('gh(){ echo identical; }\n' + classifier.run, {
            ...fields(classifier.env, ctx),
            ...env,
            ...overrides,
          });
        };
        writeFileSync(calls, '');
        writeFileSync(runner.GITHUB_STEP_SUMMARY, '');
        assert.equal(classify(verify, context).status, 0);
        steps.deploy_gate_mode = { outputs: data() };
        assert.equal(resolve(entry.require.if, context), enforce);
        if (enforce) {
          const result = validate(fields(entry.require.with, context), env);
          assert.equal(result.status, 0, result.stderr);
          steps[entry.require.id] = { outputs: data() };
          const summary = readFileSync(runner.GITHUB_STEP_SUMMARY, 'utf8');
          assert.ok(summary.includes(head) && summary.includes(target), file);
        }
        const outputs = fields(verify.outputs ?? {}, context);
        const admission = enforce
          ? `v1:${head}:${runner.GITHUB_RUN_ID}:${runner.GITHUB_RUN_ATTEMPT}:${target}`
          : '';
        assert.equal(outputs.source_sha, expected, file);
        assert.equal(outputs.admission ?? '', admission, file);
        const available = {
          'verify-main': outputs,
          'vercel-cli': { artifact: 'cli', sha256: 'digest' },
          [`stage-${app}`]: { source_sha: expected, deployment_url: 'https://staged.example.com' },
        };
        for (const name of ['sync-vercel-env', `stage-${app}`, `promote-${app}`]) {
          const call = doc.jobs[name];
          if (!call && name === 'sync-vercel-env' && doc === redeploy) continue;
          const needs = Object.fromEntries(
            [call.needs].flat().map(key => [key, { result: 'success', outputs: available[key] }])
          );
          const caller = { ...context, needs };
          assert.equal(evaluateJobCondition(call.if, caller), true, name);
          const child = workflow(call.uses.split('/').at(-1).slice(0, -4));
          const inputs = {
            ...defaults(child.on.workflow_call.inputs),
            ...fields(call.with, caller),
          };
          assert.equal(inputs.source_sha, expected, name);
          assert.equal(inputs.admission ?? '', admission, name);
          const direct = name === 'sync-vercel-env';
          if (direct) assert.equal(inputs.engine_ref, expected, name);
          if (name.startsWith('promote-')) assert.equal(inputs.staged_sha, expected);
          for (const [jobId, job] of Object.entries(child.jobs)) {
            const ctx = { ...caller, inputs, steps: {} };
            const [pair] = gatePairs(job);
            const classified = classify(job, ctx);
            assert.equal(classified.status, 0, classified.stderr);
            ctx.steps.deploy_gate_mode = { outputs: data() };
            assert.equal(resolve(pair.require.if, ctx), enforce, jobId);
            if (jobId === 'stage') {
              assert.equal(
                resolve(job.steps[stepIndex(job, 'Checkout code')].with.ref, ctx),
                expected
              );
              assert.equal(
                resolve(job.steps.find(step => step.id === 'deploy').env.SOURCE_SHA, ctx),
                expected
              );
            }
            if (direct) {
              const path = jobId === 'prepare-engine' ? 'engine' : 'target-repo';
              assert.equal(
                resolve(job.steps.find(step => step.with?.path === path).with.ref, ctx),
                expected
              );
            }
            if (!enforce) continue;
            const continuation = (changes = {}, override = {}) => {
              const args = fields(direct ? pair.require.env : pair.require.with, {
                ...ctx,
                inputs: { ...inputs, ...changes },
              });
              return validate(
                args,
                { ...env, GITHUB_JOB: jobId, STATUS: '1', ...override },
                direct ? pair.require : undefined
              );
            };
            const continued = continuation();
            assert.equal(continued.status, 0, `${file}/${jobId}: ${continued.stderr}`);
            assert.notEqual(continuation({}, { GITHUB_RUN_ATTEMPT: '3' }).status, 0, jobId);
            assert.notEqual(continuation({ admission: '' }).status, 0, jobId);
            if (jobId === 'promote') {
              const changed = { ...needs, [`stage-${app}`]: { outputs: { source_sha: head } } };
              assert.notEqual(
                continuation(fields(call.with, { ...caller, needs: changed })).status,
                0,
                'staged source differs'
              );
            }
            if (direct) {
              assert.notEqual(continuation({ engine_ref: head }).status, 0, jobId);
              assert.notEqual(continuation({ source_sha: head }).status, 0, jobId);
              const unrelated = {
                GITHUB_WORKFLOW_REF: productionRef.replace('deploy-production', 'sync-env-vars'),
              };
              assert.notEqual(classify(job, ctx, unrelated).status, 0, jobId);
              assert.equal(classify(job, ctx, { ...unrelated, ADMISSION: '' }).status, 0, jobId);
              assert.ok(!data().gate);
            }
          }
        }
        assert.equal(readFileSync(calls, 'utf8'), enforce ? 'latest\n' : '', file);
      }
    }
  });
});

test('production promotion binds the staged source to the selector', () => {
  const promote = workflow('promote-vercel-deployment');
  assert.equal(promote.on.workflow_call.inputs.source_sha.default, '');
  const job = promote.jobs.promote;
  const pair = gatePairs(job)[0];
  assert.ok(pair.requireIndex < stepIndex(job, 'Promote Vercel deployment'));
  assert.equal(
    production.jobs['promote-app'].with.source_sha,
    '${{ needs.check-changes.outputs.target_sha }}'
  );
  assert.equal(
    production.jobs['promote-app'].with.staged_sha,
    '${{ needs.stage-app.outputs.source_sha }}'
  );
  assert.equal(
    production.jobs['promote-ai-gateway'].with.staged_sha,
    '${{ needs.stage-ai-gateway.outputs.source_sha }}'
  );
  // The stage output is the one resolution the gate admits and the checkout uses.
  const stageDoc = workflow('stage-vercel-deployment');
  assert.equal(
    stageDoc.on.workflow_call.outputs.source_sha.value,
    '${{ jobs.stage.outputs.source_sha }}'
  );
  assert.equal(stageDoc.jobs.stage.outputs.source_sha, '${{ steps.deploy.outputs.sha }}');
  const deploy = stageDoc.jobs.stage.steps.find(step => step.id === 'deploy');
  assert.ok(deploy.run.includes('echo "sha=$SOURCE_SHA" >> "$GITHUB_OUTPUT"'));
  assert.equal(stepIndex(stageDoc.jobs.stage, 'Resolve the source SHA'), -1);
  // Manual funnels: no credential job starts before the verify-main gate.
  assert.ok([redeploy.jobs['stage-app'].needs].flat().includes('verify-main'));
  assert.ok([secureProxy.jobs['sync-vercel-env'].needs].flat().includes('verify-main'));
  const sync = secureProxy.jobs['sync-vercel-env'].if;
  for (const [, gate] of modeCases) {
    assert.equal(
      evaluateJobCondition(sync, {
        cancelled: false,
        github: { repository: 'Kilo-Org/cloud', ref: 'refs/heads/main' },
        needs: { 'verify-main': { result: 'failure', outputs: { gate: gate ?? '' } } },
        vars: { ENV_SYNC_VERCEL_OIDC_POLICY_ID: 'configured' },
      }),
      gate === 'legacy'
    );
  }
  assert.ok([secureProxy.jobs['stage-secure-proxy'].needs].flat().includes('verify-main'));
});

test('pinned Worker recovery is independent of main health', () => {
  assert.equal(pinnedWorker.jobs['admit-recovery'], undefined);
  assert.equal(pinnedWorker.on.workflow_dispatch.inputs.source_sha, undefined);
  for (const jobName of [
    'deploy',
    'deploy-uts',
    'deploy-uts-feed',
    'deploy-audit-relay',
    'deploy-internal-read-proxy',
    'deploy-cloud-agent-next',
    'deploy-sts',
  ]) {
    assert.equal(pinnedWorker.jobs[jobName].needs, undefined, jobName);
  }
  // The dedicated callees exempt the pin itself: their gate requires no pin.
  const uts = workflow('deploy-uts').jobs.deploy;
  const expr = gatePairs(uts)[0].require.if.replace(/^\$\{\{|\}\}$/g, '');
  const on = { steps: { deploy_gate_mode: { outputs: { gate: 'on' } } } };
  assert.equal(evaluateExpression(expr, { ...on, inputs: { pinned_version_id: 'v1' } }), false);
  assert.equal(evaluateExpression(expr, { ...on, inputs: { pinned_version_id: '' } }), true);
});

test('app release re-admits before submission', () => {
  const submit = workflow('kilo-app-release').jobs['build-and-submit'];
  const pairs = gatePairs(submit);
  assert.equal(pairs.length, 2);
  for (const pair of pairs) assertGatePair(pair, { sha: '${{ github.sha }}' });
  assert.ok(pairs[0].requireIndex < stepIndex(submit, 'Read mobile release credentials from STS'));
  assert.ok(pairs[1].requireIndex < stepIndex(submit, 'Mint the iOS upload marker token'));
  assert.ok(pairs[1].requireIndex < stepIndex(submit, 'Submit iOS'));
  assert.ok(pairs[1].requireIndex < stepIndex(submit, 'Submit Android'));
  assert.ok(pairs[1].requireIndex < stepIndex(submit, 'Tag release'));
});

// A skipped transitive dependency suppresses a job without a status function,
// even if its direct dependency explicitly ran and succeeded.
function evaluateJobCondition(condition, context, ancestorResults = []) {
  const explicit = /\b(?:success|failure|cancelled|always)\s*\(/.test(condition);
  const results = [
    ...ancestorResults,
    ...Object.values(context.needs ?? {}).map(job => job.result),
  ];
  if (!explicit && results.some(result => result !== 'success')) return false;
  return evaluateExpression(condition, context);
}

test('only a prepared main push can start the catalog verifier; the read-only result reports failures', () => {
  const jobs = workflow('kilo-mcp-catalog').jobs;
  const verifier = jobs['catalog-verify'];
  const result = jobs['catalog-merge'];
  assert.equal(result.name, 'catalog + Vectorize (main)');
  assert.deepEqual(result.permissions, {});
  assert.equal(result.environment, undefined);
  assert.deepEqual(result.needs, ['catalog-detect', 'catalog-prepare', 'catalog-verify']);
  const failure = result.steps.find(step => step.name === 'Require catalog verification');
  assert.equal(failure.run, 'exit 1');
  for (const [detect, changed, prepare, verify, starts, fails] of [
    ['failure', '', 'skipped', 'skipped', false, true],
    ['success', 'false', 'skipped', 'skipped', false, false],
    ['success', 'true', 'failure', 'skipped', false, true],
    ['success', 'true', 'skipped', 'skipped', false, true],
    ['success', 'true', 'success', 'failure', true, true],
    ['success', 'true', 'success', 'skipped', true, true],
    ['success', 'true', 'success', 'success', true, false],
  ]) {
    const context = {
      cancelled: false,
      github: { event_name: 'push', ref: 'refs/heads/main' },
      needs: {
        'catalog-detect': { result: detect, outputs: { catalog: changed } },
        'catalog-prepare': {
          result: prepare,
          outputs: { catalog: prepare === 'success' ? changed : '' },
        },
      },
    };
    assert.equal(evaluateJobCondition(verifier.if, context), starts);
    context.needs['catalog-verify'] = { result: verify };
    assert.equal(evaluateJobCondition(result.if.slice(3, -2), context), true);
    assert.equal(evaluateExpression(failure.if, context), fails);
  }
});

test('catalog admission waits only on pending evidence before the push-only writer', () => {
  const jobs = workflow('kilo-mcp-catalog').jobs;
  const wait = jobs['catalog-index-admission'];
  const writer = jobs['catalog-index-sts'];
  assert.deepEqual(wait.permissions, { actions: 'read', contents: 'read' });
  assert.equal(wait.environment, undefined);
  assert.equal(wait['timeout-minutes'], 100);
  assert.equal(wait.needs, 'catalog-merge');
  const detect = jobs['catalog-detect'];
  const merge = jobs['catalog-merge'];
  const initial = detect.steps.find(step => step.id === 'index_gate');
  assert.equal(initial.if, "steps.deploy_gate_mode.outputs.gate == 'on'");
  assert.equal(detect.outputs.upsert, '${{ steps.index_gate.outputs.needs_upsert }}');
  assert.equal(merge.outputs.gate, '${{ needs.catalog-detect.outputs.gate }}');
  assert.equal(merge.outputs.upsert, '${{ needs.catalog-detect.outputs.upsert }}');
  assert.equal(wait.steps[0].with.ref, '${{ github.sha }}');
  const locked = writer.steps.find(step => step.id === 'index_gate');
  assert.equal(locked.run, initial.run);
  assert.deepEqual(locked.env, initial.env);
  const poll = wait.steps.at(-1);
  assert.equal(poll.id, 'poll');
  assert.equal(wait.outputs.admitted, '${{ steps.poll.outputs.admitted }}');
  const ctx = (gate, catalog, upsert, result) => ({
    cancelled: false,
    github: { event_name: 'push', ref: 'refs/heads/main' },
    needs: {
      'catalog-merge': { result: 'success', outputs: { gate, catalog, upsert } },
      'catalog-index-admission': { result, outputs: { admitted: 'true' } },
    },
  });
  for (const gate of ['legacy', 'on', '']) {
    const context = ctx(gate, 'true', 'true', 'skipped');
    assert.equal(evaluateJobCondition(wait.if, context, ['skipped']), gate === 'on');
    assert.equal(evaluateJobCondition(writer.if, context, ['skipped']), gate === 'legacy');
    context.needs['catalog-merge'].outputs.catalog = '';
    assert.equal(evaluateJobCondition(wait.if, context, ['skipped']), false);
    assert.equal(evaluateJobCondition(writer.if, context, ['skipped']), false);
  }
  for (const upsert of ['true', 'false']) {
    const context = ctx('on', 'true', upsert, 'skipped');
    assert.equal(evaluateJobCondition(wait.if, context), upsert === 'true');
  }
  const recovery = evaluateExpression(detect.outputs.catalog.slice(3, -2), {
    steps: {
      catalog_changes: { outputs: { catalog: 'false' } },
      index_gate: { outputs: { needs_upsert: 'true' } },
    },
  });
  assert.equal(recovery, true);
  const prepare = jobs['catalog-prepare'];
  assert.equal(
    evaluateJobCondition(prepare.if, {
      github: { event_name: 'push', ref: 'refs/heads/main' },
      needs: { 'catalog-detect': { result: 'success', outputs: { catalog: String(recovery) } } },
    }),
    true
  );
  const success = ctx('on', 'true', 'true', 'success');
  assert.equal(evaluateJobCondition(writer.if, success), true);
  success.needs['catalog-merge'].result = 'failure';
  assert.equal(evaluateJobCondition(wait.if, success), false);
  assert.equal(evaluateJobCondition(writer.if, success), false);
  assert.equal(evaluateJobCondition(writer.if, ctx('on', 'true', 'true', 'failure')), false);
  const receiptDir = mkdtempSync(join(tmpdir(), 'catalog-wait-'));
  const output = join(receiptDir, 'output');
  try {
    installHoldFilter(receiptDir);
    assert.ok(
      wait.steps[0].with['sparse-checkout'].split('\n').includes('/scripts/ci/deploy-hold.jq')
    );
    const calls = join(receiptDir, 'calls');
    for (const [answers, status, waits, admitted, reads = waits + 1] of [
      ['pg', 0, 1, true],
      ['p'.repeat(27) + 'g', 0, 27, true, 4],
      ['p'.repeat(54) + 'g', 0, 54, true, 7],
      ['p'.repeat(10) + 'r', 0, 10, false, 2],
      ['i', 2, 0, false],
      ['s', 2, 0, false],
      ['pm', 0, 1, false],
      ['pf', 0, 1, false],
      ['peeg', 0, 3, true],
      ['r', 0, 0, false],
      ['pr', 0, 1, false],
      ['c', 0, 0, false],
      ['h', 0, 0, false],
      ['eeg', 0, 2, true],
      ['eee', 2, 2, false],
      ['eepeeg', 0, 5, true],
      ['eer', 0, 2, false],
      ['p'.repeat(61), 1, 60, false, 7],
      ['p'.repeat(60) + 'g', 1, 60, false, 7],
      ['pp', 1, 1, false, 1],
      ['u', 1, 0, false],
      ['x', 1, 0, false],
      ['bad', 1, 0, false],
    ]) {
      writeFileSync(output, '');
      const result = spawnSync(
        '/bin/bash',
        [
          '-c',
          `
        unset SECONDS
        : > "$CALLS"
        sleep(){
          echo "$1"
          SECONDS=$((SECONDS + $1))
          if [[ "$answers" == pp ]]; then SECONDS=5401; fi
        }
        timeout(){
          echo "probe $SECONDS $*" >> "$CALLS"
          [[ "$*" == "10s gh api repos/Kilo-Org/cloud/actions/runs/42" ]] || return 9
          local state=queued sha=$GITHUB_SHA
          case "\${answers:attempt-1:1}" in
            p|r) if [[ "$answers" == pr ]]; then state=completed; elif (( attempt % 2 )); then state=in_progress; fi;;
            f) return 1;;
            m) sha=wrong;;
            *) state=completed;;
          esac
          printf '{"id":42,"head_sha":"%s","path":".github/workflows/ci.yml","event":"push","head_branch":"main","status":"%s","conclusion":null}' "$sha" "$state"
        }
        node(){
          echo "reader $SECONDS" >> "$CALLS"
          [[ "$*" == "scripts/ci/deploy-candidate.mjs --entry require --sha $GITHUB_SHA" ]] || return 9
          case "\${answers:attempt-1:1}" in
            p) reason=verdict-pending;;
            i) printf '{"kind":"held","reason":"verdict-pending","sha":"%s"}' "$GITHUB_SHA"; return 1;;
            s) reason=verdict-pending; GITHUB_SHA=$(printf 'b%.0s' {1..40});;
            u) reason=unknown-reason;;
            r|m|f) reason=newer-or-equal-main-run-is-red;;
            c) reason=no-admitted-sha-on-main-first-parent-chain;;
            h) reason=deploy-gate-hold;;
            g) echo "$GITHUB_SHA";return 0;;
            x) return 1;;
            b) echo malformed;return 0;;
            *) return 2;;
          esac
          printf '{"kind":"held","reason":"%s","sha":"%s","runId":42}' "$reason" "$GITHUB_SHA"; return 1
        }
        ${poll.run}
      `,
        ],
        {
          cwd: receiptDir,
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH,
            answers,
            CALLS: calls,
            GITHUB_REPOSITORY: 'Kilo-Org/cloud',
            GITHUB_SHA: 'a'.repeat(40),
            GITHUB_OUTPUT: output,
            GITHUB_STEP_SUMMARY: join(receiptDir, 'summary'),
          },
        }
      );
      assert.equal(result.status, status, answers + result.stderr);
      if (waits === 60 || answers === 'pp') assert.match(result.stderr, /Timed out waiting for CI/);
      if (['i', 's'].includes(answers))
        assert.match(result.stderr, /Invalid pending CI run identity/);
      assert.equal(result.stdout, '90\n'.repeat(waits));
      const trace = readFileSync(calls, 'utf8').trim().split('\n');
      assert.equal(trace[0], 'reader 0');
      assert.equal(trace.filter(line => line.startsWith('reader ')).length, reads, answers);
      if (admitted) assert.equal(trace.at(-1), `reader ${waits * 90}`);
      if (['pm', 'pf'].includes(answers)) assert.match(trace[1], /^probe 90 /);
      const outcome = readFileSync(output, 'utf8').trim();
      assert.equal(outcome, status === 0 ? 'admitted=' + admitted : '');
      const context = ctx('on', 'true', 'true', status === 0 ? 'success' : 'failure');
      context.needs['catalog-index-admission'].outputs = { admitted: outcome.split('=')[1] };
      assert.equal(evaluateJobCondition(writer.if, context), admitted);
    }
  } finally {
    rmSync(receiptDir, { recursive: true, force: true });
  }
});

test('promotion and publication recheck immediately after preparation', () => {
  for (const [file, job, operation] of [
    ['byoc-proxy-release', 'release', 'Verify and apply or restore'],
    ['kilo-mcp-release', 'publish', 'Publish the release'],
  ]) {
    const release = workflow(file).jobs[job];
    const pairs = gatePairs(release);
    assert.equal(pairs.length, 2);
    assert.equal(pairs[1].requireIndex + 1, stepIndex(release, operation));
    assert.equal(pairs[1].require.if, pairs[0].require.if);
  }
});

test('legacy differential: execute each consumer classifier and evaluate both steps of every pair', () => {
  const directory = mkdtempSync(join(tmpdir(), 'consumer-modes-'));
  const output = join(directory, 'output');
  let evaluated = 0;
  try {
    for (const [file, jobName] of admissionRows()) {
      const job = workflow(file).jobs[jobName];
      const classifier = job.steps[assertClassifier(job, file + '/' + jobName)];
      const pairs = gatePairs(job);
      for (const [value, expected] of modeCases) {
        const gate = runClassifier(classifier, value, expected, directory, output);
        if (expected === null) continue;
        const context = {
          steps: {
            deploy_gate_mode: { outputs: { gate } },
            handoff: { outputs: { artifact_id: '1' } },
            index_gate: { outputs: { needs_upsert: 'true' } },
          },
          inputs: { pinned_version_id: '', mode: 'apply', kind: 'vercel' },
          needs: { build: { result: 'success' } },
          github: { event_name: 'workflow_dispatch', ref: 'refs/heads/main' },
        };
        for (const pair of pairs) {
          for (const step of [pair.checkout, pair.require]) {
            assert.equal(
              evaluateExpression(step.if.slice(3, -2), context),
              expected === 'on',
              file + ':' + jobName + ' ' + value
            );
            if (file === 'extension-store-release' && jobName === 'build-artifacts') {
              assert.equal(
                evaluateExpression(step.if.slice(3, -2), {
                  ...context,
                  github: { ref: 'refs/heads/preview' },
                }),
                false
              );
            }
            evaluated++;
          }
        }
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  assert.equal(evaluated, 420);
});

test('web promotion waits for a completed or deliberately skipped gateway rollout', () => {
  const job = production.jobs['promote-app'];
  const condition = (job.if ?? 'success()')
    .replace(/^\$\{\{|\}\}$/g, '')
    .replace(/needs\.([\w-]+)\.result/g, 'needs["$1"].result');
  const expression = /\b(always|cancelled|failure|success)\(/.test(condition)
    ? condition
    : `success() && (${condition})`;
  for (const [stage, promotion, app, database, firewall, cli, cancelled, expected] of [
    ['success', 'success', 'success', 'success', 'success', 'success', false, true],
    ['skipped', 'skipped', 'success', 'success', 'success', 'success', false, true],
    ['success', 'success', 'success', 'success', 'failure', 'success', false, false],
    ['success', 'success', 'success', 'success', 'skipped', 'success', false, false],
    ['success', 'success', 'success', 'success', 'success', 'failure', false, false],
    ['success', 'failure', 'success', 'success', 'success', 'success', false, false],
    ['failure', 'skipped', 'success', 'success', 'success', 'success', false, false],
    ['cancelled', 'skipped', 'success', 'success', 'success', 'success', false, false],
    ['success', 'cancelled', 'success', 'success', 'success', 'success', false, false],
    ['success', 'skipped', 'success', 'success', 'success', 'success', false, false],
    ['skipped', 'success', 'success', 'success', 'success', 'success', false, false],
    ['skipped', 'skipped', 'failure', 'success', 'success', 'success', false, false],
    ['success', 'success', 'success', 'failure', 'success', 'success', false, false],
    ['skipped', 'skipped', 'success', 'skipped', 'success', 'success', false, false],
    ['success', 'success', 'success', 'success', 'success', 'success', true, false],
  ]) {
    const results = {
      'stage-app': app,
      'db-gate': database,
      'firewall-gate': firewall,
      'stage-ai-gateway': stage,
      'promote-ai-gateway': promotion,
      'vercel-cli': cli,
    };
    const needs = Object.fromEntries(job.needs.map(name => [name, { result: results[name] }]));
    assert.equal(
      runInNewContext(expression, {
        needs,
        github: { repository: 'Kilo-Org/cloud', ref: 'refs/heads/main' },
        cancelled: () => cancelled,
        success: () => Object.values(needs).every(dependency => dependency.result === 'success'),
      }),
      expected,
      JSON.stringify({ stage, promotion, app, database, firewall, cli, cancelled })
    );
  }
});

test('gateway promotion ignores transitive skipped ancestors and requires every direct gate', () => {
  const job = production.jobs['promote-ai-gateway'];
  const condition = (job.if ?? 'success()')
    .replace(/^\$\{\{|\}\}$/g, '')
    .replace(/needs\.([\w-]+)\.result/g, 'needs["$1"].result');
  const expression = /\b(always|cancelled|failure|success)\(/.test(condition)
    ? condition
    : `success() && (${condition})`;

  // GitHub Actions evaluates implicit `success()` across transitive ancestors
  // (actions/runner#2205), so a skipped `sync-vercel-env` or failed advisory
  // `decide-apps` makes `success()` false even when every direct `needs` entry
  // succeeded. Passing `success: () => false` proves `promote-ai-gateway` does
  // not rely on implicit `success()`.
  for (const [stage, database, firewall, cli, repository, ref, cancelled, expected] of [
    ['success', 'success', 'success', 'success', 'Kilo-Org/cloud', 'refs/heads/main', false, true],
    ['skipped', 'success', 'success', 'success', 'Kilo-Org/cloud', 'refs/heads/main', false, false],
    ['failure', 'success', 'success', 'success', 'Kilo-Org/cloud', 'refs/heads/main', false, false],
    ['success', 'failure', 'success', 'success', 'Kilo-Org/cloud', 'refs/heads/main', false, false],
    ['success', 'skipped', 'success', 'success', 'Kilo-Org/cloud', 'refs/heads/main', false, false],
    ['success', 'success', 'failure', 'success', 'Kilo-Org/cloud', 'refs/heads/main', false, false],
    ['success', 'success', 'skipped', 'success', 'Kilo-Org/cloud', 'refs/heads/main', false, false],
    ['success', 'success', 'success', 'failure', 'Kilo-Org/cloud', 'refs/heads/main', false, false],
    ['success', 'success', 'success', 'skipped', 'Kilo-Org/cloud', 'refs/heads/main', false, false],
    ['success', 'success', 'success', 'success', 'Kilo-Org/cloud', 'refs/heads/main', true, false],
    ['success', 'success', 'success', 'success', 'fork/cloud', 'refs/heads/main', false, false],
    [
      'success',
      'success',
      'success',
      'success',
      'Kilo-Org/cloud',
      'refs/heads/feature',
      false,
      false,
    ],
  ]) {
    const results = {
      'stage-ai-gateway': stage,
      'db-gate': database,
      'firewall-gate': firewall,
      'vercel-cli': cli,
    };
    const needs = Object.fromEntries(job.needs.map(name => [name, { result: results[name] }]));
    assert.equal(
      runInNewContext(expression, {
        needs,
        github: { repository, ref },
        cancelled: () => cancelled,
        success: () => false,
      }),
      expected,
      JSON.stringify({ stage, database, firewall, cli, repository, ref, cancelled })
    );
  }
});

test('every deploy-production job downstream of a skippable or advisory ancestor guards with !cancelled()', () => {
  const skippableOrAdvisory = new Set([
    'decide-apps',
    'firewall-gate',
    'sync-vercel-env',
    'stage-app',
    'stage-ai-gateway',
    'promote-app',
    'promote-ai-gateway',
    'deploy-github-app-relay',
  ]);
  const ancestorsOf = jobId => {
    const visited = new Set();
    const stack = [production.jobs[jobId]?.needs ?? []].flat();
    while (stack.length > 0) {
      const id = stack.pop();
      if (visited.has(id)) continue;
      visited.add(id);
      for (const parent of [production.jobs[id]?.needs ?? []].flat()) {
        stack.push(parent);
      }
    }
    return visited;
  };

  for (const [id, job] of Object.entries(production.jobs)) {
    const ancestors = ancestorsOf(id);
    if (![...ancestors].some(ancestor => skippableOrAdvisory.has(ancestor))) continue;
    assert.match(
      String(job.if ?? ''),
      /!cancelled\(\)/,
      `${id} sits downstream of a skippable/advisory job and must not inherit implicit success() (actions/runner#2205)`
    );
  }
});

test('Vercel callers and the reusable workflows carry no legacy secret', () => {
  for (const document of [production, redeploy, secureProxy]) {
    for (const [id, job] of Object.entries(document.jobs)) {
      if (
        !/\/(decide-vercel-apps|stage-vercel-deployment|promote-vercel-deployment)\.yml$/.test(
          job.uses ?? ''
        )
      )
        continue;
      assert.equal(job.with.use_sts, undefined, id);
      assert.equal(job.with.vercel_project_id_var, undefined, id);
      assert.equal(job.secrets, undefined, id);
    }
  }
  for (const name of [
    'decide-vercel-apps',
    'stage-vercel-deployment',
    'promote-vercel-deployment',
  ]) {
    const reusable = workflow(name);
    assert.equal(reusable.on.workflow_call.secrets, undefined, `${name} declares no secret`);
    assert.equal(reusable.on.workflow_call.inputs.use_sts, undefined, `${name} has no selector`);
  }
});

test('production Vercel stage calls accept only the canonical main ref', () => {
  const needs = {
    'check-changes': { outputs: { should_deploy: 'true' } },
    'decide-apps': { outputs: { app: 'true', ai_gateway: 'true' } },
    'sync-vercel-env': { result: 'success' },
    'verify-main': { result: 'success' },
    'vercel-cli': { result: 'success' },
  };
  const stageJobs = [production, redeploy, secureProxy].flatMap(document =>
    Object.entries(document.jobs).filter(([, job]) =>
      job.uses?.endsWith('/stage-vercel-deployment.yml')
    )
  );
  for (const [id, job] of stageJobs) {
    const condition = job.if.replace(/needs\.([\w-]+)/g, 'needs["$1"]');
    for (const [repository, ref, expected] of [
      ['Kilo-Org/cloud', 'refs/heads/main', true],
      ['Kilo-Org/cloud', 'refs/heads/feature', false],
      ['Kilo-Org/cloud', 'refs/tags/main', false],
      ['fork/cloud', 'refs/heads/main', false],
    ]) {
      assert.equal(
        runInNewContext(condition, { github: { repository, ref }, needs, cancelled: () => false }),
        expected,
        `${id}: ${repository}@${ref}`
      );
    }
  }
});

test('deploy callers forward no rollback secrets', () => {
  for (const [pipeline, name] of [[production, 'production']]) {
    assert.equal(pipeline.jobs['detect-workers'].secrets, undefined, `${name} detection`);
    assert.equal(pipeline.jobs['deploy-workers'].secrets, undefined, `${name} deploy`);
  }
  assert.equal(workers.on.workflow_call.secrets, undefined);
  assert.equal(production.jobs['kilo-mcp-release'].secrets, undefined);
  const tag = workflow('kilo-mcp-release');
  assert.equal(tag.on.workflow_call.secrets, undefined);
  assert.equal(tag.jobs.tag.environment, 'release-kilo-mcp');
});

test('ai-gateway deploys with each scheduled release and its promotion waits for the gate', () => {
  const stageAiGateway = production.jobs['stage-ai-gateway'];
  assert.deepEqual(stageAiGateway.needs, [
    'check-changes',
    'decide-apps',
    'vercel-cli',
    'sync-vercel-env',
  ]);
  assert.match(stageAiGateway.if, /should_deploy == 'true'/);
  assert.equal(stageAiGateway.with.target_environment, 'production');
  assert.equal(stageAiGateway.with.vercel_project, 'ai-gateway');
  assert.equal(stageAiGateway.with.vercel_cli_artifact, '${{ needs.vercel-cli.outputs.artifact }}');
  assert.equal(stageAiGateway.with.vercel_cli_sha256, '${{ needs.vercel-cli.outputs.sha256 }}');
  assert.equal(stageAiGateway.with.source_sha, '${{ needs.check-changes.outputs.target_sha }}');

  const promoteAiGateway = production.jobs['promote-ai-gateway'];
  assert.deepEqual(promoteAiGateway.needs, [
    'check-changes',
    'stage-ai-gateway',
    'db-gate',
    'firewall-gate',
    'vercel-cli',
  ]);
  assert.deepEqual(promoteAiGateway.with, {
    deployment_url: '${{ needs.stage-ai-gateway.outputs.deployment_url }}',
    source_sha: '${{ needs.check-changes.outputs.target_sha }}',
    admission: '${{ needs.check-changes.outputs.admission }}',
    staged_sha: '${{ needs.stage-ai-gateway.outputs.source_sha }}',
    axiom_annotation_dataset: 'vercel',
    axiom_expected_project: 'kilocode-ai-gateway',
    vercel_cli_artifact: '${{ needs.vercel-cli.outputs.artifact }}',
    vercel_cli_sha256: '${{ needs.vercel-cli.outputs.sha256 }}',
  });

  // The Worker deploy reads nothing the Vercel deploys produce, so it starts with
  // the gate and the matrix lookup rather than with those deploys.
  // record-deployment below still requires the Vercel legs and the Worker deploy.
  for (const [name, deployment, expectedNeeds] of [
    [
      'production',
      production,
      [
        'check-changes',
        'db-gate',
        'deploy-github-app-relay',
        'deploy-github-egress',
        'detect-workers',
      ],
    ],
  ]) {
    assert.deepEqual(
      [...deployment.jobs['deploy-workers'].needs].sort(),
      expectedNeeds,
      `${name} Worker deploy waits only for its own inputs`
    );
    assert.doesNotMatch(
      deployment.jobs['deploy-workers'].if,
      /needs\.(stage-app|stage-ai-gateway|promote-app|promote-ai-gateway|deploy-app|deploy-ai-gateway)\.result/
    );
  }

  const record = production.jobs['record-deployment'];
  for (const job of ['stage-ai-gateway', 'promote-ai-gateway']) {
    assert.ok(record.needs.includes(job));
    assert.match(record.if, new RegExp(`needs\\.${job}\\.result == 'success'`));
  }
});

test('a Vercel app stages only when its own build inputs changed', () => {
  // The decision is its own workflow, called beside the database gate, and each
  // pipeline's stage job reads its own flag: an app whose build inputs did not
  // change is not rebuilt, a skipped stage is not a missing release (the record
  // test below proves it), and a failed decision stages the app.
  assert.equal(appGate.on.workflow_call.outputs.app.value, '${{ jobs.decide.outputs.app }}');
  assert.equal(
    appGate.on.workflow_call.outputs.ai_gateway.value,
    '${{ jobs.decide.outputs.ai_gateway }}'
  );
  assert.equal(appGate.jobs.decide.outputs.app, '${{ steps.decide.outputs.app }}');
  assert.equal(appGate.jobs.decide.outputs.ai_gateway, '${{ steps.decide.outputs.ai_gateway }}');
  assert.equal(appGate.on.workflow_call.inputs.source_sha.required, true);
  // The decision takes no override: an app stages only when its inputs changed.
  assert.equal(appGate.on.workflow_call.inputs.force, undefined);
  // The Vercel OIDC exchange is the only token source: the workflow declares no secret.
  assert.equal(appGate.on.workflow_call.secrets, undefined);
  for (const [job, expectedRunner] of [
    ['verify', kwfMainEventsFastRunner(defaultFallback)],
    ['decide', "${{ vars.RUNNER_LARGE_LABEL || 'ubuntu-latest' }}"],
  ]) {
    assert.equal(appGate.jobs[job]['timeout-minutes'], 8);
    assert.equal(appGate.jobs[job]['runs-on'], expectedRunner);
    const checkout = appGate.jobs[job].steps.find(step => step.name === 'Checkout code');
    assert.equal(checkout.uses, blacksmithCheckout);
    assert.equal(checkout.env?.BLACKSMITH_VM_ID, '');
  }

  // The trusted read is its own job, before any candidate checkout or package
  // install: it is the only job with the bundle tokens and the OIDC scope.
  const verify = appGate.jobs.verify;
  assert.deepEqual(verify.environment, { name: 'production-vercel-decision', deployment: false });
  assert.deepEqual(verify.permissions, { contents: 'read', 'id-token': 'write' });
  const verifySteps = verify.steps;
  const fingerprint = verifySteps.find(step => step.id === 'fingerprint');
  assert.ok(fingerprint, 'the decision fingerprints the stage workflow it compares against');
  assert.match(fingerprint.run, /scripts\/workflow-fingerprint\.mjs/);
  const stageSteps = workflow('stage-vercel-deployment').jobs.stage.steps;
  const stageFingerprint = stageSteps.find(step => step.id === 'fingerprint');
  assert.ok(stageFingerprint, 'the stage workflow stamps the deployed build');
  const fingerprintPaths = run => Array.from(run.matchAll(/--path\s+(\S+)/g), match => match[1]);
  const stagePaths = fingerprintPaths(stageFingerprint.run);
  assert.deepEqual(stagePaths, [
    '.github/workflows/stage-vercel-deployment.yml',
    '.github/workflows/install-vercel-cli.yml',
  ]);
  assert.deepEqual(fingerprintPaths(fingerprint.run), stagePaths);
  assert.match(fingerprint.run, /--ref "\$WORKFLOW_SHA"/);
  assert.equal(fingerprint.env.WORKFLOW_SHA, '${{ github.workflow_sha || github.sha }}');

  const checkout = verifySteps.find(step => step.name === 'Checkout code');
  assert.equal(checkout.with['fetch-depth'], 1);
  assert.equal(checkout.with['persist-credentials'], false);
  assert.equal(checkout.with['sparse-checkout-cone-mode'], false);

  const exchange = verifySteps.find(step => step.id === 'vercel_oidc');
  const live = verifySteps.find(step => step.id === 'live');
  assert.ok(exchange && live, 'the verify job exchanges a token and reads the serving commits');
  assert.equal(exchange.uses, './.github/actions/vercel-oidc-token');
  assert.equal(exchange.with['policy-id'], 'pol_3fbd6516-2427-4c5e-ba46-e43664562c71');
  assert.equal(exchange.if, undefined);
  assert.ok(verifySteps.indexOf(fingerprint) < verifySteps.indexOf(exchange));
  assert.ok(verifySteps.indexOf(exchange) < verifySteps.indexOf(live));
  assert.equal(live.env.WORKFLOW_FINGERPRINT, '${{ steps.fingerprint.outputs.sha }}');
  assert.match(live.run, /--workflow-sha "\$WORKFLOW_FINGERPRINT"/);
  assert.match(live.run, /no fingerprint for the running stage workflow/);

  // The policy is the only token source, and a failed exchange never falls
  // through to a stored secret.
  assert.equal(live.env.APP_TOKEN, '${{ steps.vercel_oidc.outputs.token }}');
  assert.equal(live.env.AI_GATEWAY_TOKEN, '${{ steps.vercel_oidc.outputs.token }}');
  assert.equal(live.env.APP_PROJECT_ID, '${{ vars.VERCEL_PROJECT_ID_APP }}');
  assert.equal(live.env.AI_GATEWAY_PROJECT_ID, '${{ vars.VERCEL_PROJECT_ID_AI_GATEWAY }}');
  assert.equal(live.env.TARGET_ENVIRONMENT, '${{ inputs.target_environment }}');
  assert.match(live.run, /node scripts\/vercel-live-commit\.mjs/);
  assert.doesNotMatch(live.run, /git checkout/);
  assert.match(live.run, /echo "app=\$app" >> "\$GITHUB_OUTPUT"/);
  assert.match(live.run, /echo "ai_gateway=\$ai_gateway" >> "\$GITHUB_OUTPUT"/);
  for (const step of verifySteps) {
    if (step === live) continue;
    assert.doesNotMatch(JSON.stringify(step), /secrets\.VERCEL/, step.name);
  }
  // The verify job never checks out the candidate or installs a package.
  for (const step of verifySteps) {
    assert.doesNotMatch(
      JSON.stringify(step),
      /pnpm\/action-setup|setup-node|pnpm --filter|git checkout --detach/,
      step.name
    );
  }

  // Candidate code runs in the second job, which holds no token permission and
  // no secret.
  const decideJob = appGate.jobs.decide;
  assert.equal(decideJob.needs, 'verify');
  assert.deepEqual(decideJob.permissions, { contents: 'read' });
  assert.equal(decideJob.environment, undefined);
  const steps = decideJob.steps;
  const candidate = steps.find(step => step.id === 'candidate');
  const decide = steps.find(step => step.id === 'decide');
  assert.ok(candidate && decide, 'the decide job checks out the candidate, then decides');
  for (const step of steps) {
    assert.doesNotMatch(
      JSON.stringify(step),
      /secrets\.|sts-bundle|id-token|VERCEL_APP_TOKEN|VERCEL_AI_GATEWAY_TOKEN/,
      step.name
    );
  }
  // Every step is best effort: a failure leaves the flags absent, which the
  // callers read as "stage", and the job never holds the release.
  for (const step of [...verifySteps, ...steps]) {
    assert.equal(step['continue-on-error'], true, step.name);
  }
  assert.ok(steps.indexOf(candidate) < steps.indexOf(decide));
  assert.equal(candidate.run, 'git checkout --detach "$SOURCE_SHA"');
  assert.equal(decide.env.CANDIDATE, '${{ steps.candidate.outcome }}');
  assert.equal(decide.env.LIVE_APP, '${{ needs.verify.outputs.app }}');
  assert.equal(decide.env.LIVE_AI_GATEWAY, '${{ needs.verify.outputs.ai_gateway }}');
  assert.equal(decide.env.LIVE_APP_REASON, '${{ needs.verify.outputs.app_reason }}');
  assert.equal(decide.env.LIVE_AI_GATEWAY_REASON, '${{ needs.verify.outputs.ai_gateway_reason }}');
  // The decision runs the detector-backed script for each role and writes the
  // reason for each app to the run summary.
  assert.match(decide.run, /node scripts\/vercel-app-decision\.mjs/);
  assert.match(decide.run, /--role "\$name" --live "\$live" --target "\$SOURCE_SHA"/);
  assert.match(decide.run, /GITHUB_STEP_SUMMARY/);
  assert.match(decide.run, /\.deploy/);
  assert.match(decide.run, /\.reason/);
  // Only an exact `false` skips.
  assert.match(decide.run, /if \[ "\$deploy" = "false" \]; then/);

  // The workflow states the token trust boundary, the environment that bounds
  // the reusable workflow's token, the two configuration changes the selector
  // cannot see, and the remedy for them.
  const decideSource = readFileSync(
    new URL('../.github/workflows/decide-vercel-apps.yml', import.meta.url),
    'utf8'
  );
  assert.match(decideSource, /trust boundary is Vercel deploy rights/);
  assert.match(decideSource, /deleted environment variable/);
  assert.match(decideSource, /Redeploy from the Vercel dashboard/);
  assert.doesNotMatch(decideSource, /force/i);

  // Each caller decides in its own job, beside the database gate. The Worker
  // deploy never waits for it; the record does, without gating on its result.
  for (const [deployment, environment, legs] of [
    [
      production,
      'production',
      [
        ['stage-app', 'app'],
        ['stage-ai-gateway', 'ai_gateway'],
      ],
    ],
  ]) {
    const decision = deployment.jobs['decide-apps'];
    assert.equal(decision.needs, 'check-changes');
    assert.match(decision.if, /should_deploy == 'true'/);
    assert.equal(decision.if.includes('force'), false);
    // The called verify job reads its bundle with an OIDC token; no other job in
    // the pipeline may request one.
    assert.deepEqual(decision.permissions, { contents: 'read', 'id-token': 'write' });
    const decisionCondition = decision.if.replace(/needs\.([\w-]+)\./g, 'needs["$1"].');
    const runsDecision = shouldDeploy =>
      runInNewContext(decisionCondition, {
        github: { repository: 'Kilo-Org/cloud', ref: 'refs/heads/main' },
        needs: { 'check-changes': { outputs: { should_deploy: shouldDeploy } } },
      });
    assert.equal(runsDecision('true'), true);
    assert.equal(runsDecision('false'), false);
    assert.equal(decision.uses, './.github/workflows/decide-vercel-apps.yml');
    assert.equal(decision.with.target_environment, environment);
    assert.equal(decision.with.source_sha, '${{ needs.check-changes.outputs.target_sha }}');
    assert.equal(decision.with.force, undefined);
    // A dispatch triggers the pipeline as on main: it cannot force an app.
    assert.equal(deployment.on.workflow_dispatch?.inputs, undefined);
    assert.equal(
      [deployment.jobs['deploy-workers'].needs].flat().includes('decide-apps'),
      false,
      `${environment} Worker deploy must not wait for the decision`
    );
    assert.ok(
      [deployment.jobs['record-deployment'].needs].flat().includes('decide-apps'),
      `${environment} record waits for the decision job`
    );

    for (const [id, output] of legs) {
      const job = deployment.jobs[id];
      assert.deepEqual(job.needs, [
        'check-changes',
        'decide-apps',
        'vercel-cli',
        'sync-vercel-env',
      ]);
      assert.ok(job.if.includes(`${output} != 'false'`), `${id} gates on ${output}`);
      assert.ok(job.if.includes('!cancelled()'), `${id} runs when the decision failed`);
      const condition = job.if.replace(/needs\.([\w-]+)\./g, 'needs["$1"].');
      const evaluate = (shouldDeploy, value, { cancelled = false } = {}) =>
        runInNewContext(condition, {
          github: { repository: 'Kilo-Org/cloud', ref: 'refs/heads/main' },
          cancelled: () => cancelled,
          needs: {
            'check-changes': { outputs: { should_deploy: shouldDeploy } },
            'decide-apps': value === undefined ? { outputs: {} } : { outputs: { [output]: value } },
            'sync-vercel-env': { result: 'skipped' },
          },
        });
      assert.equal(evaluate('true', 'true'), true, id);
      assert.equal(evaluate('true', 'false'), false, `${id} skips an unchanged app`);
      assert.equal(
        evaluate('true', undefined),
        true,
        `${id} stages when the decision gave nothing`
      );
      assert.equal(evaluate('true', '', { cancelled: true }), false, `${id} honours cancellation`);
      assert.equal(evaluate('false', undefined), false, id);
      assert.equal(evaluate('false', 'true'), false, `${id} runs only on a release`);
    }
  }

  // Only the deploy pipeline calls the decision workflow. A new caller would
  // also need its own OIDC grant and would have to fit the STS policy's pinned
  // environment and events.
  const callers = readdirSync(new URL('../.github/workflows/', import.meta.url))
    .filter(file => file.endsWith('.yml'))
    .filter(file =>
      readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8').includes(
        './.github/workflows/decide-vercel-apps.yml'
      )
    )
    .sort();
  assert.deepEqual(callers, ['deploy-production.yml']);
});

test('the decision step stages anything but an exact false', () => {
  // The decide step over a git repository whose serving commit is the candidate:
  // the decision says "inputs unchanged" for both apps and both skip; a decision
  // document without the field (a format change, or a failure the script did not
  // turn into an error) stages both.
  const step = appGate.jobs.decide.steps.find(candidate => candidate.id === 'decide');
  const directory = mkdtempSync(join(tmpdir(), 'decision-step-'));
  try {
    const scripts = join(directory, 'scripts');
    symlinkSync(fileURLToPath(new URL('.', import.meta.url)), scripts);
    const gitEnv = {
      GIT_AUTHOR_NAME: 'decision-step',
      GIT_AUTHOR_EMAIL: 'decision-step@example.com',
      GIT_COMMITTER_NAME: 'decision-step',
      GIT_COMMITTER_EMAIL: 'decision-step@example.com',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    };
    const git = (...args) =>
      execFileSync('git', args, {
        cwd: directory,
        encoding: 'utf8',
        env: { ...process.env, ...gitEnv },
      }).trim();
    git('init', '-q');
    writeFileSync(join(directory, 'README.md'), 'readme\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'one commit');
    const head = git('rev-parse', 'HEAD');

    const run = ({ node = '' } = {}) => {
      const bin = join(directory, 'bin');
      if (node) {
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(bin, 'node'), node, { mode: 0o755 });
      }
      const output = join(directory, 'output');
      const summary = join(directory, 'summary');
      writeFileSync(output, '');
      writeFileSync(summary, '');
      const result = spawnSync('bash', ['-e', '-c', step.run], {
        cwd: directory,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: node ? `${bin}:${process.env.PATH}` : process.env.PATH,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: summary,
          SOURCE_SHA: head,
          LIVE_APP: head,
          LIVE_AI_GATEWAY: head,
          LIVE_APP_REASON: '',
          LIVE_AI_GATEWAY_REASON: '',
          CANDIDATE: 'success',
        },
      });
      assert.equal(result.status, 0, result.stderr);
      return {
        outputs: Object.fromEntries(
          readFileSync(output, 'utf8')
            .trim()
            .split('\n')
            .map(line => line.split('='))
        ),
        summary: readFileSync(summary, 'utf8'),
      };
    };

    // No diff: both apps are unchanged, and the summary says why.
    const unchanged = run();
    assert.deepEqual(unchanged.outputs, { app: 'false', ai_gateway: 'false' });
    assert.match(unchanged.summary, /kilocode-app: skip \(inputs unchanged since/);

    // Only an exact `false` skips: a decision document without the field stages.
    const unreadable = run({
      node: '#!/usr/bin/env bash\necho \'{"deploy":null,"reason":"weird"}\'\n',
    });
    assert.deepEqual(unreadable.outputs, { app: 'true', ai_gateway: 'true' });
    assert.match(unreadable.summary, /kilocode-app: stage \(weird\)/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the serving read keeps warnings off stdout', () => {
  // Stdout of the selector is the commit; a warning written there would be read
  // as a serving commit. With no token, the step warns on stderr and publishes
  // empty outputs, which the decision reads as "stage".
  const step = appGate.jobs.verify.steps.find(candidate => candidate.id === 'live');
  const directory = mkdtempSync(join(tmpdir(), 'live-warning-'));
  try {
    const output = join(directory, 'output');
    const summary = join(directory, 'summary');
    writeFileSync(output, '');
    writeFileSync(summary, '');
    const result = spawnSync('bash', ['-e', '-c', step.run], {
      cwd: directory,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        TARGET_ENVIRONMENT: 'production',
        WORKFLOW_FINGERPRINT,
        VERCEL_ORG_ID: '',
        APP_PROJECT_ID: '',
        AI_GATEWAY_PROJECT_ID: '',
        APP_TOKEN: '',
        AI_GATEWAY_TOKEN: '',
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const outputs = Object.fromEntries(
      readFileSync(output, 'utf8')
        .trim()
        .split('\n')
        .map(line => line.split('='))
    );
    assert.equal(outputs.app, '');
    assert.equal(outputs.ai_gateway, '');
    assert.match(result.stderr, /::warning::kilocode-app has no project id or token/);
    assert.match(result.stderr, /::warning::kilocode-ai-gateway has no project id or token/);
    assert.doesNotMatch(result.stdout, /::warning::/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('sync-env-vars manages GitHub repo variables from manifest with no protected_keys and isolates Vercel drift policy', () => {
  const syncWf = workflow('sync-env-vars');
  const ghJob = syncWf.jobs['sync-github'];
  assert.equal(ghJob.with.kind, 'github-repo');
  assert.equal(ghJob.with.protected_keys, undefined);
  const githubManifest = load(
    readFileSync(new URL('../config/env/github.yaml', import.meta.url), 'utf8')
  );
  const declaredGithubVars = githubManifest.vars ?? {};
  const githubRepoProductionBindings = new Map();
  for (const [canonicalKey, entry] of Object.entries(declaredGithubVars)) {
    const productionValue = entry.production ?? entry.value;
    if (productionValue === undefined) continue;
    const bindings =
      entry.targets ?? (githubManifest.defaultTarget ? [githubManifest.defaultTarget] : []);
    for (const binding of bindings) {
      const target = typeof binding === 'string' ? binding : binding.target;
      if (target !== 'github:repo') continue;
      const only = typeof binding === 'string' ? undefined : binding.only;
      if (only && !only.includes('production')) continue;
      const resolvedKey =
        typeof binding === 'object' && binding.as !== undefined ? binding.as : canonicalKey;
      githubRepoProductionBindings.set(resolvedKey, {
        canonicalKey,
        productionValue,
      });
    }
  }
  for (const key of [
    'AWS_GITHUB_EGRESS_BAKE_BUCKET',
    'CLOUD_AGENT_RUNTIME_BUCKET',
    'CLOUD_AGENT_RUNTIME_R2_PARENT_ACCESS_KEY_ID',
    'DATABASE_CA',
    'DEPLOY_RECONCILER_PAUSED',
    'GCP_GITHUB_APP_RELAY_DEPLOY_SERVICE_ACCOUNT',
    'KWF_IOS_UPLOAD_SERVICE_ACCOUNT',
    'RUNNER_DEFAULT_LABEL',
    'RUNNER_MEDIUM_LABEL',
    'RUNNER_LARGE_LABEL',
    'VERCEL_FIREWALL_OIDC_POLICY_ID',
    'VERCEL_FIREWALL_PR_OIDC_POLICY_ID',
    'VERCEL_ORG_ID',
    'VERCEL_PROJECT_ID',
    'VERCEL_PROJECT_ID_AI_GATEWAY',
    'VERCEL_PROJECT_ID_AI_GATEWAY_SECURE_PROXY',
    'VERCEL_PROJECT_ID_APP',
    'VERCEL_PROJECT_ID_GLOBAL_APP',
    'VITE_POSTHOG_API_KEY',
  ]) {
    const binding = githubRepoProductionBindings.get(key);
    assert.ok(
      binding,
      `config/env/github.yaml must define a production binding targeting github:repo for ${key}`
    );
    assert.equal(declaredGithubVars[binding.canonicalKey].manual, undefined);
    assert.notEqual(binding.productionValue, undefined);
  }
  assert.doesNotMatch(String(ghJob.if), /ENV_SYNC_GITHUB_ENABLED/);
  assert.doesNotMatch(String(syncWf.jobs['sync-eas'].if), /ENV_SYNC_EAS_ENABLED/);
  assert.equal(ghJob.if.includes('vars.'), false);

  // Sweep every workflow-consumed repository variable; only explicitly optional/unprovisioned
  // switches are exempt from being declared in config/env/github.yaml.
  const unprovisionedWorkflowVars = new Set([
    'STS_WATCH_ALLOWED_TOKEN_IDS',
    'STS_WATCH_EXPECTED_SCRIPT_TAG',
    'STS_WATCH_ZONE_ID',
  ]);
  // Variables of a protected GitHub environment, which only an admin can set: a job in a missing
  // or auto-created environment gets no value and fails closed. They must never be repository
  // variables, because a repository value would reach such a job.
  const environmentWorkflowVars = new Set([
    ...Object.values(proxyEnvironmentInputs),
    'AWS_BYOC_RELEASE_BAKE_ROLE_ARN',
    'AWS_BYOC_RELEASE_PUBLISH_ROLE_ARN',
  ]);
  for (const key of environmentWorkflowVars) {
    assert.ok(!githubRepoProductionBindings.has(key), `${key} must not be a repository variable`);
  }
  const workflowDirUrl = new URL('../.github/workflows/', import.meta.url);
  for (const file of readdirSync(workflowDirUrl).filter(f => /\.ya?ml$/.test(f))) {
    const raw = readFileSync(new URL(file, workflowDirUrl), 'utf8');
    for (const match of raw.matchAll(/\bvars\.([A-Z0-9_]+)\b/g)) {
      const key = match[1];
      if (unprovisionedWorkflowVars.has(key) || environmentWorkflowVars.has(key)) continue;
      assert.ok(
        githubRepoProductionBindings.has(key),
        `${file} variable vars.${key} must have a production binding targeting github:repo in config/env/github.yaml`
      );
    }
  }
  const driftJob = syncWf.jobs['drift-vercel'];
  assert.equal(driftJob.with.mode, 'plan');
  assert.equal(driftJob.with.target_environment, 'production-vercel-env-drift');
  assert.match(String(driftJob.with.vercel_oidc_policy_id), /ENV_SYNC_VERCEL_DRIFT_OIDC_POLICY_ID/);
  assert.match(String(production.jobs['sync-vercel-env'].if), /has_env_manifest == 'true'/);
  // Secure-proxy manual deploys reconcile their own Vercel target before staging.
  assert.equal(
    secureProxy.jobs['sync-vercel-env'].with.target,
    'vercel:kilocode-ai-gateway-secure-proxy'
  );
  assert.equal(
    secureProxy.jobs['sync-vercel-env'].with.target_environment,
    'production-vercel-env-sync'
  );
  assert.ok(secureProxy.jobs['stage-secure-proxy'].needs.includes('sync-vercel-env'));
  // Dedicated least-privilege EAS reconciliation workload (never reuse ci-kilo-app-release).
  assert.equal(syncWf.jobs['sync-eas'].with.sts_workload, 'ci-eas-env-sync');

  // Verify reusable-workflow caller/callee input contracts match declarations.
  const validateWf = workflow('validate-env-vars');
  const reconcileWf = workflow('reconcile-env-vars');
  for (const [name, steps] of [
    ['validate-env-vars', validateWf.jobs.validate.steps],
    ['reconcile-env-vars', reconcileWf.jobs['prepare-engine'].steps],
  ]) {
    assert.equal(
      steps.some(step => (step.uses ?? '').startsWith('pnpm/action-setup@')),
      false,
      `${name} must avoid third-party pnpm/action-setup so strict-allowlist sibling repos can call it`
    );
    const setupPnpmStep = steps.find(step => step.name === 'Setup pnpm');
    assert.ok(setupPnpmStep?.run, `${name} must bootstrap pnpm via shell step`);
    assert.match(setupPnpmStep.run, /"\$pkg_mgr" != pnpm@\*/);
    if (name === 'validate-env-vars') {
      assert.match(setupPnpmStep.run, /export COREPACK_HOME="\$\{RUNNER_TEMP\}\/corepack"/);
      assert.match(setupPnpmStep.run, /mkdir -p "\$COREPACK_HOME"/);
    }
  }
  const declaredValidateInputs = new Set(Object.keys(validateWf.on.workflow_call.inputs));
  for (const key of Object.keys(syncWf.jobs.validate.with)) {
    assert.ok(
      declaredValidateInputs.has(key),
      `sync-env-vars validate passes undeclared input '${key}'`
    );
  }
  const declaredReconcileInputs = new Set(Object.keys(reconcileWf.on.workflow_call.inputs));
  for (const jobName of ['sync-github', 'sync-eas', 'drift-vercel']) {
    for (const key of Object.keys(syncWf.jobs[jobName].with)) {
      assert.ok(
        declaredReconcileInputs.has(key),
        `sync-env-vars ${jobName} passes undeclared input '${key}'`
      );
    }
  }
  for (const key of Object.keys(production.jobs['sync-vercel-env'].with)) {
    assert.ok(
      declaredReconcileInputs.has(key),
      `deploy-production sync-vercel-env passes undeclared input '${key}'`
    );
  }

  // Verify composite action input contracts and OIDC scrub in reconcile-env-vars.yml.
  const actionInputs = name =>
    new Set(
      Object.keys(
        load(
          readFileSync(new URL(`../.github/actions/${name}/action.yml`, import.meta.url), 'utf8')
        ).inputs
      )
    );
  const reconcileSteps = reconcileWf.jobs.reconcile.steps;
  for (const [stepId, actionName] of [
    ['gh-token', 'sts-github-app-token'],
    ['vercel-token', 'vercel-oidc-token'],
    ['eas-bundle', 'sts-bundle'],
  ]) {
    const step = reconcileSteps.find(s => s.id === stepId);
    assert.ok(step, `reconcile-env-vars must define step id '${stepId}'`);
    const allowed = actionInputs(actionName);
    for (const key of Object.keys(step.with)) {
      assert.ok(
        allowed.has(key),
        `reconcile step '${stepId}' passes undeclared input '${key}' to ${actionName}`
      );
    }
  }
  const runStep = reconcileSteps.find(s => s.name === 'Run remote env reconciliation');
  assert.ok(runStep, 'Run remote env reconciliation step must exist');
  assert.equal(runStep.env.GITHUB_TOKEN, '${{ steps.gh-token.outputs.token }}');
  assert.match(runStep.run, /unset ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL/);
  assert.match(runStep.run, /--manifest "\$MANIFEST_PATH"/);
  assert.doesNotMatch(runStep.run, /--manifest "target-repo\//);
  const bundleStep = reconcileSteps.find(s => s.id === 'eas-bundle');
  const secretStep = reconcileSteps[reconcileSteps.indexOf(runStep) + 1];
  assert.equal(secretStep.name, 'Reconcile EAS build secrets');
  assert.match(secretStep.if, /env\.SYNC_EAS_BUILD_SECRETS == 'true'/);
  assert.match(
    reconcileWf.env.SYNC_EAS_BUILD_SECRETS,
    /inputs.kind == 'eas' && github.repository == 'Kilo-Org\/cloud' && inputs.sts_workload == 'ci-eas-env-sync'/
  );
  assert.equal(runStep.env.SENTRY_AUTH_TOKEN, undefined);
  for (const [mode, expectedKeys, expectedSentry] of [
    ['plan', ['EXPO_TOKEN'], ''],
    ['apply', ['EXPO_TOKEN', 'SENTRY_AUTH_TOKEN'], 'test-sentry'],
  ]) {
    const context = {
      inputs: { mode, sts_bundle_key: 'EXPO_TOKEN' },
      env: { SYNC_EAS_BUILD_SECRETS: 'true' },
      steps: { 'eas-bundle': { outputs: { SENTRY_AUTH_TOKEN: 'test-sentry' } } },
    };
    const evaluate = expression =>
      runInNewContext(
        expression
          .replace(/^\$\{\{\s*|\s*\}\}$/g, '')
          .replace('steps.eas-bundle.', 'steps["eas-bundle"].'),
        context
      );
    assert.deepEqual(
      bundleStep.with.secrets.trim().split('\n').map(evaluate).filter(Boolean),
      expectedKeys
    );
    assert.equal(evaluate(secretStep.env.SENTRY_AUTH_TOKEN), expectedSentry);
  }
  assert.equal(secretStep.env.EXPO_TOKEN, '${{ steps.eas-bundle.outputs[inputs.sts_bundle_key] }}');
  assert.match(secretStep.run, /unset ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL/);
  assert.match(secretStep.run, /node "\$RUNNER_TEMP\/engine\/scripts\/sync-eas-secrets\.mjs"/);
  assert.match(
    reconcileWf.jobs['prepare-engine'].steps.find(s => s.id === 'pack').run,
    /scripts\/sync-eas-secrets\.mjs/
  );
  assert.match(
    reconcileWf.jobs['prepare-engine'].steps.find(s => s.id === 'pack').run,
    /services\/sts\/policy/,
    'reconcile-env-vars prepare-engine must pack trusted services/sts/policy into the verified engine artifact'
  );

  // validate-env-vars and reconcile-env-vars must load STS secret names from the trusted
  // Kilo-Org/cloud engine checkout, never from the untrusted target-repo checkout.
  const validateRun = validateWf.jobs.validate.steps.find(
    s => s.name === 'Validate manifest, secret-leak guardrails, and tracked files'
  ).run;
  assert.match(validateRun, /--sts-policy-dir "\$trusted_sts_policy_dir"/);
  assert.match(validateRun, /trusted_sts_policy_dir="\$PWD\/engine\/services\/sts\/policy"/);
  assert.doesNotMatch(validateRun, /target_root\/services\/sts\/policy/);
  const targetsStep = reconcileSteps.find(s => s.id === 'targets');
  assert.match(targetsStep.run, /--sts-policy-dir "\$RUNNER_TEMP\/engine\/services\/sts\/policy"/);
  assert.doesNotMatch(targetsStep.run, /target-repo\/services\/sts\/policy/);
  assert.match(runStep.run, /--sts-policy-dir "\$RUNNER_TEMP\/engine\/services\/sts\/policy"/);
  assert.doesNotMatch(runStep.run, /target-repo\/services\/sts\/policy/);

  // reconcile-env-vars must validate source_sha format in prepare-engine and unconditionally verify
  // source_sha is an ancestor of origin/main in reconcile BEFORE any OIDC token mint, regardless
  // of event_name (push, schedule, workflow_dispatch, workflow_run).
  const validateInputsStep = reconcileWf.jobs['prepare-engine'].steps.find(
    s => s.name === 'Validate reconciliation inputs'
  );
  assert.equal(validateInputsStep.env.SOURCE_SHA, '${{ inputs.source_sha }}');
  assert.match(validateInputsStep.run, /SOURCE_SHA.*\^\[0-9a-f\]\{40\}\$/);
  const provenanceIndex = reconcileSteps.findIndex(
    s => s.name === 'Verify target source_sha provenance on main'
  );
  const firstMintIndex = reconcileSteps.findIndex(s =>
    ['gh-token', 'vercel-token', 'eas-bundle'].includes(s.id)
  );
  assert.ok(
    provenanceIndex >= 0 && provenanceIndex < firstMintIndex,
    'target source_sha main-branch provenance check must run before any OIDC mint'
  );
  const provenanceStep = reconcileSteps[provenanceIndex];
  assert.equal(
    provenanceStep.if,
    undefined,
    'target source_sha provenance check must run unconditionally on every event and mode'
  );
  assert.match(
    provenanceStep.run,
    /git -C target-repo merge-base --is-ancestor "\$TARGET_SHA" "\$live_main"/
  );
});

test('env validation workflows sparse-checkout only the manifests and engine files they read', () => {
  const syncWf = workflow('sync-env-vars');
  const detectJob = syncWf.jobs['detect-manifest'];
  const detectCheckouts = detectJob.steps.filter(step =>
    String(step.uses ?? '').includes('/checkout@')
  );
  assert.equal(detectCheckouts.length, 1);
  const detectCheckout = detectCheckouts[0];
  assert.equal(detectCheckout.uses, blacksmithCheckout);
  assert.deepEqual(detectCheckout.with, {
    'persist-credentials': false,
    filter: 'blob:none',
    'sparse-checkout-cone-mode': false,
    'sparse-checkout': '/config/env\n/config/env/\n',
  });
  const detectScript = detectJob.steps.find(
    step => step.name === 'Detect config/env manifest files'
  ).run;
  assert.match(detectScript, /\[ -d config\/env \]/);
  assert.match(detectScript, /-name '\*\.yaml' -o -name '\*\.yml'/);
  assert.match(detectScript, /has_manifest=true/);
  assert.match(detectScript, /has_manifest=false/);

  const validateWf = workflow('validate-env-vars');
  const validateSteps = validateWf.jobs.validate.steps;
  const engineCheckout = validateSteps.find(
    step => step.name === 'Checkout trusted env-config engine'
  );
  const targetCheckout = validateSteps.find(
    step => step.name === 'Checkout target repository as data'
  );
  assert.ok(engineCheckout, 'validate-env-vars must check out the trusted engine');
  assert.ok(targetCheckout, 'validate-env-vars must check out the target repository as data');
  assert.equal(engineCheckout.uses, blacksmithCheckout);
  assert.deepEqual(engineCheckout.with, {
    repository: 'Kilo-Org/cloud',
    ref: '${{ inputs.engine_ref }}',
    path: 'engine',
    'fetch-depth': 1,
    'persist-credentials': false,
    filter: 'blob:none',
    'sparse-checkout-cone-mode': false,
    'sparse-checkout':
      [
        '/.nvmrc',
        '/package.json',
        '/pnpm-lock.yaml',
        '/pnpm-workspace.yaml',
        '/patches/',
        '/packages/env-config/',
        '/services/sts/policy/',
        '/**/package.json',
      ].join('\n') + '\n',
  });
  assert.match(
    engineCheckout.with['sparse-checkout'],
    /^\/services\/sts\/policy\/$/m,
    'trusted engine must include every STS policy file for the secret-leak guard'
  );
  assert.match(
    engineCheckout.with['sparse-checkout'],
    /^\/\*\*\/package\.json$/m,
    'pnpm frozen-lockfile install must see every workspace package manifest'
  );
  assert.equal(targetCheckout.uses, blacksmithCheckout);
  assert.deepEqual(targetCheckout.with, {
    ref: '${{ inputs.source_sha || github.sha }}',
    path: 'target-repo',
    'fetch-depth': 1,
    'persist-credentials': false,
    filter: 'blob:none',
    'sparse-checkout-cone-mode': false,
    'sparse-checkout':
      [
        '/${{ inputs.manifest_path }}',
        '/${{ inputs.manifest_path }}/',
        "${{ inputs.docs_path != '' && format('/{0}', inputs.docs_path) || '' }}",
        '/**/wrangler*.jsonc',
        '/wrangler*.jsonc',
        '/**/wrangler*.json',
        '/wrangler*.json',
        '/**/wrangler*.toml',
        '/wrangler*.toml',
      ].join('\n') + '\n',
  });
});

test('reconcile-env-vars source_sha provenance step refuses non-main commits and accepts main ancestors', t => {
  const reconcileWf = workflow('reconcile-env-vars');
  const provenanceStep = reconcileWf.jobs.reconcile.steps.find(
    s => s.name === 'Verify target source_sha provenance on main'
  );
  const dir = mkdtempSync(join(tmpdir(), 'reconcile-provenance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const remote = join(dir, 'remote.git');
  const repo = join(dir, 'target-repo');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  execFileSync('git', ['-C', remote, 'config', 'uploadpack.allowfilter', 'true']);
  execFileSync('git', ['clone', '-q', remote, repo]);
  const git = (...args) =>
    execFileSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      },
    }).trim();
  git('checkout', '-qb', 'main');
  writeFileSync(join(repo, 'a.txt'), 'v1\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'main 1');
  const mainOld = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'a.txt'), 'v2\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'main 2');
  git('push', '-q', 'origin', 'main');
  git('checkout', '-qb', 'evil-branch', mainOld);
  writeFileSync(join(repo, 'a.txt'), 'evil\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'non-main commit');
  const evilSha = git('rev-parse', 'HEAD');

  const runProvenance = targetSha =>
    spawnSync('bash', ['-eo', 'pipefail', '-c', provenanceStep.run], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        GH_TOKEN: 'dummy-token',
        TARGET_SHA: targetSha,
      },
    });

  // Non-main commit checked out into target-repo must be rejected.
  const evilResult = runProvenance(evilSha);
  assert.equal(evilResult.status, 1);
  assert.match(evilResult.stderr, /not an ancestor of origin\/main/);

  // Non-SHA input must be rejected.
  const badShaResult = runProvenance('refs/heads/evil-branch');
  assert.equal(badShaResult.status, 1);
  assert.match(badShaResult.stderr, /must be a 40-hex commit SHA/);

  // Historical main ancestor checked out into target-repo must be accepted.
  git('checkout', '-q', mainOld);
  const okResult = runProvenance(mainOld);
  assert.equal(okResult.status, 0, okResult.stderr);
});

test('reconcile-env-vars skips a superseded automatic push apply and still fails closed on errors', t => {
  const reconcileWf = workflow('reconcile-env-vars');
  const steps = reconcileWf.jobs.reconcile.steps;
  const freshnessIndex = steps.findIndex(s => s.id === 'freshness');
  assert.ok(freshnessIndex >= 0, 'freshness step must exist');
  const freshness = steps[freshnessIndex];
  assert.equal(freshness.if, "inputs.mode == 'apply' && github.event_name == 'push'");
  // Every step after freshness that could mint OIDC or apply must skip on supersession.
  for (const step of steps.slice(freshnessIndex + 1)) {
    assert.match(
      String(step.if),
      /steps\.freshness\.outputs\.superseded != 'true'/,
      `${step.name ?? step.uses}: must skip a superseded automatic apply`
    );
  }

  const dir = mkdtempSync(join(tmpdir(), 'reconcile-freshness-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const remote = join(dir, 'remote.git');
  const repo = join(dir, 'target-repo');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  execFileSync('git', ['-C', remote, 'config', 'uploadpack.allowfilter', 'true']);
  execFileSync('git', ['clone', '-q', remote, repo]);
  const git = (...args) =>
    execFileSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      },
    }).trim();
  git('checkout', '-qb', 'main');
  mkdirSync(join(repo, 'config/env'), { recursive: true });
  writeFileSync(join(repo, 'config/env/manifest.yaml'), 'v1\n');
  writeFileSync(join(repo, 'README.md'), 'one\n');
  git('add', '-A');
  git('commit', '-qm', 'main 1');
  const target = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'README.md'), 'two\n');
  git('add', '-A');
  git('commit', '-qm', 'docs only');
  const docsOnly = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'config/env/manifest.yaml'), 'v2\n');
  git('add', '-A');
  git('commit', '-qm', 'manifest change');
  const manifestMoved = git('rev-parse', 'HEAD');

  const fetchMain = sha => {
    git('update-ref', 'refs/remotes/origin/main', sha);
  };
  const runFreshness = (targetSha, output) =>
    spawnSync('bash', ['-eo', 'pipefail', '-c', freshness.run], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        INPUTS_MODE: 'apply',
        PATH: process.env.PATH,
        GITHUB_OUTPUT: output,
        TARGET_SHA: targetSha,
        MANIFEST_PATH: 'config/env',
        SYNC_EAS_BUILD_SECRETS: 'false',
      },
    });

  // A newer main commit modifying the manifest supersedes the stale push apply:
  // the step exits 0 with a notice and a superseded output, never an error.
  fetchMain(manifestMoved);
  const supersededOut = join(dir, 'out-superseded');
  writeFileSync(supersededOut, '');
  const supersededResult = runFreshness(target, supersededOut);
  assert.equal(supersededResult.status, 0, supersededResult.stderr);
  assert.match(supersededResult.stdout, /::notice::Skipping superseded automatic push apply/);
  assert.equal(readFileSync(supersededOut, 'utf8').trim(), 'superseded=true');

  // A newer main commit outside the manifest keeps the apply runnable.
  fetchMain(docsOnly);
  const freshOut = join(dir, 'out-fresh');
  writeFileSync(freshOut, '');
  const freshResult = runFreshness(target, freshOut);
  assert.equal(freshResult.status, 0, freshResult.stderr);
  assert.equal(readFileSync(freshOut, 'utf8').trim(), '');

  // A push apply at live main needs no freshness check result.
  fetchMain(target);
  const liveOut = join(dir, 'out-live');
  writeFileSync(liveOut, '');
  const liveResult = runFreshness(target, liveOut);
  assert.equal(liveResult.status, 0, liveResult.stderr);
  assert.equal(readFileSync(liveOut, 'utf8').trim(), '');

  // A git error (for example an invalid SHA) still fails closed.
  fetchMain(manifestMoved);
  const brokenOut = join(dir, 'out-broken');
  writeFileSync(brokenOut, '');
  const brokenResult = runFreshness('f'.repeat(40), brokenOut);
  assert.notEqual(brokenResult.status, 0);
  assert.match(brokenResult.stderr, /Could not verify manifest freshness/);
  assert.equal(readFileSync(brokenOut, 'utf8').trim(), '');
});

test('reconcile-env-vars checkouts are minimal blobless sparse checkouts of their required inputs', () => {
  const reconcileWf = workflow('reconcile-env-vars');
  const prepareSteps = reconcileWf.jobs['prepare-engine'].steps;
  const engineCheckout = prepareSteps.find(step => step.name === 'Checkout engine at pinned SHA');
  assert.ok(engineCheckout, 'prepare-engine must check out the pinned engine');
  assert.equal(engineCheckout.uses, blacksmithCheckout);
  assert.equal(engineCheckout.with.repository, 'Kilo-Org/cloud');
  assert.equal(engineCheckout.with.ref, '${{ inputs.engine_ref }}');
  assert.equal(engineCheckout.with.path, 'engine');
  assert.equal(engineCheckout.with.filter, 'blob:none');
  assert.equal(engineCheckout.with['persist-credentials'], false);
  assert.equal(engineCheckout.with['sparse-checkout-cone-mode'], false);
  const enginePaths = engineCheckout.with['sparse-checkout'].trim().split('\n');
  assert.deepEqual(enginePaths, [
    '/.nvmrc',
    '/package.json',
    '/pnpm-lock.yaml',
    '/pnpm-workspace.yaml',
    '/patches/',
    '/**/package.json',
    '/packages/env-config/',
    '/services/sts/policy/',
    '/scripts/sync-eas-secrets.mjs',
  ]);
  const packRun = prepareSteps.find(step => step.id === 'pack')?.run ?? '';
  assert.match(packRun, /packages\/env-config/);
  assert.match(packRun, /services\/sts\/policy/);
  assert.match(packRun, /scripts\/sync-eas-secrets\.mjs/);
  assert.ok(
    enginePaths.includes('/package.json'),
    'engine checkout must include the packed root manifest'
  );

  const targetCheckout = reconcileWf.jobs.reconcile.steps.find(
    step => step.name === 'Checkout target repo manifest (read-only)'
  );
  assert.ok(targetCheckout, 'reconcile must check out the target repo manifest');
  assert.equal(targetCheckout.uses, blacksmithCheckout);
  assert.equal(targetCheckout.with.ref, '${{ inputs.source_sha || github.sha }}');
  assert.equal(targetCheckout.with.path, 'target-repo');
  // Full history and blobless trees are required for the provenance and manifest freshness diffs.
  assert.equal(targetCheckout.with['fetch-depth'], 0);
  assert.equal(targetCheckout.with.filter, 'blob:none');
  assert.equal(targetCheckout.with['persist-credentials'], false);
  assert.equal(targetCheckout.with['sparse-checkout-cone-mode'], false);
  assert.deepEqual(targetCheckout.with['sparse-checkout'].trim().split('\n'), [
    '/${{ inputs.manifest_path }}',
    '/${{ inputs.manifest_path }}/',
  ]);
});

test('a failed sync-vercel-env blocks both Vercel stage jobs and record-deployment', () => {
  const record = production.jobs['record-deployment'];
  assert.ok(record.needs.includes('sync-vercel-env'));
  const condition = record.if
    .replace(/^\$\{\{\s*|\s*\}\}$/g, '')
    .replace(/needs\.([\w-]+)\./g, 'needs["$1"].');
  const baseNeeds = {
    'check-changes': { outputs: { should_deploy: 'true' } },
    'db-gate': { result: 'success' },
    'firewall-gate': { result: 'success' },
    'sync-vercel-env': { result: 'failure' },
    'stage-app': { result: 'skipped' },
    'stage-ai-gateway': { result: 'skipped' },
    'promote-app': { result: 'skipped' },
    'promote-ai-gateway': { result: 'skipped' },
    'deploy-github-app-relay': { result: 'skipped' },
    'deploy-github-egress': { result: 'skipped' },
    'deploy-workers': { result: 'success' },
  };
  assert.equal(
    runInNewContext(condition, {
      github: { repository: 'Kilo-Org/cloud' },
      cancelled: () => false,
      needs: baseNeeds,
    }),
    false
  );
  assert.equal(
    runInNewContext(condition, {
      github: { repository: 'Kilo-Org/cloud' },
      cancelled: () => false,
      needs: { ...baseNeeds, 'sync-vercel-env': { result: 'skipped' } },
    }),
    true
  );
});

test('a skipped Vercel leg still records the release and a failed one does not', () => {
  const condition = job => {
    const body = job.if.replace(/^\$\{\{|\}\}$/g, '').replace(/needs\.([\w-]+)\./g, 'needs["$1"].');
    return /\b(always|cancelled|failure|success)\(/.test(body) ? body : `success() && (${body})`;
  };
  const run = (job, results, cancelled = false) => {
    const needs = Object.fromEntries(
      job.needs.map(id => [
        id,
        {
          result: results[id] ?? 'success',
          outputs: { should_deploy: results.should_deploy ?? 'true' },
        },
      ])
    );
    return runInNewContext(condition(job), {
      needs,
      github: { repository: 'Kilo-Org/cloud' },
      cancelled: () => cancelled,
      success: () => Object.values(needs).every(dependency => dependency.result === 'success'),
    });
  };

  const productionRecord = production.jobs['record-deployment'];
  assert.equal(run(productionRecord, {}), true, 'a fully deployed release records');
  for (const skipped of [
    { 'stage-app': 'skipped', 'promote-app': 'skipped' },
    { 'stage-ai-gateway': 'skipped', 'promote-ai-gateway': 'skipped' },
    {
      'stage-app': 'skipped',
      'promote-app': 'skipped',
      'stage-ai-gateway': 'skipped',
      'promote-ai-gateway': 'skipped',
    },
    { 'deploy-github-app-relay': 'skipped' },
    { 'deploy-github-egress': 'skipped' },
  ]) {
    assert.equal(
      run(productionRecord, skipped),
      true,
      `an unchanged app must not hold the release record: ${JSON.stringify(skipped)}`
    );
  }
  for (const failure of [
    { 'stage-app': 'failure' },
    { 'promote-app': 'failure' },
    { 'stage-app': 'success', 'promote-app': 'skipped' },
    { 'stage-app': 'skipped', 'promote-app': 'success' },
    { 'stage-ai-gateway': 'failure' },
    { 'promote-ai-gateway': 'failure' },
    { 'stage-ai-gateway': 'success', 'promote-ai-gateway': 'skipped' },
    { 'stage-ai-gateway': 'skipped', 'promote-ai-gateway': 'success' },
    { 'deploy-workers': 'failure' },
    { 'deploy-github-app-relay': 'failure' },
    { 'deploy-github-egress': 'failure' },
    { 'db-gate': 'failure' },
    { should_deploy: 'false' },
  ]) {
    assert.equal(
      run(productionRecord, failure),
      false,
      `a failed or unpromoted leg must not record the release: ${JSON.stringify(failure)}`
    );
  }
  assert.equal(run(productionRecord, {}, true), false, 'a cancelled run');
  // The decision is advisory: its failure stages the apps, and the release that
  // then happens still records.
  assert.ok(productionRecord.needs.includes('decide-apps'));
  assert.equal(
    run(productionRecord, { 'decide-apps': 'failure' }),
    true,
    'a failed decision does not block the record'
  );
});

test('one direct database gate: production holds the credential only', () => {
  const dbGateInstall =
    "pnpm install --frozen-lockfile --filter '@kilocode/db...' --filter kilocode-monorepo";
  // The deploy gate narrows its install to the workspace set the CI drizzle
  // check already proves: the probe and drizzle-kit both resolve there.
  const ciDrizzleInstall = ci.jobs['drizzle-check'].steps.find(
    step => step.name === 'Install dependencies'
  ).run;
  assert.equal(dbGateInstall, ciDrizzleInstall);

  // Production keeps one db-gate job that reads the credential only from its STS lease.
  const productionDbJobs = Object.keys(production.jobs).filter(
    job =>
      !production.jobs[job].uses &&
      (production.jobs[job].env?.POSTGRES_URL ||
        production.jobs[job].steps?.some(step => step.env?.POSTGRES_URL))
  );
  assert.deepEqual(productionDbJobs, ['db-gate'], 'production must gate the database with one job');
  const productionGate = production.jobs['db-gate'];
  assert.equal(productionGate.environment, 'production');
  assert.equal(productionGate['timeout-minutes'], 30);
  assert.deepEqual(productionGate.permissions, {
    actions: 'read',
    contents: 'read',
    'id-token': 'write',
  });
  assert.equal(productionGate.env.DATABASE_CA, '${{ vars.DATABASE_CA }}');
  assert.equal(
    productionGate.env.POSTGRES_URL,
    undefined,
    'POSTGRES_URL is scoped to DB steps only'
  );
  const productionSteps = productionGate.steps;
  const productionCheckouts = productionSteps.filter(step => step.uses === blacksmithCheckout);
  assert.equal(productionCheckouts.length, 3);
  const [trustedGateCheckout, productionCheckout, freshGateCheckout] = productionCheckouts;
  assert.deepEqual(freshGateCheckout, trustedGateCheckout);
  assert.equal(trustedGateCheckout.name, 'Checkout trusted deploy gate reader');
  assert.equal(trustedGateCheckout.if, DEPLOY_GATE_NONLEGACY_IF);
  assert.equal(trustedGateCheckout.with.ref, '${{ github.sha }}');
  assert.equal(trustedGateCheckout.with.path, '.deploy-gate-trusted');
  assert.equal(trustedGateCheckout.with['fetch-depth'], 0);
  assert.equal(trustedGateCheckout.with['persist-credentials'], false);
  const installs = productionSteps.filter(step => step.run?.startsWith('pnpm install'));
  assert.equal(installs.length, 2);
  for (const gate of ['legacy', 'on']) {
    const active = installs.filter(step =>
      evaluateExpression(step.if.slice(3, -2), {
        steps: { deploy_gate_mode: { outputs: { gate } } },
      })
    );
    assert.deepEqual(
      active.map(step => step.run),
      [gate === 'legacy' ? dbGateInstall : dbGateInstall + ' --ignore-scripts --ignore-pnpmfile']
    );
    assert.ok(productionSteps.indexOf(active[0]) < gatePairs(productionGate)[1].checkoutIndex);
  }
  assert.equal(productionCheckout.with.ref, '${{ needs.check-changes.outputs.target_sha }}');
  assert.equal(productionCheckout.with.lfs, undefined, 'production db-gate checkout skips LFS');
  const productionIssue = productionSteps.findIndex(
    step => step.uses === './.github/actions/sts-db-lease' && step.with?.mode !== 'revoke'
  );
  const productionRevoke = productionSteps.findIndex(
    step => step.uses === './.github/actions/sts-db-lease' && step.with?.mode === 'revoke'
  );
  const productionStartup = productionSteps.findIndex(
    step => step.name === 'Check production DB startup path'
  );
  const productionMigrate = productionSteps.findIndex(
    step => step.name === 'Run Drizzle migrations'
  );
  const productionInstall = productionSteps.findIndex(step => step.run === dbGateInstall);
  assert.ok(
    productionInstall < productionIssue &&
      productionIssue < productionStartup &&
      productionStartup < productionMigrate &&
      productionMigrate < productionRevoke
  );
  assert.equal(productionSteps[productionIssue].if, undefined);
  assert.equal(productionSteps[productionIssue].with.target, 'app');
  assert.equal(productionSteps[productionIssue].with['sts-url'], 'https://sts.kilo-sts.dev');
  assert.equal(
    productionSteps[productionRevoke].if,
    "always() && steps.db-lease.outputs.LEASE_ID != ''"
  );
  const expectedUrlExpr = '${{ steps.db-lease.outputs.DATABASE_URL }}';
  assert.equal(productionSteps[productionStartup].env.POSTGRES_URL, expectedUrlExpr);
  assert.equal(productionSteps[productionMigrate].env.POSTGRES_URL, expectedUrlExpr);
  assert.match(productionSteps[productionStartup].run, /scripts\/check-production-db-startup\.ts/);
  assert.equal(
    productionSteps[productionMigrate].run,
    'NODE_ENV=production pnpm run drizzle migrate'
  );
  assert.equal(productionSteps[productionMigrate].if, undefined);
  assert.equal(
    productionSteps.some(step => /migration proxy/.test(step.name ?? '')),
    false,
    'production has no proxy path'
  );

  // Counterweight to the skipped LFS above: the web build validates the
  // kilo-anim LFS pointer with CI_VERIFY_LFS_POINTER instead of downloading it.
  const buildCheckout = ci.jobs['build'].steps.find(step =>
    step.uses?.startsWith('useblacksmith/checkout@')
  );
  assert.equal(buildCheckout.with.lfs, false, 'the web build checkout skips LFS objects');
  assert.equal(ci.jobs['build'].env.CI_VERIFY_LFS_POINTER, '1');

  for (const job of ['promote-app', 'promote-ai-gateway', 'deploy-workers', 'record-deployment']) {
    assert.ok(production.jobs[job].needs.includes('db-gate'), `${job} must wait for db-gate`);
  }
  // Both jobs name every needed result, so a skipped gate cannot skip the Worker deploy or
  // the release record through the join (actions/runner#2205).
  for (const job of ['deploy-workers', 'record-deployment']) {
    const condition = production.jobs[job].if;
    assert.match(condition, /!cancelled\(\)/, `${job} must not inherit a skip`);
    assert.match(
      condition,
      /needs\.check-changes\.outputs\.should_deploy == 'true'/,
      `${job} names the deploy guard`
    );
    assert.match(condition, /needs\.db-gate\.result == 'success'/, `${job} names the gate result`);
  }
  assert.match(production.jobs['deploy-workers'].if, /needs\.detect-workers\.result == 'success'/);
});

test('every Worker deploy job retries a failed dependency install at most three times', () => {
  // A registry download that fails on the runner leaves a lifecycle script (the
  // workerd postinstall) failed, and a plain rerun repeats that script. A flake
  // then passes on a later attempt, while a real failure still ends the job.
  const dir = mkdtempSync(join(tmpdir(), 'install-retry-'));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'pnpm'),
      '#!/usr/bin/env bash\nprintf x >> "$CALLS"\n[ "$(wc -c < "$CALLS")" -gt "$FAILURES" ]\n',
      { mode: 0o755 }
    );
    writeFileSync(join(bin, 'sleep'), '#!/usr/bin/env bash\necho "$1" >> "$SLEEPS"\n', {
      mode: 0o755,
    });
    const installRuns = [];
    for (const job of WORKER_DEPLOY_JOBS) {
      installRuns.push(
        ...workers.jobs[job].steps.filter(step => (step.run ?? '').includes('pnpm install'))
      );
    }
    for (const file of [
      'deploy-sts',
      'deploy-uts',
      'deploy-uts-feed',
      'deploy-audit-relay',
      'deploy-internal-read-proxy',
      'deploy-cloud-agent-next',
    ]) {
      for (const { steps } of Object.values(workflow(file).jobs)) {
        installRuns.push(...steps.filter(step => (step.run ?? '').includes('pnpm install')));
      }
    }
    assert.equal(installRuns.length, 16);

    for (const { run } of installRuns) {
      for (const [failures, status, calls, sleeps] of [
        [0, 0, 1, ''],
        [2, 0, 3, '20\n40\n'],
        [3, 1, 3, '20\n40\n'],
      ]) {
        const callsFile = join(dir, 'calls');
        const sleepsFile = join(dir, 'sleeps');
        writeFileSync(callsFile, '');
        writeFileSync(sleepsFile, '');
        const result = spawnSync('bash', ['-e', '-c', run], {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            CALLS: callsFile,
            SLEEPS: sleepsFile,
            FAILURES: String(failures),
          },
        });
        assert.equal(result.status, status, `${failures} failures: ${result.stderr}`);
        assert.equal(readFileSync(callsFile, 'utf8').length, calls, `${failures} failures`);
        assert.equal(readFileSync(sleepsFile, 'utf8'), sleeps, `${failures} failures`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('every Worker deploy job installs only the Worker closure and the root project', () => {
  // A recursive workspace install from inside a Worker links every unrelated
  // project and runs its lifecycle scripts once per deploy job. The closure
  // install links the Worker, its workspace dependencies, the root project and,
  // where the Worker builds the nested wrapper package, that package too.
  for (const [job, workingDirectory] of [
    ['deploy-manual-sts', '${{ inputs.worker }}'],
    ['deploy-changed-sts', '${{ matrix.worker }}'],
    ['deploy-session-ingest-sts', 'services/session-ingest'],
    ['deploy-session-sync-sts', 'services/session-sync'],
  ]) {
    const installs = workers.jobs[job].steps.filter(step =>
      (step.run ?? '').includes('pnpm install')
    );
    assert.equal(installs.length, 1, `${job} installs once`);
    assert.equal(installs[0]['working-directory'], workingDirectory);
    const run = installs[0].run;
    assert.ok(run.includes("filters=(--filter '{.}...' --filter kilocode-monorepo)"), job);
    assert.ok(run.includes('if [ -f wrapper/package.json ]; then'), job);
    assert.ok(run.includes("filters+=(--filter '@kilocode/cloud-agent-wrapper...')"), job);
    assert.ok(run.includes('pnpm install --frozen-lockfile "${filters[@]}"'), job);
    assert.ok(!run.includes('pnpm install --frozen-lockfile\n'), job);
  }

  // The dedicated workflows deploy one Worker each, so their install names that Worker directly.
  for (const [file, directory] of [
    ['deploy-sts', 'services/sts'],
    ['deploy-uts', 'services/uts'],
    ['deploy-uts-feed', 'services/uts-feed'],
    ['deploy-audit-relay', 'services/audit-relay'],
    ['deploy-internal-read-proxy', 'services/internal-read-proxy'],
    ['deploy-cloud-agent-next', 'services/cloud-agent-next'],
  ]) {
    const document = workflow(file);
    assert.equal(document.env.WORKER, directory);
    for (const [job, { steps }] of Object.entries(document.jobs)) {
      const installs = steps.filter(step => (step.run ?? '').includes('pnpm install'));
      const fullInstalls = installs.filter(step => step.name !== 'Install pinned deploy tooling');
      assert.equal(fullInstalls.length, 1, `${file}/${job} installs once`);
      assert.equal(fullInstalls[0]['working-directory'], '${{ env.WORKER }}');
      assert.match(fullInstalls[0].run, /--filter '\{\.\}\.\.\.' --filter kilocode-monorepo/, file);
      for (const pinned of installs.filter(step => step.name === 'Install pinned deploy tooling')) {
        assert.equal(pinned.if, "inputs.pinned_version_id != ''");
        assert.equal(fullInstalls[0].if, "inputs.pinned_version_id == ''");
        assert.match(
          pinned.run,
          /pnpm install --frozen-lockfile --ignore-scripts --filter kilocode-monorepo --filter cloudflare-sts/
        );
      }
    }
  }

  // The change-detection job installs the root project alone: it only runs the
  // lockfile-dependent scripts that the root dependencies provide.
  assert.equal(
    workers.jobs['detect-changes'].steps.find(step => step.name === 'Install root dependencies')
      .run,
    'pnpm --filter kilocode-monorepo install --frozen-lockfile --ignore-scripts'
  );
});

test('production Worker changes use the deployment baseline', () => {
  assert.equal(workers.concurrency.group, 'deploy-workers-${{ inputs.target_environment }}');
  const job = production.jobs['detect-workers'];
  assert.equal(job.with.base_sha, '${{ needs.check-changes.outputs.base_sha }}');
  assert.equal(job.with.source_sha, '${{ needs.check-changes.outputs.target_sha }}');
  assert.equal(job.with.target_environment, undefined);
  assert.equal(
    production.jobs['deploy-workers'].with.target_environment,
    undefined,
    'the production caller leaves the default target'
  );
  assert.equal(
    production.jobs['deploy-workers'].with.source_sha,
    '${{ needs.check-changes.outputs.target_sha }}'
  );
  // Detection runs in the call that carries the baseline and no matrix, so a
  // deploy call never repeats the diff work.
  assert.match(workers.jobs['detect-changes'].if, /inputs\.base_sha != ''/);
  assert.match(workers.jobs['detect-changes'].if, /inputs\.worker_matrix == ''/);
  const detect = workers.jobs['detect-changes'].steps.find(step => step.id === 'set-matrix');
  assert.deepEqual(detect.env, {
    BASE_SHA: '${{ inputs.base_sha }}',
  });
  assert.ok(!detect.run.includes('${{'), 'detect-changes must pass inputs through env');
  const record = production.jobs['record-deployment'];
  assert.equal(record.permissions.deployments, 'write');
  assert.match(record.if, /needs\.deploy-workers\.result == 'success'/);
  const recordStep = record.steps.find(
    step => step.name === 'Record fully deployed production SHA'
  );
  assert.match(recordStep.run, /scheduled-deploy-production/);
  assert.equal(recordStep.env.SOURCE_SHA, '${{ needs.check-changes.outputs.target_sha }}');
});

test('Worker detection and deploy run beside the Vercel chain', () => {
  // Detection reads only the SHAs check-changes publishes, and the deploy call
  // reads only the detected matrix, so neither waits for a Vercel deploy or a
  // promotion before it starts. record-deployment still gates the release on
  // every leg.
  for (const [name, deployment, chainDependencies] of [
    [
      'production',
      production,
      ['stage-app', 'stage-ai-gateway', 'promote-app', 'promote-ai-gateway'],
    ],
  ]) {
    const job = deployment.jobs['detect-workers'];
    assert.equal(job.needs, 'check-changes', `${name} detection starts from the lookup`);
    assert.equal(job.uses, './.github/workflows/deploy-workers.yml');
    assert.match(job.if, /should_deploy == 'true'/);
    // The detection call names a baseline and no matrix, so it cannot deploy.
    assert.equal(job.with.base_sha, '${{ needs.check-changes.outputs.base_sha }}');
    assert.equal(job.with.worker_matrix, undefined);
    for (const dependency of chainDependencies) {
      assert.equal(
        [job.needs].flat().includes(dependency),
        false,
        `${name} detection must not wait for ${dependency}`
      );
      // The Worker deploy consumes only the detected matrix and the SHAs, so it
      // starts beside those deploys rather than after them; record-deployment
      // still gates the release on every one of them.
      assert.equal(
        [deployment.jobs['deploy-workers'].needs].flat().includes(dependency),
        false,
        `${name} Worker deploy must not wait for ${dependency}`
      );
      assert.ok(
        deployment.jobs['record-deployment'].needs.includes(dependency),
        `${name} release record still waits for ${dependency}`
      );
    }
    const deploy = deployment.jobs['deploy-workers'];
    assert.ok([deploy.needs].flat().includes('detect-workers'), `${name} deploy needs the matrix`);
    assert.equal(deploy.with.worker_matrix, '${{ needs.detect-workers.outputs.matrix }}');
    assert.equal(
      deploy.with.deploy_cloud_agent_after_session_ingest,
      '${{ needs.detect-workers.outputs.deploy-cloud-agent-after-session-ingest }}'
    );
    assert.equal(
      deploy.with.deploy_cloud_agent_after_session_sync,
      '${{ needs.detect-workers.outputs.deploy-cloud-agent-after-session-sync }}'
    );
    assert.equal(deploy.with.deploy_uts, '${{ needs.detect-workers.outputs.deploy-uts }}');
    assert.equal(
      deploy.with.deploy_uts_feed,
      '${{ needs.detect-workers.outputs.deploy-uts-feed }}'
    );
    assert.equal(
      deploy.with.deploy_audit_relay,
      '${{ needs.detect-workers.outputs.deploy-audit-relay }}'
    );
    assert.equal(
      deploy.with.deploy_internal_read_proxy,
      '${{ needs.detect-workers.outputs.deploy-internal-read-proxy }}'
    );
    assert.equal(
      deploy.with.deploy_cloud_agent_next,
      '${{ needs.detect-workers.outputs.deploy-cloud-agent-next }}'
    );
    assert.equal(deploy.with.source_sha, '${{ needs.check-changes.outputs.target_sha }}');
    assert.equal(deploy.with.base_sha, undefined, `${name} deploy call must not run detection`);
  }

  // A failed or skipped detection skips the called workflow instead of running it
  // with an empty matrix, which would deploy nothing and report success. The
  // database gate keeps its own explicit result check: a skipped gate must not
  // let Workers deploy ahead of the migrations.
  const deploy = production.jobs['deploy-workers'];
  const condition = deploy.if
    .replace(/^\$\{\{|\}\}$/g, '')
    .replace(/needs\.([\w-]+)\.outputs/g, 'needs["$1"].outputs')
    .replace(/needs\.([\w-]+)\.result/g, 'needs["$1"].result');
  const deployRuns = results => {
    const needs = Object.fromEntries(
      deploy.needs.map(name => [
        name,
        {
          result: results[name] ?? 'success',
          outputs: { should_deploy: results.should_deploy ?? 'true' },
        },
      ])
    );
    return runInNewContext(condition, {
      needs,
      github: { repository: 'Kilo-Org/cloud' },
      cancelled: () => false,
    });
  };
  assert.equal(deployRuns({}), true, 'a healthy run deploys the detected workers');
  for (const dependency of deploy.needs.filter(name => name !== 'check-changes')) {
    assert.equal(
      deployRuns({ [dependency]: 'failure' }),
      false,
      `a failed ${dependency} must block the Worker deploy`
    );
  }
  for (const dependency of ['db-gate', 'detect-workers']) {
    assert.equal(
      deployRuns({ [dependency]: 'skipped' }),
      false,
      `a skipped ${dependency} must block the Worker deploy`
    );
  }
  assert.equal(
    deployRuns({ 'deploy-github-app-relay': 'skipped' }),
    true,
    'an unchanged GitHub relay must not block the Worker deploy'
  );
  assert.equal(
    deployRuns({ 'deploy-github-egress': 'skipped' }),
    true,
    'an unchanged GitHub egress must not block the Worker deploy'
  );
  // A failed lookup skips detection, and a skipped detection skips the deploy.
  assert.equal(deployRuns({ 'check-changes': 'failure', 'detect-workers': 'skipped' }), false);
  assert.equal(deployRuns({ should_deploy: 'false' }), false);

  // The detection call publishes the matrix, and the deploy call reads it from
  // its inputs, so the deploy jobs never wait for a job in their own run.
  assert.equal(
    workers.on.workflow_call.outputs.matrix.value,
    '${{ jobs.detect-changes.outputs.matrix }}'
  );
  assert.equal(
    workers.on.workflow_call.outputs['deploy-cloud-agent-after-session-ingest'].value,
    '${{ jobs.detect-changes.outputs.deploy-cloud-agent-after-session-ingest }}'
  );
  assert.equal(
    workers.on.workflow_call.outputs['deploy-uts'].value,
    '${{ jobs.detect-changes.outputs.deploy-uts }}'
  );
  assert.equal(
    workers.on.workflow_call.outputs['deploy-uts-feed'].value,
    '${{ jobs.detect-changes.outputs.deploy-uts-feed }}'
  );
  assert.equal(
    workers.on.workflow_call.outputs['deploy-audit-relay'].value,
    '${{ jobs.detect-changes.outputs.deploy-audit-relay }}'
  );
  assert.equal(
    workers.on.workflow_call.outputs['deploy-internal-read-proxy'].value,
    '${{ jobs.detect-changes.outputs.deploy-internal-read-proxy }}'
  );
  assert.equal(
    workers.on.workflow_call.outputs['deploy-cloud-agent-next'].value,
    '${{ jobs.detect-changes.outputs.deploy-cloud-agent-next }}'
  );
  const changed = workers.jobs['deploy-changed-sts'];
  assert.equal(changed.needs, 'deploy-sts-first-sts');
  assert.match(changed.if, /deploy_sts_first != 'true'/);
  assert.match(changed.if, /needs\.deploy-sts-first-sts\.result == 'success'/);
  assert.equal(changed.strategy.matrix.worker, '${{ fromJson(inputs.worker_matrix) }}');
  assert.match(changed.if, /inputs\.worker_matrix != '\[\]'/);
  assert.match(changed.if, /inputs\.worker_matrix != ''/);
  const missing = workers.jobs['missing-selection'];
  assert.equal(missing.needs, 'deploy-pinned-version');
  assert.match(missing.steps[0].run, /exit 1/);
  assert.equal(
    workers.on.workflow_call.inputs.worker_matrix.default,
    '',
    'a deploy call must supply the matrix explicitly'
  );
});

test('deployment gate only deploys changes since the last complete run', () => {
  const directory = mkdtempSync(join(tmpdir(), 'deployment-workflow-'));
  const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
  const commit = message => {
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', message);
  };
  const runs = (...entries) => ({ workflow_runs: entries });
  const pages = (...entries) =>
    JSON.stringify(Object.fromEntries(entries.map(([page, value]) => [page, value])));
  const successfulMainPush = headSha => ({
    id: 1,
    head_sha: headSha,
    head_branch: 'main',
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    created_at: '2026-09-29T20:14:27Z',
  });
  let lastSummary = '';
  let ghBin = '';
  const runGate = (
    lastSuccessSha,
    ciRuns = pages(['1', runs(successfulMainPush(git('rev-parse', 'HEAD')))]),
    legacyRuns = pages(['1', runs()]),
    failLookup = ''
  ) => {
    const outputPath = join(directory, '.git', 'test-output');
    const summaryPath = join(directory, '.git', 'test-summary');
    writeFileSync(outputPath, '');
    writeFileSync(summaryPath, '');
    const script = gate.jobs.check.steps.find(step => step.id === 'changes').run;
    const result = spawnSync(
      'bash',
      [
        '-e',
        '-c',
        `gh() {
        if [ "$1" = api ] && [[ "$2" == *'actions/workflows/ci.yml/runs?'* ]]; then
          page="\${2##*page=}"
          if [ "$FAIL_LOOKUP" = "ci:$page" ]; then
            return 1
          fi
          jq -c --arg page "$page" '.[$page]' <<< "$CI_RUNS"
        elif [ "$1" = api ] && [[ "$2" == *'actions/workflows/'*'/runs?'* ]]; then
          page="\${2##*page=}"
          if [ "$FAIL_LOOKUP" = "legacy:$page" ]; then
            return 1
          fi
          jq -c --arg page "$page" '.[$page]' <<< "$LEGACY_RUNS"
        elif [[ "$2" == *'/statuses?'* ]]; then
          printf 'success\\n'
        else
          printf '123\\t%s\\n' "$LAST_SUCCESS_SHA"
        fi
      }\n${script}`,
      ],
      {
        cwd: directory,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${ghBin}:${process.env.PATH}`,
          GITHUB_OUTPUT: outputPath,
          GITHUB_STEP_SUMMARY: summaryPath,
          GITHUB_REPOSITORY: 'example/repo',
          LAST_SUCCESS_SHA: lastSuccessSha,
          CI_RUNS: ciRuns,
          LEGACY_RUNS: legacyRuns,
          FAIL_LOOKUP: failLookup,
          WORKFLOW_FILE: 'deploy-production.yml',
          DEPLOY_GATE_PATH: 'legacy',
          CI_LEGACY_GHA_SHARDS: 'true',
        },
      }
    );
    if (failLookup) {
      assert.notEqual(result.status, 0, result.stderr);
      return {};
    }
    assert.equal(result.status, 0, result.stderr);
    lastSummary = readFileSync(summaryPath, 'utf8');
    return Object.fromEntries(
      readFileSync(outputPath, 'utf8')
        .trim()
        .split('\n')
        .map(line => line.split('='))
    );
  };

  try {
    git('init', '-q');
    installFindGreenMainSha(directory);
    ghBin = installGhStub(
      directory,
      `if [ "$1" != api ]; then exit 1; fi
url="$2"
page="\${url##*page=}"
case "$url" in
  *'actions/workflows/ci.yml/runs?per_page=100&page='*)
    if [ "\${FAIL_LOOKUP:-}" = "ci:$page" ]; then exit 1; fi
    jq -c --arg page "$page" '.[$page]' <<< "$CI_RUNS"
    ;;
  *'actions/workflows/'*'/runs?per_page=100&page='*)
    if [ "\${FAIL_LOOKUP:-}" = "legacy:$page" ]; then exit 1; fi
    jq -c --arg page "$page" '.[$page]' <<< "$LEGACY_RUNS"
    ;;
  *'/check-runs?'*)
    printf '{"check_runs":[]}\\n'
    ;;
  *) exit 1 ;;
esac`
    );
    for (const path of ['apps/mobile', 'apps/web', 'services/kiloclaw']) {
      mkdirSync(join(directory, path), { recursive: true });
      writeFileSync(join(directory, path, 'file'), 'initial');
    }
    mkdirSync(join(directory, '.github', 'workflows'), { recursive: true });
    const installer = join(directory, '.github', 'workflows', 'install-vercel-cli.yml');
    writeFileSync(installer, 'VERCEL_VERSION: 59.5.0\n');
    commit('initial');
    const deployedSha = git('rev-parse', 'HEAD');
    assert.equal(runGate(deployedSha).should_deploy, 'false');

    writeFileSync(join(directory, 'apps/mobile/file'), 'mobile');
    commit('mobile');
    assert.equal(runGate(deployedSha).should_deploy, 'false');

    // Docs-only, CI-only and scripts-only commits touch no deploy input, so
    // each skips the release the way a mobile-only commit already did. The
    // exclusion list lives in the check-deployment-changes.yml predicate.
    mkdirSync(join(directory, 'docs'), { recursive: true });
    writeFileSync(join(directory, 'docs', 'note.md'), 'docs');
    commit('docs');
    assert.equal(runGate(deployedSha).should_deploy, 'false');

    mkdirSync(join(directory, '.github'), { recursive: true });
    writeFileSync(join(directory, '.github', 'workflows-ci.yml'), 'ci');
    commit('ci');
    assert.equal(runGate(deployedSha).should_deploy, 'false');

    mkdirSync(join(directory, 'scripts'), { recursive: true });
    writeFileSync(join(directory, 'scripts', 'tool.sh'), 'scripts');
    commit('scripts');
    assert.equal(runGate(deployedSha).should_deploy, 'false');

    // Another workflow and a wiring script stay outside the deploy inputs.
    writeFileSync(join(directory, '.github', 'workflows', 'build.yml'), 'name: Build\n');
    commit('other workflow');
    assert.equal(runGate(deployedSha).should_deploy, 'false');

    writeFileSync(join(directory, 'scripts', 'ci-wiring-suites.mjs'), 'export const x = 1;\n');
    commit('wiring suite');
    assert.equal(runGate(deployedSha).should_deploy, 'false');

    const originalPin = git('rev-parse', 'HEAD');
    writeFileSync(installer, 'VERCEL_VERSION: 59.5.1\n');
    commit('update only the CLI pin');
    assert.equal(runGate(originalPin).should_deploy, 'true');
    const updatedPin = git('rev-parse', 'HEAD');
    writeFileSync(installer, 'VERCEL_VERSION: 59.5.0\n');
    commit('revert only the CLI pin');
    assert.equal(runGate(updatedPin).should_deploy, 'true');

    // The files that build and stage the Vercel artifacts are deploy inputs:
    // the decision workflow, the selector scripts and the stage workflow reach
    // admission on their own.
    writeFileSync(
      join(directory, '.github', 'workflows', 'decide-vercel-apps.yml'),
      'name: Decide Vercel Apps\n'
    );
    commit('decision workflow');
    assert.equal(runGate(deployedSha).should_deploy, 'true');

    writeFileSync(join(directory, 'scripts', 'vercel-app-decision.mjs'), 'export const y = 1;\n');
    commit('decision script');
    assert.equal(runGate(deployedSha).should_deploy, 'true');

    writeFileSync(
      join(directory, '.github', 'workflows', 'stage-vercel-deployment.yml'),
      'name: Stage Vercel Deployment\n'
    );
    commit('stage workflow');
    assert.equal(runGate(deployedSha).should_deploy, 'true');

    // A markdown file inside apps/web is a deploy input: the web app compiles
    // page.md and page.mdx under its app directory into routes
    // (pageExtensions in apps/web/next.config.mjs), so only root-level
    // markdown is excluded.
    mkdirSync(join(directory, 'apps/web/src/app'), { recursive: true });
    writeFileSync(join(directory, 'apps/web/src/app', 'page.md'), 'route');
    commit('web route');
    assert.equal(runGate(deployedSha).should_deploy, 'true');

    // Root build inputs stay deploy-triggering.
    writeFileSync(
      join(directory, 'package.json'),
      JSON.stringify({ name: 'kilocode-monorepo', private: true })
    );
    commit('root package');
    assert.equal(runGate(deployedSha).should_deploy, 'true');

    writeFileSync(join(directory, 'apps/web/file'), 'web');
    commit('web');
    assert.deepEqual(runGate(deployedSha), {
      base_sha: deployedSha,
      target_sha: git('rev-parse', 'HEAD'),
      should_deploy: 'true',
      github_app_relay_changed: 'false',
      has_env_manifest: 'false',
      github_egress_changed: 'false',
    });
    assert.match(
      readFileSync(join(directory, '.git', 'test-summary'), 'utf8'),
      /Deploying candidate/
    );

    writeFileSync(join(directory, 'services/kiloclaw/file'), 'worker');
    commit('worker');
    mkdirSync(join(directory, 'packages/kiloclaw-secret-catalog'), { recursive: true });
    writeFileSync(join(directory, 'packages/kiloclaw-secret-catalog/file'), 'shared package');
    commit('shared package');
    const greenSha = git('rev-parse', 'HEAD');
    writeFileSync(join(directory, 'apps/web/file'), 'untested');
    commit('untested');
    const unrelatedRuns = Array.from({ length: 100 }, (_, index) => ({
      ...successfulMainPush(`unrelated-${index}`),
      head_branch: 'feature',
      created_at: `2026-09-29T20:${String(59 - (index % 60)).padStart(2, '0')}:00Z`,
    }));
    unrelatedRuns[0] = {
      ...successfulMainPush('pending'),
      status: 'in_progress',
      created_at: '2026-09-29T20:59:00Z',
    };
    unrelatedRuns[1] = {
      ...successfulMainPush('failed'),
      conclusion: 'failure',
      created_at: '2026-09-29T20:58:00Z',
    };
    unrelatedRuns[2] = {
      ...successfulMainPush('pull-request'),
      event: 'pull_request',
      created_at: '2026-09-29T20:57:00Z',
    };
    const ciRuns = pages(
      ['1', runs(...unrelatedRuns)],
      [
        '2',
        runs(
          {
            ...successfulMainPush('pending'),
            status: 'in_progress',
            created_at: '2026-09-29T20:20:00Z',
          },
          {
            ...successfulMainPush('failed'),
            conclusion: 'failure',
            created_at: '2026-09-29T20:19:00Z',
          },
          {
            ...successfulMainPush('pull-request'),
            event: 'pull_request',
            created_at: '2026-09-29T20:18:00Z',
          },
          {
            ...successfulMainPush('feature'),
            head_branch: 'feature',
            created_at: '2026-09-29T20:17:00Z',
          },
          { ...successfulMainPush(deployedSha), created_at: '2026-09-29T20:13:00Z' },
          { ...successfulMainPush(greenSha), created_at: '2026-09-29T20:16:00Z' }
        ),
      ]
    );
    assert.equal(runGate(deployedSha, ciRuns).target_sha, greenSha);
    assert.equal(runGate(greenSha, ciRuns).should_deploy, 'false');
    assert.equal(
      runGate(greenSha, pages(['1', runs(successfulMainPush(deployedSha))])).should_deploy,
      'false'
    );
    assert.match(
      lastSummary,
      new RegExp(
        'candidate `' +
          deployedSha +
          '` is already included in last completed release `' +
          greenSha +
          '`'
      )
    );
    assert.equal(runGate(deployedSha, pages(['1', runs()])).should_deploy, 'false');
    const nonReleaseRuns = Array.from({ length: 100 }, (_, index) => ({
      ...successfulMainPush(git('rev-parse', 'HEAD')),
      event: index % 2 === 0 ? 'schedule' : 'workflow_dispatch',
    }));
    assert.equal(
      runGate(
        '',
        ciRuns,
        pages(['1', runs(...nonReleaseRuns)], ['2', runs(successfulMainPush(deployedSha))])
      ).base_sha,
      deployedSha
    );
    assert.equal(
      runGate('', ciRuns, pages(['1', runs(...nonReleaseRuns)], ['2', runs()])).base_sha,
      git('hash-object', '-t', 'tree', '/dev/null')
    );
    runGate(deployedSha, pages(['1', runs(...unrelatedRuns)]), pages(), 'ci:2');
    runGate('', ciRuns, pages(['1', runs(...unrelatedRuns)]), 'legacy:2');
    assert.equal(
      runGate(
        '',
        ciRuns,
        pages([
          '1',
          runs(
            { ...successfulMainPush(greenSha), created_at: '2026-09-29T20:16:00Z' },
            { ...successfulMainPush(deployedSha), created_at: '2026-09-29T20:13:00Z' }
          ),
        ])
      ).base_sha,
      greenSha
    );
    assert.equal(runGate('').should_deploy, 'true');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('scheduled failure breaker skips an unchanged target through exact-SHA cache markers and never runs on dispatch', () => {
  const cacheRestore = 'actions/cache/restore@668228422ae6a00e4ad889ee87cd7109ec5666a7';
  const cacheSave = 'actions/cache/save@668228422ae6a00e4ad889ee87cd7109ec5666a7';
  const sha = 'a'.repeat(40);

  assert.equal(
    gate.jobs.check.outputs.should_deploy,
    "${{ steps.changes.outputs.should_deploy == 'true' && steps.fail_breaker.outputs.cache-hit != 'true' && 'true' || 'false' }}"
  );
  const outputExpression = gate.jobs.check.outputs.should_deploy.replace(
    /^\$\{\{\s*|\s*\}\}$/g,
    ''
  );
  const evaluated = (shouldDeploy, cacheHit) =>
    evaluateExpression(outputExpression, {
      steps: {
        changes: { outputs: { should_deploy: shouldDeploy } },
        fail_breaker: { outputs: { 'cache-hit': cacheHit } },
      },
    });
  assert.equal(evaluated('true', 'true'), 'false', 'a -2 marker skips the scheduled deploy');
  assert.equal(evaluated('true', 'false'), 'true', 'a miss (first failure retry) deploys');
  assert.equal(evaluated('true', ''), 'true', 'a breaker lookup error does not block deploys');
  assert.equal(evaluated('false', 'true'), 'false', 'a non-deployable check stays skipped');

  const breaker = gate.jobs.check.steps.find(step => step.id === 'fail_breaker');
  assert.ok(breaker, 'check-deployment-changes checks the repeated-failure marker');
  assert.equal(breaker.uses, cacheRestore);
  assert.equal(
    breaker.with.key,
    'deploy-prod-fail-v1-${{ steps.changes.outputs.target_sha }}-2',
    'the breaker checks the second-failure marker for the exact target SHA'
  );
  assert.equal(breaker.with['lookup-only'], true);
  assert.equal(breaker['continue-on-error'], true, 'a cache outage cannot fail the deploy check');
  const breakerContext = (eventName, shouldDeploy, targetSha) => ({
    github: { event_name: eventName },
    steps: { changes: { outputs: { should_deploy: shouldDeploy, target_sha: targetSha } } },
  });
  assert.equal(evaluateExpression(breaker.if, breakerContext('schedule', 'true', sha)), true);
  assert.equal(
    evaluateExpression(breaker.if, breakerContext('workflow_dispatch', 'true', sha)),
    false,
    'manual dispatch never consults the scheduled breaker'
  );
  assert.equal(evaluateExpression(breaker.if, breakerContext('schedule', 'false', sha)), false);
  assert.equal(evaluateExpression(breaker.if, breakerContext('schedule', 'true', '')), false);

  const warn = gate.jobs.check.steps.find(
    step => step.name === 'Warn on repeated scheduled failure'
  );
  assert.ok(warn);
  assert.equal(warn.env.TARGET_SHA, '${{ steps.changes.outputs.target_sha }}');
  assert.match(
    warn.run,
    /::warning::Skipping scheduled retry of unchanged failing target SHA \$TARGET_SHA; fix main or dispatch manually/
  );
  assert.equal(
    evaluateExpression(warn.if, {
      github: { event_name: 'schedule' },
      steps: { fail_breaker: { outputs: { 'cache-hit': 'true' } } },
    }),
    true
  );
  assert.equal(
    evaluateExpression(warn.if, {
      github: { event_name: 'schedule' },
      steps: { fail_breaker: { outputs: { 'cache-hit': 'false' } } },
    }),
    false
  );

  const recordFailed = production.jobs['record-failed-target'];
  assert.ok(recordFailed, 'deploy-production records scheduled target failures');
  assert.deepEqual(recordFailed.needs, [
    'check-changes',
    'db-gate',
    'stage-app',
    'promote-app',
    'stage-ai-gateway',
    'promote-ai-gateway',
    'deploy-workers',
    'deploy-github-app-relay',
    'kilo-mcp-release',
    'record-deployment',
    'byoc-proxy-release',
  ]);
  for (const releaseJob of ['kilo-mcp-release', 'byoc-proxy-release']) {
    assert.ok(
      production.jobs[releaseJob],
      `record-failed-target waits for ${releaseJob} so its failure is recorded`
    );
  }
  assert.deepEqual(recordFailed.permissions, {});
  assert.equal(recordFailed['timeout-minutes'], 5);
  assert.equal(recordFailed['runs-on'], "${{ vars.RUNNER_DEFAULT_LABEL || 'ubuntu-latest' }}");
  const recordCondition = recordFailed.if.replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  const runRecord = ({
    event = 'schedule',
    cancelled = false,
    failure = true,
    repository = 'Kilo-Org/cloud',
    ref = 'refs/heads/main',
    shouldDeploy = 'true',
    targetSha = sha,
  } = {}) =>
    runInNewContext(recordCondition.replace(/needs\.([\w-]+)/g, 'needs["$1"]'), {
      github: { repository, ref, event_name: event },
      cancelled: () => cancelled,
      failure: () => failure,
      needs: {
        'check-changes': { outputs: { should_deploy: shouldDeploy, target_sha: targetSha } },
      },
    });
  assert.equal(runRecord(), true);
  assert.equal(runRecord({ failure: false }), false, 'a successful deploy records nothing');
  assert.equal(runRecord({ event: 'workflow_dispatch' }), false, 'manual failures record nothing');
  assert.equal(runRecord({ cancelled: true }), false);
  assert.equal(runRecord({ shouldDeploy: 'false' }), false);
  assert.equal(runRecord({ targetSha: '' }), false);
  assert.equal(runRecord({ repository: 'fork/cloud' }), false);
  assert.equal(runRecord({ ref: 'refs/heads/feature' }), false);

  const first = recordFailed.steps.find(step => step.id === 'first_failure');
  assert.equal(first.uses, cacheRestore);
  assert.equal(first.with['lookup-only'], true);
  assert.equal(
    first.with.key,
    'deploy-prod-fail-v1-${{ needs.check-changes.outputs.target_sha }}-1'
  );
  const second = recordFailed.steps.find(step => step.id === 'second_failure');
  assert.equal(second.uses, cacheRestore);
  assert.equal(second.with['lookup-only'], true);
  assert.equal(
    second.with.key,
    'deploy-prod-fail-v1-${{ needs.check-changes.outputs.target_sha }}-2'
  );
  assert.match(second.if, /steps\.first_failure\.outputs\.cache-hit == 'true'/);
  const write = recordFailed.steps.find(step => step.name === 'Write scheduled failure marker');
  assert.equal(write.env.TARGET_SHA, '${{ needs.check-changes.outputs.target_sha }}');
  assert.match(write.run, /deploy-prod-fail-marker/);
  const save = recordFailed.steps.find(step => step.uses === cacheSave);
  assert.ok(save, 'records the next failure marker with the cache save action');
  assert.equal(save.with['lookup-only'], undefined);
  assert.equal(save['continue-on-error'], true);
  assert.ok(
    save.with.key.startsWith('deploy-prod-fail-v1-${{ needs.check-changes.outputs.target_sha }}-'),
    'failure markers are keyed by the exact target SHA'
  );
  assert.match(save.with.key, /steps\.first_failure\.outputs\.cache-hit == 'true' && '2' \|\| '1'/);
  assert.equal(
    workflow('notify-production-deploy-failure').jobs.notify.if.includes(
      "github.event.workflow_run.conclusion == 'failure'"
    ),
    true,
    'recording the failed target does not replace the failure alert trigger'
  );
});

test('queued scheduled tick resolves the current origin/main tip and skips already deployed targets', () => {
  const script = gate.jobs.check.steps.find(step => step.id === 'changes').run;
  const refresh = gate.jobs.check.steps.find(
    step => step.name === 'Refresh main for a queued scheduled tick'
  );
  const root = mkdtempSync(join(tmpdir(), 'queued-main-gate-'));
  const origin = join(root, 'origin.git');
  const repo = join(root, 'repo');
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };
  const git = (cwd, ...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv }).trim();
  try {
    git(root, 'init', '-q', '--bare', origin);
    git(origin, 'config', 'uploadpack.allowFilter', 'true');
    mkdirSync(join(repo, 'apps/web'), { recursive: true });
    git(repo, 'init', '-q');
    installFindGreenMainSha(repo);
    const ghBin = installGhStub(
      repo,
      `if [ "$1" != api ]; then exit 1; fi
url="$2"
case "$url" in
  *'actions/workflows/ci.yml/runs?per_page=100&page='*) printf '%s\\n' "$CI_RUNS" ;;
  *'/check-runs?'*) printf '{"check_runs":[]}\\n' ;;
  *) exit 1 ;;
esac`
    );
    writeFileSync(join(repo, 'apps/web/file'), 'one\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'one');
    const first = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'remote', 'add', 'origin', origin);
    git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main');

    writeFileSync(join(repo, 'apps/web/file'), 'two\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'two');
    const second = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main');

    // The tick triggered at the first commit and then waited behind a deploy:
    // its checked-out HEAD and remote-tracking ref are both stale at first.
    git(repo, 'checkout', '-q', '--detach', first);
    git(repo, 'update-ref', 'refs/remotes/origin/main', first);

    const runs = (...shas) => ({
      workflow_runs: shas.map((sha, index) => ({
        head_sha: sha,
        head_branch: 'main',
        event: 'push',
        status: 'completed',
        conclusion: 'success',
        created_at: `2026-12-25T00:0${2 - index}:00Z`,
      })),
    });
    const runGate = (eventName, baseSha, ciRuns) => {
      const outputPath = join(root, 'output');
      const summaryPath = join(root, 'summary');
      writeFileSync(outputPath, '');
      writeFileSync(summaryPath, '');
      if (eventName === 'schedule') {
        const refreshed = spawnSync('bash', ['-euo', 'pipefail', '-c', refresh.run], {
          cwd: repo,
          encoding: 'utf8',
          env: gitEnv,
        });
        assert.equal(refreshed.status, 0, refreshed.stderr);
      }
      const result = spawnSync(
        'bash',
        [
          '-euo',
          'pipefail',
          '-c',
          `gh() {
            if [[ "$2" == *'actions/workflows/ci.yml/runs'* ]]; then
              printf '%s\\n' "$CI_RUNS"
            elif [[ "$2" == *'/deployments?environment='* ]]; then
              printf '123\\t%s\\n' "$BASE_SHA"
            elif [[ "$2" == *'/statuses?'* ]]; then
              printf 'success\\n'
            else
              printf '{"workflow_runs":[]}\\n'
            fi
          }\n${script}`,
        ],
        {
          cwd: repo,
          encoding: 'utf8',
          env: {
            ...gitEnv,
            PATH: `${ghBin}:${process.env.PATH}`,
            GITHUB_OUTPUT: outputPath,
            GITHUB_STEP_SUMMARY: summaryPath,
            GITHUB_REPOSITORY: 'example/repo',
            GITHUB_EVENT_NAME: eventName,
            WORKFLOW_FILE: 'deploy-production.yml',
            DEPLOY_GATE_PATH: 'legacy',
            CI_LEGACY_GHA_SHARDS: 'true',
            BASE_SHA: baseSha,
            CI_RUNS: JSON.stringify({ workflow_runs: ciRuns.workflow_runs }),
          },
        }
      );
      assert.equal(result.status, 0, result.stderr);
      return {
        outputs: Object.fromEntries(
          readFileSync(outputPath, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map(line => line.split('='))
        ),
        summary: readFileSync(summaryPath, 'utf8'),
        stdout: result.stdout,
      };
    };

    // Schedule tick: resolves the fresh origin/main tip (second), not stale HEAD (first).
    const queued = runGate('schedule', first, runs(second, first));
    assert.equal(queued.outputs.target_sha, second);
    assert.equal(queued.outputs.should_deploy, 'true');

    // Schedule tick whose base already equals the fresh candidate skips cleanly.
    const current = runGate('schedule', second, runs(second, first));
    assert.equal(current.outputs.target_sha, second);
    assert.equal(current.outputs.should_deploy, 'false');
    assert.match(current.summary, new RegExp(`already deployed as \`${second}\``));

    // Schedule tick whose fresh tip is a CI-green ancestor of the base skips cleanly.
    const older = runGate('schedule', second, runs(first));
    assert.equal(older.outputs.target_sha, first);
    assert.equal(older.outputs.should_deploy, 'false');
    assert.match(
      older.summary,
      new RegExp(
        `candidate \`${first}\` is already included in last completed release \`${second}\``
      )
    );

    // Manual dispatch never refreshes: it still resolves the frozen trigger HEAD.
    const dispatched = runGate('workflow_dispatch', first, runs(second, first));
    assert.equal(dispatched.outputs.target_sha, first);

    // A newer origin/main commit that changes deploy pipeline files cannot be
    // deployed by this stale frozen workflow revision: the tick caps at HEAD.
    git(repo, 'checkout', '-q', '--detach', second);
    mkdirSync(join(repo, '.github/workflows'), { recursive: true });
    writeFileSync(join(repo, '.github/workflows/deploy-workers.yml'), 'name: Deploy Workers\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'pipeline change');
    const pipeline = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    git(repo, 'checkout', '-q', '--detach', second);
    git(repo, 'update-ref', 'refs/remotes/origin/main', second);
    const capped = runGate('schedule', first, runs(pipeline, second, first));
    assert.equal(
      capped.outputs.target_sha,
      second,
      'capped at HEAD instead of the pipeline commit'
    );
    assert.equal(capped.outputs.should_deploy, 'true');
    assert.match(
      capped.stdout,
      new RegExp(
        `::notice::Candidate ${pipeline} changes deploy pipeline files beyond this workflow revision; capping this tick at HEAD so a newer tick deploys it\\.`
      )
    );

    // The frozen workflow also executes cloud-agent-next's deploy scripts, so a
    // newer candidate touching those scripts (or their shared workspace deps)
    // must be capped at HEAD the same way.
    git(repo, 'checkout', '-q', '--detach', second);
    git(repo, 'push', '-q', '--force', 'origin', `${second}:refs/heads/main`);
    mkdirSync(join(repo, 'services/cloud-agent-next/scripts'), { recursive: true });
    writeFileSync(
      join(repo, 'services/cloud-agent-next/scripts/runtime-base.ts'),
      'export const base = 1;\n'
    );
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'cloud-agent-next runtime script change');
    const runtimeScript = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    git(repo, 'checkout', '-q', '--detach', second);
    git(repo, 'update-ref', 'refs/remotes/origin/main', second);
    const cappedRuntime = runGate('schedule', first, runs(runtimeScript, second, first));
    assert.equal(
      cappedRuntime.outputs.target_sha,
      second,
      'capped at HEAD for a cloud-agent-next deploy script change'
    );
    assert.equal(cappedRuntime.outputs.should_deploy, 'true');
    assert.match(
      cappedRuntime.stdout,
      new RegExp(
        `::notice::Candidate ${runtimeScript} changes deploy pipeline files beyond this workflow revision; capping this tick at HEAD so a newer tick deploys it\\.`
      )
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('scheduled enforce tick keeps an older admitted ancestor when HEAD changes pipeline files', () => {
  const script = gate.jobs.check.steps.find(step => step.id === 'changes').run;
  const directory = mkdtempSync(join(tmpdir(), 'enforce-older-ancestor-'));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };
  const git = (...args) =>
    execFileSync('git', args, { cwd: directory, encoding: 'utf8', env: gitEnv }).trim();
  try {
    git('init', '-q');
    mkdirSync(join(directory, 'apps/web'), { recursive: true });
    writeFileSync(join(directory, 'apps/web/file'), 'base\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');

    writeFileSync(join(directory, 'apps/web/file'), 'older\n');
    git('add', '.');
    git('commit', '-qm', 'older green app commit');
    const older = git('rev-parse', 'HEAD');

    mkdirSync(join(directory, 'scripts'), { recursive: true });
    writeFileSync(join(directory, 'scripts/deploy-bundle.mjs'), 'export const pending = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'pending head changing scripts');
    const head = git('rev-parse', 'HEAD');

    const outputPath = join(directory, 'output');
    const summaryPath = join(directory, 'summary');
    const callsPath = join(directory, 'calls');
    writeFileSync(outputPath, '');
    writeFileSync(summaryPath, '');
    writeFileSync(callsPath, '');
    const result = spawnSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `
        sleep(){ :; }
        gh() {
          if [[ "$2" == */deployments\\?environment=* ]]; then
            printf '123\\t%s\\n' "$BASE_SHA"
          elif [[ "$2" == */statuses* ]]; then
            printf 'success\\n'
          else
            return 1
          fi
        }
        node() {
          if [[ "$1" == -e ]]; then command node "$@"; return; fi
          printf '%s\\n' "$*" >> "$CALLS"
          if [[ "$*" == *"--entry latest"* ]]; then
            printf '%s\\n' "$OLDER_SHA"
            return 0
          fi
          if [[ "$*" == *"--entry require --sha $HEAD_SHA"* ]]; then
            printf '%s\\n' "$HEAD_SHA"
            return 0
          fi
          return 99
        }
        ${script}`,
      ],
      {
        cwd: directory,
        encoding: 'utf8',
        env: {
          ...gitEnv,
          ...deploymentContext,
          GITHUB_REPOSITORY: 'Kilo-Org/cloud',
          GITHUB_REF: 'refs/heads/main',
          GITHUB_WORKFLOW_REF: productionRef,
          GITHUB_WORKFLOW_SHA: head,
          GITHUB_SHA: head,
          GITHUB_RUN_ID: '123456789012',
          GITHUB_RUN_ATTEMPT: '2',
          GITHUB_EVENT_NAME: 'schedule',
          CI_DEPLOY_GATE: 'enforce',
          DEPLOY_GATE_PATH: 'on',
          WORKFLOW_FILE: 'deploy-production.yml',
          GITHUB_OUTPUT: outputPath,
          GITHUB_STEP_SUMMARY: summaryPath,
          BASE_SHA: base,
          HEAD_SHA: head,
          OLDER_SHA: older,
          CALLS: callsPath,
          GH_TOKEN: 'fixture',
          PATH: process.env.PATH,
        },
      }
    );
    assert.equal(result.status, 0, result.stderr);
    const outputs = Object.fromEntries(
      readFileSync(outputPath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => line.split('='))
    );
    assert.deepEqual(
      readFileSync(callsPath, 'utf8').trim().split('\n'),
      [`scripts/ci/deploy-candidate.mjs --entry latest --baseline ${base}`],
      'an older admitted ancestor must not be capped at pending HEAD'
    );
    assert.equal(outputs.target_sha, older);
    assert.equal(outputs.should_deploy, 'true');
    assert.equal(outputs.admission, `v1:${head}:123456789012:2:${older}`);
    assert.doesNotMatch(result.stdout, /capping this tick at HEAD/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('scheduled enforce tick caps a newer pipeline-changing candidate at HEAD', () => {
  const script = gate.jobs.check.steps.find(step => step.id === 'changes').run;
  const directory = mkdtempSync(join(tmpdir(), 'enforce-pipeline-cap-'));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };
  const git = (...args) =>
    execFileSync('git', args, { cwd: directory, encoding: 'utf8', env: gitEnv }).trim();
  try {
    git('init', '-q');
    mkdirSync(join(directory, 'apps/web'), { recursive: true });
    writeFileSync(join(directory, 'apps/web/file'), 'base\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');

    writeFileSync(join(directory, 'apps/web/file'), 'head\n');
    git('add', '.');
    git('commit', '-qm', 'head');
    const head = git('rev-parse', 'HEAD');

    mkdirSync(join(directory, '.github/workflows'), { recursive: true });
    writeFileSync(
      join(directory, '.github/workflows/deploy-workers.yml'),
      'name: Deploy Workers\n'
    );
    writeFileSync(join(directory, 'apps/web/file'), 'pipeline\n');
    git('add', '.');
    git('commit', '-qm', 'pipeline');
    const pipeline = git('rev-parse', 'HEAD');
    git('checkout', '-q', '--detach', head);

    const outputPath = join(directory, 'output');
    const summaryPath = join(directory, 'summary');
    const callsPath = join(directory, 'calls');
    writeFileSync(outputPath, '');
    writeFileSync(summaryPath, '');
    writeFileSync(callsPath, '');
    const result = spawnSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `
        sleep(){ :; }
        gh() {
          if [[ "$2" == */deployments\\?environment=* ]]; then
            printf '123\\t%s\\n' "$BASE_SHA"
          elif [[ "$2" == */statuses* ]]; then
            printf 'success\\n'
          else
            return 1
          fi
        }
        node() {
          if [[ "$1" == -e ]]; then command node "$@"; return; fi
          printf '%s\\n' "$*" >> "$CALLS"
          if [[ "$*" == *"--entry latest"* ]]; then
            printf '%s\\n' "$PIPELINE_SHA"
            return 0
          fi
          if [[ "$*" == *"--entry require --sha $HEAD_SHA"* ]]; then
            printf '%s\\n' "$HEAD_SHA"
            return 0
          fi
          return 99
        }
        ${script}`,
      ],
      {
        cwd: directory,
        encoding: 'utf8',
        env: {
          ...gitEnv,
          ...deploymentContext,
          GITHUB_REPOSITORY: 'Kilo-Org/cloud',
          GITHUB_REF: 'refs/heads/main',
          GITHUB_WORKFLOW_REF: productionRef,
          GITHUB_WORKFLOW_SHA: head,
          GITHUB_SHA: head,
          GITHUB_RUN_ID: '123456789012',
          GITHUB_RUN_ATTEMPT: '2',
          GITHUB_EVENT_NAME: 'schedule',
          CI_DEPLOY_GATE: 'enforce',
          DEPLOY_GATE_PATH: 'on',
          WORKFLOW_FILE: 'deploy-production.yml',
          GITHUB_OUTPUT: outputPath,
          GITHUB_STEP_SUMMARY: summaryPath,
          BASE_SHA: base,
          HEAD_SHA: head,
          PIPELINE_SHA: pipeline,
          CALLS: callsPath,
          GH_TOKEN: 'fixture',
          PATH: process.env.PATH,
        },
      }
    );
    assert.equal(result.status, 0, result.stderr);
    const outputs = Object.fromEntries(
      readFileSync(outputPath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => line.split('='))
    );
    assert.deepEqual(
      readFileSync(callsPath, 'utf8').trim().split('\n'),
      [
        `scripts/ci/deploy-candidate.mjs --entry latest --baseline ${base}`,
        `scripts/ci/deploy-candidate.mjs --entry require --sha ${head} --baseline ${base}`,
      ],
      'enforce caps the pipeline candidate by requiring HEAD instead of deploying the newer pipeline revision'
    );
    assert.equal(outputs.target_sha, head);
    assert.equal(outputs.should_deploy, 'true');
    assert.equal(outputs.admission, `v1:${head}:123456789012:2:${head}`);
    assert.match(
      result.stdout,
      new RegExp(
        `::notice::Candidate ${pipeline} changes deploy pipeline files beyond this workflow revision; capping this tick at HEAD so a newer tick deploys it\\.`
      )
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('every Worker deployment path retries a deploy once', () => {
  // Cloudflare's upload validation rejected a script that it accepted with a
  // byte-identical bundle a moment earlier, so one retry stands between that
  // noise and a failed release.
  for (const [name, deployName, deployId] of [
    ['deploy-manual-sts', 'Deploy to Cloudflare Workers', 'deploy'],
    ['deploy-changed-sts', 'Deploy to Cloudflare Workers', 'deploy'],
    ['deploy-session-ingest-sts', 'Deploy to Cloudflare Workers', 'deploy'],
    ['deploy-session-sync-sts', 'Deploy to Cloudflare Workers', 'deploy'],
  ]) {
    const steps = workers.jobs[name].steps;
    const first = steps.findIndex(step => step.name === deployName);
    assert.ok(first >= 0, `${name} must deploy the Worker`);
    assert.equal(steps[first].id, deployId);
    assert.equal(steps[first]['continue-on-error'], true);
    const retry = steps[first + 1];
    assert.equal(retry.name, `${deployName} (retry)`);
    assert.equal(retry.if, `steps.${deployId}.outcome == 'failure'`);
    assert.equal(retry.with.command, steps[first].with.command);
    assert.equal(retry.with.workingDirectory, steps[first].with.workingDirectory);
  }
  for (const file of [
    'deploy-sts',
    'deploy-uts',
    'deploy-uts-feed',
    'deploy-audit-relay',
    'deploy-internal-read-proxy',
  ]) {
    const steps = workflow(file).jobs.deploy.steps;
    const first = steps.findIndex(step => step.name === 'Deploy to Cloudflare Workers');
    assert.ok(first >= 0, `${file} must deploy the Worker`);
    assert.equal(steps[first].id, 'deploy');
    assert.equal(steps[first]['continue-on-error'], true);
    const retry = steps[first + 1];
    assert.equal(retry.name, 'Deploy to Cloudflare Workers (retry)');
    assert.equal(retry.if, "steps.deploy.outcome == 'failure'");
    assert.equal(retry.run, steps[first].run);
    assert.deepEqual(retry.env, steps[first].env);
    assert.equal(retry['working-directory'], steps[first]['working-directory']);
  }
  {
    const steps = workflow('deploy-cloud-agent-next').jobs.deploy.steps;
    const first = steps.findIndex(step => step.name === 'Deploy cloud-agent-next');
    assert.ok(first >= 0, 'deploy-cloud-agent-next must deploy the Worker');
    assert.equal(steps[first].id, 'deploy-cloud-agent');
    assert.equal(steps[first]['continue-on-error'], true);
    const retry = steps[first + 1];
    assert.equal(retry.name, 'Deploy cloud-agent-next (retry)');
    assert.equal(retry.if, "steps.deploy-cloud-agent.outcome == 'failure'");
    assert.equal(retry.with.command, steps[first].with.command);
    assert.equal(retry.with.workingDirectory, steps[first].with.workingDirectory);
  }
});

test('production deploys cloud-agent-next after the session-ingest job', () => {
  const detect = workers.jobs['detect-changes'];
  assert.equal(
    detect.outputs['deploy-cloud-agent-after-session-ingest'],
    '${{ steps.set-matrix.outputs.deploy-cloud-agent-after-session-ingest }}'
  );
  // The deploy call reads the flag from the detection call's output.
  assert.equal(
    workers.on.workflow_call.outputs['deploy-cloud-agent-after-session-ingest'].value,
    '${{ jobs.detect-changes.outputs.deploy-cloud-agent-after-session-ingest }}'
  );
  assert.equal(
    workers.on.workflow_call.outputs.matrix.value,
    '${{ jobs.detect-changes.outputs.matrix }}'
  );

  const ingest = workers.jobs['deploy-session-ingest-sts'];
  assert.equal(ingest.needs, 'deploy-sts-first-sts');
  assert.match(ingest.if, /needs\.deploy-sts-first-sts\.result == 'success'/);
  assert.equal(jobRuns(ingest, { vars: {}, target_environment: 'production' }), true);
  assert.equal(ingest.environment, '${{ inputs.target_environment }}');
  assert.equal(ingest['timeout-minutes'], 25);

  const ordered = workers.jobs['deploy-cloud-agent-after-dependencies-sts'];
  assert.deepEqual([ordered.needs].flat(), [
    'deploy-sts-first-sts',
    'deploy-session-ingest-sts',
    'deploy-session-sync-sts',
  ]);
  assert.match(ordered.if, /deploy_cloud_agent_after_session_ingest == 'true'/);
  assert.match(ordered.if, /needs\.deploy-session-ingest-sts\.result == 'success'/);
  assert.match(ordered.if, /needs\.deploy-sts-first-sts\.result == 'success'/);
  assert.equal(ordered.uses, './.github/workflows/deploy-cloud-agent-next.yml');
  assert.deepEqual(ordered.with, {
    target_environment: '${{ inputs.target_environment }}',
    admission: '${{ inputs.admission }}',
    source_sha: "${{ inputs.source_sha || (inputs.admission == '' && github.sha) || '' }}",
  });

  // The order is a job dependency, so no job holds a runner while it waits: no
  // step reads the run's jobs or sleeps.
  for (const [name, job] of Object.entries(workers.jobs)) {
    if (job.uses) continue;
    for (const step of job.steps) {
      assert.doesNotMatch(step.name ?? '', /Wait for session-ingest/, name);
      assert.doesNotMatch(step.run ?? '', /actions\/runs\/.*\/jobs|sleep \d/, name);
    }
  }

  const cloudAgentSteps = workflow('deploy-cloud-agent-next').jobs.deploy.steps;
  const prepare = cloudAgentSteps.findIndex(step => step.id === 'runtime');
  const deploy = cloudAgentSteps.findIndex(step => step.name === 'Deploy cloud-agent-next');
  assert.ok(prepare >= 0 && prepare < deploy);

  // A source SHA may not define `predeploy`; an unguarded call fails the deploy.
  const guardedPredeploy = `${PREDEPLOY}\n`;
  assert.equal(cloudAgentSteps[deploy].with.preCommands, guardedPredeploy);
  assert.equal(cloudAgentSteps[deploy + 1].with.preCommands, guardedPredeploy);
});

test('the ordered and dedicated production paths take their workers out of the parallel matrix', () => {
  const detect = workers.jobs['detect-changes'];
  const script = detect.steps.find(step => step.id === 'set-matrix').run;
  const start = script.indexOf('FILTERED=()');
  const reassignment = 'CHANGED=("${FILTERED[@]}")';
  const end = script.indexOf(reassignment);
  assert.ok(start >= 0 && end > start, 'the matrix filter must exist');
  const loop = script.slice(start, end + reassignment.length);

  const filter = (changed, ingestOrdered = 'false', syncOrdered = 'false') =>
    execFileSync(
      'bash',
      [
        '--noprofile',
        '--norc',
        '-eo',
        'pipefail',
        '-c',
        [
          `DEPLOY_CLOUD_AGENT_AFTER_SESSION_INGEST=${ingestOrdered}`,
          `DEPLOY_CLOUD_AGENT_AFTER_SESSION_SYNC=${syncOrdered}`,
          `CHANGED=(${changed.map(dir => `'${dir}'`).join(' ')})`,
          loop,
          'printf "%s\\n" "${CHANGED[@]}"',
        ].join('\n'),
      ],
      { encoding: 'utf8' }
    )
      .trim()
      .split('\n')
      .filter(Boolean);
  assert.deepEqual(filter(['services/session-ingest', 'services/cloud-agent-next'], 'true'), []);
  assert.deepEqual(
    filter(['services/session-ingest', 'services/cloud-agent-next', 'services/scim-sync'], 'true'),
    ['services/scim-sync']
  );
  assert.deepEqual(
    filter(['services/session-ingest', 'services/cloud-agent-next'], 'false'),
    ['services/session-ingest'],
    'cloud-agent-next always deploys through its own workflow, never the matrix'
  );
  // uts, uts-feed, audit-relay, internal-read-proxy, cloud-agent-next, sts and o11y deploy from their own workflows
  // and STS identities, so they never
  // ride the shared matrix, whether or not an ordered prerequisite is selected.
  assert.deepEqual(filter(['services/uts', 'services/uts-feed', 'services/scim-sync']), [
    'services/scim-sync',
  ]);
  assert.deepEqual(filter(['services/uts-feed']), []);
  assert.deepEqual(filter(['services/audit-relay']), []);
  assert.deepEqual(filter(['services/audit-relay', 'services/scim-sync']), ['services/scim-sync']);
  assert.deepEqual(filter(['services/internal-read-proxy']), []);
  assert.deepEqual(filter(['services/internal-read-proxy', 'services/scim-sync']), [
    'services/scim-sync',
  ]);
  assert.deepEqual(filter(['services/cloud-agent-next']), []);
  assert.deepEqual(filter(['services/cloud-agent-next', 'services/scim-sync']), [
    'services/scim-sync',
  ]);
  assert.deepEqual(filter(['services/o11y', 'services/scim-sync']), [
    'services/o11y',
    'services/scim-sync',
  ]);
  assert.deepEqual(
    filter(['services/session-sync', 'services/cloud-agent-next'], 'false', 'true'),
    [],
    'the ordered Session Sync path owns both workers'
  );
  assert.deepEqual(filter(['services/session-sync', 'services/cloud-agent-next'], 'false'), [
    'services/session-sync',
  ]);
  assert.deepEqual(
    filter(
      [
        'services/session-ingest',
        'services/session-sync',
        'services/cloud-agent-next',
        'services/scim-sync',
      ],
      'true',
      'true'
    ),
    ['services/scim-sync'],
    'both prerequisites and Cloud Agent leave the matrix together'
  );
  assert.deepEqual(filter(['services/sts', 'services/latency-ingest']), [
    'services/latency-ingest',
  ]);
  assert.deepEqual(filter(['services/sts']), [], 'an STS-only change leaves an empty matrix');
  assert.deepEqual(
    filter(['services/sts', 'services/uts', 'services/uts-feed', 'services/scim-sync']),
    ['services/scim-sync'],
    'STS and both UTS Workers leave the matrix together'
  );
});

test('uts and uts-feed deploy from their own workflows, uts first when both change', () => {
  const detect = workers.jobs['detect-changes'];
  assert.equal(detect.outputs['deploy-uts'], '${{ steps.set-matrix.outputs.deploy-uts }}');
  assert.equal(
    detect.outputs['deploy-uts-feed'],
    '${{ steps.set-matrix.outputs.deploy-uts-feed }}'
  );
  assert.equal(workers.on.workflow_call.inputs.deploy_uts.default, '');
  assert.equal(workers.on.workflow_call.inputs.deploy_uts_feed.default, '');

  // Detection publishes one selection per Worker.
  const script = detect.steps.find(step => step.id === 'set-matrix').run;
  const decide = (variable, endMarker) => changed =>
    execFileSync(
      'bash',
      [
        '--noprofile',
        '--norc',
        '-eo',
        'pipefail',
        '-c',
        [
          `CHANGED=(${changed.map(dir => `'${dir}'`).join(' ')})`,
          script.slice(script.indexOf(`DEPLOY_${variable}=false`), script.indexOf(endMarker)),
          `echo "$DEPLOY_${variable}"`,
        ].join('\n'),
      ],
      { encoding: 'utf8' }
    ).trim();
  const decideUts = decide('UTS', 'echo "deploy-uts=');
  const decideFeed = decide('UTS_FEED', 'echo "deploy-uts-feed=');
  assert.equal(decideUts(['services/uts']), 'true');
  assert.equal(decideUts(['services/uts', 'services/uts-feed']), 'true');
  assert.equal(decideUts(['services/uts-feed']), 'false');
  assert.equal(decideUts(['services/uts-feedback']), 'false');
  assert.equal(decideUts([]), 'false');
  assert.equal(decideFeed(['services/uts-feed']), 'true');
  assert.equal(decideFeed(['services/uts', 'services/uts-feed']), 'true');
  assert.equal(decideFeed(['services/uts']), 'false');
  assert.equal(decideFeed(['services/uts-feedback']), 'false');

  // Worker deploy detection must read deploy_dirs (not dirs) from
  // scripts/affected-workspaces.mjs so test-only cross-workspace readers do not
  // trigger production deploys.
  assert.match(script, /AFFECTED_DIRS=\$\(jq -r '\.deploy_dirs\[\]' <<< "\$affected"\)/);
  assert.doesNotMatch(script, /AFFECTED_DIRS=\$\(jq -r '\.dirs\[\]' <<< "\$affected"\)/);

  const mint = workers.jobs['deploy-uts-sts'];
  assert.deepEqual([mint.needs].flat(), ['admit-manual', 'deploy-sts-first-sts']);
  assert.match(mint.if, /needs\.deploy-sts-first-sts\.result == 'success'/);
  assert.match(mint.if, /inputs\.deploy_uts == 'true'/);
  assert.match(mint.if, /inputs\.worker == 'services\/uts'/);
  assert.equal(mint.uses, './.github/workflows/deploy-uts.yml');
  assert.deepEqual(mint.with, {
    target_environment: '${{ inputs.target_environment }}',
    admission:
      "${{ inputs.worker != '' && needs.admit-manual.outputs.admission || inputs.worker == '' && inputs.admission || '' }}",
    source_sha:
      "${{ inputs.worker != '' && needs.admit-manual.outputs.source_sha || inputs.worker == '' && (inputs.source_sha || (inputs.admission == '' && github.sha)) || '' }}",
    manual: "${{ inputs.worker == 'services/uts' }}",
  });

  const feed = workers.jobs['deploy-uts-feed-after-uts-sts'];
  assert.deepEqual([feed.needs].flat(), ['admit-manual', 'deploy-sts-first-sts', 'deploy-uts-sts']);
  assert.match(
    feed.if,
    /inputs\.deploy_uts != 'true' \|\| needs\.deploy-uts-sts\.result == 'success'/
  );
  assert.match(feed.if, /inputs\.deploy_uts_feed == 'true'/);
  assert.match(feed.if, /inputs\.worker == 'services\/uts-feed'/);
  assert.equal(feed.uses, './.github/workflows/deploy-uts-feed.yml');
  assert.deepEqual(feed.with, {
    target_environment: '${{ inputs.target_environment }}',
    admission:
      "${{ inputs.worker != '' && needs.admit-manual.outputs.admission || inputs.worker == '' && inputs.admission || '' }}",
    source_sha:
      "${{ inputs.worker != '' && needs.admit-manual.outputs.source_sha || inputs.worker == '' && (inputs.source_sha || (inputs.admission == '' && github.sha)) || '' }}",
    manual: "${{ inputs.worker == 'services/uts-feed' }}",
  });

  // uts-feed waits for uts only when uts is selected; an uts-feed-only or manual feed deploy runs
  // with the uts job skipped.
  const feedRuns = (utsSelected, feedSelected, utsResult) =>
    evaluateExpression(feed.if, {
      cancelled: false,
      github: { repository: 'Kilo-Org/cloud', ref: 'refs/heads/main' },
      inputs: {
        worker: '',
        deploy_sts_first: 'false',
        deploy_uts: utsSelected,
        deploy_uts_feed: feedSelected,
      },
      needs: {
        'admit-manual': { result: 'skipped' },
        'deploy-sts-first-sts': { result: 'skipped' },
        'deploy-uts-sts': { result: utsResult },
      },
      vars: {},
    });
  assert.equal(feedRuns('true', 'true', 'success'), true);
  assert.equal(feedRuns('true', 'true', 'failure'), false, 'a failed uts deploy blocks uts-feed');
  assert.equal(feedRuns('false', 'true', 'skipped'), true);
  assert.equal(feedRuns('false', 'false', 'skipped'), false);

  for (const [name, scriptName] of [
    ['deploy-uts', 'uts'],
    ['deploy-uts-feed', 'uts-feed'],
  ]) {
    const deploy = workflow(name).jobs.deploy;
    assert.equal(deploy.environment, '${{ inputs.target_environment }}');
    assert.deepEqual(deploy.permissions, {
      contents: 'read',
      actions: 'read',
      'id-token': 'write',
    });
    const mintStep = deploy.steps.find(step => step.id === 'sts');
    assert.equal(mintStep.run, 'bash scripts/ci/sts-deploy-token.sh mint');
    assert.equal(mintStep.env.STS_DEPLOY_SCRIPT, scriptName);
    assert.equal(mintStep.env.STS_ENVIRONMENT, '${{ inputs.target_environment }}');
    const upload = deploy.steps.find(step => step.id === 'deploy');
    assert.equal(upload['working-directory'], '${{ env.WORKER }}');
    assert.equal(upload.env.BUNDLE_TAG, '${{ steps.bundle.outputs.hash }}');
    assert.equal(
      deploy.steps.find(step => step.name === 'Checkout code').with.ref,
      '${{ inputs.source_sha || github.sha }}'
    );
    assert.ok(
      deploy.steps.some(step => step.name === 'Require UTS migrations for the checked-out SHA')
    );
  }
});

test('audit-relay deploys from its own workflow and STS identity outside the shared matrix', () => {
  const detect = workers.jobs['detect-changes'];
  assert.equal(
    detect.outputs['deploy-audit-relay'],
    '${{ steps.set-matrix.outputs.deploy-audit-relay }}'
  );
  assert.equal(workers.on.workflow_call.inputs.deploy_audit_relay.default, '');
  // The manually selected audit-relay folder skips the shared manual and pinned jobs.
  assert.match(workers.jobs['deploy-manual-sts'].if, /inputs\.worker != 'services\/audit-relay'/);
  assert.match(workers.jobs['deploy-pinned-version'].if, /inputs\.pinned_worker != 'audit-relay'/);

  const script = detect.steps.find(step => step.id === 'set-matrix').run;
  const decideAuditRelay = changed =>
    execFileSync(
      'bash',
      [
        '--noprofile',
        '--norc',
        '-eo',
        'pipefail',
        '-c',
        [
          `CHANGED=(${changed.map(dir => `'${dir}'`).join(' ')})`,
          script.slice(
            script.indexOf('DEPLOY_AUDIT_RELAY=false'),
            script.indexOf('echo "deploy-audit-relay=')
          ),
          'echo "$DEPLOY_AUDIT_RELAY"',
        ].join('\n'),
      ],
      { encoding: 'utf8' }
    ).trim();
  assert.equal(decideAuditRelay(['services/audit-relay']), 'true');
  assert.equal(decideAuditRelay(['services/uts', 'services/audit-relay']), 'true');
  assert.equal(decideAuditRelay(['services/uts']), 'false');
  assert.equal(decideAuditRelay(['services/audit-relay-other']), 'false');
  assert.equal(decideAuditRelay([]), 'false');

  const job = workers.jobs['deploy-audit-relay-sts'];
  assert.deepEqual([job.needs].flat(), ['admit-manual', 'deploy-sts-first-sts']);
  assert.match(job.if, /needs\.deploy-sts-first-sts\.result == 'success'/);
  assert.match(job.if, /inputs\.deploy_audit_relay == 'true'/);
  assert.match(job.if, /inputs\.worker == 'services\/audit-relay'/);
  assert.equal(job.uses, './.github/workflows/deploy-audit-relay.yml');
  assert.deepEqual(job.permissions, {
    contents: 'read',
    actions: 'read',
    'id-token': 'write',
  });
  assert.deepEqual(job.with, {
    target_environment: '${{ inputs.target_environment }}',
    admission:
      "${{ inputs.worker != '' && needs.admit-manual.outputs.admission || inputs.worker == '' && inputs.admission || '' }}",
    source_sha:
      "${{ inputs.worker != '' && needs.admit-manual.outputs.source_sha || inputs.worker == '' && (inputs.source_sha || (inputs.admission == '' && github.sha)) || '' }}",
    manual: "${{ inputs.worker == 'services/audit-relay' }}",
  });
  const runs = inputs => jobRuns(job, { vars: {}, target_environment: 'production', inputs });
  assert.equal(runs({ deploy_audit_relay: 'true' }), true);
  assert.equal(runs({ deploy_audit_relay: 'false', worker: 'services/audit-relay' }), true);
  assert.equal(runs({ deploy_audit_relay: 'false' }), false);

  const deploy = workflow('deploy-audit-relay').jobs.deploy;
  assert.equal(deploy.environment, '${{ inputs.target_environment }}');
  assert.deepEqual(deploy.permissions, {
    contents: 'read',
    actions: 'read',
    'id-token': 'write',
  });
  const mintStep = deploy.steps.find(step => step.id === 'sts');
  assert.equal(mintStep.run, 'bash scripts/ci/sts-deploy-token.sh mint');
  assert.equal(mintStep.env.STS_DEPLOY_SCRIPT, 'audit-relay');
  // audit-relay has no UTS migration gate.
  assert.equal(
    deploy.steps.some(step => step.name === 'Require UTS migrations for the checked-out SHA'),
    false
  );
  const pin = deploy.steps.find(step => step.id === 'pin');
  assert.match(pin.run, /services\/audit-relay\/node_modules\/\.bin\/wrangler/);
  assert.match(pin.run, /--name audit-relay/);
});

test('internal-read-proxy deploys from its own workflow and STS identity outside the shared matrix', () => {
  const detect = workers.jobs['detect-changes'];
  assert.equal(
    detect.outputs['deploy-internal-read-proxy'],
    '${{ steps.set-matrix.outputs.deploy-internal-read-proxy }}'
  );
  assert.equal(workers.on.workflow_call.inputs.deploy_internal_read_proxy.default, '');
  // The manually selected internal-read-proxy folder skips the shared manual and pinned jobs.
  assert.match(
    workers.jobs['deploy-manual-sts'].if,
    /inputs\.worker != 'services\/internal-read-proxy'/
  );
  assert.match(
    workers.jobs['deploy-pinned-version'].if,
    /inputs\.pinned_worker != 'internal-read-proxy'/
  );

  const script = detect.steps.find(step => step.id === 'set-matrix').run;
  const decideInternalReadProxy = changed =>
    execFileSync(
      'bash',
      [
        '--noprofile',
        '--norc',
        '-eo',
        'pipefail',
        '-c',
        [
          `CHANGED=(${changed.map(dir => `'${dir}'`).join(' ')})`,
          script.slice(
            script.indexOf('DEPLOY_INTERNAL_READ_PROXY=false'),
            script.indexOf('echo "deploy-internal-read-proxy=')
          ),
          'echo "$DEPLOY_INTERNAL_READ_PROXY"',
        ].join('\n'),
      ],
      { encoding: 'utf8' }
    ).trim();
  assert.equal(decideInternalReadProxy(['services/internal-read-proxy']), 'true');
  assert.equal(decideInternalReadProxy(['services/uts', 'services/internal-read-proxy']), 'true');
  assert.equal(decideInternalReadProxy(['services/uts']), 'false');
  assert.equal(decideInternalReadProxy(['services/internal-read-proxy-other']), 'false');
  assert.equal(decideInternalReadProxy([]), 'false');

  const job = workers.jobs['deploy-internal-read-proxy-sts'];
  assert.deepEqual([job.needs].flat(), ['admit-manual', 'deploy-sts-first-sts']);
  assert.match(job.if, /needs\.deploy-sts-first-sts\.result == 'success'/);
  assert.match(job.if, /inputs\.deploy_internal_read_proxy == 'true'/);
  assert.match(job.if, /inputs\.worker == 'services\/internal-read-proxy'/);
  assert.equal(job.uses, './.github/workflows/deploy-internal-read-proxy.yml');
  assert.deepEqual(job.permissions, {
    contents: 'read',
    actions: 'read',
    'id-token': 'write',
  });
  assert.deepEqual(job.with, {
    target_environment: '${{ inputs.target_environment }}',
    admission:
      "${{ inputs.worker != '' && needs.admit-manual.outputs.admission || inputs.worker == '' && inputs.admission || '' }}",
    source_sha:
      "${{ inputs.worker != '' && needs.admit-manual.outputs.source_sha || inputs.worker == '' && (inputs.source_sha || (inputs.admission == '' && github.sha)) || '' }}",
    manual: "${{ inputs.worker == 'services/internal-read-proxy' }}",
  });
  const runs = inputs => jobRuns(job, { vars: {}, target_environment: 'production', inputs });
  assert.equal(runs({ deploy_internal_read_proxy: 'true' }), true);
  assert.equal(
    runs({ deploy_internal_read_proxy: 'false', worker: 'services/internal-read-proxy' }),
    true
  );
  assert.equal(runs({ deploy_internal_read_proxy: 'false' }), false);

  const deploy = workflow('deploy-internal-read-proxy').jobs.deploy;
  assert.equal(deploy.environment, '${{ inputs.target_environment }}');
  assert.deepEqual(deploy.permissions, {
    contents: 'read',
    actions: 'read',
    'id-token': 'write',
  });
  const mintStep = deploy.steps.find(step => step.id === 'sts');
  assert.equal(mintStep.run, 'bash scripts/ci/sts-deploy-token.sh mint');
  assert.equal(mintStep.env.STS_DEPLOY_SCRIPT, 'internal-read-proxy');
  // internal-read-proxy has no UTS migration gate.
  assert.equal(
    deploy.steps.some(step => step.name === 'Require UTS migrations for the checked-out SHA'),
    false
  );
  const pin = deploy.steps.find(step => step.id === 'pin');
  assert.match(pin.run, /services\/internal-read-proxy\/node_modules\/\.bin\/wrangler/);
  assert.match(pin.run, /--name internal-read-proxy/);
});

test('cloud-agent-next deploys from its own workflow and STS identity outside the shared matrix', () => {
  const detect = workers.jobs['detect-changes'];
  assert.equal(
    detect.outputs['deploy-cloud-agent-next'],
    '${{ steps.set-matrix.outputs.deploy-cloud-agent-next }}'
  );
  assert.equal(workers.on.workflow_call.inputs.deploy_cloud_agent_next.default, '');
  // The manually selected cloud-agent-next folder skips the shared manual and pinned jobs.
  assert.match(
    workers.jobs['deploy-manual-sts'].if,
    /inputs\.worker != 'services\/cloud-agent-next'/
  );
  assert.match(
    workers.jobs['deploy-pinned-version'].if,
    /inputs\.pinned_worker != 'cloud-agent-next'/
  );

  const script = detect.steps.find(step => step.id === 'set-matrix').run;
  const decideCloudAgentNext = changed =>
    execFileSync(
      'bash',
      [
        '--noprofile',
        '--norc',
        '-eo',
        'pipefail',
        '-c',
        [
          `CHANGED=(${changed.map(dir => `'${dir}'`).join(' ')})`,
          script.slice(
            script.indexOf('DEPLOY_CLOUD_AGENT_NEXT=false'),
            script.indexOf('echo "deploy-cloud-agent-next=')
          ),
          'echo "$DEPLOY_CLOUD_AGENT_NEXT"',
        ].join('\n'),
      ],
      { encoding: 'utf8' }
    ).trim();
  assert.equal(decideCloudAgentNext(['services/cloud-agent-next']), 'true');
  assert.equal(decideCloudAgentNext(['services/uts', 'services/cloud-agent-next']), 'true');
  assert.equal(decideCloudAgentNext(['services/uts']), 'false');
  assert.equal(decideCloudAgentNext(['services/cloud-agent-next-other']), 'false');
  assert.equal(decideCloudAgentNext([]), 'false');

  const job = workers.jobs['deploy-cloud-agent-next-sts'];
  assert.deepEqual([job.needs].flat(), ['admit-manual', 'deploy-sts-first-sts']);
  assert.match(job.if, /needs\.deploy-sts-first-sts\.result == 'success'/);
  assert.match(job.if, /inputs\.deploy_cloud_agent_next == 'true'/);
  assert.match(job.if, /inputs\.worker == 'services\/cloud-agent-next'/);
  assert.equal(job.uses, './.github/workflows/deploy-cloud-agent-next.yml');
  assert.deepEqual(job.permissions, {
    contents: 'read',
    actions: 'read',
    'id-token': 'write',
  });
  assert.deepEqual(job.with, {
    target_environment: '${{ inputs.target_environment }}',
    admission:
      "${{ inputs.worker != '' && needs.admit-manual.outputs.admission || inputs.worker == '' && inputs.admission || '' }}",
    source_sha:
      "${{ inputs.worker != '' && needs.admit-manual.outputs.source_sha || inputs.worker == '' && (inputs.source_sha || (inputs.admission == '' && github.sha)) || '' }}",
    manual: "${{ inputs.worker == 'services/cloud-agent-next' }}",
  });
  const runs = inputs =>
    jobRuns(job, {
      vars: {},
      target_environment: 'production',
      inputs: {
        deploy_cloud_agent_after_session_ingest: 'false',
        deploy_cloud_agent_after_session_sync: 'false',
        worker_matrix: '[]',
        ...inputs,
      },
    });
  assert.equal(runs({ deploy_cloud_agent_next: 'true' }), true);
  assert.equal(
    runs({ deploy_cloud_agent_next: 'false', worker: 'services/cloud-agent-next' }),
    true
  );
  assert.equal(runs({ deploy_cloud_agent_next: 'false' }), false);
  // An ordered selection deploys through deploy-cloud-agent-after-dependencies-sts alone.
  assert.equal(
    runs({
      deploy_cloud_agent_next: 'true',
      deploy_cloud_agent_after_session_ingest: 'true',
    }),
    false
  );
  assert.equal(
    runs({
      deploy_cloud_agent_next: 'true',
      deploy_cloud_agent_after_session_sync: 'true',
    }),
    false
  );

  const deploy = workflow('deploy-cloud-agent-next').jobs.deploy;
  assert.equal(deploy.environment, '${{ inputs.target_environment }}');
  assert.deepEqual(deploy.permissions, {
    contents: 'read',
    actions: 'read',
    'id-token': 'write',
  });
  const mintSteps = deploy.steps.filter(
    step => step.run === 'bash scripts/ci/sts-deploy-token.sh mint'
  );
  assert.equal(mintSteps.length, 2, 'runtime and deploy tokens mint in sequence');
  for (const mintStep of mintSteps) {
    assert.equal(mintStep.env.STS_DEPLOY_SCRIPT, 'cloud-agent-next');
  }
  assert.equal(mintSteps[0].env.STS_ENVIRONMENT, '${{ inputs.target_environment }}');
  assert.equal(
    mintSteps[1].env.STS_ENVIRONMENT,
    "${{ inputs.pinned_version_id != '' && 'production' || inputs.target_environment }}"
  );
  assert.equal(deploy['timeout-minutes'], "${{ inputs.pinned_version_id != '' && 15 || 90 }}");
  const fullInstall = deploy.steps.find(
    step => step.name === 'Install cloud-agent-next dependencies'
  );
  assert.equal(fullInstall.if, "inputs.pinned_version_id == ''");
  const bunSetup = deploy.steps.find(step => step.name === 'Setup Bun');
  assert.equal(bunSetup.if, "inputs.pinned_version_id == ''");
  const pinnedSetupNode = deploy.steps.find(
    step => step.name === 'Setup Node.js (pinned, uncached)'
  );
  assert.equal(pinnedSetupNode.if, "inputs.pinned_version_id != ''");
  assert.equal(pinnedSetupNode.with['package-manager-cache'], false);
  assert.equal(pinnedSetupNode.with.cache, undefined);
  const pinnedInstall = deploy.steps.find(step => step.name === 'Install pinned deploy tooling');
  assert.equal(pinnedInstall.if, "inputs.pinned_version_id != ''");
  assert.match(
    pinnedInstall.run,
    /pnpm install --frozen-lockfile --ignore-scripts --filter kilocode-monorepo --filter cloudflare-sts/
  );
  const validatePinned = deploy.steps.find(
    step => step.name === 'Validate pinned deployment inputs'
  );
  assert.equal(validatePinned.env.TARGET_ENVIRONMENT, '${{ inputs.target_environment }}');
  assert.match(validatePinned.run, /\$TARGET_ENVIRONMENT != 'production'/);
  const revokeIndex = deploy.steps.findIndex(step => step.name === 'Revoke the deploy token');
  const stageIndex = deploy.steps.findIndex(
    step => step.name === 'Stage Cloud Agent Sentry source maps'
  );
  const retryIndex = deploy.steps.findIndex(
    step => step.name === 'Deploy cloud-agent-next (retry)'
  );
  assert.ok(
    revokeIndex > retryIndex && revokeIndex < stageIndex,
    'revoke runs before Sentry staging'
  );
  assert.equal(
    deploy.steps[revokeIndex].env.STS_ENVIRONMENT,
    "${{ inputs.pinned_version_id != '' && 'production' || inputs.target_environment }}"
  );
  // cloud-agent-next has no UTS migration gate.
  assert.equal(
    deploy.steps.some(step => step.name === 'Require UTS migrations for the checked-out SHA'),
    false
  );
  const pin = deploy.steps.find(step => step.id === 'pin');
  assert.match(pin.run, /services\/sts\/node_modules\/\.bin\/wrangler/);
  assert.match(pin.run, /--name cloud-agent-next/);
  // A pin skips every runtime-preparation step.
  for (const id of ['sts_runtime', 'r2', 'runtime']) {
    assert.equal(
      deploy.steps.find(step => step.id === id).if,
      "inputs.pinned_version_id == ''",
      id
    );
  }
});

test('the STS Worker deploys before every Worker that reads its secret bundle', () => {
  const detect = workers.jobs['detect-changes'];
  assert.equal(
    detect.outputs['deploy-sts-first'],
    '${{ steps.set-matrix.outputs.deploy-sts-first }}'
  );
  assert.equal(workers.on.workflow_call.inputs.deploy_sts_first.default, '');
  assert.equal(
    workers.on.workflow_call.outputs['deploy-sts-first'].value,
    '${{ jobs.detect-changes.outputs.deploy-sts-first }}'
  );

  // The flag is set whenever services/sts changed, and the decision is emitted before the
  // matrix filter removes it.
  const script = detect.steps.find(step => step.id === 'set-matrix').run;
  const start = script.indexOf('DEPLOY_STS_FIRST=false');
  const end = script.indexOf('echo "deploy-sts-first=');
  assert.ok(start >= 0 && end > start, 'the STS order decision must exist');
  const decide = changed =>
    execFileSync(
      'bash',
      [
        '--noprofile',
        '--norc',
        '-eo',
        'pipefail',
        '-c',
        [
          `CHANGED=(${changed.map(dir => `'${dir}'`).join(' ')})`,
          script.slice(start, end),
          'echo "$DEPLOY_STS_FIRST"',
        ].join('\n'),
      ],
      { encoding: 'utf8' }
    ).trim();
  assert.equal(decide(['services/sts', 'services/latency-ingest']), 'true');
  assert.equal(decide(['services/latency-ingest']), 'false');
  assert.equal(decide([]), 'false');
  assert.equal(decide(['services/sts-admin']), 'false');

  // An STS-only change publishes `[]`, not an empty string: the deploy call runs the ordered
  // job and the empty-call guard stays skipped.
  assert.equal(
    evaluateExpression(workers.jobs['missing-selection'].if, {
      cancelled: false,
      github: { repository: 'Kilo-Org/cloud' },
      inputs: { worker: '', base_sha: '', worker_matrix: '[]' },
      needs: { 'deploy-pinned-version': { result: 'skipped' } },
    }),
    false,
    'an STS-only matrix is a selection, not an empty call'
  );

  // The pipeline forwards the detected flag into the deploy call.
  assert.equal(
    production.jobs['deploy-workers'].with.deploy_sts_first,
    '${{ needs.detect-workers.outputs.deploy-sts-first }}'
  );

  const first = workers.jobs['deploy-sts-first-sts'];
  assert.deepEqual([first.needs].flat(), ['admit-manual']);
  assert.equal(
    first.if,
    "!cancelled() && github.repository == 'Kilo-Org/cloud' && github.ref == 'refs/heads/main' && (inputs.worker == '' || needs.admit-manual.result == 'success') && (inputs.deploy_sts_first == 'true' || inputs.worker == 'services/sts')"
  );
  assert.deepEqual(first.permissions, {
    contents: 'read',
    actions: 'read',
    'id-token': 'write',
  });
  // sts deploys from its dedicated workflow under ci-deploy-sts, so no shared deploy job can
  // mint its token; the ordered job and a manual services/sts dispatch both call it.
  assert.equal(first.uses, './.github/workflows/deploy-sts.yml');
  assert.deepEqual(first.with, {
    target_environment: '${{ inputs.target_environment }}',
    admission:
      "${{ inputs.worker != '' && needs.admit-manual.outputs.admission || inputs.worker == '' && inputs.admission || '' }}",
    source_sha:
      "${{ inputs.worker != '' && needs.admit-manual.outputs.source_sha || inputs.worker == '' && (inputs.source_sha || (inputs.admission == '' && github.sha)) || '' }}",
    manual: "${{ inputs.worker == 'services/sts' }}",
  });
  assert.equal(first.steps, undefined);

  // The dedicated workflow keeps the job name the deployment watch recognizes, the STS
  // script tag the policy maps, and the deployed-commit attribution.
  const deploy = workflow('deploy-sts').jobs.deploy;
  assert.equal(deploy.name, 'Deploy services/sts');
  assert.equal(deploy.environment, '${{ inputs.target_environment }}');
  const mint = deploy.steps.find(step => step.id === 'sts');
  assert.equal(mint.run, 'bash scripts/ci/sts-deploy-token.sh mint');
  assert.equal(mint.env.STS_DEPLOY_SCRIPT, 'sts');
  const deploySource = deploy.steps.find(step => step.id === 'source');
  assert.equal(deploySource.run, 'echo "sha=$(git rev-parse HEAD)" >> "$GITHUB_OUTPUT"');
  assert.equal(deploySource['working-directory'], '${{ env.WORKER }}');
  const upload = deploy.steps.find(step => step.id === 'deploy');
  assert.equal(upload['working-directory'], '${{ env.WORKER }}');
  assert.equal(upload.env.BUNDLE_TAG, '${{ steps.bundle.outputs.hash }}');
  assert.equal(upload.env.SOURCE_SHA, '${{ steps.source.outputs.sha }}');
  // The watch reads the pinned deployment id from this receipt, not from deploy logs.
  assert.equal(
    deploy.steps.find(step => step.id === 'pin').name,
    'Deploy and verify the pinned version'
  );
  assert.ok(deploy.steps.some(step => step.name.startsWith('Record STS deployment ')));

  // Every dependent path waits for the ordered deployment, and a failed prerequisite keeps a
  // dependent Worker from starting: its cached `denied` bundle would outlive the STS rollout.
  for (const id of ['deploy-changed-sts', 'deploy-session-ingest-sts', 'deploy-session-sync-sts']) {
    const job = workers.jobs[id];
    assert.deepEqual([job.needs].flat(), ['deploy-sts-first-sts'], id);
    assert.match(job.if, /!cancelled\(\)/, id);
    assert.match(job.if, /inputs\.deploy_sts_first != 'true'/, id);
    assert.match(job.if, /needs\.deploy-sts-first-sts\.result == 'success'/, id);
    const context = result => ({
      cancelled: false,
      github: { repository: 'Kilo-Org/cloud' },
      inputs: {
        worker_matrix: '["services/latency-ingest"]',
        deploy_sts_first: 'true',
        deploy_cloud_agent_after_session_ingest: 'true',
        deploy_cloud_agent_after_session_sync: 'true',
        deploy_uts: 'false',
        deploy_uts_feed: 'false',
      },
      needs: { 'deploy-sts-first-sts': { result } },
    });
    assert.equal(
      evaluateExpression(job.if, context('failure')),
      false,
      `${id} must not start after a failed STS deploy`
    );
    assert.equal(
      evaluateExpression(job.if, context('success')),
      true,
      `${id} must start after a successful STS deploy`
    );
    assert.equal(
      evaluateExpression(job.if, {
        ...context('skipped'),
        inputs: { ...context('skipped').inputs, deploy_sts_first: '' },
      }),
      true,
      `${id} runs without an ordered STS deploy`
    );
  }
});

test('STS readiness blocks dependent Workers on a failed or empty key set', t => {
  const steps = workflow('deploy-sts').jobs.deploy.steps;
  const probe = steps.find(step => step.id === 'readiness');
  const retry = steps.findIndex(step => step.name === 'Deploy to Cloudflare Workers (retry)');
  assert.ok(retry >= 0 && steps.indexOf(probe) > retry);
  assert.equal(probe.if, undefined);
  assert.ok(!probe['continue-on-error']);
  const dir = mkdtempSync(join(tmpdir(), 'sts-readiness-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = `curl() {
    [[ "\${!#}" == https://sts.kilo-sts.dev/.well-known/jwks.json ]] || return 1
    printf '%s' "$BODY" > "$RUNNER_TEMP/sts-jwks.json"
    printf '%s' "$STATUS"
    return "$EXIT_CODE"
  }
  ${probe.run}`;
  const run = (status, body, exitCode = 0) =>
    spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
      env: { ...process.env, RUNNER_TEMP: dir, STATUS: status, BODY: body, EXIT_CODE: exitCode },
    }).status;
  const healthy = '{"keys":[{"kid":"current","kty":"AKP","alg":"ML-DSA-87","pub":"abc"}]}';
  const ed25519 = '{"keys":[{},{"kid":"current","kty":"OKP","crv":"Ed25519","x":"abc"}]}';
  assert.equal(run(200, healthy), 0);
  assert.equal(run(200, ed25519), 0);
  assert.notEqual(run(200, healthy, 28), 0);
  assert.notEqual(run(302, healthy), 0);
  for (const body of [
    '',
    'not json',
    '{}',
    '{"keys":[]}',
    '{"keys":[{}]}',
    '{"keys":[{"kid":"current"},{"kty":"AKP"}]}',
    '{"keys":[{"kid":"current","kty":"AKP"}]}',
    '{"keys":[{"kid":"current","kty":"AKP","alg":"ML-DSA-87","pub":""}]}',
    '{"keys":[{"kid":"current","kty":"OKP","crv":"Ed25519"}]}',
    '{"keys":[{"kid":"","kty":"OKP","crv":"Ed25519","x":"abc"}]}',
    '{"keys":[{"kid":"","kty":"AKP"},{"kid":"current","kty":""}]}',
    '{"keys":[{"kid":1,"kty":"AKP"},{"kid":"current","kty":1}]}',
  ]) {
    assert.notEqual(run(200, body), 0);
  }
});

test('a Pages pin move deploys the output shell beside Pages', t => {
  const detect = workers.jobs['detect-changes'];
  const script = detect.steps.find(step => step.id === 'set-matrix').run;
  const start = script.indexOf('CHANGED=()');
  const end = script.indexOf('DEPLOY_CLOUD_AGENT_AFTER_SESSION_INGEST=false');
  assert.ok(start >= 0 && end > start, 'the change loop must exist');
  const loop = script.slice(start, end);

  const directory = mkdtempSync(join(tmpdir(), 'pages-pin-detection-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
  const commit = (files, message) => {
    for (const [file, contents] of Object.entries(files)) {
      mkdirSync(join(directory, file, '..'), { recursive: true });
      writeFileSync(join(directory, file), contents);
    }
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  const base = commit(
    {
      'services/pages/source.json': '{"tag":"pages-000000000000"}',
      'services/pages/README.md': 'Pages',
      'services/pages-prod/source.json': '{"tag":"pages-000000000000"}',
      'services/pages-prod/README.md': 'Pages prod',
      'services/pages-output/wrangler.jsonc': '{}',
    },
    'base'
  );

  // Detection on `branch` against `base`. `narrow` stands for the workspace
  // rule: what scripts/affected-workspaces.mjs selected. Without it the broad
  // rule runs, as when that detection is unavailable.
  const detected = (branch, narrow) => {
    git('checkout', '-q', branch);
    return execFileSync(
      'bash',
      [
        '--noprofile',
        '--norc',
        '-eo',
        'pipefail',
        '-c',
        [
          'TARGET_ENVIRONMENT=production',
          `BASE_SHA=${base}`,
          'DEPLOYABLE=(services/pages services/pages-prod services/pages-output)',
          `NARROW=${narrow === undefined ? 'false' : 'true'}`,
          'WORKSPACE_DIRS=$(printf "%s\\n" services/pages services/pages-prod services/pages-output)',
          `AFFECTED_DIRS=$(printf "%s\\n" ${(narrow ?? []).join(' ')})`,
          'has_named_environment() { return 1; }',
          loop,
          'printf "%s\\n" "${CHANGED[@]}"',
        ].join('\n'),
      ],
      { cwd: directory, encoding: 'utf8' }
    )
      .trim()
      .split('\n')
      .filter(Boolean);
  };

  git('checkout', '-q', '-b', 'prod-pin', base);
  commit({ 'services/pages-prod/source.json': '{"tag":"pages-111111111111"}' }, 'prod-pin');
  const prodAndShell = ['services/pages-prod', 'services/pages-output'];
  // The source.json rule selects the shell whatever the workspace rule says.
  assert.deepEqual(
    detected('prod-pin'),
    prodAndShell,
    'a prod pin move deploys the shell when workspace detection is unavailable'
  );
  assert.deepEqual(
    detected('prod-pin', ['services/pages-prod']),
    prodAndShell,
    'a prod pin move deploys the shell when the workspace rule selected only pages-prod'
  );

  // A staging-only pin move in services/pages must not deploy the production output shell.
  git('checkout', '-q', '-b', 'staging-pin', base);
  commit({ 'services/pages/source.json': '{"tag":"pages-222222222222"}' }, 'staging-pin');
  assert.deepEqual(
    detected('staging-pin'),
    ['services/pages'],
    'a staging pin move leaves the production output shell untouched'
  );

  // A change to the shared archive code reaches the shell through the
  // workspace rule alone: the shell's build imports ../pages/scripts/, so
  // affected-workspaces.mjs selects it as a reader of services/pages.
  git('checkout', '-q', '-b', 'loader', base);
  commit({ 'services/pages/scripts/pinned.mjs': 'export {};' }, 'loader');
  const pagesAndShell = ['services/pages', 'services/pages-output'];
  assert.deepEqual(
    detected('loader', pagesAndShell),
    pagesAndShell,
    'the workspace rule selects the reader'
  );
  assert.deepEqual(detected('loader', ['services/pages']), ['services/pages']);

  git('checkout', '-q', '-b', 'docs', base);
  commit({ 'services/pages-prod/README.md': 'Pages prod, again' }, 'docs');
  assert.deepEqual(
    detected('docs'),
    ['services/pages-prod'],
    'another pages-prod change leaves the shell'
  );
});

test('Vercel deployment steps pass the deployment URL as one argument', () => {
  // The promote step reads the caller URL from its env. The stage step accepts
  // the single https line that `vercel deploy` prints and writes it as the
  // deployment_url output. Both steps run here under bash -e with a stub
  // vercel, so the assertions read the arguments the CLI receives and the
  // output the stage step writes.
  const VERCEL_STUB = [
    '#!/usr/bin/env bash',
    'printf \'BIN %s\\n\' "$0" >> "$ARGV_LOG"',
    'printf \'PROJECT %s\\n\' "${VERCEL_PROJECT_ID:-}" >> "$ARGV_LOG"',
    'for argument in "$@"; do',
    '  printf \'%s\\n\' "$argument" >> "$ARGV_LOG"',
    'done',
    'if [ "$1" = deploy ]; then',
    '  printf \'%s\\n\' "$DEPLOY_OUTPUT"',
    'fi',
    'exit 0',
    '',
  ].join('\n');

  // Reads one step of a loaded workflow by its name, with the job-level env the
  // runner exports around it.
  const findStep = (document, name) => {
    for (const job of Object.values(document.jobs)) {
      const step = (job.steps ?? []).find(candidate => candidate.name === name);
      if (step) return { jobEnv: job.env ?? {}, stepEnv: step.env ?? {}, run: step.run };
    }
    assert.fail(`the workflow must define a step named ${name}`);
  };

  // Evaluates a GitHub expression the way the runner does for these workflows,
  // which only use comparison, `&&`/`||`, `!`, indexing and `format`.
  const evaluate = (expression, context) =>
    runInNewContext(expression, {
      ...context,
      format: (template, ...args) =>
        template.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)])),
    });

  // Applies the runner expression substitution against that context.
  const substituteExpressions = (text, context) =>
    text.replace(/\$\{\{\s*([\s\S]*?)\s*\}\}/g, (_, expression) =>
      String(evaluate(expression, context) ?? '')
    );

  const CURL_STUB = [
    '#!/usr/bin/env bash',
    'call_file="$ARGV_LOG.count"',
    'call=$(cat "$call_file" 2>/dev/null || echo 0)',
    'call=$((call + 1))',
    'printf \'%s\\n\' "$call" > "$call_file"',
    'for argument in "$@"; do',
    '  printf \'ARG %s %s\\n\' "$call" "$(printf \'%s\' "$argument" | base64 | tr -d \'\\n\')" >> "$ARGV_LOG"',
    'done',
    'printf \'CONFIG %s %s\\n\' "$call" "$(base64 | tr -d \'\\n\')" >> "$ARGV_LOG"',
    'n=0',
    '[ -f "$CURL_STATE" ] && n=$(cat "$CURL_STATE")',
    'n=$((n + 1))',
    'printf \'%s\\n\' "$n" > "$CURL_STATE"',
    'total=$(printf \'%s\\n\' "$CURL_DEPLOYMENTS" | wc -l)',
    'index=$n',
    '[ "$index" -gt "$total" ] && index=$total',
    'body=$(printf \'%s\\n\' "$CURL_DEPLOYMENTS" | sed -n "${index}p")',
    'case "$*" in',
    '  *api.vercel.com/v13/deployments*)',
    '    if [ "$body" = FAIL ]; then',
    '      exit 22',
    '    fi',
    '    printf \'%s\' "$body"',
    '    ;;',
    "  *) printf '{}' ;;",
    'esac',
    '',
  ].join('\n');

  const SLEEP_STUB = ['#!/usr/bin/env bash', 'exit 0', ''].join('\n');

  // Runs a step the way the runner does: bash -e, a stub vercel first on PATH
  // and at the handed-over location, the evaluated env, and a temporary
  // GITHUB_OUTPUT. A step that calls curl gets that stub too: it records every
  // argv and stdin config per call, serves the given deployment bodies in
  // order (repeating the last), and fails with curl's code 22 on `FAIL`.
  // `sleep` is a no-op so retries do not slow the suite.
  const runStep = ({ document, name, context, deployOutput, githubSha, curlDeployments }) => {
    const { jobEnv, stepEnv, run } = findStep(document, name);
    const directory = mkdtempSync(join(tmpdir(), 'vercel-step-'));
    try {
      const bin = join(directory, 'bin');
      const runnerTemp = join(directory, 'runner-temp');
      const argvLog = join(directory, 'argv');
      const githubOutput = join(directory, 'github-output');
      mkdirSync(bin);
      mkdirSync(join(runnerTemp, 'vercel-cli', 'bin'), { recursive: true });
      writeFileSync(argvLog, '');
      writeFileSync(githubOutput, '');
      writeFileSync(join(bin, 'vercel'), VERCEL_STUB, { mode: 0o755 });
      writeFileSync(join(runnerTemp, 'vercel-cli', 'bin', 'vercel'), VERCEL_STUB, { mode: 0o755 });
      if (curlDeployments !== undefined) {
        writeFileSync(join(bin, 'curl'), CURL_STUB, { mode: 0o755 });
        writeFileSync(join(bin, 'sleep'), SLEEP_STUB, { mode: 0o755 });
      }
      const stepContext = { ...context, runner: { temp: runnerTemp } };
      const evaluatedJobEnv = {};
      for (const [key, value] of Object.entries(jobEnv)) {
        evaluatedJobEnv[key] = substituteExpressions(value, stepContext);
      }
      stepContext.env = evaluatedJobEnv;
      const env = {
        ...process.env,
        ...evaluatedJobEnv,
        PATH: `${bin}:${process.env.PATH}`,
        ARGV_LOG: argvLog,
        CURL_DEPLOYMENTS: (curlDeployments ?? []).join('\n'),
        CURL_STATE: join(directory, 'curl-state'),
        DEPLOY_OUTPUT: deployOutput ?? '',
        GITHUB_OUTPUT: githubOutput,
        RUNNER_TEMP: runnerTemp,
      };
      // A runner sets GITHUB_SHA, and the stage step falls back to it when a
      // caller names no commit: clear it so that path is tested deliberately,
      // not from whatever environment the suite happens to run in.
      delete env.GITHUB_SHA;
      if (githubSha) env.GITHUB_SHA = githubSha;
      for (const [key, value] of Object.entries(stepEnv)) {
        env[key] = substituteExpressions(value, stepContext);
      }
      const result = spawnSync('bash', ['-e', '-c', substituteExpressions(run, stepContext)], {
        cwd: directory,
        encoding: 'utf8',
        env,
      });
      return {
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
        argv: readFileSync(argvLog, 'utf8').split('\n').filter(Boolean),
        output: readFileSync(githubOutput, 'utf8'),
        legacyBin: join(bin, 'vercel'),
        handedOverBin: join(runnerTemp, 'vercel-cli', 'bin', 'vercel'),
      };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };

  const markerExists = path => {
    try {
      readFileSync(path);
      return true;
    } catch {
      return false;
    }
  };

  const markerDirectory = mkdtempSync(join(tmpdir(), 'vercel-marker-'));
  try {
    const marker = join(markerDirectory, 'marker');
    const probeUrl = `https://probe.vercel.app"; touch ${marker}; echo "`;
    const stagedSha = 'c0ffee'.repeat(6) + 'c0ff';

    // The repository variables and step outputs the STS reads expose. A step
    // output is absent unless the test supplies it, so a missing output
    // exercises the no-fallback path.
    const contextFor = ({
      target = 'production',
      vercelProject = 'app',
      vercelToken,
      stsAxiom,
      deploymentUrl = probeUrl,
      sourceSha = stagedSha,
      annotationDataset = 'kilocode-app',
    } = {}) => ({
      vars: {
        VERCEL_ORG_ID: 'team_test',
        VERCEL_PROJECT_ID_APP_STS: 'prj_sts',
        VERCEL_PROJECT_ID_AI_GATEWAY_STS: 'prj_ai_gateway_sts',
        VERCEL_PROJECT_ID_AI_GATEWAY_SECURE_PROXY_STS: 'prj_proxy_sts',
      },
      steps: {
        vercel_oidc: {
          outputs: vercelToken === undefined ? {} : { token: vercelToken },
        },
        project: {
          outputs: {
            policy_id: 'pol_be65556d-990a-4727-9d29-f5c4b29bb9c0',
            project_id_var: `VERCEL_PROJECT_ID_${vercelProject.toUpperCase().replaceAll('-', '_')}_STS`,
          },
        },
        sts_axiom: {
          outputs: stsAxiom === undefined ? {} : { AXIOM_ANNOTATION_TOKEN: stsAxiom },
        },
        fingerprint: { outputs: { sha: WORKFLOW_FINGERPRINT } },
        'vercel-cli-cache': { outputs: { 'cache-hit': 'false' } },
      },
      inputs: {
        target_environment: target,
        vercel_project: vercelProject,
        source_sha: sourceSha,
        deployment_url: deploymentUrl,
        axiom_annotation_dataset: annotationDataset,
        axiom_expected_project: 'kilocode-app',
      },
      github: { ref: 'refs/heads/main', sha: sourceSha },
    });

    // Reads a step's env value as the runner evaluates it, where a missing
    // expression renders as the empty string.
    const envValue = (raw, context) => {
      const match = raw.match(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/);
      assert.ok(match, `the env value must be one expression: ${raw}`);
      return evaluate(match[1], context) ?? '';
    };

    const promote = workflow('promote-vercel-deployment');
    const promoteStep = findStep(promote, 'Promote Vercel deployment');
    const promoted = runStep({
      document: promote,
      name: 'Promote Vercel deployment',
      context: contextFor({ vercelToken: 'sts-token' }),
    });
    assert.equal(promoted.status, 0, promoted.stderr);
    assert.equal(markerExists(marker), false, 'the step passes the URL verbatim');
    const promoteIndex = promoted.argv.indexOf('promote');
    assert.ok(promoteIndex >= 0, `the stub must run promote: ${promoted.argv.join(' | ')}`);
    assert.equal(
      promoted.argv[promoteIndex + 1],
      probeUrl,
      'the deployment URL arrives as one argv element'
    );
    assert.ok(promoted.argv.includes('--token=sts-token'), 'promotion uses the exchanged token');
    assert.ok(promoted.argv.includes('--scope=kilocode'), 'the scope stays on the command');
    assert.equal(
      promoted.argv.find(entry => entry.startsWith('BIN ')),
      `BIN ${promoted.handedOverBin}`,
      'promotion uses the verified CLI'
    );

    // A missing exchange output leaves the token empty: there is no fallback.
    assert.equal(
      envValue(promoteStep.stepEnv.VERCEL_TOKEN, contextFor({ vercelToken: 'sts-token' })),
      'sts-token'
    );
    assert.equal(envValue(promoteStep.stepEnv.VERCEL_TOKEN, contextFor()), '');

    // Annotation reads its token only when a dataset is requested, and a
    // failed read skips the annotation instead of falling back.
    const promoteSteps = promote.jobs.promote.steps;
    const tokenRead = promoteSteps.find(step => step.id === 'vercel_oidc');
    const axiomRead = promoteSteps.find(step => step.id === 'sts_axiom');
    const annotated = contextFor({ vercelToken: 'sts-token', stsAxiom: 'sts-axiom' });
    const unannotated = contextFor({ vercelToken: 'sts-token', annotationDataset: '' });
    assert.equal(tokenRead.if, undefined, 'the promote exchange runs on every call');
    assert.equal(tokenRead.uses, './.github/actions/vercel-oidc-token');
    assert.equal(envValue(promote.jobs.promote.environment, annotated), 'production');
    assert.equal(
      envValue(promote.jobs.promote.environment, unannotated),
      'production-vercel-promote-secure-proxy'
    );
    assert.equal(
      envValue(tokenRead.with['policy-id'], annotated),
      'pol_a2e70474-851e-4673-89af-a79d064eda64'
    );
    assert.equal(
      envValue(tokenRead.with['policy-id'], unannotated),
      'pol_416bcedb-4149-4b39-9db0-78d122ae21a5'
    );
    assert.equal(axiomRead.uses, './.github/actions/sts-bundle');
    assert.equal(axiomRead.with.workload, 'ci-vercel-promote');
    assert.equal(axiomRead.with.secrets, 'AXIOM_ANNOTATION_TOKEN');
    assert.equal(tokenRead['continue-on-error'], undefined, 'the promote exchange fails closed');
    assert.equal(axiomRead['continue-on-error'], true, 'a failed annotation read only skips');
    assert.equal(axiomRead.if, "inputs.axiom_annotation_dataset != ''");
    const annotate = findStep(promote, 'Annotate production deployment in Axiom');
    assert.equal(
      envValue(annotate.stepEnv.AXIOM_ANNOTATION_TOKEN, contextFor({ stsAxiom: 'sts-axiom' })),
      'sts-axiom'
    );
    assert.equal(envValue(annotate.stepEnv.AXIOM_ANNOTATION_TOKEN, contextFor()), '');

    // The annotation reads the deployment with one direct API call. The token
    // rides a curl stdin config, the host is the only part of the URL that
    // reaches the request, and a warning never carries the response body.
    const deployment = {
      id: 'dpl_probe123',
      name: 'kilocode-app',
      target: 'production',
      readyState: 'READY',
      ready: Date.UTC(2026, 0, 2, 3, 4, 5),
      url: 'probe.vercel.app',
      meta: {
        githubCommitSha: 'a'.repeat(40),
        githubCommitMessage: 'Probe commit',
        githubCommitRef: 'main',
        githubCommitAuthorName: 'Probe',
      },
    };
    const deploymentJson = JSON.stringify(deployment);
    const deploymentLink = 'https://vercel.com/kilocode/kilocode-app/probe123';
    const expectedPayload = {
      datasets: ['kilocode-app'],
      type: 'kilocode-app-production-deployment',
      time: '2026-01-02T03:04:05Z',
      title: 'kilocode-app · aaaaaaaa',
      description: 'Probe commit · main · Probe',
      url: deploymentLink,
    };

    // Splits the curl stub's per-call argv and stdin config records.
    const parseCurlCalls = step => {
      const args = new Map();
      const configs = new Map();
      for (const entry of step.argv) {
        const argument = /^ARG (\d+) ([A-Za-z0-9+/=]*)$/.exec(entry);
        if (argument) {
          const id = Number(argument[1]);
          if (!args.has(id)) args.set(id, []);
          args.get(id).push(Buffer.from(argument[2], 'base64').toString('utf8'));
          continue;
        }
        const config = /^CONFIG (\d+) (.*)$/.exec(entry);
        if (config) configs.set(Number(config[1]), Buffer.from(config[2], 'base64').toString());
      }
      const ids = [...args.keys()].sort((a, b) => a - b);
      const calls = ids.map(id => args.get(id));
      return {
        ids,
        configs,
        lookup: calls.filter(call => call.some(argument => argument.includes('/v13/deployments/'))),
        axiom: calls.filter(
          call => call[call.length - 1] === 'https://api.axiom.co/v2/annotations'
        ),
      };
    };
    const runAnnotation = ({ deploymentUrl = 'https://probe.vercel.app/', curlDeployments }) =>
      runStep({
        document: promote,
        name: 'Annotate production deployment in Axiom',
        context: contextFor({ vercelToken: 'sts-token', stsAxiom: 'sts-axiom', deploymentUrl }),
        curlDeployments,
      });

    const annotatedStep = runAnnotation({ curlDeployments: [deploymentJson] });
    const annotatedCalls = parseCurlCalls(annotatedStep);
    assert.equal(annotatedStep.status, 0, annotatedStep.stderr);
    assert.equal(annotate.stepEnv.VERCEL_BIN, undefined, 'the annotation runs no Vercel CLI');
    assert.equal(
      annotatedStep.argv.some(entry => entry.startsWith('BIN ')),
      false,
      'the annotation never runs vercel inspect'
    );
    assert.equal(annotatedCalls.lookup.length, 1, 'one deployment lookup');
    assert.equal(annotatedCalls.axiom.length, 1, 'one annotation post');

    const [lookupArgs] = annotatedCalls.lookup;
    assert.equal(lookupArgs[0], '-q', 'the lookup ignores a runner .curlrc');
    assert.equal(lookupArgs[1], '-fsS', 'the lookup fails without printing a body');
    assert.equal(
      lookupArgs[lookupArgs.indexOf('--url') + 1],
      'https://api.vercel.com/v13/deployments/probe.vercel.app?teamId=team_ItxRShuUkJaEd9GmXMEEgunb',
      'the lookup names the validated host and the policy team'
    );
    for (const [flag, value] of [
      ['--connect-timeout', '10'],
      ['--max-time', '15'],
      ['--proto', '=https'],
      ['--max-filesize', '1048576'],
    ]) {
      assert.equal(lookupArgs[lookupArgs.indexOf(flag) + 1], value, `the lookup passes ${flag}`);
    }
    for (const flag of ['--tlsv1.3', '--no-location']) {
      assert.ok(lookupArgs.includes(flag), `the lookup passes ${flag}`);
    }
    const configIndex = lookupArgs.indexOf('--config');
    assert.deepEqual(
      lookupArgs.slice(configIndex, configIndex + 2),
      ['--config', '-'],
      'curl reads its config from stdin, not a file'
    );
    assert.equal(
      lookupArgs.some(argument => argument.includes('sts-token')),
      false,
      'the Vercel token stays off argv'
    );
    assert.equal(
      annotatedCalls.configs.get(annotatedCalls.ids[0]),
      'header = "Authorization: Bearer sts-token"\n',
      'curl receives exactly one Authorization config line from stdin'
    );

    const [axiomArgs] = annotatedCalls.axiom;
    assert.equal(axiomArgs[0], '-q', 'the annotation post ignores a runner .curlrc');
    const axiomHeaders = axiomArgs.flatMap((argument, index) =>
      argument === '--header' ? [axiomArgs[index + 1]] : []
    );
    assert.deepEqual(axiomHeaders, [
      'Authorization: Bearer sts-axiom',
      'X-Axiom-Org-Id: kilo-code-nvjh',
      'Content-Type: application/json',
    ]);
    assert.equal(axiomArgs[axiomArgs.indexOf('--request') + 1], 'POST');
    assert.deepEqual(
      JSON.parse(axiomArgs[axiomArgs.indexOf('--data') + 1]),
      expectedPayload,
      'the annotation payload names the deployment it read'
    );
    assert.doesNotMatch(annotatedStep.stdout, /unexpected deployment|not a bare https origin/);
    assert.match(
      annotatedStep.stdout,
      /Created Axiom annotation for Vercel deployment dpl_probe123/
    );

    // A non-READY deployment retries, and the annotation posts once it is READY.
    const buildingJson = JSON.stringify({ ...deployment, readyState: 'BUILDING' });
    const retried = runAnnotation({ curlDeployments: [buildingJson, deploymentJson] });
    const retriedCalls = parseCurlCalls(retried);
    assert.equal(retried.status, 0, retried.stderr);
    assert.equal(retriedCalls.lookup.length, 2, 'the lookup retries until READY');
    assert.equal(retriedCalls.axiom.length, 1, 'the annotation posts once');
    assert.match(retried.stdout, /Deployment not READY yet \(attempt 1, state=BUILDING\)/);

    // Five unsuccessful attempts never reach Axiom.
    const exhausted = runAnnotation({ curlDeployments: [buildingJson] });
    const exhaustedCalls = parseCurlCalls(exhausted);
    assert.equal(exhausted.status, 0, exhausted.stderr);
    assert.equal(exhaustedCalls.lookup.length, 5, 'the lookup exhausts five attempts');
    assert.equal(exhaustedCalls.axiom.length, 0, 'no annotation without READY');
    assert.match(exhausted.stdout, /Deployment not READY yet \(attempt 5, state=BUILDING\)/);

    const failed = runAnnotation({ curlDeployments: ['FAIL'] });
    const failedCalls = parseCurlCalls(failed);
    assert.equal(failed.status, 0, failed.stderr);
    assert.equal(failedCalls.lookup.length, 5, 'a failed lookup retries five times');
    assert.equal(failedCalls.axiom.length, 0, 'a failed lookup never annotates');
    assert.match(failed.stdout, /Vercel deployment lookup failed \(attempt 5\)/);

    // A deployment that is not this project's production release is never annotated.
    for (const [name, overrides] of [
      ['project', { name: 'other-app' }],
      ['target', { target: 'preview' }],
      ['id', { id: 'not-a-deployment' }],
    ]) {
      const rejected = runAnnotation({
        curlDeployments: [JSON.stringify({ ...deployment, ...overrides })],
      });
      const rejectedCalls = parseCurlCalls(rejected);
      assert.equal(rejected.status, 0, rejected.stderr);
      assert.equal(rejectedCalls.axiom.length, 0, `a mismatched ${name} never annotates`);
      assert.match(rejected.stdout, /Skipping annotation for unexpected deployment/);
    }

    // A URL that is not a bare https origin never reaches curl.
    for (const deploymentUrl of [
      probeUrl,
      'https://probe.vercel.app/../admin',
      'https://probe.vercel.app?team=other',
      'https://user@probe.vercel.app',
    ]) {
      const malformed = runAnnotation({ deploymentUrl, curlDeployments: [deploymentJson] });
      assert.equal(malformed.status, 0, malformed.stderr);
      assert.equal(
        parseCurlCalls(malformed).ids.length,
        0,
        `the annotation rejects ${deploymentUrl}`
      );
      assert.match(malformed.stdout, /DEPLOYMENT_URL is not a bare https origin/);
      assert.equal(markerExists(marker), false);
    }

    // The secure proxy promotes without annotation: no dataset, no Axiom secret.
    const securePromote = secureProxy.jobs['promote-secure-proxy'];
    assert.equal(securePromote.with.axiom_annotation_dataset, undefined);
    assert.equal(securePromote.secrets?.AXIOM_ANNOTATION_TOKEN, undefined);

    const stage = workflow('stage-vercel-deployment');
    const blacksmithCheckout = 'useblacksmith/checkout@41cdeedae8edb2e684ba22896a5fd2a3cb85db6b';
    const promotionCheckout = promote.jobs.promote.steps.find(
      step => step.name === 'Checkout the trusted actions'
    );
    assert.equal(promotionCheckout.uses, blacksmithCheckout);
    // The checkout carries both local actions, so the Axiom read and the
    // exchange stay available to a rollback that reverts only the workflows.
    for (const action of ['sts-bundle', 'vercel-oidc-token']) {
      assert.match(promotionCheckout.with['sparse-checkout'], new RegExp(action));
    }
    for (const [documentName, jobName] of [
      ['install-vercel-cli', 'install'],
      ['promote-vercel-deployment', 'promote'],
    ]) {
      assert.equal(
        workflow(documentName).jobs[jobName]['runs-on'],
        "${{ vars.RUNNER_DEFAULT_LABEL || 'ubuntu-latest' }}",
        `${documentName}.${jobName} runs on the default runner`
      );
    }
    for (const document of [stage, promote]) {
      const unpack = findStep(document, 'Unpack Vercel CLI');
      assert.match(unpack.run, /sha256sum --check/);
      assert.doesNotMatch(unpack.run, /\/bin\/vercel\b|--version\b/);
    }

    const stageFingerprint = stage.jobs.stage.steps.find(step => step.id === 'fingerprint');
    assert.ok(stageFingerprint, 'the stage job fingerprints the running workflow');
    assert.match(stageFingerprint.run, /scripts\/workflow-fingerprint\.mjs/);
    assert.match(stageFingerprint.run, /--path \.github\/workflows\/stage-vercel-deployment\.yml/);
    assert.match(stageFingerprint.run, /--path \.github\/workflows\/install-vercel-cli\.yml/);
    assert.match(stageFingerprint.run, /--ref "\$WORKFLOW_SHA"/);
    assert.equal(stageFingerprint['continue-on-error'], true);
    assert.equal(stageFingerprint.env.WORKFLOW_SHA, '${{ github.workflow_sha || github.sha }}');

    const stageStep = findStep(stage, 'Stage Vercel deployment');
    assert.equal(
      envValue(stageStep.stepEnv.VERCEL_PROJECT_TOKEN, contextFor({ vercelToken: 'sts-token' })),
      'sts-token'
    );
    assert.equal(
      envValue(stageStep.stepEnv.VERCEL_PROJECT_TOKEN, contextFor()),
      '',
      'a missing exchange output never falls back to a stored secret'
    );
    assert.equal(
      envValue(stageStep.stepEnv.VERCEL_PROJECT_ID, contextFor()),
      'prj_sts',
      'the project id comes from the resolved project'
    );
    // Each (environment, project) pair resolves to exactly one policy and
    // project variable, and the job's environment names that project. An
    // unknown pair stops the job instead of deploying with another policy.
    const resolveStep = findStep(stage, 'Resolve the Vercel project');
    const resolve = (target, project) => {
      const output = join(markerDirectory, 'resolve-output');
      writeFileSync(output, '');
      const result = spawnSync('bash', ['-e', '-c', resolveStep.run], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          TARGET_ENVIRONMENT: target,
          VERCEL_PROJECT: project,
          GITHUB_OUTPUT: output,
        },
      });
      return { status: result.status, output: readFileSync(output, 'utf8') };
    };
    const stageDef = stage.jobs.stage;
    for (const [project, suffix, policy, projectId] of [
      ['app', 'APP', 'pol_be65556d-990a-4727-9d29-f5c4b29bb9c0', 'prj_sts'],
      [
        'ai-gateway',
        'AI_GATEWAY',
        'pol_d24dfd11-4a37-4c51-9279-65823be1897d',
        'prj_ai_gateway_sts',
      ],
      [
        'ai-gateway-secure-proxy',
        'AI_GATEWAY_SECURE_PROXY',
        'pol_65d1bd78-be61-4e15-880d-be04b60aa017',
        'prj_proxy_sts',
      ],
    ]) {
      const resolved = resolve('production', project);
      assert.equal(resolved.status, 0, `${project} resolves`);
      assert.equal(
        resolved.output,
        `policy_id=${policy}\nproject_id_var=VERCEL_PROJECT_ID_${suffix}\n`
      );
      const context = contextFor({ vercelProject: project });
      assert.equal(
        envValue(stageDef.environment, context),
        `production-vercel-${project}`,
        `${project}: the job environment names the project`
      );
      assert.equal(
        envValue(stageStep.stepEnv.VERCEL_PROJECT_ID, context),
        projectId,
        `${project}: the deploy uses the project's id`
      );
    }
    assert.equal(resolve('production', 'other').status, 1);
    // The stage job exchanges its token from the trusted action before the
    // deployed commit reaches the runner.
    const stageSteps = stage.jobs.stage.steps;
    const sideCheckout = stageSteps.findIndex(step => step.with?.path === 'sts-action');
    const stageRead = stageSteps.findIndex(step => step.id === 'vercel_oidc');
    const sourceCheckout = stageSteps.findIndex(
      step => step.with?.ref === '${{ inputs.source_sha || github.sha }}'
    );
    assert.ok(
      sideCheckout < stageRead && stageRead < sourceCheckout,
      'exchange before the deploy tree'
    );
    assert.equal(stageSteps[sideCheckout].uses, blacksmithCheckout);
    assert.equal(stageSteps[sideCheckout].with.ref, '${{ github.workflow_sha || github.sha }}');
    assert.match(
      stageSteps[sideCheckout].with['sparse-checkout'],
      /\.github\/actions\/vercel-oidc-token\//
    );
    assert.equal(stageFingerprint['working-directory'], 'sts-action');
    assert.equal(stageSteps[stageRead].uses, './sts-action/.github/actions/vercel-oidc-token');
    assert.equal(stageSteps[stageRead].with['policy-id'], '${{ steps.project.outputs.policy_id }}');
    assert.equal(stageSteps[stageRead].if, undefined);
    assert.equal(stageSteps[stageRead]['continue-on-error'], undefined);

    const staged = runStep({
      document: stage,
      name: 'Stage Vercel deployment',
      context: contextFor({ vercelToken: 'sts-token' }),
      deployOutput: 'Vercel CLI 68.7.0\nhttps://probe-deployment.vercel.app',
    });
    assert.equal(staged.status, 0, staged.stderr);
    assert.equal(
      staged.output,
      `sha=${stagedSha}\ndeployment_url=https://probe-deployment.vercel.app\n`
    );
    assert.ok(staged.argv.includes('--token=sts-token'));
    assert.ok(staged.argv.includes('PROJECT prj_sts'), 'the stage uses the resolved project id');
    // The deployment carries the commit it built and the fingerprint of the
    // stage workflow that built it, so the app gate can refuse a deployment
    // built by a different workflow revision.
    const metaIndex = staged.argv.indexOf('--meta');
    assert.ok(metaIndex >= 0, `the stage step stamps the commit: ${staged.argv.join(' | ')}`);
    assert.equal(staged.argv[metaIndex + 1], `kiloCommitSha=${stagedSha}`);
    const workflowMetaIndex = staged.argv.indexOf('--meta', metaIndex + 1);
    assert.ok(
      workflowMetaIndex >= 0,
      `the stage step stamps the workflow: ${staged.argv.join(' | ')}`
    );
    assert.equal(staged.argv[workflowMetaIndex + 1], `kiloWorkflowSha=${WORKFLOW_FINGERPRINT}`);
    assert.ok(staged.argv.includes('--prod'));
    assert.ok(staged.argv.includes('--skip-domain'));

    // A missing bundle output stops the stage instead of using a stored secret.
    const refused = runStep({
      document: stage,
      name: 'Stage Vercel deployment',
      context: contextFor(),
      deployOutput: 'https://probe-refused.vercel.app',
    });
    assert.notEqual(refused.status, 0);
    assert.equal(refused.output, '');

    // The job's GitHub environment names the per-project fence around its read.
    const stageJob = stage.jobs.stage;
    const environment = stageJob.environment.match(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/);
    assert.ok(environment, 'the stage environment is one expression');
    assert.equal(evaluate(environment[1], contextFor()), 'production-vercel-app');

    // Anything but a full SHA would poison the stamp the gate reads back.
    for (const bad of ['', 'main', '5ab290ae']) {
      const unstamped = runStep({
        document: stage,
        name: 'Stage Vercel deployment',
        context: contextFor({ sourceSha: bad, vercelToken: 'sts-token' }),
        deployOutput: 'https://probe.vercel.app',
      });
      assert.notEqual(unstamped.status, 0, `a stage with source sha "${bad}" must fail`);
      assert.match(unstamped.stderr, /Not a commit SHA/);
    }

    // A caller that names no commit deploys the commit the run checks out, and
    // fails only when there is neither. The suite clears GITHUB_SHA by default so
    // this does not depend on the environment it runs in.
    const runnerSha = 'b'.repeat(40);
    const fallback = runStep({
      document: stage,
      name: 'Stage Vercel deployment',
      context: contextFor({ sourceSha: '', vercelToken: 'sts-token' }),
      githubSha: runnerSha,
      deployOutput: 'https://probe-fallback.vercel.app',
    });
    assert.equal(fallback.status, 0, fallback.stderr);
    assert.equal(fallback.argv[fallback.argv.indexOf('--meta') + 1], `kiloCommitSha=${runnerSha}`);

    const rejected = runStep({
      document: stage,
      name: 'Stage Vercel deployment',
      context: contextFor({ vercelToken: 'sts-token' }),
      deployOutput: `https://probe.vercel.app; touch ${marker}`,
    });
    assert.notEqual(rejected.status, 0, 'the stage step accepts only a single https host');
    assert.equal(
      markerExists(marker),
      false,
      'the stage step runs the URL as one command argument'
    );
    assert.doesNotMatch(rejected.output, /deployment_url/);
    assert.match(rejected.stderr, /did not print a deployment URL/);

    const substituted = runStep({
      document: stage,
      name: 'Stage Vercel deployment',
      context: contextFor({ vercelToken: 'sts-token' }),
      deployOutput: 'https://probe.vercel.app$(id)',
    });
    assert.notEqual(substituted.status, 0, 'the stage step accepts only a single https host');
    assert.equal(substituted.output, '');
  } finally {
    rmSync(markerDirectory, { recursive: true, force: true });
  }
});

// 59.x resolves `--scope` through GET /v2/user unless APP_PRINCIPAL_ENABLED is set, and an app
// token has no user. 68.7.0 reads the principal from token introspection and matches `--scope`
// against the token's team, so the policy's token authenticates deploy and promote without a
// user lookup.
test('the pinned Vercel CLI resolves Vercel CLI OIDC app tokens', () => {
  const install = workflow('install-vercel-cli').jobs.install;
  assert.deepEqual(install.permissions, {}, 'the CLI install job must hold no permissions');
  const version = install.env.VERCEL_VERSION;
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const [major, minor] = version.split('.').map(Number);
  assert.ok(
    major > 68 || (major === 68 && minor >= 7),
    `vercel@${version} predates app-principal scope resolution`
  );
  // Committed cryptographic integrity pins for both Linux architectures must be
  // present and distinct so the install job verifies downloaded bytes before
  // unpacking or executing anything.
  for (const key of ['VERCEL_TARBALL_INTEGRITY_X64', 'VERCEL_TARBALL_INTEGRITY_ARM64']) {
    assert.match(
      install.env[key],
      /^sha512-[A-Za-z0-9+/]{86}==$/,
      `${key} must be a pinned SHA-512 SRI integrity digest`
    );
  }
  assert.notEqual(
    install.env.VERCEL_TARBALL_INTEGRITY_X64,
    install.env.VERCEL_TARBALL_INTEGRITY_ARM64
  );
  for (const key of ['VERCEL_BINARY_SHA256_X64', 'VERCEL_BINARY_SHA256_ARM64']) {
    assert.match(install.env[key], /^[0-9a-f]{64}$/, `${key} must be a pinned SHA-256 hex digest`);
  }
  assert.notEqual(install.env.VERCEL_BINARY_SHA256_X64, install.env.VERCEL_BINARY_SHA256_ARM64);

  const installStep = install.steps.find(step => step.name === 'Install Vercel CLI');
  assert.doesNotMatch(
    installStep.run,
    /\b(?:npm|pnpm)\s+install\b|\bnpx\b/,
    'install-vercel-cli must not invoke unpinned package-manager installs or lifecycle scripts'
  );
  assert.match(
    installStep.run,
    /https:\/\/registry\.npmjs\.org\/@vercel\/vc-native-linux-\$\{arch\}\/-\/vc-native-linux-\$\{arch\}-\$\{VERCEL_VERSION\}\.tgz/
  );
  assert.match(installStep.run, /--proto '=https'/);
  assert.match(installStep.run, /openssl dgst -sha512 -binary "\$tarball"/);
  // The handoff is the platform package's ELF executable. dist/vc.js downloads a
  // native binary at runtime when that package is missing, so a credential-bearing
  // job must never run the launcher.
  assert.match(installStep.run, /x86_64\)/);
  assert.match(installStep.run, /aarch64\|arm64\)/);
  assert.match(
    installStep.run,
    /tar -xzf "\$tarball" -C "\$arch_stage" --no-same-owner --no-same-permissions package\/package\.json package\/bin\/vercel/
  );
  assert.match(installStep.run, /for arch in x64 arm64; do/);
  assert.match(installStep.run, /7f454c46/);
  assert.match(installStep.run, /sha256sum --check --strict --quiet/);
  assert.match(installStep.run, /"\$native" --version/);
  assert.match(installStep.run, /rm -rf "\$VERCEL_CLI_PREFIX"/);
  assert.match(installStep.run, /cp "\$native" "\$VERCEL_CLI_PREFIX\/bin\/vercel-\$\{arch\}"/);
  assert.doesNotMatch(installStep.run, /dist\/vc\.js/);
  // Integrity verification must happen before extraction, and binary SHA-256
  // verification must happen before executing --version.
  assert.ok(
    installStep.run.indexOf('actual_integrity') < installStep.run.indexOf('tar -xzf'),
    'tarball integrity must be checked before tar extracts anything'
  );
  assert.ok(
    installStep.run.indexOf('sha256sum --check --strict --quiet') <
      installStep.run.indexOf('"$native" --version'),
    'native binary SHA-256 must be checked before executing --version'
  );
  // The packed tree is the executable alone, so the unpacked `bin/vercel` the
  // stage and promote jobs run is the ELF binary rather than the launcher.
  const packStep = install.steps.find(step => step.id === 'pack');
  assert.match(
    packStep.run,
    /tar -czf "\$RUNNER_TEMP\/vercel-cli\.tgz" -C "\$RUNNER_TEMP\/vercel-cli" \./
  );
  assert.equal(
    production.env.VERCEL_VERSION,
    undefined,
    'a second pin would let the deployed CLI drift from the installer'
  );

  // Execute the real install step against local synthetic tarballs to prove
  // tampered tarballs are refused before extraction, mismatched binaries are
  // refused before execution, and valid verified archives pack cleanly.
  const root = mkdtempSync(join(tmpdir(), 'vercel-cli-install-test-'));
  try {
    const fakeBin = join(root, 'bin');
    const runnerTemp = join(root, 'runner-temp');
    const fixtureDir = join(root, 'fixture');
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(runnerTemp, { recursive: true });
    mkdirSync(fixtureDir, { recursive: true });

    const tarMarker = join(root, 'tar-invoked');
    const realTar = execFileSync('bash', ['-c', 'command -v tar'], { encoding: 'utf8' }).trim();
    const realUname = execFileSync('bash', ['-c', 'command -v uname'], { encoding: 'utf8' }).trim();
    writeFileSync(
      join(fakeBin, 'uname'),
      `#!/usr/bin/env bash\nif [ "\${1:-}" = "-m" ]; then echo x86_64; else exec "${realUname}" "$@"; fi\n`,
      { mode: 0o755 }
    );
    writeFileSync(
      join(fakeBin, 'curl'),
      '#!/usr/bin/env bash\nout=""\nurl=""\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi\n  url="$1"\n  shift\ndone\ncase "$url" in\n  *-linux-arm64-*) cp "${FAKE_TARBALL_ARM64:-$FAKE_TARBALL}" "$out" ;;\n  *) cp "${FAKE_TARBALL_X64:-$FAKE_TARBALL}" "$out" ;;\nesac\n',
      { mode: 0o755 }
    );
    writeFileSync(
      join(fakeBin, 'tar'),
      `#!/usr/bin/env bash\ntouch "${tarMarker}"\nexec "${realTar}" "$@"\n`,
      { mode: 0o755 }
    );

    const buildFixtureTarball = (name, pkgVersion, binaryBytes) => {
      const src = join(fixtureDir, name);
      mkdirSync(join(src, 'package', 'bin'), { recursive: true });
      writeFileSync(
        join(src, 'package', 'package.json'),
        JSON.stringify({ name: '@vercel/vc-native-linux-x64', version: pkgVersion })
      );
      writeFileSync(join(src, 'package', 'bin', 'vercel'), binaryBytes, { mode: 0o755 });
      const tgzPath = join(fixtureDir, `${name}.tgz`);
      execFileSync(realTar, ['-czf', tgzPath, '-C', src, 'package']);
      const tgzBytes = readFileSync(tgzPath);
      const sri = `sha512-${createHash('sha512').update(tgzBytes).digest('base64')}`;
      const binSha256 = createHash('sha256').update(binaryBytes).digest('hex');
      return { tgzPath, sri, binSha256 };
    };

    const runInstall = envOverrides =>
      spawnSync('bash', ['-e', '-c', installStep.run], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
          RUNNER_TEMP: runnerTemp,
          VERCEL_CLI_PREFIX: join(runnerTemp, 'vercel-cli'),
          VERCEL_VERSION: version,
          VERCEL_TARBALL_INTEGRITY_ARM64: install.env.VERCEL_TARBALL_INTEGRITY_ARM64,
          VERCEL_BINARY_SHA256_ARM64: install.env.VERCEL_BINARY_SHA256_ARM64,
          ...envOverrides,
        },
      });

    // 1. A tampered tarball is rejected before tar is ever invoked.
    const elfStub = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from('stub')]);
    const tampered = buildFixtureTarball('tampered', version, elfStub);
    const badSri = `sha512-${createHash('sha512').update('different').digest('base64')}`;
    const refusedTarball = runInstall({
      FAKE_TARBALL: tampered.tgzPath,
      VERCEL_TARBALL_INTEGRITY_X64: badSri,
      VERCEL_BINARY_SHA256_X64: tampered.binSha256,
    });
    assert.notEqual(refusedTarball.status, 0, 'tampered tarball must be rejected');
    assert.match(refusedTarball.stdout + refusedTarball.stderr, /tarball integrity mismatch/);
    assert.equal(existsSync(tarMarker), false, 'tar must never run on an unverified tarball');

    if (process.platform === 'linux') {
      // 2. A tarball whose binary SHA-256 differs from the committed pin is rejected
      // before --version is executed.
      const refusedBinary = runInstall({
        FAKE_TARBALL: tampered.tgzPath,
        VERCEL_TARBALL_INTEGRITY_X64: tampered.sri,
        VERCEL_BINARY_SHA256_X64: '0'.repeat(64),
      });
      assert.notEqual(refusedBinary.status, 0, 'mismatched binary SHA-256 must be rejected');
      assert.match(refusedBinary.stdout + refusedBinary.stderr, /native binary SHA-256 mismatch/);

      // 3. A valid ELF binary matching both committed digests installs and packs
      // into the expected vercel-cli.tgz handoff artifact.
      const envBin = execFileSync('bash', ['-c', 'command -v env'], { encoding: 'utf8' }).trim();
      const envVersionLine = execFileSync(envBin, ['--version'], { encoding: 'utf8' }).split(
        '\n'
      )[0];
      const fixtureVersion = envVersionLine.match(/\d+\.\d+(?:\.\d+)?/)?.[0];
      assert.ok(fixtureVersion, `unexpected env --version output: ${envVersionLine}`);
      const validX64 = buildFixtureTarball('valid-x64', fixtureVersion, readFileSync(envBin));
      const validArm64 = buildFixtureTarball('valid-arm64', fixtureVersion, elfStub);
      const ok = runInstall({
        FAKE_TARBALL_X64: validX64.tgzPath,
        FAKE_TARBALL_ARM64: validArm64.tgzPath,
        VERCEL_VERSION: fixtureVersion,
        VERCEL_TARBALL_INTEGRITY_X64: validX64.sri,
        VERCEL_BINARY_SHA256_X64: validX64.binSha256,
        VERCEL_TARBALL_INTEGRITY_ARM64: validArm64.sri,
        VERCEL_BINARY_SHA256_ARM64: validArm64.binSha256,
      });
      assert.equal(ok.status, 0, ok.stdout + ok.stderr);
      const installedX64 = join(runnerTemp, 'vercel-cli', 'bin', 'vercel-x64');
      const installedArm64 = join(runnerTemp, 'vercel-cli', 'bin', 'vercel-arm64');
      const installedLauncher = join(runnerTemp, 'vercel-cli', 'bin', 'vercel');
      assert.equal(
        createHash('sha256').update(readFileSync(installedX64)).digest('hex'),
        validX64.binSha256
      );
      assert.equal(
        createHash('sha256').update(readFileSync(installedArm64)).digest('hex'),
        validArm64.binSha256
      );
      const dispatched = spawnSync(installedLauncher, ['--version'], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
      });
      assert.equal(dispatched.status, 0, dispatched.stdout + dispatched.stderr);
      assert.match(dispatched.stdout, new RegExp(fixtureVersion));

      const githubOutput = join(root, 'github-output');
      writeFileSync(githubOutput, '');
      const packed = spawnSync('bash', ['-e', '-c', packStep.run], {
        encoding: 'utf8',
        env: { ...process.env, RUNNER_TEMP: runnerTemp, GITHUB_OUTPUT: githubOutput },
      });
      assert.equal(packed.status, 0, packed.stdout + packed.stderr);
      const tgzPath = join(runnerTemp, 'vercel-cli.tgz');
      const expectedTgzSha = createHash('sha256').update(readFileSync(tgzPath)).digest('hex');
      assert.equal(readFileSync(githubOutput, 'utf8').trim(), `sha256=${expectedTgzSha}`);
      const entries = execFileSync(realTar, ['-tzf', tgzPath], { encoding: 'utf8' })
        .split('\n')
        .filter(Boolean);
      for (const expectedEntry of ['./bin/vercel', './bin/vercel-x64', './bin/vercel-arm64']) {
        assert.ok(
          entries.includes(expectedEntry),
          `unexpected packed entries: ${entries.join(', ')}`
        );
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Every Worker deploy mints its own STS deploy token (services/sts/README.md, "Cloudflare deploy
// tokens"); no stored Cloudflare deploy token remains.
test('only Vercel stage, promotion, decision, db-gate, Worker deploy, proxy and MCP release may hold OIDC', () => {
  // Each deploy-workers call carries id-token as the ceiling of its called deploy jobs; their
  // tokens name deploy-workers.yml. Detection calls the same workflow, and GitHub checks every job
  // in it, so the ceiling is needed even though the matrix-only call skips those jobs.
  for (const [name, deployment, bundles] of [
    [
      'production',
      production,
      ['stage-app', 'stage-ai-gateway', 'promote-app', 'promote-ai-gateway'],
    ],
    ['redeploy-web', redeploy, ['stage-app', 'promote-app']],
    [
      'deploy-ai-gateway-secure-proxy',
      secureProxy,
      ['stage-secure-proxy', 'promote-secure-proxy', 'sync-vercel-env'],
    ],
  ]) {
    assert.equal(deployment.permissions['id-token'], undefined, `${name} workflow-level block`);
    const minting = Object.entries(deployment.jobs)
      .filter(([, job]) => job.permissions?.['id-token'] !== undefined)
      .map(([id, job]) => [id, job.permissions['id-token']]);
    assert.deepEqual(
      minting.sort(),
      [
        ...bundles.map(id => [id, 'write']),
        ...(name === 'production'
          ? [
              ['db-gate', 'write'],
              ['decide-apps', 'write'],
              ['firewall-gate', 'write'],
              ['deploy-workers', 'write'],
              ['detect-workers', 'write'],
            ]
          : []),
        ...(name === 'production'
          ? [
              ['deploy-github-app-relay', 'write'],
              ['deploy-github-egress', 'write'],
              ['byoc-proxy-release', 'write'],
              ['kilo-mcp-release', 'write'],
              ['sync-vercel-env', 'write'],
            ]
          : []),
      ].sort(),
      `${name} jobs with id-token`
    );
    for (const id of bundles) {
      assert.deepEqual(deployment.jobs[id].permissions, {
        ...(id === 'sync-vercel-env' ? {} : { actions: 'read' }),
        contents: 'read',
        'id-token': 'write',
      });
    }
    // The CLI helper installs the same pinned version and holds no token.
    const install = deployment.jobs['vercel-cli'];
    assert.equal(install.uses, './.github/workflows/install-vercel-cli.yml', name);
    assert.deepEqual(install.permissions, {}, `${name}: the CLI install holds no token`);
    for (const id of ['detect-workers', 'deploy-workers']) {
      if (!(id in deployment.jobs)) continue;
      assert.deepEqual(deployment.jobs[id].permissions, {
        contents: 'read',
        actions: 'read',
        checks: 'read',
        'id-token': 'write',
      });
    }
  }
});

const runtimePublish = workflow('cloud-agent-runtime-publish');
const mcpCatalog = workflow('kilo-mcp-catalog');
const ORDERED_WORKER_DEPLOYS = ['deploy-session-ingest-sts', 'deploy-session-sync-sts'];
/** Jobs that hand the deployment to a dedicated workflow and therefore hold no steps of their own. */
const DEDICATED_DEPLOY_CALLS = [
  'deploy-sts-first-sts',
  'deploy-uts-sts',
  'deploy-uts-feed-after-uts-sts',
  'deploy-audit-relay-sts',
  'deploy-internal-read-proxy-sts',
  'deploy-cloud-agent-next-sts',
  'deploy-cloud-agent-after-dependencies-sts',
];
const WORKER_DEPLOY_JOBS = ['deploy-manual-sts', 'deploy-changed-sts', ...ORDERED_WORKER_DEPLOYS];
const STORED_DEPLOY_SECRET = /secrets\.(CLOUDFLARE_API_TOKEN|CLOUD_AGENT_RUNTIME_R2_)/;

test('every Worker deploy is STS-only, with no token switch or stored deploy secret', () => {
  // The deploy jobs carry no rollback path: each mints its own token and no job reads a stored one.
  assert.equal(workers.on.workflow_call.secrets, undefined);
  assert.doesNotMatch(JSON.stringify(workers), /DEPLOY_TOKEN_SOURCE/);
  assert.doesNotMatch(JSON.stringify(workers), STORED_DEPLOY_SECRET);
  for (const id of [...WORKER_DEPLOY_JOBS, ...DEDICATED_DEPLOY_CALLS]) {
    assert.equal(workers.jobs[id].permissions['id-token'], 'write', `${id} mints its own token`);
    assert.doesNotMatch(workers.jobs[id].if, /vars\./, `${id} needs no repository switch`);
  }
  // Runtime publication and the catalog index retired their stored-token path and its switch.
  for (const file of [runtimePublish, mcpCatalog]) {
    assert.doesNotMatch(
      JSON.stringify(file),
      /DEPLOY_TOKEN_SOURCE_(RUNTIME|CATALOG)/,
      `${file.name} selects no token source`
    );
    assert.doesNotMatch(
      JSON.stringify(file),
      STORED_DEPLOY_SECRET,
      `${file.name} reads no stored deploy secret`
    );
  }
});

// A policy that maps scripts mints only per-Worker tokens, so every mint names the Worker it
// deploys; an omitted name would fall back to the account-wide Workers Scripts Write set.
test('every deploy-workers mint names the Worker it deploys', () => {
  const fixed = {
    'deploy-pinned-version': '${{ inputs.pinned_worker }}',
    'deploy-session-ingest-sts': 'session-ingest',
    'deploy-session-sync-sts': 'session-sync',
  };
  for (const [id, script] of Object.entries(fixed)) {
    const mints = workers.jobs[id].steps.filter(
      step => step.run === 'bash scripts/ci/sts-deploy-token.sh mint'
    );
    assert.ok(mints.length > 0, `${id} mints`);
    for (const mint of mints) {
      assert.equal(mint.env.STS_DEPLOY_SCRIPT, script, `${id}: ${mint.id ?? mint.name}`);
    }
  }
  // A dedicated workflow deploys one Worker, so its mint names that Worker literally.
  for (const [file, script] of [
    ['deploy-sts', 'sts'],
    ['deploy-uts', 'uts'],
    ['deploy-uts-feed', 'uts-feed'],
    ['deploy-audit-relay', 'audit-relay'],
    ['deploy-internal-read-proxy', 'internal-read-proxy'],
  ]) {
    const mints = workflow(file).jobs.deploy.steps.filter(
      step => step.run === 'bash scripts/ci/sts-deploy-token.sh mint'
    );
    assert.equal(mints.length, 1, `${file} mints once`);
    assert.equal(mints[0].env.STS_DEPLOY_SCRIPT, script, file);
  }
  // cloud-agent-next mints twice in its own workflow (runtime, then deploy), each naming it.
  {
    const mints = workflow('deploy-cloud-agent-next').jobs.deploy.steps.filter(
      step => step.run === 'bash scripts/ci/sts-deploy-token.sh mint'
    );
    assert.equal(mints.length, 2, 'deploy-cloud-agent-next mints runtime and deploy tokens');
    for (const mint of mints) {
      assert.equal(mint.env.STS_DEPLOY_SCRIPT, 'cloud-agent-next', mint.id);
    }
  }
  // The manual and matrix jobs resolve every Worker's name from its own config before the
  // deploy mint, and hold no runtime mint of their own.
  for (const id of ['deploy-manual-sts', 'deploy-changed-sts']) {
    const steps = workers.jobs[id].steps;
    assert.equal(
      steps.some(step => step.id === 'sts_runtime'),
      false,
      `${id} keeps no Cloud Agent runtime mint`
    );
    const resolve = steps.findIndex(step => step.name === 'Resolve the Worker script name');
    const deploy = steps.findIndex(step => step.id === 'sts');
    assert.ok(resolve >= 0 && resolve < deploy, `${id} resolves the name before minting`);
    assert.match(steps[resolve].env.WORKER_DIR, /^\$\{\{ (inputs|matrix)\.worker \}\}$/);
    assert.match(steps[resolve].run, /wrangler\.jsonc/);
    assert.match(steps[resolve].run, /GITHUB_ENV/);
  }
});

/**
 * Evaluates the GitHub expression subset these `if` conditions use: property paths, `vars[...]`
 * indexing, string literals, `!`, `==`, `!=`, `&&`, `||`, `always()`, `cancelled()`, `contains()` and parentheses.
 * Anything else throws, so a new condition fails the test instead of passing unread. `==` and
 * `!=` compare without case, as GitHub does.
 */
function evaluateExpression(expression, context) {
  const tokens =
    expression.match(
      /'[^']*'|[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*|\(|\)|\[|\]|==|!=|&&|\|\||!|\S/g
    ) ?? [];
  let index = 0;
  const peek = () => tokens[index];
  const take = expected => {
    if (peek() !== expected) {
      throw new Error(`expected ${expected} at token ${index} in ${expression}`);
    }
    index += 1;
  };
  const truthy = value => value !== '' && value !== false && value !== undefined && value !== null;
  const text = value => (value === undefined || value === null ? '' : String(value));
  const property = (path, key) => {
    const [root, ...rest] = path.split('.');
    if (!(root in context)) throw new Error(`${root} is outside the evaluated context`);
    let value = key === undefined ? context[root] : context[root][key];
    for (const part of rest) {
      if (value === undefined || value === null) return '';
      value = value[part];
    }
    return value;
  };
  const primary = () => {
    const token = peek();
    if (token === '!') {
      index += 1;
      return !truthy(primary());
    }
    if (token === '(') {
      index += 1;
      const value = disjunction();
      take(')');
      return value;
    }
    if (token !== undefined && token.startsWith("'")) {
      index += 1;
      return token.slice(1, -1);
    }
    if (token !== undefined && /^[A-Za-z_]/.test(token)) {
      index += 1;
      if (peek() === '(') {
        take('(');
        if (token === 'always') {
          take(')');
          return true;
        }
        if (token === 'cancelled') {
          take(')');
          return property('cancelled');
        }
        if (token === 'failure') {
          take(')');
          return property('failure');
        }
        if (token === 'contains') {
          const haystack = text(disjunction()).toLowerCase();
          take(',');
          const needle = text(disjunction()).toLowerCase();
          take(')');
          return haystack.includes(needle);
        }
        if (token === 'startsWith') {
          const haystack = text(disjunction()).toLowerCase();
          take(',');
          const needle = text(disjunction()).toLowerCase();
          take(')');
          return haystack.startsWith(needle);
        }
        throw new Error(`unsupported function ${token}`);
      }
      if (peek() === '[') {
        index += 1;
        const key = disjunction();
        take(']');
        return property(token, text(key));
      }
      return property(token);
    }
    throw new Error(`unexpected ${token} at token ${index} in ${expression}`);
  };
  const comparison = () => {
    const left = primary();
    if (peek() !== '==' && peek() !== '!=') return left;
    const operator = tokens[index];
    index += 1;
    const equal = text(left).toLowerCase() === text(primary()).toLowerCase();
    return operator === '==' ? equal : !equal;
  };
  const conjunction = () => {
    let value = comparison();
    while (peek() === '&&') {
      index += 1;
      const right = comparison();
      value = truthy(value) ? right : value;
    }
    return value;
  };
  const disjunction = () => {
    let value = conjunction();
    while (peek() === '||') {
      index += 1;
      const right = conjunction();
      value = truthy(value) ? value : right;
    }
    return value;
  };
  const value = disjunction();
  if (index !== tokens.length) {
    throw new Error(`trailing tokens at token ${index} in ${expression}`);
  }
  return value;
}

/** Everything the deploy conditions gate on besides the switch, satisfied, so it decides alone. */
const satisfiedConditions = {
  cancelled: false,
  github: {
    repository: 'Kilo-Org/cloud',
    ref: 'refs/heads/main',
    event_name: 'workflow_dispatch',
  },
  inputs: {
    worker: 'services/session-ingest',
    worker_matrix: '["services/session-ingest"]',
    deploy_cloud_agent_after_session_ingest: 'true',
    deploy_cloud_agent_after_session_sync: 'true',
    deploy_uts: 'true',
    deploy_uts_feed: 'true',
    deploy_audit_relay: 'true',
    deploy_internal_read_proxy: 'true',
    deploy_cloud_agent_next: 'true',
    deploy_sts_first: 'false',
    deploy_o11y: 'false',
    target_environment: 'production',
  },
  needs: {
    'admit-manual': { result: 'success' },
    'deploy-sts-first-sts': { result: 'success' },
    'deploy-session-ingest-sts': { result: 'success' },
    'deploy-session-sync-sts': { result: 'success' },
    'deploy-uts-sts': { result: 'success' },
  },
};

function jobRuns(job, { vars, target_environment, inputs = {}, needs = {} }) {
  const value = evaluateExpression(job.if, {
    ...satisfiedConditions,
    inputs: { ...satisfiedConditions.inputs, target_environment, ...inputs },
    needs: { ...satisfiedConditions.needs, ...needs },
    vars,
  });
  return value !== '' && value !== false && value !== undefined && value !== null;
}

// Every deploy-workers job mints with the helper checked out beside it; only runtime publication
// carries its own tooling revision, because its STS contract differs.
const PUBLISHER_TOOLING_PATH = '.wrangler/runtime-publisher-workflow';
const PUBLISHER_STS_HELPER = `bash "$GITHUB_WORKSPACE/${PUBLISHER_TOOLING_PATH}/scripts/ci/sts-deploy-token.sh"`;

test('runtime publication serializes publish-sts without queueing read-only admit runs', () => {
  assert.equal(runtimePublish.concurrency, undefined);
  assert.deepEqual(runtimePublish.jobs['publish-sts'].concurrency, {
    group: 'cloud-agent-runtime-publisher',
    queue: 'max',
    'cancel-in-progress': false,
  });
  const { steps } = runtimePublish.jobs['publish-sts'];
  const source = steps.find(step => step.with?.ref === '${{ needs.admit.outputs.source_sha }}');
  const tooling = steps.find(step => step.with?.path === PUBLISHER_TOOLING_PATH);
  assert.ok(source && tooling && steps.indexOf(source) < steps.indexOf(tooling));
  assert.deepEqual(source.with, {
    ref: '${{ needs.admit.outputs.source_sha }}',
    'fetch-depth': 0,
    filter: 'blob:none',
    'persist-credentials': false,
  });
  assert.deepEqual(tooling.with, {
    ref: '${{ github.workflow_sha }}',
    path: PUBLISHER_TOOLING_PATH,
    'sparse-checkout': 'scripts/ci\nservices/cloud-agent-next/scripts\n',
    'persist-credentials': false,
  });
  const resolve = steps.find(step => step.id === 'runtime_source');
  assert.ok(resolve);
  assert.equal(resolve.env.SOURCE_SHA, '${{ needs.admit.outputs.source_sha }}');
  assert.match(
    resolve.run,
    /node "\$GITHUB_WORKSPACE\/\.wrangler\/runtime-publisher-workflow\/services\/cloud-agent-next\/scripts\/resolve-runtime-source-sha\.mjs" --repo "\$GITHUB_WORKSPACE" "\$SOURCE_SHA"/
  );
  assert.ok(steps.indexOf(tooling) < steps.indexOf(resolve));
  const publishStep = steps.find(
    step => step.name === 'Publish verified runtime and exact-SHA handoff'
  );
  assert.equal(publishStep?.env.SOURCE_SHA, '${{ needs.admit.outputs.source_sha }}');
  assert.equal(publishStep?.env.RUNTIME_SOURCE_SHA, '${{ steps.runtime_source.outputs.sha }}');
  assert.ok(steps.indexOf(resolve) < steps.indexOf(publishStep));
  const mint = steps.find(step => step.id === 'sts');
  assert.equal(mint.env.STS_DEPLOY_TOKEN_WAIT_FOR_ACTIVE_SLOT, '1');
  assert.equal(mint.env.STS_DEPLOY_TOKEN_RATE_LIMIT_RETRY_SECONDS, '420');
  assert.ok(steps.indexOf(tooling) < steps.indexOf(mint));
  assert.equal(mint.run, `${PUBLISHER_STS_HELPER} mint`);
  const revoke = steps.at(-1);
  assert.equal(revoke.if, "always() && steps.sts.outputs.token_id != ''");
  assert.equal(revoke.run, `${PUBLISHER_STS_HELPER} revoke "$TOKEN_ID"`);
});

test('runtime publication skips all STS work when no runtime input changed', () => {
  const admit = runtimePublish.jobs.admit;
  // Both admit (KWF x86_64 fast pool) and publish-sts (Blacksmith x86_64) share the x86_64 cache partition.
  assert.equal(admit['runs-on'], kwfMainEventsFastRunner(defaultFallback));
  assert.equal(runtimePublish.jobs['publish-sts']['runs-on'], 'blacksmith-4vcpu-ubuntu-2404');
  assert.deepEqual(admit.outputs, {
    source_sha: '${{ steps.admit.outputs.source_sha || steps.manual.outputs.source_sha }}',
    needed: '${{ steps.catalog.outputs.needed }}',
  });
  const trustedAdmit = admit.steps[0];
  assert.ok(trustedAdmit.uses?.includes('/checkout@'), 'admit first checks out trusted main');
  assert.deepEqual(trustedAdmit.with, {
    ref: 'refs/heads/main',
    'fetch-depth': 1,
    filter: 'blob:none',
    'sparse-checkout': 'services/cloud-agent-next/scripts\n',
    'persist-credentials': false,
  });
  assert.equal(trustedAdmit.env.BLACKSMITH_VM_ID, '');
  const sourceHistory = admit.steps.find(step => step.with?.path === 'source');
  assert.ok(sourceHistory, 'admit checks out runtime source history');
  assert.deepEqual(sourceHistory.with, {
    ref: '${{ steps.admit.outputs.source_sha || steps.manual.outputs.source_sha }}',
    path: 'source',
    'fetch-depth': 0,
    filter: 'blob:none',
    'sparse-checkout': 'services/cloud-agent-next/scripts\n',
    'persist-credentials': false,
  });
  assert.equal(sourceHistory.env.BLACKSMITH_VM_ID, '');
  const admitResolve = admit.steps.find(step => step.id === 'runtime_source');
  assert.ok(admitResolve, 'admit resolves the runtime source SHA');
  assert.equal(
    admitResolve.env.SOURCE_SHA,
    '${{ steps.admit.outputs.source_sha || steps.manual.outputs.source_sha }}'
  );
  assert.match(
    admitResolve.run,
    /node services\/cloud-agent-next\/scripts\/resolve-runtime-source-sha\.mjs --repo source "\$SOURCE_SHA"/
  );
  const markerRestore = admit.steps.find(step => step.id === 'published_marker');
  assert.ok(markerRestore, 'admit restores the published runtime marker');
  assert.equal(
    markerRestore.uses,
    'actions/cache/restore@668228422ae6a00e4ad889ee87cd7109ec5666a7'
  );
  assert.equal(markerRestore['continue-on-error'], true);
  assert.deepEqual(markerRestore.with, {
    path: '/tmp/cloud-agent-runtime-published/${{ steps.runtime_source.outputs.sha }}',
    key: 'cloud-agent-runtime-published-v1-${{ steps.runtime_source.outputs.sha }}',
    'lookup-only': true,
  });
  const catalog = admit.steps.find(step => step.id === 'catalog');
  assert.equal(catalog.run, 'node services/cloud-agent-next/scripts/runtime-publication-need.mjs');
  assert.equal(catalog.env.RESOLVED_SHA, '${{ steps.runtime_source.outputs.sha }}');
  assert.equal(catalog.env.PUBLISHED_CACHE_HIT, '${{ steps.published_marker.outputs.cache-hit }}');
  const publishSteps = runtimePublish.jobs['publish-sts'].steps;
  const resolveIndex = publishSteps.findIndex(step => step.id === 'runtime_source');
  const postQueueRecheck = publishSteps.find(step => step.id === 'published_marker');
  const stsStep = publishSteps.find(step => step.id === 'sts');
  const r2Step = publishSteps.find(step => step.id === 'r2');
  const publishIndex = publishSteps.findIndex(
    step => step.name === 'Publish verified runtime and exact-SHA handoff'
  );
  const markerWrite = publishSteps.find(step => step.name === 'Write runtime publication marker');
  const markerSave = publishSteps.find(step => step.name === 'Save runtime publication marker');
  assert.ok(resolveIndex >= 0 && postQueueRecheck && stsStep && r2Step);
  assert.ok(publishIndex >= 0 && markerWrite && markerSave);
  assert.equal(postQueueRecheck.if, "github.event_name == 'workflow_run'");
  assert.equal(postQueueRecheck['continue-on-error'], true);
  assert.deepEqual(postQueueRecheck.with, {
    path: '/tmp/cloud-agent-runtime-published/${{ steps.runtime_source.outputs.sha }}',
    key: 'cloud-agent-runtime-published-v1-${{ steps.runtime_source.outputs.sha }}',
    'lookup-only': true,
  });
  const recheckIndex = publishSteps.indexOf(postQueueRecheck);
  assert.ok(recheckIndex > resolveIndex && recheckIndex < publishSteps.indexOf(stsStep));
  const skipGuard =
    "github.event_name == 'workflow_dispatch' || steps.published_marker.outputs.cache-hit != 'true'";
  for (const guarded of [stsStep, r2Step, publishSteps[publishIndex], markerWrite, markerSave]) {
    assert.equal(guarded.if, skipGuard);
  }
  assert.equal(markerWrite.env.RUNTIME_SOURCE_SHA, '${{ steps.runtime_source.outputs.sha }}');
  assert.match(markerWrite.run, /marker_dir="\/tmp\/cloud-agent-runtime-published"/);
  assert.match(markerWrite.run, /printf '1'/);
  assert.equal(markerSave.uses, 'actions/cache/save@668228422ae6a00e4ad889ee87cd7109ec5666a7');
  assert.equal(markerSave['continue-on-error'], true);
  assert.deepEqual(markerSave.with, {
    path: '/tmp/cloud-agent-runtime-published/${{ steps.runtime_source.outputs.sha }}',
    key: 'cloud-agent-runtime-published-v1-${{ steps.runtime_source.outputs.sha }}',
  });
  assert.ok(publishSteps.indexOf(markerWrite) > publishIndex);
  assert.ok(publishSteps.indexOf(markerSave) > publishSteps.indexOf(markerWrite));
  assert.ok(publishSteps.indexOf(markerSave) < publishSteps.length - 1);
  assert.equal(runtimePublish.jobs['publish-handoff'], undefined);
  assert.deepEqual(Object.keys(runtimePublish.jobs).toSorted(), ['admit', 'publish-sts']);
  assert.equal(runtimePublish.jobs['publish-sts'].needs, 'admit');
  assert.equal(
    runtimePublish.jobs['publish-sts'].if,
    "github.ref == 'refs/heads/main' && (github.event_name == 'workflow_dispatch' || needs.admit.outputs.needed == 'true')"
  );
});

test('deploy resolves the runtime source SHA for publication and handoff only', () => {
  const deploy = workflow('deploy-cloud-agent-next').jobs.deploy;
  const steps = deploy.steps;
  const checkout = steps.find(step => step.name === 'Checkout code');
  assert.deepEqual(checkout.with, {
    ref: '${{ inputs.source_sha || github.sha }}',
    'fetch-depth': 0,
    filter: 'blob:none',
    'persist-credentials': false,
  });
  const resolve = steps.find(step => step.id === 'runtime_source');
  assert.ok(resolve, 'deploy must resolve the runtime source SHA');
  assert.equal(resolve.if, "inputs.pinned_version_id == ''");
  assert.equal(resolve.env.SOURCE_SHA, '${{ inputs.source_sha || github.sha }}');
  assert.match(resolve.run, /scripts\/resolve-runtime-source-sha\.mjs/);
  assert.match(resolve.run, /--repo "\$GITHUB_WORKSPACE" "\$SOURCE_SHA"/);
  const wait = steps.find(
    step => step.name === 'Wait for the pinned runtime publisher before minting credentials'
  );
  assert.equal(wait.env.SOURCE_SHA, '${{ inputs.source_sha || github.sha }}');
  assert.equal(wait.env.RUNTIME_SOURCE_SHA, '${{ steps.runtime_source.outputs.sha }}');
  assert.match(wait.run, /wait-for-runtime-publication\.ts "\$SOURCE_SHA" "\$RUNTIME_SOURCE_SHA"/);
  const prepare = steps.find(step => step.id === 'runtime');
  assert.equal(prepare.env.SOURCE_SHA, '${{ inputs.source_sha || github.sha }}');
  assert.equal(prepare.env.RUNTIME_SOURCE_SHA, '${{ steps.runtime_source.outputs.sha }}');
  assert.match(
    prepare.run,
    /prepare-runtime-deploy\.ts "\$TARGET_ENVIRONMENT" "\$SOURCE_SHA" "\$PWD"/
  );
  assert.ok(steps.indexOf(resolve) < steps.indexOf(wait));
  assert.ok(steps.indexOf(wait) < steps.indexOf(prepare));
});

test('runtime publication keeps the environment, admission and exact-SHA contract STS verifies', () => {
  const publish = runtimePublish.jobs['publish-sts'];
  // publish-runtime.ts and prepare-runtime-deploy.ts both run linux/amd64 containers without
  // QEMU, so pin both jobs to native x86_64 runners.
  assert.equal(publish['runs-on'], 'blacksmith-4vcpu-ubuntu-2404');
  assert.equal(
    workflow('deploy-cloud-agent-next').jobs.deploy['runs-on'],
    kwfMainEventsStandardRunner(x64Fallback)
  );
  // STS verifies the GitHub environment at mint time; a mismatch is refused.
  assert.equal(publish.environment, 'cloud-agent-runtime-publication');
  assert.equal(publish.needs, 'admit');
  assert.equal(
    publish.if,
    "github.ref == 'refs/heads/main' && (github.event_name == 'workflow_dispatch' || needs.admit.outputs.needed == 'true')"
  );
  const handoff = publish.steps.find(
    step => step.name === 'Publish verified runtime and exact-SHA handoff'
  );
  assert.equal(handoff['working-directory'], 'services/cloud-agent-next');
  assert.equal(handoff.env.SOURCE_SHA, '${{ needs.admit.outputs.source_sha }}');
  assert.equal(
    handoff.run,
    'pnpm runtime:publish --bucket "$RUNTIME_R2_BUCKET" --source-sha "$SOURCE_SHA"'
  );
});

test('only deploy-token jobs and isolated bundle readers hold OIDC, with no stored deploy secrets', () => {
  const ded = Object.fromEntries(
    [
      'deploy-sts',
      'deploy-uts',
      'deploy-uts-feed',
      'deploy-audit-relay',
      'deploy-internal-read-proxy',
      'deploy-cloud-agent-next',
    ].map(name => [name, workflow(name)])
  );
  const dedicatedFiles = Object.values(ded);
  const dedicated = dedicatedFiles.map(doc => [doc, 'deploy']);
  const deployers = [
    ...WORKER_DEPLOY_JOBS.map(id => [workers, id]),
    ...dedicated,
    [runtimePublish, 'publish-sts'],
    [mcpCatalog, 'catalog-index-sts'],
  ];
  for (const file of [workers, runtimePublish, mcpCatalog, ...dedicatedFiles]) {
    assert.equal(file.permissions['id-token'], undefined, 'no workflow-level id-token');
    for (const [id, job] of Object.entries(file.jobs)) {
      const sts = deployers.some(
        ([deployFile, deployId]) => deployFile === file && deployId === id
      );
      const pinned = file === workers && id === 'deploy-pinned-version';
      const dedicatedCall = file === workers && DEDICATED_DEPLOY_CALLS.includes(id);
      const bundleReader =
        (file === workers && id === 'upload-cloud-agent-sentry') ||
        (file === mcpCatalog && id === 'catalog-verify');
      assert.equal(
        job.permissions?.['id-token'],
        sts || pinned || dedicatedCall || bundleReader ? 'write' : undefined,
        `${id} id-token`
      );
      if (pinned || bundleReader) assert.doesNotMatch(JSON.stringify(job), STORED_DEPLOY_SECRET);
      const text = JSON.stringify(job);
      if (sts) {
        assert.doesNotMatch(text, STORED_DEPLOY_SECRET, `${id} reads no stored deploy secret`);
        assert.doesNotMatch(
          JSON.stringify(job.if),
          /DEPLOY_TOKEN_SOURCE/,
          `${id} switches no token source`
        );
      } else {
        assert.doesNotMatch(text, STORED_DEPLOY_SECRET, `${id} keeps no stored deploy secret`);
      }
    }
  }
  for (const [file, id] of deployers) {
    const steps = file.jobs[id].steps;
    const mint = steps.findIndex(step => step.id === 'sts');
    const helper =
      file === runtimePublish ? PUBLISHER_STS_HELPER : 'bash scripts/ci/sts-deploy-token.sh';
    assert.equal(steps[mint].run, `${helper} mint`, id);
    assert.match(
      steps[mint].env.STS_ENVIRONMENT,
      /^(production|\$\{\{ inputs\.target_environment \}\}|\$\{\{ inputs\.pinned_version_id != '' && 'production' \|\| inputs\.target_environment \}\})$/
    );
    // The token reaches only steps after the mint, through the step output, never the job env.
    if (file.jobs[id].env === undefined) {
      assert.ok(true);
    } else {
      // A dedicated workflow's job env names the Worker and pinned inputs, never a credential.
      assert.doesNotMatch(JSON.stringify(file.jobs[id].env), /token|secret/i, `${id} env`);
    }
    steps.forEach((step, index) => {
      if (JSON.stringify(step).includes('steps.sts.outputs.token }}')) {
        assert.ok(index > mint, `${id}: ${step.name ?? step.uses} uses the token after the mint`);
      }
      assert.ok(
        !(step.run ?? '').includes('steps.sts.outputs.token'),
        `${id}: the token goes through env, never into a script's text`
      );
    });
    // cloud-agent-next revokes right after its deploy retry, before the Sentry
    // staging steps; every other deployer revokes last.
    const revoke =
      file.name === 'Deploy cloud-agent-next'
        ? steps.find(step => step.name === 'Revoke the deploy token')
        : steps.at(-1);
    assert.equal(revoke.name, 'Revoke the deploy token', `${id} revokes`);
    if (file.name === 'Deploy cloud-agent-next') {
      const revokeIndex = steps.indexOf(revoke);
      const retryIndex = steps.findIndex(step => step.name === 'Deploy cloud-agent-next (retry)');
      const stageIndex = steps.findIndex(
        step => step.name === 'Stage Cloud Agent Sentry source maps'
      );
      assert.ok(
        revokeIndex > retryIndex && revokeIndex < stageIndex,
        `${id}: revoke runs after the deploy retry and before Sentry staging`
      );
    } else {
      assert.equal(steps.at(-1), revoke, `${id} revokes last`);
    }
    assert.equal(revoke.if, "always() && steps.sts.outputs.token_id != ''");
    assert.equal(revoke.run, `${helper} revoke "$TOKEN_ID"`);
    assert.equal(revoke.env.STS_ENVIRONMENT, steps[mint].env.STS_ENVIRONMENT);
  }
  // Every STS deploy step runs after the inherit step, which rewrites the config it reads.
  for (const [, id] of deployers.filter(([file]) => file === workers)) {
    const steps = workers.jobs[id].steps;
    const inherit = steps.findIndex(step => step.name === 'Inherit Secrets Store bindings');
    assert.ok(inherit > 0, `${id} inherits its Secrets Store bindings`);
    steps.forEach((step, index) => {
      if (step.uses?.startsWith('cloudflare/wrangler-action@') || step.run === 'pnpm run deploy') {
        assert.ok(index > inherit, `${id}: ${step.name} deploys after the inherit step`);
      }
    });
  }
});

test('cloud-agent-next mints its deploy token after the runtime handoff wait', () => {
  for (const id of ['deploy-cloud-agent-next']) {
    const steps = workflow(id).jobs.deploy.steps;
    const at = predicate => steps.findIndex(predicate);
    const publisherWait = at(
      step => step.name === 'Wait for the pinned runtime publisher before minting credentials'
    );
    const tooling = at(step => step.with?.path === '.wrangler/runtime-deploy-workflow');
    const runtimeSource = at(step => step.id === 'runtime_source');
    const runtimeMint = at(step => step.id === 'sts_runtime');
    const r2 = at(step => step.id === 'r2');
    const handoff = at(step => step.id === 'runtime');
    const runtimeRevoke = at(step => step.name === 'Revoke the runtime token');
    const deployMint = at(step => step.id === 'sts');
    assert.ok(
      tooling >= 0 &&
        tooling < runtimeSource &&
        runtimeSource < publisherWait &&
        publisherWait < runtimeMint &&
        runtimeMint < r2 &&
        r2 < handoff &&
        handoff < runtimeRevoke,
      `${id}: publisher queue wait precedes the runtime credential lifetime`
    );
    assert.equal(steps[publisherWait].env.SOURCE_SHA, '${{ inputs.source_sha || github.sha }}');
    assert.equal(
      steps[publisherWait].env.RUNTIME_SOURCE_SHA,
      '${{ steps.runtime_source.outputs.sha }}'
    );
    assert.equal(steps[publisherWait].env.GITHUB_TOKEN, '${{ github.token }}');
    assert.equal(steps[runtimeSource].env.SOURCE_SHA, '${{ inputs.source_sha || github.sha }}');
    assert.match(
      steps[runtimeSource].run,
      /node "\$GITHUB_WORKSPACE\/\.wrangler\/runtime-deploy-workflow\/services\/cloud-agent-next\/scripts\/resolve-runtime-source-sha\.mjs" --repo "\$GITHUB_WORKSPACE" "\$SOURCE_SHA"/
    );
    assert.deepEqual(steps[tooling].with, {
      ref: '${{ github.workflow_sha }}',
      path: '.wrangler/runtime-deploy-workflow',
      'persist-credentials': false,
    });
    assert.ok(steps.some(step => step.with?.ref === '${{ inputs.source_sha || github.sha }}'));
    assert.match(
      steps[publisherWait].run,
      /tooling="\$GITHUB_WORKSPACE\/\.wrangler\/runtime-deploy-workflow"/
    );
    assert.doesNotMatch(steps[publisherWait].run, /-f scripts\/wait-for-runtime-publication\.ts/);
    assert.match(
      steps[publisherWait].run,
      /pnpm --dir "\$tooling\/services\/cloud-agent-next" exec tsx scripts\/wait-for-runtime-publication\.ts "\$SOURCE_SHA" "\$RUNTIME_SOURCE_SHA"/
    );
    assert.equal(steps[handoff].env.RUNTIME_SOURCE_SHA, '${{ steps.runtime_source.outputs.sha }}');
    assert.match(
      steps[handoff].run,
      /timeout --kill-after=10s 55m pnpm --dir "\$GITHUB_WORKSPACE\/\.wrangler\/runtime-deploy-workflow\/services\/cloud-agent-next"/
    );
    assert.match(
      steps[handoff].run,
      /scripts\/prepare-runtime-deploy\.ts "\$TARGET_ENVIRONMENT" "\$SOURCE_SHA" "\$PWD"/
    );
    assert.equal(steps[handoff]['working-directory'], 'services/cloud-agent-next');
    assert.match(String(workflow(id).jobs.deploy['timeout-minutes']), /\b90\b/);
    assert.ok(deployMint > handoff, `${id}: the deploy token is minted after the handoff step`);
    assert.ok(
      deployMint > runtimeRevoke,
      `${id}: the runtime token is revoked before the deploy mint (maxActive 1)`
    );
    assert.equal(steps[runtimeRevoke].if, "always() && steps.sts_runtime.outputs.token_id != ''");
    assert.equal(steps[r2].env.CLOUDFLARE_API_TOKEN, '${{ steps.sts_runtime.outputs.token }}');
    assert.equal(steps[r2].env.RUNTIME_R2_PERMISSION, 'object-read-only', `${id} only reads R2`);
    assert.equal(steps[handoff].env.CLOUDFLARE_API_TOKEN, '${{ steps.sts_runtime.outputs.token }}');
    steps.forEach((step, index) => {
      if (JSON.stringify(step).includes('steps.sts_runtime.outputs.token }}')) {
        assert.ok(
          index > runtimeMint && index < runtimeRevoke,
          `${id}: ${step.name} in its window`
        );
      }
    });
  }
  const publisher = runtimePublish.jobs['publish-sts'].steps.find(step => step.id === 'r2');
  assert.equal(
    publisher.env.RUNTIME_R2_PERMISSION,
    'object-read-write',
    'only the publisher writes'
  );
});

test('the STS Worker deploys name the right STS for each target environment', () => {
  for (const id of WORKER_DEPLOY_JOBS.filter(
    job => job.endsWith('-sts') && Array.isArray(workers.jobs[job].steps)
  )) {
    const mint = workers.jobs[id].steps.find(step => step.id === 'sts');
    assert.equal(mint.env.STS_ENVIRONMENT, '${{ inputs.target_environment }}', id);
  }
  // The dispatch choice and the production caller name no other target.
  assert.deepEqual(workers.on.workflow_dispatch.inputs.target_environment.options, ['production']);
  assert.equal(production.jobs['deploy-workers'].with.target_environment, undefined);
});

/**
 * Workers kept out of automatic deployment (deploy-workers.yml EXCLUDED) but eligible for a pinned
 * production deploy and the production deploy token. Manual-only eligibility is separate from the
 * automatic list so change detection keeps its existing scope.
 */
const PRODUCTION_MANUAL_ONLY_WORKERS = ['kiloclaw', 'user-data-export'];

/** The services directories deploy-workers.yml excludes from automatic deployment. */
function excludedWorkerDirs() {
  const detect = workers.jobs['detect-changes'].steps.find(step => step.id === 'set-matrix').run;
  const excluded = [
    ...detect
      .slice(detect.indexOf('EXCLUDED=('), detect.indexOf(')\n', detect.indexOf('EXCLUDED=(')))
      .matchAll(/^\s+(services\/[a-z0-9-/]+)/gm),
  ].map(match => match[1]);
  assert.ok(excluded.includes('services/kiloclaw'), 'the exclusion list was read');
  return excluded;
}

/**
 * Runs deploy-workers.yml's real EXCLUDED list and filter loop over a fixed Worker set, with a
 * stand-in for the `find` that discovers wrangler.jsonc files. Returns the survivors.
 */
function filteredDeployableWorkers(workerDirs) {
  const detect = workers.jobs['detect-changes'].steps.find(step => step.id === 'set-matrix').run;
  const startMarker = '# Workers excluded from automatic deployment:';
  const endMarker = '# A worker redeploys when its own files change';
  const start = detect.indexOf(startMarker);
  const end = detect.indexOf(endMarker, start);
  assert.ok(start !== -1 && end > start, 'the exclusion filter was found');
  const script = `find() {
    while IFS= read -r dir; do printf '%s/wrangler.jsonc\\n' "$dir"; done <<< "$DEPLOYABLE_TEST_WORKERS"
  }
${detect.slice(start, end)}
printf '%s\\n' "\${DEPLOYABLE[@]}"`;
  const result = spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    env: { ...process.env, DEPLOYABLE_TEST_WORKERS: workerDirs.join('\n') },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.split('\n').filter(Boolean);
}

/** The deployable Workers deploy-workers.yml discovers, with their production names. */
function deployableWorkers() {
  const excluded = excludedWorkerDirs();
  // The same set as the workflow's `find services -name wrangler.jsonc -not -path
  // "*/node_modules/*" -not -path "*/test/fixtures/*"`.
  const root = new URL('../', import.meta.url);
  const walk = dir =>
    readdirSync(new URL(dir, root), { withFileTypes: true }).flatMap(entry => {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        // A local build's .wrangler state is not in a CI checkout.
        return entry.name === 'node_modules' ||
          entry.name.startsWith('.') ||
          `${path}/`.includes('/test/fixtures/')
          ? []
          : walk(path);
      }
      return entry.name === 'wrangler.jsonc' ? [path] : [];
    });
  const configs = walk('services');
  return configs
    .map(path => path.slice(0, -'/wrangler.jsonc'.length))
    .filter(dir => !excluded.includes(dir))
    .map(dir => {
      const config = JSON.parse(
        jsoncToJson(readFileSync(new URL(`${dir}/wrangler.jsonc`, root), 'utf8'))
      );
      return { dir, config, production: config.name };
    });
}

test('dedicated Workers pin in their own workflows while o11y pins through deploy-workers.yml', () => {
  for (const worker of [
    'o11y',
    'latency-ingest',
    'sts',
    'uts',
    'uts-feed',
    'audit-relay',
    'internal-read-proxy',
    'cloud-agent-next',
  ]) {
    const context = {
      ...satisfiedConditions,
      inputs: { ...satisfiedConditions.inputs, worker },
    };
    const generic = ![
      'sts',
      'uts',
      'uts-feed',
      'audit-relay',
      'internal-read-proxy',
      'cloud-agent-next',
    ].includes(worker);
    assert.equal(evaluateExpression(pinnedWorker.jobs.deploy.if, context), generic, worker);
    assert.equal(
      evaluateExpression(workers.jobs['deploy-pinned-version'].if, {
        ...satisfiedConditions,
        github: {
          ...satisfiedConditions.github,
          event_name: 'workflow_dispatch',
          workflow_ref:
            'Kilo-Org/cloud/.github/workflows/worker-version-deploy.yml@refs/heads/main',
        },
        inputs: { ...satisfiedConditions.inputs, pinned_worker: worker },
      }),
      generic,
      `deploy-pinned-version for ${worker}`
    );
  }
  // The dedicated Workers pin in their own workflows, under their own STS policies.
  for (const [id, file, name] of [
    ['deploy-sts', 'deploy-sts', 'sts'],
    ['deploy-uts', 'deploy-uts', 'uts'],
    ['deploy-uts-feed', 'deploy-uts-feed', 'uts-feed'],
    ['deploy-audit-relay', 'deploy-audit-relay', 'audit-relay'],
    ['deploy-internal-read-proxy', 'deploy-internal-read-proxy', 'internal-read-proxy'],
    ['deploy-cloud-agent-next', 'deploy-cloud-agent-next', 'cloud-agent-next'],
  ]) {
    const dedicatedPin = pinnedWorker.jobs[id];
    assert.equal(dedicatedPin.uses, `./.github/workflows/${file}.yml`);
    assert.deepEqual(dedicatedPin.with, {
      pinned_version_id: '${{ inputs.version_id }}',
      pinned_reason: '${{ inputs.reason }}',
    });
    assert.deepEqual(dedicatedPin.concurrency, {
      group: 'deploy-workers-production',
      'cancel-in-progress': false,
      queue: 'max',
    });
    for (const worker of [
      'o11y',
      'latency-ingest',
      'sts',
      'uts',
      'uts-feed',
      'audit-relay',
      'internal-read-proxy',
      'cloud-agent-next',
    ]) {
      assert.equal(
        evaluateExpression(dedicatedPin.if, {
          ...satisfiedConditions,
          inputs: { ...satisfiedConditions.inputs, worker },
        }),
        worker === name,
        `${id} for ${worker}`
      );
    }
  }
});

test('the STS deploy policies intend exactly the Workers deploy-workers.yml can deploy', () => {
  const deployable = deployableWorkers();
  const names = [...deployable.map(worker => worker.production), ...PRODUCTION_MANUAL_ONLY_WORKERS];
  // Read compiled policies: symbolic catalog references are resolved to the exact explicit
  // permission-group records and zone ids that STS validates and mints against.
  const compiledPolicies = JSON.parse(
    readFileSync(
      new URL('../services/sts/src/policy/compiled.generated.json', import.meta.url),
      'utf8'
    )
  );
  const read = file => compiledPolicies[file];
  const cloud = read('ci-deploy-cloud.yaml');
  const dedicated = [
    {
      policy: read('ci-deploy-sts.yaml'),
      name: 'sts',
      workflow: 'deploy-sts.yml',
      tag: '1c85818c62ee49379f27b2592db9330a',
    },
    {
      policy: read('ci-deploy-uts.yaml'),
      name: 'uts',
      workflow: 'deploy-uts.yml',
      tag: 'b9f7077af4ae4addbe235d82385fe75f',
    },
    {
      policy: read('ci-deploy-uts-feed.yaml'),
      name: 'uts-feed',
      workflow: 'deploy-uts-feed.yml',
      tag: '944c7e786101476f93d024c78517d17b',
    },
    {
      policy: read('ci-deploy-audit-relay.yaml'),
      name: 'audit-relay',
      workflow: 'deploy-audit-relay.yml',
      tag: '154c59e51d944e0bbd17e07a3eb5e334',
    },
    {
      policy: read('ci-deploy-internal-read-proxy.yaml'),
      name: 'internal-read-proxy',
      workflow: 'deploy-internal-read-proxy.yml',
      tag: 'cec5847b0e364a1389272729d561a5cf',
    },
    {
      policy: read('ci-deploy-cloud-agent-next.yaml'),
      name: 'cloud-agent-next',
      workflow: 'deploy-cloud-agent-next.yml',
      tag: 'c9d11be997b14c28934f5ba5161bfa96',
    },
  ];
  const [cloudGrant] = cloud.dynamic;
  const grants = dedicated.map(({ policy }) => policy.dynamic[0]);
  assert.deepEqual(
    [...cloudGrant.intendedScripts, ...grants.flatMap(grant => grant.intendedScripts)].sort(),
    [...names].sort()
  );
  for (const worker of [
    'sts',
    'uts',
    'uts-feed',
    'audit-relay',
    'internal-read-proxy',
    'cloud-agent-next',
  ]) {
    assert.equal(cloudGrant.scriptTags?.[worker], undefined, worker);
    assert.ok(!cloudGrant.intendedScripts.includes(worker), worker);
  }
  assert.deepEqual(
    Object.keys(cloudGrant.scriptTags ?? {}).sort(),
    [...cloudGrant.intendedScripts].sort()
  );
  assert.deepEqual(cloud.identity.jobWorkflowRefs, [
    'Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main',
  ]);
  const callers = [
    'Kilo-Org/cloud/.github/workflows/deploy-production.yml@refs/heads/main',
    'Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main',
    'Kilo-Org/cloud/.github/workflows/worker-version-deploy.yml@refs/heads/main',
  ].sort();

  // Each dedicated policy binds one workflow, one Worker and that Worker's exact script tag.
  for (const [index, { policy, name, workflow: file, tag }] of dedicated.entries()) {
    const grant = grants[index];
    assert.deepEqual(policy.identity.jobWorkflowRefs, [
      `Kilo-Org/cloud/.github/workflows/${file}@refs/heads/main`,
    ]);
    assert.deepEqual([...policy.identity.callerWorkflowRefs].sort(), callers);
    assert.deepEqual(grant.intendedScripts, [name]);
    assert.deepEqual(grant.scriptTags, { [name]: tag });
    // Workers Scripts Write stays declared so the mint replaces it with the per-Worker group.
    assert.ok(
      grant.permissionGroups.some(
        group => group.name === 'Workers Scripts Write' && group.scope === 'account'
      ),
      `${name} keeps the declared account-wide group`
    );
  }
  // One token per deploy job of a run, plus cloud-agent-next's runtime token and one spare for an
  // ordered job that follows: maxPerRun covers the most a run can mint.
  assert.ok(cloudGrant.maxPerRun >= cloudGrant.intendedScripts.length + 2);
});

/**
 * Callers a service directory may name in an STS `SecretsBroker` binding beyond the Worker names
 * its own configs declare. STS trusts `props.caller` because only a deploy in the account can set
 * it, so a config must never claim another Worker's name, here or in another repository. The STS
 * suite models every deployed config (services/sts/test/repo/worker-configs.ts); this scan holds
 * a config no suite reads yet, with the same STS deployments and reserved names.
 */
const STS_CALLER_ALLOWLIST = {};

/** The STS deployments (`STS_DEPLOYMENTS` in worker-configs.ts). Nothing else may be a target. */
const STS_TARGETS = new Set(['sts', 'sts-staging', 'sts-local']);

/** Every direct `services/<dir>/wrangler*.jsonc`, parsed with the JSONC reader a deploy uses. */
function serviceWorkerConfigs() {
  const services = new URL('../services/', import.meta.url);
  return readdirSync(services, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .flatMap(entry => {
      const directory = `services/${entry.name}`;
      const root = new URL(`${entry.name}/`, services);
      return readdirSync(root, { withFileTypes: true })
        .filter(
          file => (file.isFile() || file.isSymbolicLink()) && /^wrangler.*\.jsonc$/.test(file.name)
        )
        .map(file => {
          assert.ok(
            !file.isSymbolicLink(),
            `${directory}/${file.name} is a symlink; Wrangler follows it, so it must be a regular file`
          );
          return {
            directory,
            file: file.name,
            path: `${directory}/${file.name}`,
            config: JSON.parse(jsoncToJson(readFileSync(new URL(file.name, root), 'utf8'))),
          };
        });
    });
}

/**
 * Wrangler resolves a manifest before the audited `wrangler.jsonc`: a `wrangler.json` (or any
 * `wrangler*.json`) or `wrangler*.toml` in the service directory or a parent, and a committed
 * `.wrangler/deploy/config.json` redirect. Any of them would deploy bindings no test here reads,
 * so the checkout holds none (services/sts/test/repo/worker-configs.test.ts holds the same fence).
 * A symlink is refused too: a scan that filters on `isFile()` skips it, while Wrangler follows it.
 */
test('no Wrangler manifest wins over the audited wrangler*.jsonc', () => {
  const tracked = execFileSync('git', ['ls-files', '-s', '-z', '--cached'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean)
    .map(entry => {
      const tab = entry.indexOf('\t');
      return { mode: entry.slice(0, tab).split(' ')[0], path: entry.slice(tab + 1) };
    });
  const paths = tracked.map(entry => entry.path);
  const isManifest = path => /(^|\/)wrangler[^/]*\.(json|jsonc|toml)$/.test(path);
  const isRedirect = path => /(^|\/)\.wrangler(\/|$)/.test(path);

  assert.deepEqual(
    paths.filter(path => /^(services\/([^/]+\/)?)?wrangler[^/]*\.(json|toml)$/.test(path)),
    [],
    'a wrangler*.json or wrangler*.toml manifest is resolved before the audited wrangler*.jsonc'
  );
  assert.deepEqual(
    tracked
      .filter(
        entry => (isManifest(entry.path) || isRedirect(entry.path)) && entry.mode === '120000'
      )
      .map(entry => entry.path),
    [],
    'a tracked Wrangler manifest or .wrangler redirect is a symlink'
  );
  assert.deepEqual(
    paths.filter(isRedirect),
    [],
    'a .wrangler deploy config redirects the deploy away from the audited manifests'
  );
  // git tracks no directories, so a directory named wrangler.jsonc appears as a path segment
  // followed by '/'. The deploy's find treats such a directory as a Worker to deploy, and Wrangler
  // reads a wrangler.json parent directory the same way.
  assert.deepEqual(
    paths.filter(path =>
      path
        .split('/')
        .slice(0, -1)
        .some(segment => /^wrangler.*\.(jsonc?|toml)$/.test(segment))
    ),
    [],
    'a directory named wrangler*.json/jsonc/toml is mistaken for a Worker or a config'
  );
  // deploy-workers.yml reads every directory named wrangler.jsonc the find lists as a Worker, and
  // the find skips only test/fixtures: a nested one elsewhere deploys unaudited bindings.
  assert.deepEqual(
    paths.filter(
      path =>
        /^services\/.+\/wrangler\.jsonc$/.test(path) &&
        !/^services\/[^/]+\/wrangler\.jsonc$/.test(path) &&
        !/^services\/[^/]+\/test\/fixtures\//.test(path)
    ),
    [],
    'a nested wrangler.jsonc outside test/fixtures is deployed as a Worker'
  );
});

/**
 * The Wrangler blocks that can carry service bindings: the top level, a named env block, and the
 * `previews` block of either. A preview runs unreviewed code, so the test rejects any STS binding
 * there rather than validating its props.
 */
function stsBlocks(config) {
  const block = (where, env, value) => ({
    where,
    env,
    raw: value,
    preview: where.endsWith(' previews'),
    services: value?.services ?? [],
  });
  return [
    block('top level', null, config),
    block('top level previews', null, config.previews),
    ...Object.entries(config.env ?? {}).flatMap(([env, value]) => [
      block(`env.${env}`, env, value),
      block(`env.${env} previews`, env, value?.previews),
    ]),
  ].filter(candidate => Array.isArray(candidate.services));
}

/**
 * The STS deployment a block binds: the top level of `wrangler.jsonc` is the production `sts`, a
 * named environment block is `sts-<env>`, and another config file (`wrangler.dev.jsonc` and the
 * other variants) runs against the local `sts-local`. Cloud Agent also uses its named dev block
 * for the local issuer, as worker-configs.ts models it.
 */
function expectedStsTarget(file, path, block) {
  if (
    path === 'services/cloud-agent-next/wrangler.jsonc' &&
    block.env === 'dev' &&
    block.raw.vars?.STS_ISSUER === 'http://localhost:8825'
  ) {
    return 'sts-local';
  }
  if (block.env !== null) return `sts-${block.env}`;
  return file === 'wrangler.jsonc' ? 'sts' : 'sts-local';
}

/** Worker names reserved to another repository; worker-configs.ts reads the same JSON file. */
function reservedCallerNames() {
  const stringMap = (name, value) => {
    assert.ok(
      value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Object.values(value).every(entry => typeof entry === 'string'),
      `external-workloads.json ${name} must be an object of repository strings`
    );
    return Object.keys(value);
  };
  return new Set([
    ...stringMap('workloads', externalWorkloads.workloads),
    ...stringMap('deploymentNames', externalWorkloads.deploymentNames),
  ]);
}

test('every STS SecretsBroker binding names a caller its own service directory owns', () => {
  const configs = serviceWorkerConfigs();
  const reserved = reservedCallerNames();
  const ownedBy = new Map();
  for (const { directory, config } of configs) {
    if (typeof config.name !== 'string') continue;
    ownedBy.set(config.name, [...(ownedBy.get(config.name) ?? []), directory]);
  }
  for (const [name, directories] of ownedBy) {
    assert.equal(
      new Set(directories).size,
      1,
      `Worker name ${name} is claimed by several directories: ${directories.join(', ')}`
    );
    assert.ok(!reserved.has(name), `Worker name ${name} is reserved to another repository`);
  }

  const ownCallers = directory =>
    new Set([
      ...configs
        .filter(entry => entry.directory === directory && typeof entry.config.name === 'string')
        .map(entry => entry.config.name),
      ...(STS_CALLER_ALLOWLIST[directory] ?? []),
    ]);

  const usedAllowlistEntries = new Set();
  let stsBindings = 0;
  for (const { directory, file, path, config } of configs) {
    const callers = ownCallers(directory);
    for (const block of stsBlocks(config)) {
      assert.equal(
        block.raw?.unsafe,
        undefined,
        `${path} (${block.where}) sets unsafe; raw bindings bypass the audited services arrays`
      );
      for (const binding of block.services) {
        if (!/^sts(-|$)/.test(binding.service)) continue;
        stsBindings += 1;
        const where = `${path} (${block.where}): ${binding.binding}`;
        assert.ok(
          !block.preview,
          `${where} binds ${binding.service} in a preview block; a preview runs unreviewed code and binds no STS`
        );
        const expected = expectedStsTarget(file, path, block);
        assert.ok(STS_TARGETS.has(expected), `${where} has no STS deployment for ${block.where}`);
        assert.equal(binding.service, expected, `${where} must bind ${expected}`);
        assert.equal(
          binding.entrypoint,
          'SecretsBroker',
          `${where} must use entrypoint SecretsBroker`
        );
        assert.equal(
          binding.environment,
          undefined,
          `${where} must not name a service environment; bind the deployed name ${expected}`
        );
        assert.deepEqual(
          Object.keys(binding.props ?? {}),
          ['caller'],
          `${where} must set exactly props.caller`
        );
        assert.match(
          String(binding.props?.caller),
          /^[a-z0-9][a-z0-9-]*$/,
          `${where} props.caller must be a Worker name`
        );
        assert.ok(
          !reserved.has(binding.props.caller),
          `${where} names reserved caller ${binding.props.caller}`
        );
        assert.ok(
          callers.has(binding.props.caller),
          `${where} names caller ${binding.props.caller}; ${directory} owns only ${[...callers].sort().join(', ')}`
        );
        if (STS_CALLER_ALLOWLIST[directory]?.includes(binding.props.caller)) {
          usedAllowlistEntries.add(`${directory}:${binding.props.caller}`);
        }
      }
    }
  }

  assert.ok(stsBindings > 0, 'no STS service binding was found');
  for (const [directory, entries] of Object.entries(STS_CALLER_ALLOWLIST)) {
    for (const caller of entries) {
      assert.ok(
        usedAllowlistEntries.has(`${directory}:${caller}`),
        `${directory} no longer names allowlisted caller ${caller}; remove the entry`
      );
      assert.ok(
        (ownedBy.get(caller) ?? []).every(owner => owner === directory),
        `allowlisted caller ${caller} is ${ownedBy.get(caller)?.join(', ')}'s Worker name`
      );
    }
  }
});

test('the automatic deploy filter drops the manual-only Worker and keeps a control', () => {
  assert.deepEqual(filteredDeployableWorkers(['services/user-data-export', 'services/sts']), [
    'services/sts',
  ]);
});

test('production manual-only Workers stay out of automatic deployment', () => {
  const excluded = excludedWorkerDirs();
  const deployable = deployableWorkers();
  const automatic = deployable.map(worker => worker.production);
  for (const worker of PRODUCTION_MANUAL_ONLY_WORKERS) {
    const dir = `services/${worker}`;
    assert.ok(excluded.includes(dir), `${dir} stays out of automatic deployment`);
    assert.ok(!automatic.includes(worker), `${worker} is not an automatic production deploy`);
    const config = JSON.parse(
      jsoncToJson(readFileSync(new URL(`../${dir}/wrangler.jsonc`, import.meta.url), 'utf8'))
    );
    assert.equal(config.name, worker, `${dir} deploys the ${worker} production name`);
  }
});

test('KiloClaw production manual deploys require the serving image before deciding the bundle', () => {
  for (const job of ['deploy-manual-sts']) {
    const { steps } = workers.jobs[job];
    const preserve = steps.findIndex(
      step => step.run === 'node scripts/ci/preserve-kiloclaw-image.mjs'
    );
    const bundle = steps.findIndex(step => step.id === 'bundle');
    assert.ok(preserve >= 0 && preserve < bundle, `${job} preserves the image before hashing`);
    assert.equal(steps[preserve]['continue-on-error'], undefined);
    assert.equal(
      steps[preserve].if,
      "inputs.worker == 'services/kiloclaw' && inputs.target_environment == 'production'"
    );
  }
});

test('KiloClaw pin never deploys when the pinned Worker has a different image', () => {
  const pin = workers.jobs['deploy-pinned-version'].steps.find(step =>
    String(step.run ?? '').includes('preserve-kiloclaw-image.mjs')
  );
  assert.ok(pin, 'the pinned deploy runs the KiloClaw image guard');
  const directory = mkdtempSync(join(tmpdir(), 'kiloclaw-pin-'));
  try {
    const bin = join(directory, 'services/sts/node_modules/.bin');
    const calls = join(directory, 'calls');
    const standIn = join(directory, 'cloudflare.mjs');
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, 'wrangler'),
      `#!/bin/bash
case "$1 $2" in
  'versions view') printf '{"id":"%s"}\\n' "$VERSION_ID" ;;
  'versions deploy') printf '%s\\n' "$3" >> "$CALLS" ;;
  'deployments status') printf '{"versions":[{"version_id":"%s","percentage":100}]}\\n' "$VERSION_ID" ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o755 }
    );
    writeFileSync(
      standIn,
      `
globalThis.fetch = async url => {
  const serving = '11111111-1111-4111-8111-111111111111';
  if (url.endsWith('/deployments')) {
    return Response.json({ success: true, result: { deployments: [{ versions: [{ version_id: serving, percentage: 100 }] }] } });
  }
  const id = url.split('/').at(-1);
  if (id !== serving && id !== process.env.VERSION_ID) throw new Error('Unexpected request');
  const tag = id === serving || process.env.PIN_MATCH === 'yes' ? 'img-abcdef012345' : 'img-012345abcdef';
  const bindings = Object.entries({ FLY_IMAGE_TAG: tag, FLY_IMAGE_DIGEST: 'sha256:' + 'a'.repeat(64), OPENCLAW_VERSION: '2026.8.10' })
    .map(([name, text]) => ({ name, text, type: 'plain_text' }));
  return Response.json({ success: true, result: { id, resources: { bindings } } });
};
`
    );
    const version = '22222222-2222-4222-8222-222222222222';
    const run = match =>
      spawnSync('bash', ['-eo', 'pipefail', '-c', pin.run], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          GITHUB_WORKSPACE: directory,
          RUNNER_TEMP: directory,
          CLOUDFLARE_API_TOKEN: 'fixture-token',
          NODE_OPTIONS: `--import=${standIn}`,
          WORKER: 'kiloclaw',
          VERSION_ID: version,
          RUN_URL: 'https://example.test/run/1',
          REASON: 'Restore a Worker version',
          CALLS: calls,
          PIN_MATCH: match,
        },
      });
    const rejected = run('no');
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.match(rejected.stderr, /Pinned KiloClaw version differs.*FLY_IMAGE_TAG/);
    assert.equal(existsSync(calls), false);
    const accepted = run('yes');
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(readFileSync(calls, 'utf8'), `${version}@100%\n`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('pinned Worker dispatch uses the existing protected production STS job', () => {
  const events = pinnedWorker.on;
  assert.deepEqual(Object.keys(events), ['workflow_dispatch']);
  const { worker, version_id, reason } = events.workflow_dispatch.inputs;
  assert.equal(worker.type, 'choice');
  assert.deepEqual(
    [...worker.options].sort(),
    [
      ...deployableWorkers().map(entry => entry.production),
      ...PRODUCTION_MANUAL_ONLY_WORKERS,
    ].sort()
  );
  assert.equal(worker.required, true);
  for (const input of [version_id, reason]) {
    assert.equal(input.required, true);
    assert.equal(input.type, 'string');
  }

  const caller = pinnedWorker.jobs.deploy;
  const job = workers.jobs['deploy-pinned-version'];
  assert.equal(caller.uses, './.github/workflows/deploy-workers.yml');
  assert.deepEqual(caller.with, {
    pinned_worker: '${{ inputs.worker }}',
    pinned_version_id: '${{ inputs.version_id }}',
    pinned_reason: '${{ inputs.reason }}',
  });
  assert.deepEqual(caller.permissions, {
    contents: 'read',
    actions: 'read',
    checks: 'read',
    'id-token': 'write',
  });
  assert.deepEqual(job.permissions, { contents: 'read', 'id-token': 'write' });
  assert.equal(job.environment, workers.on.workflow_call.inputs.target_environment.default);
  assert.equal(job.environment, 'production');
  assert.deepEqual(workers.concurrency, {
    group: 'deploy-workers-${{ inputs.target_environment }}',
    'cancel-in-progress': false,
    queue: 'max',
  });
  assert.equal(pinnedWorker.concurrency, undefined, 'the call queues on the shared Worker lock');
  const github = {
    repository: 'Kilo-Org/cloud',
    ref: 'refs/heads/main',
    event_name: 'workflow_dispatch',
    workflow_ref: 'Kilo-Org/cloud/.github/workflows/worker-version-deploy.yml@refs/heads/main',
  };
  const dispatch = { worker: 'latency-ingest', version_id: 'unused', reason: 'incident' };
  for (const { if: guard } of [caller, job]) {
    assert.equal(evaluateExpression(guard, { github, inputs: dispatch }), true);
    assert.equal(
      evaluateExpression(guard, { github: { ...github, ref: 'refs/tags/main' }, inputs: dispatch }),
      false
    );
    assert.equal(
      evaluateExpression(guard, {
        github: { ...github, repository: 'fork/cloud' },
        inputs: dispatch,
      }),
      false
    );
  }
  assert.equal(
    evaluateExpression(job.if, {
      github: { ...github, event_name: 'schedule' },
      inputs: dispatch,
    }),
    false
  );
  assert.equal(
    evaluateExpression(job.if, {
      github: {
        ...github,
        workflow_ref: 'Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main',
      },
      inputs: dispatch,
    }),
    false
  );

  const mint = job.steps.findIndex(step => step.id === 'sts');
  assert.equal(job.steps[mint].run, 'bash scripts/ci/sts-deploy-token.sh mint');
  assert.deepEqual(job.steps[mint].env, {
    STS_ENVIRONMENT: 'production',
    STS_DEPLOY_SCRIPT: '${{ inputs.pinned_worker }}',
  });
  const deploy = job.steps[mint + 1];
  assert.equal(deploy.env.CLOUDFLARE_API_TOKEN, '${{ steps.sts.outputs.token }}');
  const revoke = job.steps.at(-1);
  assert.equal(revoke.if, "always() && steps.sts.outputs.token_id != ''");
  assert.equal(revoke.run, 'bash scripts/ci/sts-deploy-token.sh revoke "$TOKEN_ID"');
  assert.deepEqual(revoke.env, {
    STS_ENVIRONMENT: 'production',
    TOKEN_ID: '${{ steps.sts.outputs.token_id }}',
  });
});

test('Worker job selection runs only the pin path for a pin and still rejects empty ordinary calls', () => {
  const defaults = Object.fromEntries(
    Object.entries(workers.on.workflow_call.inputs).map(([name, input]) => [
      name,
      input.default ?? '',
    ])
  );
  const pinned = 'deploy-pinned-version';
  const jobs = (workflow, inputs, pinResult, admitResult = 'success') => {
    const context = {
      github: {
        ...satisfiedConditions.github,
        workflow_ref: `Kilo-Org/cloud/.github/workflows/${workflow}.yml@refs/heads/main`,
      },
      inputs: { ...defaults, ...inputs },
      needs: {
        'admit-manual': { result: admitResult },
        [pinned]: { result: pinResult },
        'deploy-sts-first-sts': { result: 'skipped' },
      },
      vars: {},
      cancelled: false,
    };
    return Object.entries(workers.jobs)
      .filter(([, job]) => evaluateExpression(job.if, context))
      .map(([name]) => name);
  };
  const selection = {
    pinned_worker: 'latency-ingest',
    pinned_version_id: 'unused',
    pinned_reason: 'incident',
  };
  assert.deepEqual(jobs('worker-version-deploy', selection, 'success'), [pinned]);
  assert.deepEqual(jobs('worker-version-deploy', selection, 'failure'), [pinned]);
  assert.deepEqual(jobs('deploy-workers', selection, 'skipped'), ['missing-selection']);
  // A pin for sts, uts, uts-feed, audit-relay, internal-read-proxy or cloud-agent-next never runs the shared pinned
  // job, whose identity cannot mint
  // it: the call falls to the selection guard, and worker-version-deploy routes it to its own workflow.
  for (const worker of [
    'sts',
    'uts',
    'uts-feed',
    'audit-relay',
    'internal-read-proxy',
    'cloud-agent-next',
  ]) {
    assert.deepEqual(
      jobs('deploy-workers', { ...selection, pinned_worker: worker }, 'skipped'),
      ['missing-selection'],
      worker
    );
  }
  assert.deepEqual(jobs('deploy-workers', { worker: 'services/sts' }, 'skipped'), [
    'admit-manual',
    'deploy-sts-first-sts',
  ]);
  assert.deepEqual(jobs('deploy-workers', { worker: 'services/uts' }, 'skipped'), [
    'admit-manual',
    'deploy-uts-sts',
  ]);
  assert.deepEqual(jobs('deploy-workers', { worker: 'services/uts-feed' }, 'skipped'), [
    'admit-manual',
    'deploy-uts-feed-after-uts-sts',
  ]);
  assert.deepEqual(jobs('deploy-workers', { worker: 'services/audit-relay' }, 'skipped'), [
    'admit-manual',
    'deploy-audit-relay-sts',
  ]);
  assert.deepEqual(
    jobs(
      'deploy-workers',
      { deploy_internal_read_proxy: 'false', worker: 'services/internal-read-proxy' },
      'skipped'
    ),
    ['admit-manual', 'deploy-internal-read-proxy-sts']
  );
  assert.deepEqual(jobs('deploy-workers', { worker: 'services/cloud-agent-next' }, 'skipped'), [
    'upload-cloud-agent-sentry',
    'admit-manual',
    'deploy-cloud-agent-next-sts',
  ]);
  // When admit-manual fails, no manual deploy job (shared or dedicated) or Sentry upload runs.
  for (const worker of [
    'services/latency-ingest',
    'services/sts',
    'services/uts',
    'services/uts-feed',
    'services/audit-relay',
    'services/internal-read-proxy',
    'services/cloud-agent-next',
  ]) {
    assert.deepEqual(
      jobs('deploy-workers', { worker }, 'skipped', 'failure'),
      ['admit-manual'],
      `${worker} must not deploy when admit-manual fails`
    );
  }
});

test('manual deploy-workers dispatch requires an allowlisted operator and selects a CI-green main commit', t => {
  const admit = workers.jobs['admit-manual'];
  assert.ok(admit, 'admit-manual job must exist');
  assert.equal(admit.permissions['id-token'], undefined, 'admit-manual holds no OIDC permission');
  assert.deepEqual(admit.permissions, {
    contents: 'read',
    actions: 'read',
    checks: 'read',
  });
  assert.equal(workers.permissions.checks, undefined, 'checks: read stays job-scoped');
  const trustedCheckout = admit.steps.find(step => step.name === 'Checkout code');
  assert.equal(trustedCheckout.with.ref, '${{ github.sha }}');
  assert.equal(trustedCheckout.with['fetch-depth'], 0);
  const legacy = {
    steps: {
      deploy_gate_mode: { outputs: { gate: 'legacy' } },
      select: { outputs: { source_sha: 'green' } },
    },
  };
  assert.equal(evaluateExpression(admit.outputs.source_sha.slice(3, -2), legacy), 'green');
  const [authorize] = admit.steps;
  assert.equal(authorize.name, 'Authorize manual deployment operator');
  const runAuth = (script, actor, triggering) =>
    spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GITHUB_ACTOR: actor, GITHUB_TRIGGERING_ACTOR: triggering },
    });
  const manualDeploy = workers.jobs['deploy-manual-sts'];
  assert.equal(manualDeploy.needs, 'admit-manual');
  assert.equal(
    manualDeploy.steps.find(step => step.name === 'Checkout code').with.ref,
    '${{ needs.admit-manual.outputs.source_sha }}'
  );
  const [manualAuth] = manualDeploy.steps;
  assert.equal(manualAuth.name, 'Authorize manual deployment operator');
  for (const script of [authorize.run, manualAuth.run]) {
    for (const operator of ['iscekic', 'eshurakov', 'intentionally-left-nil', 'chrarnoldus']) {
      assert.equal(runAuth(script, operator, operator).status, 0);
    }
    for (const [actor, triggering] of [
      ['untrusted-user', 'iscekic'],
      ['iscekic', 'untrusted-user'],
      ['iscekic', ''],
    ]) {
      const res = runAuth(script, actor, triggering);
      assert.equal(res.status, 1);
      assert.match(res.stderr, /Only an authorized Worker deploy operator/);
    }
  }
  // Dedicated workflows also re-check the operator allow-list on manual reruns.
  for (const file of [
    'deploy-sts',
    'deploy-uts',
    'deploy-uts-feed',
    'deploy-audit-relay',
    'deploy-internal-read-proxy',
    'deploy-cloud-agent-next',
  ]) {
    const step = workflow(file).jobs.deploy.steps[0];
    assert.equal(step.name, 'Authorize pinned deployment operator', file);
    assert.equal(step.if, "inputs.pinned_version_id != '' || inputs.manual", file);
    for (const operator of ['iscekic', 'eshurakov', 'intentionally-left-nil', 'chrarnoldus']) {
      assert.equal(runAuth(step.run, operator, operator).status, 0, `${file} allows ${operator}`);
    }
    for (const [actor, triggering] of [
      ['untrusted-user', 'iscekic'],
      ['iscekic', 'untrusted-user'],
      ['iscekic', ''],
    ]) {
      const res = runAuth(step.run, actor, triggering);
      assert.equal(res.status, 1, `${file} rejects ${actor}/${triggering}`);
      assert.match(res.stderr, /Only an authorized Worker deploy operator/);
    }
  }
  // Manual Sentry source-map upload reruns also enforce the exact same operator allow-list.
  const sentryUploadAuth = workflow('cloud-agent-sentry-sourcemaps').jobs.upload.steps[0];
  assert.equal(sentryUploadAuth.name, 'Authorize manual deployment operator');
  assert.equal(sentryUploadAuth.if, 'inputs.manual');
  for (const operator of ['iscekic', 'eshurakov', 'intentionally-left-nil', 'chrarnoldus']) {
    assert.equal(runAuth(sentryUploadAuth.run, operator, operator).status, 0);
  }
  for (const [actor, triggering] of [
    ['untrusted-user', 'iscekic'],
    ['iscekic', 'untrusted-user'],
    ['iscekic', ''],
  ]) {
    const res = runAuth(sentryUploadAuth.run, actor, triggering);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Only an authorized Worker deploy operator/);
  }

  // Exercise the real CI-green commit selector in a temp git repo: selects the latest CI-green
  // ancestor (skipping an untested tip commit) and fails closed when no CI-green commit exists.
  const dir = mkdtempSync(join(tmpdir(), 'manual-admit-ci-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      },
    }).trim();
  git('init', '-q', '-b', 'main');
  installFindGreenMainSha(dir);
  installGhStub(
    dir,
    `if [ "$1" != api ]; then echo "unexpected gh invocation: $*" >&2; exit 99; fi
url="$2"
if [[ "$url" == "repos/Kilo-Org/cloud/actions/workflows/ci.yml/runs?per_page=100&page=1" ||
      "$url" == "repos/Kilo-Org/cloud/actions/workflows/ci.yml/runs?"head_sha=*"&event=push&per_page=100" ]]; then
  printf '%s\\n' "$FAKE_RUNS"
  exit 0
fi
case "$url" in
  repos/Kilo-Org/cloud/commits/*)
    suffix="\${url#repos/Kilo-Org/cloud/commits/}"
    suffix="\${suffix#*/}"
    if [ "$suffix" != "check-runs?check_name=kwf%2Fci&per_page=100" ]; then
      echo "unexpected gh invocation: $*" >&2
      exit 1
    fi
    printf '{"check_runs":[]}\\n'
    ;;
  *)
    echo "unexpected gh invocation: $*" >&2
    exit 1
    ;;
esac`
  );
  writeFileSync(join(dir, 'a.txt'), 'v1\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'green commit');
  const greenSha = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'diverged', greenSha);
  writeFileSync(join(dir, 'a.txt'), 'diverged\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'unreachable commit');
  const unreachableSha = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main');
  writeFileSync(join(dir, 'a.txt'), 'v2\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'untested tip');
  const untestedTip = git('rev-parse', 'HEAD');

  const selectStep = admit.steps.find(step => step.id === 'select');
  assert.equal(evaluateExpression(selectStep.if.slice(3, -2), legacy), true);
  const runSelect = (runsJson, requestedSha = '') => {
    const outputPath = join(dir, 'output');
    const summaryPath = join(dir, 'summary');
    writeFileSync(outputPath, '');
    writeFileSync(summaryPath, '');
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', selectStep.run], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: `${join(dir, '.git', 'bin')}:${process.env.PATH}`,
        GITHUB_REPOSITORY: 'Kilo-Org/cloud',
        GITHUB_OUTPUT: outputPath,
        GITHUB_STEP_SUMMARY: summaryPath,
        GH_TOKEN: 'dummy',
        REQUESTED_SHA: requestedSha,
        DEPLOY_GATE_PATH: 'legacy',
        CI_LEGACY_GHA_SHARDS: 'true',
        FAKE_RUNS: JSON.stringify({ workflow_runs: runsJson }),
      },
    });
    return { result, output: readFileSync(outputPath, 'utf8') };
  };

  const greenRuns = [
    {
      head_sha: untestedTip,
      head_branch: 'other-branch',
      event: 'push',
      status: 'completed',
      conclusion: 'success',
      created_at: '2026-12-20T06:00:00Z',
    },
    {
      head_sha: untestedTip,
      head_branch: 'main',
      event: 'workflow_dispatch',
      status: 'completed',
      conclusion: 'success',
      created_at: '2026-12-20T05:00:00Z',
    },
    {
      head_sha: untestedTip,
      head_branch: 'main',
      event: 'push',
      status: 'in_progress',
      conclusion: null,
      created_at: '2026-12-20T04:00:00Z',
    },
    {
      head_sha: unreachableSha,
      head_branch: 'main',
      event: 'push',
      status: 'completed',
      conclusion: 'success',
      created_at: '2026-12-20T03:00:00Z',
    },
    {
      head_sha: untestedTip,
      head_branch: 'main',
      event: 'push',
      status: 'completed',
      conclusion: 'failure',
      created_at: '2026-12-20T02:00:00Z',
    },
    {
      head_sha: greenSha,
      head_branch: 'main',
      event: 'push',
      status: 'completed',
      conclusion: 'success',
      created_at: '2026-12-20T01:00:00Z',
    },
  ];
  const ok = runSelect(greenRuns);
  assert.equal(ok.result.status, 0, ok.result.stderr);
  assert.match(ok.output, new RegExp(`^source_sha=${greenSha}$`, 'm'));

  // Requesting the valid CI-green ancestor explicitly must succeed with that exact SHA.
  const okRequested = runSelect(greenRuns, greenSha);
  assert.equal(okRequested.result.status, 0, okRequested.result.stderr);
  assert.match(okRequested.output, new RegExp(`^source_sha=${greenSha}$`, 'm'));

  // Requesting a non-ancestor green commit or the failed tip explicitly must fail closed.
  for (const rejectedSha of [untestedTip, unreachableSha]) {
    const rejected = runSelect(greenRuns, rejectedSha);
    assert.equal(rejected.result.status, 1);
    assert.match(rejected.result.stderr, /No successful main CI candidate/);
  }

  // Malformed REQUESTED_SHA must fail closed before querying runs.
  const badSha = runSelect(greenRuns, 'not-a-sha');
  assert.equal(badSha.result.status, 1);
  assert.match(badSha.result.stderr, /source_sha must be a 40-hex commit SHA/);

  // No successful CI runs at all must fail closed.
  const none = runSelect([]);
  assert.equal(none.result.status, 1);
  assert.match(none.result.stderr, /No successful main CI candidate/);
});

test('pinned Worker requires an allowlisted operator to start or rerun before any deploy work', () => {
  const { steps } = workers.jobs['deploy-pinned-version'];
  const [authorize] = steps;
  assert.equal(authorize.name, 'Authorize pinned deployment operator');
  assert.equal(authorize.if, undefined);
  assert.equal(authorize['continue-on-error'], undefined);
  const run = (actor, triggering) =>
    spawnSync('bash', ['-eo', 'pipefail', '-c', authorize.run], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GITHUB_ACTOR: actor, GITHUB_TRIGGERING_ACTOR: triggering },
    });
  for (const operator of ['iscekic', 'eshurakov', 'intentionally-left-nil', 'chrarnoldus']) {
    assert.equal(run(operator, operator).status, 0);
  }
  assert.equal(run('iscekic', 'eshurakov').status, 0);
  for (const [actor, triggering] of [
    ['not-iscekic', 'iscekic'],
    ['iscekic', 'untrusted-user'],
    ['iscekic', ''],
  ]) {
    const result = run(actor, triggering);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Only an authorized Worker deploy operator/);
  }
});

test('pinned Worker validation runs before mint and rejects invalid dispatch inputs', () => {
  const { steps } = workers.jobs['deploy-pinned-version'];
  const validation = steps[steps.findIndex(step => step.id === 'sts') - 1];
  assert.equal(validation.name, 'Validate pinned deployment inputs');
  assert.equal(validation.if, undefined);
  assert.equal(validation['continue-on-error'], undefined);
  const version = '01234567-89ab-4def-89ab-0123456789AB';
  const run = env =>
    spawnSync('bash', ['-eo', 'pipefail', '-c', validation.run], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        GITHUB_REF: 'refs/heads/main',
        WORKER: 'session-sync',
        VERSION_ID: version,
        REASON: 'Restore the last known good version',
        RUN_URL: 'https://github.com/Kilo-Org/cloud/actions/runs/12345/attempts/2',
        ...env,
      },
    });
  assert.equal(run({}).status, 0);
  for (const [env, error] of [
    [{ VERSION_ID: '01234567' }, /version_id must be a full UUID/],
    [{ VERSION_ID: `${version}\n` }, /version_id must be a full UUID/],
    [{ WORKER: 'session-sync-preview' }, /worker is not in the production Worker list/],
    [{ WORKER: '--help' }, /worker is not in the production Worker list/],
    [{ GITHUB_REF: 'refs/heads/Main' }, /must run from main/],
    [{ REASON: ' \n ' }, /Supply a reason/],
    [{ REASON: 'é'.repeat(500) }, /Supply a reason/],
  ]) {
    const result = run(env);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, error);
  }
});

/** Zone ids of the committed routes and custom domains. */
const ROUTE_ZONE_IDS = {
  'kiloapps.io': '9f7103cbcadbe93a052c120f231e8507',
  'kiloapps.ai': '1417bcc629d528e478b1da6615ea3799',
  'kiloclaw.ai': '3edc43fcb932d0f7678af035a2dc1faf',
  'kilosessions.ai': '947a49e543b03ac79e48ac4d37159165',
  'kilousercontent.com': 'c37507f74abf24160449831e998a03cc',
};

test('ci-deploy-cloud covers exactly the zones of production routes and custom domains', () => {
  const compiledPolicies = JSON.parse(
    readFileSync(
      new URL('../services/sts/src/policy/compiled.generated.json', import.meta.url),
      'utf8'
    )
  );
  const policy = compiledPolicies['ci-deploy-cloud.yaml'];
  const [grant] = policy.dynamic;
  const sharedNames = new Set(grant.intendedScripts);
  const configs = deployableWorkers()
    .filter(({ production }) => sharedNames.has(production))
    .map(({ config }) => config);
  for (const worker of PRODUCTION_MANUAL_ONLY_WORKERS) {
    const source = readFileSync(
      new URL(`../services/${worker}/wrangler.jsonc`, import.meta.url),
      'utf8'
    );
    configs.push(JSON.parse(jsoncToJson(source)));
  }
  const routes = configs.flatMap(config => [
    ...(config.routes ?? []),
    ...(config.route === undefined ? [] : [config.route]),
  ]);
  const zones = new Set();
  const intendedRoutes = new Set();
  assert.ok(routes.length > 0, 'production routes and custom domains were read');
  for (const route of routes) {
    const pattern = typeof route === 'string' ? route : route.pattern;
    const zone = typeof route === 'string' ? undefined : route.zone_name;
    assert.ok(zone && Object.hasOwn(ROUTE_ZONE_IDS, zone), `${pattern} names a pinned zone`);
    zones.add(ROUTE_ZONE_IDS[zone]);
    if (route.custom_domain !== true) intendedRoutes.add(pattern);
  }
  assert.deepEqual([...grant.zones].sort(), [...zones].sort());
  assert.deepEqual([...grant.intendedRoutes].sort(), [...intendedRoutes].sort());
  const groupIdByName = new Map(grant.permissionGroups.map(group => [group.name, group.id]));
  const expectedGroupsByScript = {};
  const expectedZonesByScript = {};
  for (const config of configs) {
    const scriptRoutes = [
      ...(config.routes ?? []),
      ...(config.route === undefined ? [] : [config.route]),
    ];
    const groups = [groupIdByName.get('Workers Scripts Write')];
    if ((config.containers?.length ?? 0) > 0)
      groups.push(groupIdByName.get('Workers Containers Write'));
    if (scriptRoutes.length > 0) {
      groups.push(groupIdByName.get('Workers Routes Write'), groupIdByName.get('Zone Read'));
      expectedZonesByScript[config.name] = [
        ...new Set(scriptRoutes.map(route => ROUTE_ZONE_IDS[route.zone_name])),
      ].sort();
    }
    if (
      (config.queues?.producers?.length ?? 0) > 0 ||
      (config.queues?.consumers?.length ?? 0) > 0
    ) {
      groups.push(groupIdByName.get('Queues Write'));
    }
    if ((config.d1_databases?.length ?? 0) > 0) groups.push(groupIdByName.get('D1 Write'));
    if ((config.r2_buckets?.length ?? 0) > 0) {
      groups.push(groupIdByName.get('Workers R2 Storage Write'));
    }
    expectedGroupsByScript[config.name] = groups.sort();
  }
  const actualGroupsByScript = Object.fromEntries(
    Object.entries(grant.permissionGroupsByScript ?? {}).map(([script, ids]) => [
      script,
      [...ids].sort(),
    ])
  );
  const actualZonesByScript = Object.fromEntries(
    Object.entries(grant.zonesByScript ?? {}).map(([script, ids]) => [script, [...ids].sort()])
  );
  assert.deepEqual(actualGroupsByScript, expectedGroupsByScript);
  assert.deepEqual(actualZonesByScript, expectedZonesByScript);
});

test('every Worker deploy path gates its upload on the built bundle hash', () => {
  // The matrix selects candidates by source change; most of them would upload a
  // byte-identical bundle and restart the Worker's containers for nothing. The
  // gate compares the hash of what this job would upload with the tag of the
  // version Cloudflare serves (scripts/deploy-bundle.mjs), and the upload runs
  // unless the gate printed an explicit `deploy=false`, so a crash in the gate
  // can only add an upload.
  for (const id of WORKER_DEPLOY_JOBS) {
    const job = workers.jobs[id];
    const steps = job.steps;
    const at = predicate => steps.findIndex(predicate);
    const gateIndex = at(step => step.id === 'bundle');
    assert.ok(gateIndex >= 0, `${id} gates its upload`);
    const gate = steps[gateIndex];
    assert.equal(gate['continue-on-error'], true, `${id} never fails on the gate`);
    assert.equal(gate.if, undefined, `${id} computes the hash unconditionally`);
    assert.match(gate.run, /node scripts\/deploy-bundle\.mjs decide/, id);
    assert.match(gate.run, /--worker "\$DEPLOY_WORKER"/, id);
    assert.match(gate.run, /--environment "\$DEPLOY_ENVIRONMENT"/, id);
    // The upload's wrangler arguments have one definition, shared by every gate
    // and kept beside the deploy step's own command. A missing or failing helper
    // must fail this step (its silence is a deploy), never pass `--args ""`.
    assert.match(
      gate.run,
      /args="\$\(bash "\$GITHUB_WORKSPACE\/scripts\/ci\/deploy-bundle-args\.sh" "\$DEPLOY_WORKER" "\$DEPLOY_ENVIRONMENT"\)" \|\| exit 1/,
      id
    );
    assert.match(gate.run, /\[ -n "\$args" \] \|\| exit 1/, id);
    assert.ok(
      gate.run.indexOf('[ -n "$args" ]') <
        gate.run.indexOf('node scripts/deploy-bundle.mjs decide'),
      `${id} checks the arguments before deciding`
    );
    assert.match(gate.run, /--args "\$args"/, id);
    assert.doesNotMatch(gate.run, /--sha/, `${id} needs no commit to read the live tag`);
    assert.equal(gate.env.DEPLOY_ENVIRONMENT, '${{ inputs.target_environment }}', id);
    assert.ok(String(gate.env.DEPLOY_WORKER).length > 0, `${id} names the Worker it hashes`);
    assert.equal(gate.env.GH_TOKEN, undefined, `${id} reads no GitHub state`);
    // The live read uses the token that deploys, so no new grant is needed.
    assert.equal(
      gate.env.CLOUDFLARE_API_TOKEN,
      '${{ steps.sts.outputs.token }}',
      `${id} reads the live version with the deploy token`
    );
    // The bundle it hashes is the installed one: the gate follows the install.
    const install = at(step => (step.run ?? '').includes('pnpm install'));
    assert.ok(install >= 0 && install < gateIndex, `${id} hashes after installing`);
    // A manual dispatch always deploys; only the automatic paths may skip.
    if (id.startsWith('deploy-manual')) {
      assert.match(gate.run, /--manual true/, `${id} always deploys a requested Worker`);
    } else {
      assert.doesNotMatch(gate.run, /--manual/, id);
    }

    const isUpload = step =>
      step.uses?.startsWith('cloudflare/wrangler-action@') || step.run === 'pnpm run deploy';
    const uploads = steps.map((step, index) => [step, index]).filter(([step]) => isUpload(step));
    assert.ok(uploads.length > 0, `${id} uploads`);
    for (const [step, index] of uploads) {
      assert.ok(index > gateIndex, `${id}: ${step.name} runs after the gate`);
      // Every upload stamps the version it creates, so the next gate reads back
      // the hash of exactly this bundle. The benchmark's own script reads the
      // same value from WRANGLER_DEPLOY_TAG.
      if (step.uses) {
        assert.match(
          String(step.with?.command),
          /steps\.bundle\.outputs\.hash != '' && format\('--tag \{0\}', steps\.bundle\.outputs\.hash\)/,
          `${id}: ${step.name} tags the version it uploads`
        );
      } else {
        assert.equal(
          step.env?.WRANGLER_DEPLOY_TAG,
          '${{ steps.bundle.outputs.hash }}',
          `${id}: ${step.name} passes the hash to its deploy script`
        );
      }
      // A retry follows its own failed attempt, so it carries no second gate;
      // its first attempt is checked below.
      if (/^steps\.[\w-]+\.outcome == 'failure'$/.test(String(step.if))) continue;
      assert.ok(
        String(step.if).startsWith("steps.bundle.outputs.deploy != 'false'"),
        `${id}: ${step.name} runs unless the gate proved the bundle is live`
      );
      // Fail open: an absent output (a crashed gate) is not a skip.
      assert.doesNotMatch(String(step.if), /steps\.bundle\.outputs\.deploy == 'true'/, id);
    }
    // Every retry belongs to a gated first attempt.
    for (const step of uploads.map(([step]) => step)) {
      const dependency = /^steps\.([\w-]+)\.outcome == 'failure'$/.exec(String(step.if));
      if (!dependency) continue;
      const first = steps.find(candidate => candidate.id === dependency[1]);
      assert.ok(first, `${id}: ${step.name} retries a known step`);
      assert.ok(
        String(first.if).startsWith("steps.bundle.outputs.deploy != 'false'"),
        `${id}: the retried ${first.name} is gated`
      );
    }

    // A build the gate ran must not run again: the gate reports `prebuilt` and
    // the upload's preCommands skip the same script. (Pages Workers build their
    // entry in `predeploy`, so a repeat would double the job's build.)
    for (const [step] of uploads) {
      if (!step.with?.preCommands) continue;
      assert.match(
        String(step.with.preCommands),
        /\$\{\{ steps\.bundle\.outputs\.prebuilt \}\}/,
        `${id}: ${step.name} skips a build the gate ran`
      );
    }

    // Everything that writes the live script sits behind the same gate: a skip
    // must not run the Secrets Store inheritance either.
    for (const step of steps) {
      if (step.name !== 'Inherit Secrets Store bindings') continue;
      assert.equal(
        step.if,
        "steps.bundle.outputs.deploy != 'false'",
        `${id}: ${step.name} runs only when the Worker deploys`
      );
      assert.ok(steps.indexOf(step) > gateIndex, `${id}: ${step.name} runs after the gate`);
    }
    assert.ok(
      steps.some(step => step.name === 'Inherit Secrets Store bindings'),
      `${id} has the inheritance step it gates`
    );

    // The live tag is the only previous state: no step writes one.
    assert.equal(
      steps.some(step => String(step.run ?? '').includes('deploy-bundle.mjs record')),
      false,
      `${id} writes no record`
    );
    assert.equal(job.permissions?.deployments, undefined, `${id} needs no deployments grant`);

    // The gate reads Cloudflare with the job's own token, so the mint comes
    // first; a skip still revokes it, because that step is `always()`.
    const mint = at(step => step.id === 'sts');
    assert.ok(mint >= 0 && mint < gateIndex, `${id} mints before reading the live tag`);
    const revoke = steps.find(step => step.name === 'Revoke the deploy token');
    assert.match(String(revoke?.if), /^always\(\)/, `${id} revokes even when the gate skips`);
  }
  // Detection deploys nothing, so it never hashes a bundle.
  assert.equal(
    workers.jobs['detect-changes'].steps.some(step => step.id === 'bundle'),
    false
  );
});

test('dedicated deploys isolate OIDC from dependency scripts and builds', () => {
  for (const file of [
    'deploy-sts',
    'deploy-uts',
    'deploy-uts-feed',
    'deploy-audit-relay',
    'deploy-internal-read-proxy',
  ]) {
    const {
      jobs: { build, deploy },
      permissions,
    } = workflow(file);
    assert.equal(permissions['id-token'], undefined, `${file}: no workflow OIDC`);
    assert.deepEqual(build.permissions, { contents: 'read' }, `${file}: no build OIDC`);
    assert.equal(build.environment, undefined, `${file}: no deploy environment secrets in builds`);
    assert.equal(deploy.permissions['id-token'], 'write', `${file}: deploy can mint`);
    assert.equal(deploy.needs, 'build');
    const install = deploy.steps.find(step => step.name === 'Install dependencies');
    assert.match(install.run, /pnpm install --frozen-lockfile --ignore-scripts\b/, file);
    const setupNode = deploy.steps.find(step => step.uses?.startsWith('actions/setup-node@'));
    assert.equal(setupNode.with['package-manager-cache'], false, `${file}: no shared pnpm cache`);
    for (const step of deploy.steps) {
      assert.doesNotMatch(
        step.run ?? '',
        /\b(?:npm|pnpm)\s+(?:run|exec)\b|build-worker-bundle\.sh/,
        file
      );
      assert.ok(
        !step.uses?.startsWith('cloudflare/wrangler-action@'),
        `${file}: no implicit install`
      );
      assert.ok(!step.uses?.includes('/pnpm-store'), `${file}: no shared pnpm store`);
    }

    const context = {
      github: { repository: 'Kilo-Org/cloud', ref: 'refs/heads/main' },
      inputs: { pinned_version_id: '' },
      needs: { build: { result: 'success' } },
      cancelled: false,
    };
    assert.equal(evaluateExpression(build.if, context), true);
    assert.equal(evaluateExpression(deploy.if, context), true);
    for (const result of ['failure', 'cancelled', 'skipped']) {
      assert.equal(
        evaluateExpression(deploy.if, { ...context, needs: { build: { result } } }),
        false
      );
    }
    const pinned = {
      ...context,
      inputs: { pinned_version_id: 'fixture' },
      needs: { build: { result: 'skipped' } },
    };
    assert.equal(evaluateExpression(build.if, pinned), false);
    assert.equal(evaluateExpression(deploy.if, pinned), true);
    assert.equal(evaluateExpression(deploy.if, { ...pinned, cancelled: true }), false);
    assert.equal(
      evaluateExpression(deploy.if, {
        ...pinned,
        github: { ...pinned.github, ref: 'refs/heads/other' },
      }),
      false
    );
  }
});

test('dedicated workflows load split-deploy helpers from the workflow revision', () => {
  for (const file of [
    'deploy-sts',
    'deploy-uts',
    'deploy-uts-feed',
    'deploy-audit-relay',
    'deploy-internal-read-proxy',
  ]) {
    const { jobs } = workflow(file);
    for (const [job, scripts] of [
      ['build', ['/scripts/ci/build-worker-bundle.sh']],
      [
        'deploy',
        [
          '/scripts/ci/deploy-bundle-args.sh',
          '/scripts/ci/deploy-prebuilt-worker.mjs',
          '/scripts/ci/extract-worker-bundle.py',
          '/scripts/deploy-bundle.mjs',
          '/scripts/jsonc.mjs',
        ],
      ],
    ]) {
      const label = `${file}/${job}`;
      const steps = jobs[job].steps;
      const [source, helpers] = steps.filter(
        step => step.uses?.includes('/checkout@') && step.with?.path !== '.deploy-gate-trusted'
      );
      assert.equal(source.with.ref, '${{ inputs.source_sha || github.sha }}', label);
      assert.equal(source.with.path, undefined, `${label}: Worker source stays at workspace root`);
      assert.equal(
        helpers.with.ref,
        '${{ github.workflow_sha || github.sha }}',
        `${label}: helper revision`
      );
      assert.equal(helpers.with.path, '.ci-helpers', label);
      assert.equal(helpers.with['persist-credentials'], false, label);
      assert.equal(helpers.with['sparse-checkout-cone-mode'], false, label);
      assert.deepEqual(helpers.with['sparse-checkout'].trim().split('\n'), scripts, label);
      if (job === 'deploy') assert.equal(helpers.if, "inputs.pinned_version_id == ''");
      for (const script of scripts.filter(script => !script.endsWith('/jsonc.mjs'))) {
        const references = steps.filter(step => step.run?.includes(script));
        assert.notEqual(references.length, 0, `${label}: uses ${script}`);
        for (const step of references) {
          assert.ok(steps.indexOf(step) > steps.indexOf(helpers), label);
          assert.ok(step.run.includes(`"$GITHUB_WORKSPACE/${helpers.with.path}${script}"`), label);
        }
      }
    }
  }
});

test('dedicated deploys verify the archive before minting and extract only Worker modules', () => {
  const repo = fileURLToPath(new URL('../', import.meta.url));
  const fixture = mkdtempSync(join(tmpdir(), 'worker-archive-'));
  try {
    const cwd = join(fixture, 'older-source-sha');
    const helpers = join(cwd, '.ci-helpers', 'scripts', 'ci');
    mkdirSync(helpers, { recursive: true });
    for (const file of ['build-worker-bundle.sh', 'extract-worker-bundle.py']) {
      copyFileSync(join(repo, 'scripts', 'ci', file), join(helpers, file));
    }
    const sourceMap =
      '{"version":3,"sources":["./node-built-in-modules:events"],"mappings":"AAAA"}';
    const worker = join(cwd, 'services', 'fixture');
    const bin = join(worker, 'node_modules', '.bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(worker, 'package.json'), '{}');
    writeFileSync(
      join(bin, 'wrangler'),
      `#!/usr/bin/env bash
set -eu
while [[ "$1" != --outdir ]]; do shift; done
printf '%s\\n' 'export default {};' '//# sourceMappingURL=index.js.map' > "$2/index.js"
node --input-type=module - "$2" <<'NODE'
import { writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
const output = process.argv[2];
const map = JSON.parse(process.env.SOURCE_MAP);
map.sources.push(relative(output, resolve('src/index.ts')));
writeFileSync(join(output, 'index.js.map'), JSON.stringify(map));
NODE
printf '%s' 'fixture: true' > "$2/policy.yaml"
`,
      { mode: 0o755 }
    );
    writeFileSync(join(fixture, 'index.js'), 'export default {};');
    writeFileSync(join(fixture, 'policy.yaml'), 'fixture: true\n');
    symlinkSync('policy.yaml', join(fixture, 'linked.yaml'));
    const tar = (...files) => execFileSync('tar', ['-czf', '-', '-C', fixture, ...files]);
    writeFileSync(join(fixture, 'index.js.map'), sourceMap);
    const linked = tar('index.js', 'linked.yaml');
    writeFileSync(
      join(fixture, 'policy.yaml'),
      '//# sourceMappingURL=../outside\n//# debugId=fixture\n'
    );
    const outsideMap = tar('index.js', 'index.js.map', 'policy.yaml');
    const bomMaps = ['index.js', 'data.sql', 'policy.yaml'].flatMap(module =>
      [
        ['before the directive', '\uFEFF//# sourceMappingURL=../outside'],
        ['on the last line', '//# sourceMappingURL=../outside\n\uFEFF'],
      ].map(([position, content]) => {
        writeFileSync(join(fixture, 'index.js'), 'export default {};');
        writeFileSync(join(fixture, module), content);
        const bundle = module === 'index.js' ? tar(module) : tar('index.js', module);
        return { bundle, label: `${module}: BOM ${position}` };
      })
    );
    const digest = contents => createHash('sha256').update(contents).digest('hex');

    for (const file of [
      'deploy-sts',
      'deploy-uts',
      'deploy-uts-feed',
      'deploy-audit-relay',
      'deploy-internal-read-proxy',
    ]) {
      const document = workflow(file);
      const { build, deploy } = document.jobs;
      assert.equal(build.outputs.bundle_sha256, '${{ steps.bundle.outputs.sha256 }}');
      const upload = build.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
      const download = deploy.steps.find(step =>
        step.uses?.startsWith('actions/download-artifact@')
      );
      assert.equal(upload.with.name, download.with.name);
      assert.equal(upload.with.archive, false);
      assert.equal(upload.with['retention-days'], 7, `${file}: failed-job rerun window`);
      assert.equal(download.with['skip-decompress'], true);
      const verifyIndex = deploy.steps.findIndex(step => step.id === 'verify-bundle');
      const verify = deploy.steps[verifyIndex];
      assert.equal(verify.env.BUNDLE_SHA256, '${{ needs.build.outputs.bundle_sha256 }}');
      assert.ok(deploy.steps.indexOf(download) < verifyIndex);
      assert.ok(verifyIndex < deploy.steps.findIndex(step => step.id === 'sts'));
      assert.equal(download.if, "inputs.pinned_version_id == ''");
      assert.equal(verify.if, download.if);

      const name = document.env.BUNDLE_ARCHIVE;
      const buildStep = build.steps.find(step => step.id === 'bundle');
      const buildArchive = () => {
        const buildTemp = mkdtempSync(join(fixture, 'build-'));
        const outputs = join(buildTemp, 'outputs');
        const built = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', buildStep.run], {
          cwd: worker,
          encoding: 'utf8',
          env: {
            ...process.env,
            GITHUB_WORKSPACE: cwd,
            GITHUB_OUTPUT: outputs,
            RUNNER_TEMP: buildTemp,
            BUNDLE_ARCHIVE: name,
            SOURCE_MAP: sourceMap,
            TARGET_ENVIRONMENT: 'production',
          },
        });
        assert.equal(built.status, 0, built.stderr);
        return {
          bundle: readFileSync(join(buildTemp, name)),
          buildDigest: readFileSync(outputs, 'utf8').trim().slice('sha256='.length),
        };
      };
      const { bundle, buildDigest } = buildArchive();
      assert.equal(buildArchive().buildDigest, buildDigest, `${file}: stable archive digest`);
      const check = (contents, expected) => {
        const temp = mkdtempSync(join(fixture, 'runner-'));
        const artifactDir = join(temp, 'worker-artifact');
        mkdirSync(artifactDir);
        writeFileSync(join(artifactDir, name), contents);
        const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', verify.run], {
          cwd,
          encoding: 'utf8',
          env: {
            ...process.env,
            GITHUB_WORKSPACE: cwd,
            RUNNER_TEMP: temp,
            BUNDLE_ARCHIVE: name,
            BUNDLE_SHA256: expected,
          },
        });
        return { result, extracted: join(temp, 'worker-bundle') };
      };
      const valid = check(bundle, buildDigest);
      assert.equal(valid.result.status, 0, valid.result.stderr);
      assert.match(
        readFileSync(join(valid.extracted, 'index.js'), 'utf8'),
        /sourceMappingURL=index\.js\.map/
      );
      assert.equal(readFileSync(join(valid.extracted, 'policy.yaml'), 'utf8'), 'fixture: true');
      const map = JSON.parse(readFileSync(join(valid.extracted, 'index.js.map'), 'utf8'));
      assert.equal(map.mappings, 'AAAA', `${file}: emitted source map survives the archive`);
      assert.deepEqual(map.sources, ['node-built-in-modules:events', 'src/index.ts']);
      const mismatch = check(bundle, digest(linked));
      assert.equal(mismatch.result.status, 1, `${file}: mismatched archive fails`);
      assert.equal(existsSync(mismatch.extracted), false, `${file}: no extraction on mismatch`);
      const rejected = check(linked, digest(linked));
      assert.equal(rejected.result.status, 1, `${file}: even a verified symlink fails`);
      assert.match(rejected.result.stderr, /unexpected module path or type/);
      const badMap = check(outsideMap, digest(outsideMap));
      assert.equal(badMap.result.status, 1, `${file}: a map reference cannot escape the archive`);
      assert.match(badMap.result.stderr, /unexpected source map reference/);
      for (const { bundle, label } of bomMaps) {
        const rejected = check(bundle, digest(bundle)).result;
        assert.equal(rejected.status, 1, `${file}/${label}`);
        assert.match(rejected.stderr, /unexpected source map reference/, `${file}/${label}`);
      }
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('database migration lease policies cover their gate job timeouts', () => {
  const compiledPolicies = JSON.parse(
    readFileSync(
      new URL('../services/sts/src/policy/compiled.generated.json', import.meta.url),
      'utf8'
    )
  );
  for (const [policyFile, workflowName, jobId] of [
    ['ci-db-migrate-app.yaml', 'deploy-production', 'db-gate'],
    ['ci-uts-migrate.yaml', 'uts-production-migrations', 'migrate'],
    ['ci-prod-operator-read.yaml', 'prod-operator-script', 'run-read-only'],
    ['ci-prod-operator-write.yaml', 'prod-operator-script', 'run-write'],
  ]) {
    const [grant] = compiledPolicies[policyFile].dynamic;
    assert.equal(grant.grant, 'db-migration-lease', `${policyFile}: migration lease grant`);
    const job = workflow(workflowName).jobs[jobId];
    assert.ok(
      Number.isInteger(job['timeout-minutes']) && grant.ttlSeconds / 60 >= job['timeout-minutes'],
      `${policyFile}: ${workflowName}/${jobId} lease lifetime covers its job timeout`
    );
  }
});

test('the UTS deploy policies keep token lifetimes within each workflow budget', () => {
  const compiledPolicies = JSON.parse(
    readFileSync(
      new URL('../services/sts/src/policy/compiled.generated.json', import.meta.url),
      'utf8'
    )
  );
  for (const [file, policyFile, pinStepName] of [
    ['deploy-uts', 'ci-deploy-uts.yaml', 'Deploy the pinned uts version'],
    ['deploy-uts-feed', 'ci-deploy-uts-feed.yaml', 'Deploy the pinned uts-feed version'],
  ]) {
    const [grant] = compiledPolicies[policyFile].dynamic;
    const deploy = workflow(file).jobs.deploy;
    const budgetMinutes = grant.ttlSeconds / 60;
    assert.ok(
      Number.isInteger(deploy['timeout-minutes']) && budgetMinutes <= deploy['timeout-minutes'],
      `${file}: token lifetime stays within the ${deploy['timeout-minutes']}-minute deploy job`
    );
    const steps = deploy.steps;
    const mintIndex = steps.findIndex(step => step.id === 'sts');
    assert.ok(mintIndex >= 0, `${file} mints a deploy token`);
    const tokenSteps = steps
      .slice(mintIndex + 1)
      .filter(step => step.env?.CLOUDFLARE_API_TOKEN === '${{ steps.sts.outputs.token }}');
    const named = name => {
      const step = tokenSteps.find(candidate => candidate.name === name);
      assert.ok(step, `${file}: ${name}`);
      return step;
    };
    const pin = named(pinStepName);
    const uploadPath = [
      named('Compare the built bundle with the live version'),
      named('Inherit Secrets Store bindings'),
      named('Deploy to Cloudflare Workers'),
      named('Deploy to Cloudflare Workers (retry)'),
    ];
    const bounded = [pin, ...uploadPath].every(
      step => Number.isInteger(step['timeout-minutes']) && step['timeout-minutes'] > 0
    );
    if (bounded) {
      const uploadMinutes = uploadPath.reduce((sum, step) => sum + step['timeout-minutes'], 0);
      // Leave two minutes for token creation and verification before the steps start.
      assert.ok(
        pin['timeout-minutes'] + 2 <= budgetMinutes && uploadMinutes + 2 <= budgetMinutes,
        `${file}: post-mint steps fit within the ${grant.ttlSeconds}s token lifetime`
      );
    } else {
      // Without per-step bounds, the deploy job timeout must end every step before the token expires.
      assert.ok(
        budgetMinutes >= deploy['timeout-minutes'],
        `${file}: token lifetime covers the ${deploy['timeout-minutes']}-minute deploy job`
      );
    }
  }
});

test('the dedicated workflows gate the upload on the built bundle unless a pin is selected', () => {
  for (const file of [
    'deploy-sts',
    'deploy-uts',
    'deploy-uts-feed',
    'deploy-audit-relay',
    'deploy-internal-read-proxy',
  ]) {
    const steps = workflow(file).jobs.deploy.steps;
    const gate = steps.find(step => step.id === 'bundle');
    assert.ok(gate, `${file} compares the bundle`);
    assert.equal(gate.if, "inputs.pinned_version_id == ''");
    assert.equal(gate['continue-on-error'], true, `${file} never fails on the gate`);
    assert.equal(gate.env.DEPLOY_MANUAL, '${{ inputs.manual }}');
    assert.match(gate.run, /--manual "\$DEPLOY_MANUAL"/, file);
    assert.match(gate.run, /--bundle-dir "\$RUNNER_TEMP\/worker-bundle"/, file);
    const upload = steps.find(step => step.name === 'Deploy to Cloudflare Workers');
    assert.equal(
      upload.if,
      "inputs.pinned_version_id == '' && steps.bundle.outputs.deploy != 'false'",
      file
    );
    const inherit = steps.find(step => step.name === 'Inherit Secrets Store bindings');
    assert.equal(
      inherit.if,
      "inputs.pinned_version_id == '' && steps.bundle.outputs.deploy != 'false'",
      file
    );
    // A pin selects an uploaded version and never uploads the checkout.
    const pin = steps.find(step => step.id === 'pin');
    assert.equal(pin.if, "inputs.pinned_version_id != ''", file);
    assert.ok(
      steps.indexOf(pin) < steps.indexOf(gate),
      `${file}: the pin runs before the changed-bundle gate`
    );
  }
  // cloud-agent-next gates the same way, with its own upload steps and no bundle-dir helper.
  {
    const steps = workflow('deploy-cloud-agent-next').jobs.deploy.steps;
    const gate = steps.find(step => step.id === 'bundle');
    assert.ok(gate, 'deploy-cloud-agent-next compares the bundle');
    assert.equal(gate.if, "inputs.pinned_version_id == ''");
    assert.equal(
      gate['continue-on-error'],
      true,
      'deploy-cloud-agent-next never fails on the gate'
    );
    assert.equal(gate.env.DEPLOY_MANUAL, '${{ inputs.manual }}');
    assert.equal(gate.env.DEPLOY_ENVIRONMENT, '${{ inputs.target_environment }}');
    assert.equal(gate.env.DEPLOY_WORKER, 'services/cloud-agent-next');
    assert.equal(gate.env.CLOUDFLARE_API_TOKEN, '${{ steps.sts.outputs.token }}');
    assert.match(
      gate.run,
      /args="\$\(bash "\$GITHUB_WORKSPACE\/scripts\/ci\/deploy-bundle-args\.sh" "\$DEPLOY_WORKER" "\$DEPLOY_ENVIRONMENT"\)" \|\| exit 1/
    );
    assert.match(gate.run, /\[ -n "\$args" \] \|\| exit 1/);
    assert.ok(
      gate.run.indexOf('[ -n "$args" ]') <
        gate.run.indexOf('node scripts/deploy-bundle.mjs decide'),
      'deploy-cloud-agent-next checks the arguments before deciding'
    );
    assert.match(gate.run, /--args "\$args"/);
    assert.match(gate.run, /--manual "\$DEPLOY_MANUAL"/);
    assert.doesNotMatch(gate.run, /--sha/);
    const mint = steps.find(step => step.id === 'sts');
    assert.ok(
      steps.indexOf(mint) < steps.indexOf(gate),
      'deploy-cloud-agent-next mints before the gate'
    );
    const upload = steps.find(step => step.name === 'Deploy cloud-agent-next');
    assert.equal(
      upload.if,
      "inputs.pinned_version_id == '' && steps.bundle.outputs.deploy != 'false'"
    );
    assert.equal(upload['continue-on-error'], true);
    assert.match(
      String(upload.with.command),
      /steps\.bundle\.outputs\.hash != '' && format\('--tag \{0\}', steps\.bundle\.outputs\.hash\)/,
      'deploy-cloud-agent-next tags the version it uploads'
    );
    const retry = steps.find(step => step.name === 'Deploy cloud-agent-next (retry)');
    assert.equal(retry.if, "steps.deploy-cloud-agent.outcome == 'failure'");
    assert.match(
      String(retry.with.command),
      /steps\.bundle\.outputs\.hash != '' && format\('--tag \{0\}', steps\.bundle\.outputs\.hash\)/,
      'deploy-cloud-agent-next retry tags the version it uploads'
    );
    const inherit = steps.find(step => step.name === 'Inherit Secrets Store bindings');
    assert.equal(
      inherit.if,
      "inputs.pinned_version_id == '' && steps.bundle.outputs.deploy != 'false'"
    );
    const pin = steps.find(step => step.id === 'pin');
    assert.equal(pin.if, "inputs.pinned_version_id != ''");
    assert.ok(
      steps.indexOf(pin) < steps.indexOf(gate),
      'deploy-cloud-agent-next: the pin runs before the changed-bundle gate'
    );
    assert.ok(
      steps.indexOf(mint) < steps.indexOf(pin),
      'deploy-cloud-agent-next mints before the pinned deploy'
    );
  }
  // An sts pin can never roll back past the first release that bundled ci-deploy-sts.yaml:
  // the pin reads the version's creation time (at `metadata.created_on`, as wrangler and the
  // Cloudflare API both shape it) from the same `versions view` capture and refuses older
  // versions before any deploy runs. No second API call, and no token on a command line.
  const stsPin = workflow('deploy-sts').jobs.deploy.steps.find(step => step.id === 'pin');
  assert.doesNotMatch(stsPin.run, /curl/);
  assert.doesNotMatch(stsPin.run, /Authorization: Bearer/);
  assert.match(stsPin.run, /2026-12-09T20:07:00/);
  assert.ok(
    stsPin.run.indexOf('2026-12-09T20:07:00') < stsPin.run.indexOf('versions deploy'),
    'the rollback floor is checked before the pinned deploy'
  );
  const filter = stsPin.run.match(/jq -ers '([^']+)' <<<"\$version_json"/)?.[1];
  assert.ok(
    filter,
    'the pin extracts created_on with one jq filter over the versions view capture'
  );
  const createdOn = body => spawnSync('jq', ['-ers', filter], { input: body, encoding: 'utf8' });
  const above = createdOn(
    '{"id":"v1","number":7,"metadata":{"created_on":"2026-12-10T00:00:00.000Z","author_email":"ci@example.invalid","source":"wrangler"},"resources":{}}'
  );
  assert.equal(above.status, 0, above.stderr);
  assert.equal(above.stdout.trim(), '2026-12-10T00:00:00.000Z');
  const below = createdOn(
    '{"success":true,"result":{"id":"v0","metadata":{"created_on":"2026-12-09T19:00:00.000Z"}}}'
  );
  assert.equal(below.status, 0, below.stderr);
  assert.equal(below.stdout.trim(), '2026-12-09T19:00:00.000Z');
  assert.ok(below.stdout.trim() < '2026-12-09T20:07:00Z', 'below-floor fixture predates the floor');
  const missing = createdOn('{"id":"v2","metadata":{"author_email":"ci@example.invalid"}}');
  assert.notEqual(missing.status, 0, 'a version without metadata.created_on fails the extraction');
});

test('the gate and the upload receive one definition of the deploy arguments', () => {
  const script = fileURLToPath(new URL('../scripts/ci/deploy-bundle-args.sh', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'deploy-bundle-args-'));
  const run = (worker, environment) =>
    spawnSync('bash', [script, worker, environment], { cwd: dir, encoding: 'utf8' }).stdout;
  try {
    mkdirSync(join(dir, 'worker'));
    assert.equal(run('worker', 'production'), 'deploy');
    assert.equal(run('worker', 'staging'), 'deploy --env staging');
    // The runtime preparation writes this config; the upload deploys with it.
    writeFileSync(join(dir, 'worker/wrangler.runtime-generated.json'), '{}');
    assert.equal(run('worker', 'production'), 'deploy --config wrangler.runtime-generated.json');
    assert.equal(
      run('worker', 'staging'),
      'deploy --env staging --config wrangler.runtime-generated.json'
    );
    // cloud-agent-next uploads its prebuilt entry, not the config's source main.
    mkdirSync(join(dir, 'services/cloud-agent-next'), { recursive: true });
    assert.equal(
      run('services/cloud-agent-next', 'production'),
      'deploy dist/worker/index.js --no-bundle'
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Session Sync ordering follows the selected matrix, including broad detection', () => {
  const detect = workers.jobs['detect-changes'];
  assert.equal(
    detect.outputs['deploy-cloud-agent-after-session-sync'],
    '${{ steps.set-matrix.outputs.deploy-cloud-agent-after-session-sync }}'
  );
  assert.equal(
    workers.on.workflow_call.outputs['deploy-cloud-agent-after-session-sync'].value,
    '${{ jobs.detect-changes.outputs.deploy-cloud-agent-after-session-sync }}'
  );
  assert.equal(
    workers.on.workflow_call.inputs.deploy_cloud_agent_after_session_sync.default,
    'false'
  );

  // The flag reads the selected workers, not the narrow affected set, so a broad
  // detection that selects both Workers still orders them.
  const script = detect.steps.find(step => step.id === 'set-matrix').run;
  const start = script.indexOf('DEPLOY_CLOUD_AGENT_AFTER_SESSION_SYNC=false');
  const end = script.indexOf('echo "deploy-cloud-agent-after-session-sync=');
  assert.ok(start >= 0 && end > start, 'the Session Sync order decision must exist');
  const decide = changed =>
    execFileSync(
      'bash',
      [
        '--noprofile',
        '--norc',
        '-eo',
        'pipefail',
        '-c',
        [
          `CHANGED=(${changed.map(dir => `'${dir}'`).join(' ')})`,
          script.slice(start, end),
          'echo "$DEPLOY_CLOUD_AGENT_AFTER_SESSION_SYNC"',
        ].join('\n'),
      ],
      { encoding: 'utf8' }
    ).trim();
  assert.equal(decide(['services/session-sync', 'services/cloud-agent-next']), 'true');
  assert.equal(
    decide(['services/scim-sync', 'services/cloud-agent-next', 'services/session-sync']),
    'true'
  );
  assert.equal(decide(['services/session-sync']), 'false');
  assert.equal(decide(['services/cloud-agent-next']), 'false');
  assert.equal(decide(['services/session-sync-extra', 'services/cloud-agent-next']), 'false');
  assert.equal(decide([]), 'false');
});

test('Cloud Agent deploy requires every selected prerequisite to succeed', () => {
  const sync = workers.jobs['deploy-session-sync-sts'];
  assert.equal(sync.needs, 'deploy-sts-first-sts');
  assert.equal(
    sync.if,
    "!cancelled() && (inputs.deploy_sts_first != 'true' || needs.deploy-sts-first-sts.result == 'success') && github.repository == 'Kilo-Org/cloud' && inputs.deploy_cloud_agent_after_session_sync == 'true'"
  );
  assert.equal(sync.environment, '${{ inputs.target_environment }}');
  const deploys = sync.steps.filter(step => step.uses?.startsWith('cloudflare/wrangler-action@'));
  assert.equal(deploys.length, 2);
  for (const step of deploys) assert.equal(step.with.workingDirectory, 'services/session-sync');
  assert.equal(
    sync.steps.find(step => step.name === 'Checkout code').with.ref,
    '${{ inputs.source_sha || github.sha }}'
  );

  const job = workers.jobs['deploy-cloud-agent-after-dependencies-sts'];
  const where = 'deploy-cloud-agent-after-dependencies-sts';
  const runs = (ingest, sync, ingestResult, syncResult, cancelled = false) => {
    const value = evaluateExpression(job.if, {
      github: { repository: 'Kilo-Org/cloud' },
      inputs: {
        deploy_cloud_agent_after_session_ingest: ingest,
        deploy_cloud_agent_after_session_sync: sync,
        target_environment: 'production',
      },
      needs: {
        'deploy-session-ingest-sts': { result: ingestResult },
        'deploy-session-sync-sts': { result: syncResult },
      },
      vars: {},
      cancelled,
    });
    return value !== '' && value !== false && value !== undefined && value !== null;
  };
  assert.equal(runs('false', 'true', 'skipped', 'success'), true, where);
  assert.equal(runs('true', 'false', 'success', 'skipped'), true, where);
  assert.equal(runs('true', 'true', 'success', 'success'), true, where);
  assert.equal(runs('false', 'false', 'skipped', 'skipped'), false, where);
  assert.equal(runs('true', 'true', 'success', 'success', true), false, where);
  for (const failed of ['failure', 'skipped', 'cancelled']) {
    assert.equal(runs('false', 'true', 'skipped', failed), false, `${where}: sync ${failed}`);
    assert.equal(runs('true', 'false', failed, 'skipped'), false, `${where}: ingest ${failed}`);
    assert.equal(runs('true', 'true', 'success', failed), false, `${where}: sync ${failed}`);
    assert.equal(runs('true', 'true', failed, 'success'), false, `${where}: ingest ${failed}`);
  }

  // The isolated Sentry upload waits for the renamed job and runs when only Session Sync orders it.
  const upload = workers.jobs['upload-cloud-agent-sentry'];
  assert.ok(upload.needs.includes('deploy-cloud-agent-after-dependencies-sts'));
  assert.match(upload.if, /inputs\.deploy_cloud_agent_after_session_sync == 'true'/);
});

test('deploy-github-app-relay deploys only on relay changes, keyless via WIF, before STS', () => {
  assert.equal(
    gate.on.workflow_call.outputs.github_app_relay_changed.value,
    '${{ jobs.check.outputs.github_app_relay_changed }}'
  );
  assert.equal(
    gate.jobs.check.outputs.github_app_relay_changed,
    '${{ steps.changes.outputs.github_app_relay_changed }}'
  );

  const relayJob = production.jobs['deploy-github-app-relay'];
  assert.ok(relayJob, 'production workflow defines deploy-github-app-relay');
  assert.equal(relayJob.needs, 'check-changes');
  assert.equal(relayJob.environment, 'production-github-app-relay');
  assert.deepEqual(relayJob.permissions, {
    actions: 'read',
    contents: 'read',
    'id-token': 'write',
  });
  assert.match(relayJob.if, /github\.repository == 'Kilo-Org\/cloud'/);
  assert.match(relayJob.if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(relayJob.if, /needs\.check-changes\.outputs\.should_deploy == 'true'/);
  assert.match(relayJob.if, /needs\.check-changes\.outputs\.github_app_relay_changed == 'true'/);

  const authStep = relayJob.steps.find(step =>
    step.uses?.startsWith('google-github-actions/auth@')
  );
  assert.ok(authStep, 'deploy-github-app-relay uses google-github-actions/auth');
  assert.match(authStep.uses, /^google-github-actions\/auth@[0-9a-f]{40}$/);
  assert.equal(
    authStep.with.workload_identity_provider,
    '${{ vars.GCP_GITHUB_APP_RELAY_WORKLOAD_IDENTITY_PROVIDER }}'
  );
  assert.equal(
    authStep.with.service_account,
    '${{ vars.GCP_GITHUB_APP_RELAY_DEPLOY_SERVICE_ACCOUNT }}'
  );
  assert.equal(authStep.with.credentials_json, undefined, 'no JSON keys');

  const gcloudStep = relayJob.steps.find(step =>
    step.uses?.startsWith('google-github-actions/setup-gcloud@')
  );
  assert.ok(gcloudStep, 'deploy-github-app-relay uses google-github-actions/setup-gcloud');
  assert.match(gcloudStep.uses, /^google-github-actions\/setup-gcloud@[0-9a-f]{40}$/);

  const installStep = relayJob.steps.find(step => step.name === 'Install relay dependencies');
  assert.ok(installStep);
  assert.match(installStep.run, /--ignore-scripts/);
  for (const gate of ['legacy', 'on']) {
    const installs = relayJob.steps.filter(
      step =>
        step.run?.startsWith('pnpm install') &&
        evaluateExpression(step.if.slice(3, -2), {
          steps: { deploy_gate_mode: { outputs: { gate } } },
        })
    );
    assert.deepEqual(
      installs.map(step => step.run),
      [gate === 'legacy' ? installStep.run : installStep.run + ' --ignore-pnpmfile']
    );
    assert.ok(relayJob.steps.indexOf(installs[0]) < gatePairs(relayJob)[1].checkoutIndex);
  }

  const deployStep = relayJob.steps.find(step => step.name === 'Deploy GitHub App relay');
  assert.ok(deployStep);
  assert.equal(deployStep.run, 'bash services/github-app-relay/deploy/deploy.sh');

  assert.ok(
    production.jobs['deploy-workers'].needs.includes('deploy-github-app-relay'),
    'deploy-workers (including STS) waits for deploy-github-app-relay'
  );
  assert.ok(
    production.jobs['record-deployment'].needs.includes('deploy-github-app-relay'),
    'record-deployment waits for deploy-github-app-relay'
  );
});

test('check-deployment-changes sets github_app_relay_changed only for relay sources, deploy files, or its workspace deps', () => {
  const script = gate.jobs.check.steps.find(step => step.id === 'changes').run;
  const directory = mkdtempSync(join(tmpdir(), 'relay-gate-'));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };
  const git = (...args) =>
    execFileSync('git', args, { cwd: directory, encoding: 'utf8', env: gitEnv }).trim();
  const commit = message => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const runGate = baseSha => {
    const outputPath = join(directory, '.git', 'test-output');
    const summaryPath = join(directory, '.git', 'test-summary');
    writeFileSync(outputPath, '');
    writeFileSync(summaryPath, '');
    const head = git('rev-parse', 'HEAD');
    const ciRuns = JSON.stringify({
      workflow_runs: [
        {
          head_sha: head,
          head_branch: 'main',
          event: 'push',
          status: 'completed',
          conclusion: 'success',
          created_at: '2026-12-05T00:00:00Z',
        },
      ],
    });
    const result = spawnSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `gh() {
          if [[ "$2" == *workflows/ci.yml/runs* ]]; then
            printf '%s\\n' "$CI_RUNS"
          elif [[ "$2" == */statuses* ]]; then
            echo success
          else
            printf '123\\t%s\\n' "$BASE_SHA"
          fi
        }\n${script}`,
      ],
      {
        cwd: directory,
        encoding: 'utf8',
        env: {
          ...gitEnv,
          PATH: `${join(directory, '.git', 'bin')}:${process.env.PATH}`,
          GITHUB_OUTPUT: outputPath,
          GITHUB_STEP_SUMMARY: summaryPath,
          GITHUB_REPOSITORY: 'example/repo',
          WORKFLOW_FILE: 'deploy-production.yml',
          DEPLOY_GATE_PATH: 'legacy',
          CI_LEGACY_GHA_SHARDS: 'true',
          BASE_SHA: baseSha,
          CI_RUNS: ciRuns,
        },
      }
    );
    assert.equal(result.status, 0, result.stderr);
    return Object.fromEntries(
      readFileSync(outputPath, 'utf8')
        .trim()
        .split('\n')
        .map(line => line.split('='))
    );
  };

  try {
    git('init', '-q');
    installFindGreenMainSha(directory);
    installGhStub(
      directory,
      `if [ "$1" != api ]; then exit 1; fi
case "$2" in
  *'actions/workflows/ci.yml/runs?per_page=100&page='*) printf '%s\\n' "$CI_RUNS" ;;
  *'/check-runs?'*) printf '{"check_runs":[]}\\n' ;;
  *) exit 1 ;;
esac`
    );
    for (const dir of [
      'apps/web',
      'services/github-app-relay/src',
      'services/github-app-relay/deploy',
      'services/github-app-relay/test',
      'packages/sts-contracts/src',
      'packages/verify/src',
    ]) {
      mkdirSync(join(directory, dir), { recursive: true });
    }
    writeFileSync(join(directory, 'apps/web/index.ts'), 'export const a = 1;\n');
    writeFileSync(
      join(directory, 'services/github-app-relay/src/main.ts'),
      'export const b = 1;\n'
    );
    writeFileSync(join(directory, 'services/github-app-relay/deploy/deploy.sh'), 'echo hi\n');
    writeFileSync(join(directory, 'services/github-app-relay/README.md'), '# Relay\n');
    writeFileSync(join(directory, 'services/github-app-relay/test/relay.test.ts'), 'test\n');
    writeFileSync(join(directory, 'packages/sts-contracts/src/scopes.ts'), 'export const c = 1;\n');
    writeFileSync(join(directory, 'packages/verify/src/index.ts'), 'export const d = 1;\n');
    const base = commit('initial');

    writeFileSync(join(directory, 'apps/web/index.ts'), 'export const a = 2;\n');
    const webOnly = commit('web change');
    assert.equal(runGate(base).should_deploy, 'true');
    assert.equal(runGate(base).github_app_relay_changed, 'false');

    writeFileSync(join(directory, 'services/github-app-relay/README.md'), '# Relay v2\n');
    const docsOnly = commit('relay docs');
    assert.equal(runGate(webOnly).github_app_relay_changed, 'false');

    writeFileSync(join(directory, 'services/github-app-relay/test/relay.test.ts'), 'test v2\n');
    const testOnly = commit('relay test');
    assert.equal(runGate(docsOnly).github_app_relay_changed, 'false');

    writeFileSync(
      join(directory, 'services/github-app-relay/src/main.ts'),
      'export const b = 2;\n'
    );
    const relaySrc = commit('relay src');
    assert.equal(runGate(testOnly).should_deploy, 'true');
    assert.equal(runGate(testOnly).github_app_relay_changed, 'true');

    writeFileSync(join(directory, 'services/github-app-relay/deploy/deploy.sh'), 'echo hi2\n');
    const relayDeploy = commit('relay deploy');
    assert.equal(runGate(relaySrc).should_deploy, 'true');
    assert.equal(runGate(relaySrc).github_app_relay_changed, 'true');

    writeFileSync(join(directory, 'packages/sts-contracts/src/scopes.ts'), 'export const c = 2;\n');
    const contracts = commit('sts-contracts');
    assert.equal(runGate(relayDeploy).github_app_relay_changed, 'true');

    writeFileSync(join(directory, 'packages/verify/src/index.ts'), 'export const d = 2;\n');
    const verifyChange = commit('verify');
    assert.equal(runGate(contracts).github_app_relay_changed, 'true');

    writeFileSync(join(directory, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    const lockfileOnly = commit('lockfile only');
    assert.equal(runGate(verifyChange).should_deploy, 'true');
    assert.equal(runGate(verifyChange).github_app_relay_changed, 'true');

    writeFileSync(join(directory, 'pnpm-workspace.yaml'), 'packages:\n  - services/*\n');
    const catalogOnly = commit('catalog only');
    assert.equal(runGate(lockfileOnly).should_deploy, 'true');
    assert.equal(runGate(lockfileOnly).github_app_relay_changed, 'true');

    mkdirSync(join(directory, 'patches'), { recursive: true });
    writeFileSync(join(directory, 'patches', 'jose.patch'), 'diff --git a/x b/x\n');
    commit('patch only');
    assert.equal(runGate(catalogOnly).should_deploy, 'true');
    assert.equal(runGate(catalogOnly).github_app_relay_changed, 'true');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('deploy-github-egress uses split build/deploy, keyless AWS OIDC, no pnpm in deploy, and runs before STS', () => {
  assert.equal(
    gate.on.workflow_call.outputs.github_egress_changed.value,
    '${{ jobs.check.outputs.github_egress_changed }}'
  );
  assert.equal(
    gate.jobs.check.outputs.github_egress_changed,
    '${{ steps.changes.outputs.github_egress_changed }}'
  );

  const callerJob = production.jobs['deploy-github-egress'];
  assert.ok(callerJob, 'production workflow defines deploy-github-egress');
  assert.equal(callerJob.uses, './.github/workflows/deploy-github-egress.yml');
  assert.deepEqual(callerJob.permissions, {
    actions: 'read',
    contents: 'read',
    'id-token': 'write',
  });
  assert.match(callerJob.if, /github\.repository == 'Kilo-Org\/cloud'/);
  assert.match(callerJob.if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(callerJob.if, /needs\.check-changes\.outputs\.should_deploy == 'true'/);
  assert.match(callerJob.if, /needs\.check-changes\.outputs\.github_egress_changed == 'true'/);
  assert.equal(callerJob.with.source_sha, '${{ needs.check-changes.outputs.target_sha }}');

  assert.ok(
    production.jobs['deploy-workers'].needs.includes('deploy-github-egress'),
    'deploy-workers (including STS) waits for deploy-github-egress'
  );
  assert.ok(
    production.jobs['record-deployment'].needs.includes('deploy-github-egress'),
    'record-deployment waits for deploy-github-egress'
  );

  const egressWorkflow = workflow('deploy-github-egress');
  assert.ok(egressWorkflow.on.workflow_call, 'deploy-github-egress supports workflow_call');
  assert.ok(egressWorkflow.on.workflow_dispatch, 'deploy-github-egress supports workflow_dispatch');
  assert.equal(egressWorkflow.permissions['id-token'], undefined);

  const { build, deploy } = egressWorkflow.jobs;
  assert.deepEqual(build.permissions, { contents: 'read', actions: 'read' });
  assert.equal(build.environment, undefined);

  // Enforce source_sha format and origin/main ancestry before any candidate code runs.
  const validateShaIndex = build.steps.findIndex(
    step => step.name === 'Validate source_sha input format'
  );
  const buildCheckoutIndex = build.steps.findIndex(step => step.name === 'Checkout code');
  const helperCheckoutIndex = build.steps.findIndex(step => step.with?.path === '.ci-helpers');
  const resolveIndex = build.steps.findIndex(step => step.id === 'resolve');
  const setupPnpmIndex = build.steps.findIndex(step => step.uses?.startsWith('pnpm/action-setup@'));
  const setupNodeIndex = build.steps.findIndex(step =>
    step.uses?.startsWith('actions/setup-node@')
  );
  const installIndex = build.steps.findIndex(step => step.name === 'Install dependencies');
  const bundleIndex = build.steps.findIndex(step => step.id === 'bundle');
  assert.ok(validateShaIndex >= 0 && validateShaIndex < buildCheckoutIndex);
  // Shallow tree checkout (was ~88s at fetch-depth 0); ancestry proof moved
  // to the sparse helper checkout's full blobless history.
  assert.equal(build.steps[buildCheckoutIndex].with['fetch-depth'], 1);
  assert.equal(build.steps[helperCheckoutIndex].with['fetch-depth'], 0);
  assert.equal(build.steps[helperCheckoutIndex].with.filter, 'blob:none');
  assert.equal(build.steps[resolveIndex].env.ANCESTRY_ONLY, '1');
  assert.match(build.steps[resolveIndex].env.REPO_DIR, /\.ci-helpers$/);
  assert.match(build.steps[resolveIndex].env.SOURCE_SHA, /github\.sha/);
  assert.equal(build.steps[resolveIndex].env.WORKSPACE_DIR, '${{ github.workspace }}');
  assert.ok(helperCheckoutIndex > buildCheckoutIndex);
  assert.equal(
    build.steps[helperCheckoutIndex].with.ref,
    '${{ github.workflow_sha || github.sha }}'
  );
  assert.match(
    build.steps[helperCheckoutIndex].with['sparse-checkout'],
    /verify-main-ancestor\.sh/
  );
  assert.ok(resolveIndex > helperCheckoutIndex);
  assert.match(
    build.steps[resolveIndex].run,
    /\.ci-helpers\/services\/github-egress\/deploy\/aws\/verify-main-ancestor\.sh/
  );
  assert.ok(resolveIndex < setupPnpmIndex && resolveIndex < setupNodeIndex);
  assert.ok(resolveIndex < installIndex && resolveIndex < bundleIndex);

  const uploadStep = build.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.ok(uploadStep, 'build uploads verified bundle artifact');
  assert.equal(uploadStep.with.archive, false);
  assert.equal(uploadStep.with['retention-days'], 7);

  assert.equal(deploy.environment, 'production-github-egress');
  assert.deepEqual(deploy.permissions, { actions: 'read', contents: 'read', 'id-token': 'write' });
  assert.deepEqual(deploy.concurrency, {
    group: 'deploy-github-egress-production',
    'cancel-in-progress': false,
  });
  assert.equal(deploy['timeout-minutes'], 60);
  // Privileged deploy job must never run pnpm install or hold static AWS secrets.
  assert.doesNotMatch(
    JSON.stringify(deploy.steps),
    /pnpm install|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|secrets\./
  );

  const downloadStep = deploy.steps.find(step =>
    step.uses?.startsWith('actions/download-artifact@')
  );
  assert.ok(downloadStep);
  assert.equal(downloadStep.with.name, uploadStep.with.name);
  assert.equal(downloadStep.with['skip-decompress'], true);

  const deployCheckout = deploy.steps.find(
    step => step.name === 'Checkout CloudFormation template from candidate revision'
  );
  assert.equal(deployCheckout.with['fetch-depth'], 0);
  assert.equal(deployCheckout.with.filter, 'blob:none');
  const deployHelperCheckout = deploy.steps.find(step => step.with?.path === '.ci-helpers');
  assert.equal(deployHelperCheckout.with.ref, '${{ github.workflow_sha || github.sha }}');
  assert.match(deployHelperCheckout.with['sparse-checkout'], /verify-main-ancestor\.sh/);
  const deployAncestryIndex = deploy.steps.findIndex(step => step.id === 'verify-ancestry');
  assert.ok(deployAncestryIndex >= 0);
  assert.match(
    deploy.steps[deployAncestryIndex].run,
    /\.ci-helpers\/services\/github-egress\/deploy\/aws\/verify-main-ancestor\.sh/
  );

  const verifyIndex = deploy.steps.findIndex(step => step.id === 'verify-bundle');
  const authIndex = deploy.steps.findIndex(step =>
    step.uses?.startsWith('aws-actions/configure-aws-credentials@')
  );
  assert.ok(
    deployAncestryIndex < authIndex,
    'verify candidate ancestry before assuming AWS OIDC role'
  );
  assert.ok(verifyIndex > deploy.steps.indexOf(downloadStep));
  assert.ok(authIndex > verifyIndex, 'verify bundle SHA-256 before assuming AWS OIDC role');
  const authStep = deploy.steps[authIndex];
  assert.match(authStep.uses, /^aws-actions\/configure-aws-credentials@[0-9a-f]{40}$/);
  assert.equal(authStep.with['aws-region'], 'us-east-1');
  assert.equal(authStep.with['role-to-assume'], '${{ vars.AWS_GITHUB_EGRESS_DEPLOY_ROLE_ARN }}');
  // GitHub rejects Actions variable names prefixed with GITHUB_.
  assert.doesNotMatch(JSON.stringify(egressWorkflow), /vars\.GITHUB_/);
});

test('check-deployment-changes sets github_egress_changed only for egress sources, deploy files, or its workspace deps', () => {
  const script = gate.jobs.check.steps.find(step => step.id === 'changes').run;
  const directory = mkdtempSync(join(tmpdir(), 'egress-gate-'));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };
  const git = (...args) =>
    execFileSync('git', args, { cwd: directory, encoding: 'utf8', env: gitEnv }).trim();
  const commit = message => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const runGate = baseSha => {
    const outputPath = join(directory, '.git', 'test-output');
    const summaryPath = join(directory, '.git', 'test-summary');
    writeFileSync(outputPath, '');
    writeFileSync(summaryPath, '');
    const head = git('rev-parse', 'HEAD');
    const ciRuns = JSON.stringify({
      workflow_runs: [
        {
          head_sha: head,
          head_branch: 'main',
          event: 'push',
          status: 'completed',
          conclusion: 'success',
          created_at: '2026-12-15T00:00:00Z',
        },
      ],
    });
    const result = spawnSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `gh() {
          if [[ "$2" == *workflows/ci.yml/runs* ]]; then
            printf '%s\\n' "$CI_RUNS"
          elif [[ "$2" == */statuses* ]]; then
            echo success
          else
            printf '123\\t%s\\n' "$BASE_SHA"
          fi
        }\n${script}`,
      ],
      {
        cwd: directory,
        encoding: 'utf8',
        env: {
          ...gitEnv,
          PATH: `${join(directory, '.git', 'bin')}:${process.env.PATH}`,
          GITHUB_OUTPUT: outputPath,
          GITHUB_STEP_SUMMARY: summaryPath,
          GITHUB_REPOSITORY: 'example/repo',
          WORKFLOW_FILE: 'deploy-production.yml',
          DEPLOY_GATE_PATH: 'legacy',
          CI_LEGACY_GHA_SHARDS: 'true',
          BASE_SHA: baseSha,
          CI_RUNS: ciRuns,
        },
      }
    );
    assert.equal(result.status, 0, result.stderr);
    return Object.fromEntries(
      readFileSync(outputPath, 'utf8')
        .trim()
        .split('\n')
        .map(line => line.split('='))
    );
  };

  try {
    git('init', '-q', '-b', 'main');
    installFindGreenMainSha(directory);
    installGhStub(
      directory,
      `if [ "$1" != api ]; then exit 1; fi
case "$2" in
  *'actions/workflows/ci.yml/runs?per_page=100&page='*) printf '%s\\n' "$CI_RUNS" ;;
  *'/check-runs?'*) printf '{"check_runs":[]}\\n' ;;
  *) exit 1 ;;
esac`
    );
    for (const rel of [
      'apps/web',
      '.github/workflows',
      'services/github-egress/src',
      'services/github-egress/deploy/aws',
      'services/github-egress/test',
      'packages/github-egress-client/src',
      'packages/sts-contracts/src',
      'packages/verify/src',
    ]) {
      mkdirSync(join(directory, rel), { recursive: true });
    }
    writeFileSync(join(directory, 'apps/web/index.ts'), 'export const a = 1;\n');
    writeFileSync(join(directory, 'services/github-egress/src/main.ts'), 'console.log(1);\n');
    writeFileSync(
      join(directory, 'services/github-egress/deploy/aws/template.egress.json'),
      '{}\n'
    );
    writeFileSync(
      join(directory, 'services/github-egress/deploy/aws/template.egress.test.mjs'),
      'test\n'
    );
    writeFileSync(join(directory, 'services/github-egress/README.md'), '# Egress\n');
    writeFileSync(join(directory, 'services/github-egress/test/egress.test.ts'), 'test\n');
    writeFileSync(
      join(directory, 'packages/github-egress-client/src/contract.ts'),
      'export const c = 1;\n'
    );
    writeFileSync(join(directory, 'packages/sts-contracts/src/index.ts'), 'export const x = 1;\n');
    writeFileSync(join(directory, 'packages/verify/src/index.ts'), 'export const y = 1;\n');
    writeFileSync(join(directory, '.github/workflows/deploy-github-egress.yml'), 'name: Deploy\n');
    const base = commit('base');

    writeFileSync(join(directory, 'apps/web/index.ts'), 'export const a = 2;\n');
    const webOnly = commit('web only');
    assert.equal(runGate(base).github_egress_changed, 'false');

    writeFileSync(join(directory, 'services/github-egress/README.md'), '# Egress v2\n');
    const docsOnly = commit('egress docs');
    assert.equal(runGate(webOnly).github_egress_changed, 'false');

    writeFileSync(join(directory, 'services/github-egress/test/egress.test.ts'), 'test v2\n');
    writeFileSync(
      join(directory, 'services/github-egress/deploy/aws/template.egress.test.mjs'),
      'test v2\n'
    );
    const testsOnly = commit('egress tests');
    assert.equal(runGate(docsOnly).github_egress_changed, 'false');

    writeFileSync(join(directory, 'services/github-egress/src/main.ts'), 'console.log(2);\n');
    const egressSrc = commit('egress src');
    assert.equal(runGate(testsOnly).github_egress_changed, 'true');

    writeFileSync(
      join(directory, 'services/github-egress/deploy/aws/template.egress.json'),
      '{"v":2}\n'
    );
    const egressDeploy = commit('egress template');
    assert.equal(runGate(egressSrc).github_egress_changed, 'true');

    writeFileSync(
      join(directory, 'packages/github-egress-client/src/contract.ts'),
      'export const c = 2;\n'
    );
    const clientChange = commit('egress client');
    assert.equal(runGate(egressDeploy).github_egress_changed, 'true');

    writeFileSync(join(directory, 'packages/sts-contracts/src/index.ts'), 'export const x = 2;\n');
    const stsContracts = commit('sts contracts');
    assert.equal(runGate(clientChange).github_egress_changed, 'true');

    writeFileSync(
      join(directory, '.github/workflows/deploy-github-egress.yml'),
      'name: Deploy v2\n'
    );
    commit('egress workflow');
    assert.equal(runGate(stsContracts).should_deploy, 'true');
    assert.equal(runGate(stsContracts).github_egress_changed, 'true');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('services/github-app-relay/deploy/deploy.sh verifies artifacts, retires legacy unit after health check, and rolls back on failure', () => {
  const scriptPath = fileURLToPath(
    new URL('../services/github-app-relay/deploy/deploy.sh', import.meta.url)
  );
  for (const script of ['deploy/deploy.sh', 'deploy/startup.sh', 'test/caddy.sh']) {
    const path = fileURLToPath(new URL(`../services/github-app-relay/${script}`, import.meta.url));
    const syntax = spawnSync('bash', ['-n', path], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);
  }

  const fixture = mkdtempSync(join(tmpdir(), 'relay-deploy-script-'));
  try {
    const relayDir = join(fixture, 'services', 'github-app-relay');
    const nodePinLines = readFileSync(
      new URL('../services/github-app-relay/deploy/startup.sh', import.meta.url),
      'utf8'
    )
      .split('\n')
      .filter(line => /^NODE_(?:VERSION|SHA256|TARBALL)=/.test(line))
      .join('\n');
    const nodeCacheDir = join(fixture, '.github', 'actions', 'pnpm-store', 'node-cache');
    mkdirSync(join(relayDir, 'dist'), { recursive: true });
    mkdirSync(join(relayDir, 'deploy'), { recursive: true });
    mkdirSync(nodeCacheDir, { recursive: true });
    writeFileSync(join(fixture, '.nvmrc'), readFileSync(new URL('../.nvmrc', import.meta.url)));
    writeFileSync(
      join(nodeCacheDir, 'checksums.json'),
      readFileSync(
        new URL('../.github/actions/pnpm-store/node-cache/checksums.json', import.meta.url)
      )
    );
    writeFileSync(
      join(relayDir, 'package.json'),
      readFileSync(new URL('../services/github-app-relay/package.json', import.meta.url))
    );
    writeFileSync(join(relayDir, 'dist', 'server.mjs'), 'console.log("relay");\n');
    writeFileSync(
      join(relayDir, 'deploy', 'config.json'),
      JSON.stringify({
        publicOrigin: 'https://github-app-relay.kiloapps.io',
        loopbackHost: '127.0.0.1',
        loopbackPort: 8080,
      })
    );
    writeFileSync(join(relayDir, 'deploy', 'Caddyfile'), 'github-app-relay.kiloapps.io {}\n');
    writeFileSync(
      join(relayDir, 'deploy', 'startup.sh'),
      `${nodePinLines}\n[[ $1 == --prepare-caddy ]]\n`
    );
    writeFileSync(
      join(relayDir, 'deploy', 'github-app-relay.service'),
      '[Unit]\nDescription=relay\n'
    );
    const copiedScript = join(relayDir, 'deploy', 'deploy.sh');
    writeFileSync(copiedScript, readFileSync(scriptPath, 'utf8'), { mode: 0o755 });

    const bin = join(fixture, 'bin');
    mkdirSync(bin);
    const logFile = join(fixture, 'calls.log');
    writeFileSync(
      join(bin, 'gcloud'),
      `#!/usr/bin/env bash
set -euo pipefail
printf 'gcloud %s\\n' "$*" >> "$CALLS_LOG"
if [[ "$2" == "ssh" ]]; then
  if [[ "$*" == *"server.mjs.rollback"* && "$*" != *"sha256sum --check"* ]]; then
    printf 'ROLLBACK_EXECUTED\\n' >> "$CALLS_LOG"
  fi
  if [[ "$*" == *"Removed retired legacy github-relay.service unit."* ]]; then
    printf 'LEGACY_FINALIZED\\n' >> "$CALLS_LOG"
  fi
  cat > /dev/null
fi
`,
      { mode: 0o755 }
    );
    writeFileSync(
      join(bin, 'curl'),
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == *"/healthz"* ]]; then
  printf '%s' "$FAKE_HEALTH"
else
  printf '%s' "$FAKE_REFUSAL"
fi
`,
      { mode: 0o755 }
    );
    const fakeKey = join(fixture, 'fake-key');
    writeFileSync(fakeKey, 'fake', { mode: 0o600 });

    const runDeploy = (health, refusal) => {
      writeFileSync(logFile, '');
      const result = spawnSync('bash', [copiedScript], {
        cwd: fixture,
        encoding: 'utf8',
        env: {
          ...process.env,
          CALLS_LOG: logFile,
          FAKE_HEALTH: health,
          FAKE_REFUSAL: refusal,
          GCLOUD_BIN: join(bin, 'gcloud'),
          CURL_BIN: join(bin, 'curl'),
          RELAY_SKIP_BUILD: 'true',
          RELAY_SSH_KEY_FILE: fakeKey,
          RELAY_HEALTH_ATTEMPTS: '2',
          RELAY_HEALTH_SLEEP_SECONDS: '0',
          RELAY_EXTERNAL_HEALTH_ATTEMPTS: '2',
          RELAY_EXTERNAL_HEALTH_SLEEP_SECONDS: '0',
        },
      });
      return { result, log: readFileSync(logFile, 'utf8') };
    };

    const ok = runDeploy('ok', '403');
    assert.equal(ok.result.status, 0, ok.result.stderr);
    assert.match(ok.result.stdout, /GitHub App relay deployed and verified/);
    assert.match(ok.log, /gcloud compute scp .*--tunnel-through-iap/);
    assert.match(ok.log, /LEGACY_FINALIZED/);
    assert.doesNotMatch(ok.log, /ROLLBACK_EXECUTED/);

    const badHealth = runDeploy('502', '403');
    assert.equal(badHealth.result.status, 1);
    assert.match(badHealth.log, /ROLLBACK_EXECUTED/);
    assert.doesNotMatch(badHealth.log, /LEGACY_FINALIZED/);

    const badRefusal = runDeploy('ok', '500');
    assert.equal(badRefusal.result.status, 1);
    assert.match(badRefusal.log, /ROLLBACK_EXECUTED/);
    assert.doesNotMatch(badRefusal.log, /LEGACY_FINALIZED/);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('services/github-app-relay/deploy/deploy.sh preserves legacy github-relay.service across failed first cutover and failed retry', () => {
  const scriptPath = fileURLToPath(
    new URL('../services/github-app-relay/deploy/deploy.sh', import.meta.url)
  );
  const fixture = mkdtempSync(join(tmpdir(), 'relay-cutover-harness-'));
  try {
    const relayDir = join(fixture, 'services', 'github-app-relay');
    const nodePinLines = readFileSync(
      new URL('../services/github-app-relay/deploy/startup.sh', import.meta.url),
      'utf8'
    )
      .split('\n')
      .filter(line => /^NODE_(?:VERSION|SHA256|TARBALL)=/.test(line))
      .join('\n');
    const nodeCacheDir = join(fixture, '.github', 'actions', 'pnpm-store', 'node-cache');
    mkdirSync(join(relayDir, 'dist'), { recursive: true });
    mkdirSync(join(relayDir, 'deploy'), { recursive: true });
    mkdirSync(nodeCacheDir, { recursive: true });
    writeFileSync(join(fixture, '.nvmrc'), readFileSync(new URL('../.nvmrc', import.meta.url)));
    writeFileSync(
      join(nodeCacheDir, 'checksums.json'),
      readFileSync(
        new URL('../.github/actions/pnpm-store/node-cache/checksums.json', import.meta.url)
      )
    );
    writeFileSync(
      join(relayDir, 'package.json'),
      readFileSync(new URL('../services/github-app-relay/package.json', import.meta.url))
    );
    writeFileSync(join(relayDir, 'dist', 'server.mjs'), 'console.log("app-relay-v1");\n');
    writeFileSync(
      join(relayDir, 'deploy', 'config.json'),
      JSON.stringify({
        publicOrigin: 'https://github-app-relay.kiloapps.io',
        loopbackHost: '127.0.0.1',
        loopbackPort: 8080,
      })
    );
    writeFileSync(join(relayDir, 'deploy', 'Caddyfile'), 'github-app-relay.kiloapps.io {}\n');
    writeFileSync(
      join(relayDir, 'deploy', 'startup.sh'),
      `${nodePinLines}
[[ $1 == --prepare-caddy ]] || exit 1
if [[ -f "$VM_STATE_DIR/new-unit" ]]; then
  cp "$VM_STATE_DIR/new-unit" "$RELAY_SYSTEMD_DIR/caddy.service"
fi
`
    );
    writeFileSync(
      join(relayDir, 'deploy', 'github-app-relay.service'),
      '[Unit]\nDescription=github-app-relay\n'
    );
    const copiedScript = join(relayDir, 'deploy', 'deploy.sh');
    writeFileSync(copiedScript, readFileSync(scriptPath, 'utf8'), { mode: 0o755 });

    const vmRoot = join(fixture, 'vm');
    const vmHome = join(vmRoot, 'home');
    const optDir = join(vmRoot, 'opt', 'github-app-relay');
    const systemdDir = join(vmRoot, 'etc', 'systemd', 'system');
    const caddyDir = join(vmRoot, 'etc', 'caddy');
    const stateDir = join(vmRoot, 'state');
    for (const dir of [vmHome, systemdDir, caddyDir, stateDir]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(join(systemdDir, 'github-relay.service'), '[Unit]\nDescription=legacy\n');
    const localUnit = join(systemdDir, 'caddy.service');
    writeFileSync(join(stateDir, 'debian-unit'), 'ExecStart=/usr/bin/caddy run\n');
    writeFileSync(join(stateDir, 'new-unit'), '[Unit]\nDescription=previous Caddy\n');
    writeFileSync(join(caddyDir, 'Caddyfile'), 'github-relay.kiloapps.io {}\n');
    writeFileSync(join(stateDir, 'active-github-relay'), '1');
    writeFileSync(join(stateDir, 'enabled-github-relay'), '1');
    writeFileSync(join(stateDir, 'active-caddy'), '1');

    const bin = join(fixture, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'sudo'),
      `#!/usr/bin/env bash
if [[ "$*" == "test /proc/123/exe -ef /usr/local/bin/caddy" ]]; then
  test -f "$VM_STATE_DIR/pinned-caddy"
else
  exec "$@"
fi
`,
      { mode: 0o755 }
    );
    writeFileSync(join(bin, 'journalctl'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(bin, 'caddy'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
    // Stateful fake systemctl tracks active/enabled unit state on disk.
    writeFileSync(
      join(bin, 'systemctl'),
      `#!/usr/bin/env bash
set -euo pipefail
cmd="$1"; shift
case "$cmd" in
  daemon-reload)
    unit="$RELAY_SYSTEMD_DIR/caddy.service"
    if [[ ! -f "$unit" ]]; then unit="$VM_STATE_DIR/debian-unit"; fi
    cp "$unit" "$VM_STATE_DIR/loaded-unit"
    ;;
  reenable) cp "$VM_STATE_DIR/loaded-unit" "$VM_STATE_DIR/enabled-$1" ;;
  show) echo 123 ;;
  is-active)
    [[ "$1" == "--quiet" ]] && shift
    test -f "$VM_STATE_DIR/active-$1"
    ;;
  enable)
    now=false
    if [[ "\${1:-}" == "--now" ]]; then now=true; shift; fi
    touch "$VM_STATE_DIR/enabled-$1"
    if [[ "$now" == "true" ]]; then touch "$VM_STATE_DIR/active-$1"; fi
    ;;
  disable)
    now=false
    if [[ "\${1:-}" == "--now" ]]; then now=true; shift; fi
    rm -f "$VM_STATE_DIR/enabled-$1"
    if [[ "$now" == "true" ]]; then rm -f "$VM_STATE_DIR/active-$1"; fi
    ;;
  restart|reload)
    if [[ "$1" == caddy ]]; then
      echo "$cmd" > "$VM_STATE_DIR/caddy-action"
      if [[ "$cmd" == reload && -f "$VM_STATE_DIR/fail-reload" ]]; then exit 1; fi
      cp "$VM_STATE_DIR/loaded-unit" "$VM_STATE_DIR/running-unit"
      if cmp -s "$VM_STATE_DIR/running-unit" "$VM_STATE_DIR/debian-unit"; then
        rm -f "$VM_STATE_DIR/pinned-caddy"
      else
        touch "$VM_STATE_DIR/pinned-caddy"
      fi
    fi
    touch "$VM_STATE_DIR/active-$1"
    ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o755 }
    );
    // Fake curl handles both remote loopback /healthz and runner external HTTPS checks.
    writeFileSync(
      join(bin, 'curl'),
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == *"http://127.0.0.1:8080/healthz"* ]]; then
  if [[ -f "$VM_STATE_DIR/active-github-app-relay" ]]; then
    printf '%s' "$FAKE_LOOPBACK_NEW"
  elif [[ -f "$VM_STATE_DIR/active-github-relay" ]]; then
    printf 'ok'
  else
    printf 'down'
  fi
elif [[ "$*" == *"/healthz"* ]]; then
  printf '%s' "$FAKE_EXTERNAL_HEALTH"
else
  printf '%s' "$FAKE_EXTERNAL_REFUSAL"
fi
`,
      { mode: 0o755 }
    );
    // Fake gcloud executes scp into VM_HOME and runs ssh commands locally in the fake VM.
    writeFileSync(
      join(bin, 'gcloud'),
      `#!/usr/bin/env bash
set -euo pipefail
sub="$2"
if [[ "$sub" == "scp" ]]; then
  args=("$@")
  dest="\${args[\${#args[@]}-1]}"
  rel="\${dest#*:}"
  mkdir -p "$VM_HOME/$rel"
  for ((i=0; i<\${#args[@]}-1; i++)); do
    if [[ -f "\${args[$i]}" ]]; then
      cp "\${args[$i]}" "$VM_HOME/$rel/"
    fi
  done
elif [[ "$sub" == "ssh" ]]; then
  cmd=""
  for arg in "$@"; do
    case "$arg" in
      --command=*) cmd="\${arg#--command=}" ;;
    esac
  done
  HOME="$VM_HOME" PATH="$FAKE_BIN:$PATH" bash -c "$cmd"
fi
`,
      { mode: 0o755 }
    );
    const fakeKey = join(fixture, 'fake-key');
    writeFileSync(fakeKey, 'fake', { mode: 0o600 });

    const runHarness = (loopbackNew, externalHealth, externalRefusal) =>
      spawnSync('bash', [copiedScript], {
        cwd: fixture,
        encoding: 'utf8',
        env: {
          ...process.env,
          FAKE_BIN: bin,
          VM_HOME: vmHome,
          VM_STATE_DIR: stateDir,
          FAKE_LOOPBACK_NEW: loopbackNew,
          FAKE_EXTERNAL_HEALTH: externalHealth,
          FAKE_EXTERNAL_REFUSAL: externalRefusal,
          GCLOUD_BIN: join(bin, 'gcloud'),
          CURL_BIN: join(bin, 'curl'),
          RELAY_OPT_DIR: optDir,
          RELAY_SYSTEMD_DIR: systemdDir,
          RELAY_CADDY_DIR: caddyDir,
          RELAY_SKIP_BUILD: 'true',
          RELAY_SSH_KEY_FILE: fakeKey,
          RELAY_HEALTH_ATTEMPTS: '1',
          RELAY_HEALTH_SLEEP_SECONDS: '0',
          RELAY_EXTERNAL_HEALTH_ATTEMPTS: '1',
          RELAY_EXTERNAL_HEALTH_SLEEP_SECONDS: '0',
        },
      });

    const assertDebianRestored = () => {
      assert.equal(existsSync(localUnit), false);
      for (const file of ['enabled-caddy', 'running-unit']) {
        assert.equal(readFileSync(join(stateDir, file), 'utf8'), 'ExecStart=/usr/bin/caddy run\n');
      }
    };

    // 1. Fail first cutover during remote loopback verification.
    const failLoopback1 = runHarness('500', 'ok', '403');
    assert.equal(failLoopback1.status, 1);
    assertDebianRestored();
    assert.equal(existsSync(join(stateDir, 'active-github-relay')), true);
    assert.equal(existsSync(join(stateDir, 'enabled-github-relay')), true);
    assert.equal(existsSync(join(systemdDir, 'github-relay.service')), true);
    assert.equal(existsSync(join(stateDir, 'active-github-app-relay')), false);
    assert.equal(existsSync(join(systemdDir, 'github-app-relay.service')), false);
    assert.equal(existsSync(join(optDir, 'server.mjs')), false);
    assert.equal(
      readFileSync(join(caddyDir, 'Caddyfile'), 'utf8'),
      'github-relay.kiloapps.io {}\n'
    );

    // 2. Fail retry on external HTTPS check (e.g. ACME timeout) after first failed cutover.
    const failExternalRetry = runHarness('ok', '502', '403');
    assert.equal(failExternalRetry.status, 1);
    assertDebianRestored();
    assert.equal(existsSync(join(stateDir, 'active-github-relay')), true);
    assert.equal(existsSync(join(stateDir, 'enabled-github-relay')), true);
    assert.equal(existsSync(join(systemdDir, 'github-relay.service')), true);
    assert.equal(existsSync(join(stateDir, 'active-github-app-relay')), false);
    assert.equal(existsSync(join(systemdDir, 'github-app-relay.service')), false);
    assert.equal(existsSync(join(optDir, 'server.mjs')), false);
    assert.equal(existsSync(join(optDir, 'server.mjs.previous')), false);
    assert.equal(
      readFileSync(join(caddyDir, 'Caddyfile'), 'utf8'),
      'github-relay.kiloapps.io {}\n'
    );

    // 3. Third attempt fails again after external rollback — legacy relay must still stay active.
    const failThirdRetry = runHarness('ok', '502', '403');
    assert.equal(failThirdRetry.status, 1);
    assert.equal(existsSync(join(stateDir, 'active-github-relay')), true);
    assert.equal(existsSync(join(systemdDir, 'github-relay.service')), true);
    assert.equal(existsSync(join(optDir, 'server.mjs')), false);

    // 4. Successful cutover retires legacy unit and activates github-app-relay.
    const cutoverOk = runHarness('ok', 'ok', '403');
    assert.equal(cutoverOk.status, 0, cutoverOk.stderr);
    assert.equal(existsSync(join(stateDir, 'active-github-app-relay')), true);
    assert.equal(existsSync(join(stateDir, 'active-github-relay')), false);
    assert.equal(existsSync(join(systemdDir, 'github-relay.service')), false);
    assert.equal(
      readFileSync(join(optDir, 'server.mjs'), 'utf8'),
      'console.log("app-relay-v1");\n'
    );

    const action = join(stateDir, 'caddy-action');
    assert.equal(readFileSync(action, 'utf8'), 'restart\n');
    assert.equal(existsSync(localUnit), true);
    assert.equal(existsSync(join(optDir, 'caddy.service.previous')), false);

    const unchanged = runHarness('ok', 'ok', '403');
    assert.equal(unchanged.status, 0, unchanged.stderr);
    assert.equal(readFileSync(action, 'utf8'), 'reload\n');

    rmSync(join(stateDir, 'pinned-caddy'));
    const binaryUpgrade = runHarness('ok', 'ok', '403');
    assert.equal(binaryUpgrade.status, 0, binaryUpgrade.stderr);
    assert.equal(readFileSync(action, 'utf8'), 'restart\n');

    writeFileSync(join(stateDir, 'new-unit'), '[Unit]\nDescription=new Caddy\n');
    const unitUpgrade = runHarness('ok', 'ok', '403');
    assert.equal(unitUpgrade.status, 0, unitUpgrade.stderr);
    assert.equal(readFileSync(action, 'utf8'), 'restart\n');
    assert.equal(
      readFileSync(join(optDir, 'caddy.service.previous'), 'utf8'),
      '[Unit]\nDescription=previous Caddy\n'
    );

    writeFileSync(join(stateDir, 'fail-reload'), '1');
    const reloadFailure = runHarness('ok', 'ok', '403');
    assert.equal(reloadFailure.status, 0, reloadFailure.stderr);
    assert.equal(readFileSync(action, 'utf8'), 'restart\n');

    // 5. Post-cutover failed update rolls back to previous github-app-relay server.mjs.
    writeFileSync(join(relayDir, 'dist', 'server.mjs'), 'console.log("app-relay-v2-bad");\n');
    writeFileSync(join(stateDir, 'new-unit'), '[Unit]\nDescription=bad Caddy\n');
    const postCutoverFail = runHarness('ok', '502', '403');
    assert.equal(postCutoverFail.status, 1);
    assert.equal(readFileSync(localUnit, 'utf8'), '[Unit]\nDescription=new Caddy\n');
    assert.equal(
      readFileSync(join(stateDir, 'running-unit'), 'utf8'),
      '[Unit]\nDescription=new Caddy\n'
    );
    assert.equal(existsSync(join(stateDir, 'active-github-app-relay')), true);
    assert.equal(
      readFileSync(join(optDir, 'server.mjs'), 'utf8'),
      'console.log("app-relay-v1");\n'
    );
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('proxy promotion follows recorded production and recovery cannot build a candidate', () => {
  const caller = production.jobs['byoc-proxy-release'];
  assert.deepEqual(caller.needs, ['check-changes', 'record-deployment']);
  assert.match(caller.if, /needs.record-deployment.result == 'success'/);
  assert.equal(caller.with.source_sha, '${{ needs.check-changes.outputs.target_sha }}');
  assert.deepEqual(caller.secrets, { PROXY_TARGETS: '${{ secrets.PROXY_TARGETS }}' });
  const proxy = workflow('byoc-proxy-release');
  assert.deepEqual(Object.keys(proxy.on).sort(), ['workflow_call', 'workflow_run']);
  assert.deepEqual(proxy.on.workflow_call.secrets, { PROXY_TARGETS: { required: false } });
  assert.deepEqual(proxy.on.workflow_run.branches, ['main']);
  const { build, release } = proxy.jobs;
  const upload = build.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
  const download = release.steps.find(step => step.uses?.startsWith('actions/download-artifact@'));
  assert.equal(build.outputs.attempt, '${{ github.run_attempt }}');
  assert.equal(upload.with.archive, false);
  assert.equal(upload.with.path, '${{ runner.temp }}/stack-proxy-${{ github.run_attempt }}.mjs');
  assert.equal(download.with.name, 'stack-proxy-${{ needs.build.outputs.attempt }}.mjs');
  assert.equal(download.with['skip-decompress'], true);
  assert.equal(release.steps.at(-1).env.BUNDLE, `${download.with.path}/${download.with.name}`);
  assert.match(build.if, /inputs.source_sha != ''/);
  assert.match(build.if, /deploy-production.yml@refs\/heads\/main/);
  const github = {
    workflow_ref: 'Kilo-Org/cloud/.github/workflows/deploy-production.yml@refs/heads/main',
    repository: 'Kilo-Org/cloud',
    ref: 'refs/heads/main',
    run_attempt: 2,
  };
  const vars = { BYOC_PROXY_RELEASE_ENABLED: 'true' };
  const recorded = result =>
    runInNewContext(caller.if.replace('needs.record-deployment', "needs['record-deployment']"), {
      github,
      vars,
      cancelled: () => false,
      needs: { 'record-deployment': { result } },
    });
  assert.equal(recorded('failure'), false);
  assert.equal(recorded('success'), true);
  assert.equal(
    runInNewContext(build.if, { github, vars, inputs: { source_sha: 'candidate' } }),
    true
  );
  // The first step classifies the deploy-gate mode; the candidate checkout that
  // follows the gate still pins exactly the caller-provided source.
  assert.ok(build.steps.some(step => step.with?.ref === '${{ inputs.source_sha }}'));
  assert.equal(proxy.permissions['id-token'], undefined);
  assert.deepEqual(build.permissions, { contents: 'read', actions: 'read' });
  assert.equal(release.permissions['id-token'], 'write');
  assert.equal(release.environment, 'byoc-proxy-production');
  const inputs = release.steps.at(-1).env;
  for (const [name, variable] of Object.entries(proxyEnvironmentInputs)) {
    assert.equal(inputs[name], '${{ vars.' + variable + ' }}');
  }
  assert.equal(inputs.TARGETS, '${{ secrets.PROXY_TARGETS }}');
  assert.equal(release.concurrency['cancel-in-progress'], false);
  assert.match(
    release.steps.at(-1).env.MODE,
    /needs.build.result == 'success' && 'promote' \|\| 'recover'/
  );
});

test('the BYOC image release keeps baking and publication in separate roles', () => {
  const release = workflow('byoc-image-release');
  const account = JSON.parse(
    readFileSync(
      new URL(
        '../services/cloud-agent-next/deploy/aws/template.release-account.json',
        import.meta.url
      ),
      'utf8'
    )
  );
  const { Parameters: parameters, Resources: resources, Outputs: outputs } = account;
  const statements = role =>
    resources[role].Properties.Policies.flatMap(policy => policy.PolicyDocument.Statement);
  const actions = role => statements(role).flatMap(statement => [statement.Action].flat());
  const trust = role =>
    resources[role].Properties.AssumeRolePolicyDocument.Statement[0].Condition.StringEquals;

  // Each AWS job reaches only its own role, from main of this workflow file.
  assert.deepEqual(
    Object.entries(release.jobs)
      .filter(([, job]) => job.permissions?.['id-token'] === 'write')
      .map(([name, job]) => [name, job.environment]),
    [
      ['bake', parameters.BakeEnvironment.Default],
      ['publish', parameters.PublicationEnvironment.Default],
    ]
  );
  assert.equal(release.permissions['id-token'], undefined);
  for (const [job, role, environment, variable] of [
    ['bake', 'BakeRole', 'BakeEnvironment', 'AWS_BYOC_RELEASE_BAKE_ROLE_ARN'],
    ['publish', 'PublishRole', 'PublicationEnvironment', 'AWS_BYOC_RELEASE_PUBLISH_ROLE_ARN'],
  ]) {
    const credentials = release.jobs[job].steps.find(step =>
      step.uses?.startsWith('aws-actions/configure-aws-credentials@')
    );
    assert.equal(credentials.with['role-to-assume'], `\${{ vars.${variable} }}`);
    assert.deepEqual(trust(role), {
      'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
      'token.actions.githubusercontent.com:sub': {
        'Fn::Sub': `repo:\${GitHubOrg}@\${GitHubOwnerId}/\${GitHubRepo}@\${GitHubRepoId}:environment:\${${environment}}`,
      },
      'token.actions.githubusercontent.com:repository_owner_id': { Ref: 'GitHubOwnerId' },
      'token.actions.githubusercontent.com:repository_id': { Ref: 'GitHubRepoId' },
      'token.actions.githubusercontent.com:ref': 'refs/heads/main',
      'token.actions.githubusercontent.com:environment': { Ref: environment },
      'token.actions.githubusercontent.com:job_workflow_ref': {
        'Fn::Sub':
          '${GitHubOrg}/${GitHubRepo}/.github/workflows/byoc-image-release.yml@refs/heads/main',
      },
    });
  }
  assert.equal(release.jobs.publish.needs, 'bake');
  assert.match(outputs.BakeRoleArn.Description, /^Environment variable .* byoc-image-bake /);
  assert.match(
    outputs.PublishRoleArn.Description,
    /^Environment variable .* byoc-image-publication /
  );

  // The bake role cannot publish and the publish role cannot launch; neither changes IAM.
  assert.ok(actions('BakeRole').includes('ec2:RunInstances'));
  assert.ok(!actions('BakeRole').includes('ec2:ModifyImageAttribute'));
  assert.ok(actions('PublishRole').includes('ec2:ModifyImageAttribute'));
  assert.ok(
    !actions('PublishRole').some(action => /^ec2:(?:RunInstances|CreateImage)$/.test(action))
  );
  for (const role of ['BakeRole', 'PublishRole']) {
    assert.ok(!actions(role).some(action => action.includes('*')), `${role} uses no wildcards`);
    const iam = statements(role).filter(statement =>
      [statement.Action].flat().some(action => action.startsWith('iam:'))
    );
    assert.deepEqual(
      iam.map(statement => [statement.Action, statement.Resource]),
      role === 'BakeRole' ? [['iam:PassRole', { 'Fn::GetAtt': ['BuilderRole', 'Arn'] }]] : []
    );
  }
  assert.deepEqual(resources.BakeSecurityGroup.Properties.SecurityGroupIngress, undefined);
  const bakeStatement = sid => statements('BakeRole').find(statement => statement.Sid === sid);
  assert.deepEqual(bakeStatement('LaunchInBakeNetwork').Resource, [
    { 'Fn::Sub': 'arn:${AWS::Partition}:ec2:us-east-1::image/*' },
    { 'Fn::Sub': 'arn:${AWS::Partition}:ec2:us-east-1:${AWS::AccountId}:subnet/${BakeSubnet}' },
    {
      'Fn::Sub':
        'arn:${AWS::Partition}:ec2:us-east-1:${AWS::AccountId}:security-group/${BakeSecurityGroup}',
    },
    { 'Fn::Sub': 'arn:${AWS::Partition}:ec2:us-east-1:${AWS::AccountId}:network-interface/*' },
  ]);
  assert.deepEqual(bakeStatement('LaunchTaggedBuilder').Condition, {
    StringEquals: { 'aws:RequestTag/kilo:purpose': 'image-bake' },
  });
  assert.deepEqual(bakeStatement('TagOnCreate').Condition, {
    StringEquals: { 'ec2:CreateAction': ['RunInstances', 'CreateImage'] },
  });
  assert.deepEqual(bakeStatement('PassBuilderRole').Condition, {
    StringEquals: { 'iam:PassedToService': 'ec2.amazonaws.com' },
  });

  // The publish role makes only a release layer public and creates templates without replacing one.
  const publication = action =>
    statements('PublishRole').find(statement => statement.Action === action).Condition;
  assert.deepEqual(publication('ec2:ModifyImageAttribute'), {
    StringEquals: {
      'aws:ResourceTag/kilo:purpose': 'image-bake',
      'aws:ResourceTag/kilo:image-layer': 'release',
    },
  });
  assert.deepEqual(publication('s3:PutObject'), { StringEquals: { 's3:if-none-match': '*' } });
  const publishScript = release.jobs.publish.steps.map(step => step.run ?? '').join('\n');
  assert.match(publishScript, /aws s3api put-object --if-none-match '\*'/);
  assert.doesNotMatch(publishScript, /aws s3 cp/);

  // A partial rerun consumes the candidate from its successful upstream jobs.
  assert.match(release.jobs.bundle.env.BUNDLE_ARTIFACT, /github\.run_attempt/);
  assert.equal(release.jobs.bundle.outputs.filename, '${{ steps.bundle.outputs.filename }}');
  assert.equal(release.jobs.bake.env.BUNDLE_ARTIFACT, '${{ needs.bundle.outputs.filename }}');
  const check = release.jobs.publish.steps.find(step => step.id === 'check');
  const template = release.jobs.publish.steps.find(step => step.id === 'template');
  assert.equal(check.env.BAKE_RUN, '${{ needs.bake.outputs.bake_run }}');
  assert.equal(check.env.BUNDLE_SHA256, '${{ needs.bake.outputs.bundle_sha256 }}');
  assert.equal(template.env.TEMPLATE_SHA256, '${{ needs.bake.outputs.template_sha256 }}');
  assert.equal(template.env.RELEASE_BUCKET, '${{ needs.bake.outputs.release_bucket }}');

  // A failed or cancelled run still terminates its builders and reports what it published.
  const always = "always() && steps.aws.outcome == 'success'";
  assert.match(release.jobs.bake.env.KILO_BAKE_RUN_TAG, /github\.run_id/);
  const cleanup = release.jobs.bake.steps.at(-1);
  assert.equal(cleanup.if, always);
  assert.match(cleanup.run, /Name=tag:kilo:bake-run,Values=\$KILO_BAKE_RUN_TAG/);
  assert.match(cleanup.run, /aws ec2 terminate-instances/);
  assert.equal(release.jobs.publish.steps.at(-1).if, always);

  // Every repository variable the workflow reads is a stack output.
  const variables = new Set(
    JSON.stringify(release.jobs)
      .match(/vars\.AWS_BYOC_RELEASE_[A-Z_]+/g)
      .map(v => v.slice(5))
  );
  const named = new Set(
    Object.values(outputs).flatMap(
      output =>
        /(?:Repository|Environment) variable (AWS_BYOC_RELEASE_[A-Z_]+)\b/.exec(
          output.Description ?? ''
        )?.[1] ?? []
    )
  );
  assert.deepEqual([...variables].toSorted(), [...named].toSorted());
});

test('every trusted deploy gate reader uses the minimal blobless sparse checkout', () => {
  const requiredPaths = [
    '/.github/actions/require-deploy-gate/',
    '/scripts/ci/deploy-candidate.mjs',
    '/scripts/ci/deploy-identical-inputs.mjs',
    '/scripts/ci/deploy-hold.jq',
  ];
  let count = 0;
  for (const [file, doc] of allWorkflows()) {
    for (const [jobName, job] of Object.entries(doc.jobs)) {
      for (const step of job.steps ?? []) {
        if (step.name !== 'Checkout trusted deploy gate reader') continue;
        count++;
        const label = `${file}/${jobName}`;
        assert.equal(step.uses, blacksmithCheckout, label);
        assert.equal(step.with.ref, '${{ github.sha }}', label);
        assert.equal(step.with.path, '.deploy-gate-trusted', label);
        assert.equal(step.with['fetch-depth'], 0, label);
        assert.equal(step.with.filter, 'blob:none', label);
        assert.equal(step.with['persist-credentials'], false, label);
        assert.equal(step.with['sparse-checkout-cone-mode'], false, label);
        assert.deepEqual(step.with['sparse-checkout'].trim().split('\n'), requiredPaths, label);
      }
    }
  }
  assert.ok(count >= 41, `expected at least 41 trusted checkouts, found ${count}`);
});

if (!isMainThread) {
  parentPort.on('message', async index => {
    const cleanups = [];
    let failure;
    try {
      await tests[index].fn({ after: cleanup => cleanups.push(cleanup) });
    } catch (error) {
      failure = error;
    }
    for (const cleanup of cleanups.reverse()) {
      try {
        cleanup();
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure === undefined) {
      parentPort.postMessage({ ok: true });
    } else {
      parentPort.postMessage({
        ok: false,
        error: {
          name: failure instanceof Error ? failure.name : 'Error',
          message: failure instanceof Error ? failure.message : String(failure),
          stack: failure instanceof Error ? failure.stack : undefined,
        },
      });
    }
  });
} else {
  const workerConcurrency = Math.max(1, Math.min(tests.length, availableParallelism()));
  const workers = [];
  const queue = [];

  function spawnWorker() {
    const state = { worker: null, job: null, exited: false };
    state.worker = new Worker(new URL(import.meta.url));
    state.worker.on('message', message => {
      const job = state.job;
      state.job = null;
      if (!job) return;
      if (message.ok) {
        job.resolve();
      } else {
        const error = new Error(message.error.message);
        error.name = message.error.name;
        if (message.error.stack) error.stack = message.error.stack;
        job.reject(error);
      }
      dispatch();
    });
    const fail = error => {
      if (state.exited) return;
      state.exited = true;
      const index = workers.indexOf(state);
      if (index !== -1) workers.splice(index, 1);
      const job = state.job;
      state.job = null;
      job?.reject(error instanceof Error ? error : new Error(String(error)));
      dispatch();
    };
    state.worker.on('error', fail);
    state.worker.on('exit', code => {
      fail(new Error(`deployment workflow test worker exited with code ${code}`));
    });
    workers.push(state);
    return state;
  }

  function dispatch() {
    while (queue.length > 0) {
      let state = workers.find(candidate => candidate.job === null && !candidate.exited);
      if (!state) {
        if (workers.length >= workerConcurrency) return;
        const job = queue.shift();
        try {
          state = spawnWorker();
        } catch (error) {
          job.reject(error instanceof Error ? error : new Error(String(error)));
          continue;
        }
        state.job = job;
        state.worker.postMessage(job.index);
        continue;
      }
      const job = queue.shift();
      state.job = job;
      state.worker.postMessage(job.index);
    }
  }

  function runTest(index) {
    return new Promise((resolve, reject) => {
      queue.push({ index, resolve, reject });
      dispatch();
    });
  }

  async function closeWorkers() {
    for (const state of workers.splice(0)) {
      state.exited = true;
      await state.worker.terminate();
    }
  }

  concurrentSuite('deployment workflows', () => {
    tests.forEach(({ name }, index) => {
      registerTest(name, () => runTest(index));
    });
    afterSuite(closeWorkers);
  });
}
