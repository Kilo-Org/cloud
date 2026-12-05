import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import { load } from 'js-yaml';

import { jsoncToJson } from './jsonc.mjs';

function workflow(name) {
  return load(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
}

const production = workflow('deploy-production');
const staging = workflow('deploy-staging');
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
const blacksmithRunner =
  /^(?:blacksmith-[a-z0-9-]+|\$\{\{ vars\.RUNNER_(?:DEFAULT|MEDIUM|LARGE)_LABEL \|\| 'blacksmith-[a-z0-9-]+' \}\})$/;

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
       " $* " == *" status=success "* && " $* " == *" head_sha=$FIXTURE_SHA "* ]]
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
      conclusion: 'success',
    };
    const migration = { name: 'uts-migrations / migrate', conclusion: 'success', head_sha: sha };

    for (const [jobName, worker] of [
      ['deploy-manual', 'services/./uts/'],
      ['deploy-manual-sts', 'services/uts-feed'],
    ]) {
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
        [[{ ...run, conclusion: 'failure' }], [migration]],
        [[{ ...run, head_sha: '0'.repeat(40) }], [migration]],
        [[run], []],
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

test('workflows use Blacksmith and only reference valid local actions', () => {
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
        if (typeof options?.path === 'string' && options.repository === undefined) {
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
  for (const file of workflows) {
    const document = load(readFileSync(new URL(file, workflowDirectory), 'utf8'));
    for (const [name, job] of Object.entries(document.jobs)) {
      const location = `${file}:${name}`;
      const runner = job['runs-on'];
      const reuse = job.uses && runner === undefined;
      if (!reuse && (typeof runner !== 'string' || !blacksmithRunner.test(runner))) {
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

// The upload's predeploy, skipped when the bundle gate already built the entry
// (a Pages Worker's `predeploy` is its `build`, so a repeat would double it).
const PREDEPLOY =
  'if [ "$(jq -r \'.scripts.predeploy // empty\' package.json)" != "" ] && ' +
  '[ "${{ steps.bundle.outputs.prebuilt }}" != "true" ]; then pnpm run predeploy; fi';

const SENTRY_SOURCE =
  "vars[inputs.target_environment == 'staging' && 'SENTRY_CI_SECRET_SOURCE_STAGING' || 'SENTRY_CI_SECRET_SOURCE']";

test('Cloud Agent source-map uploads are best-effort without masking build or deploy failures', () => {
  for (const [job, selector] of [
    ['deploy-manual', 'inputs.worker'],
    ['deploy-changed', 'matrix.worker'],
    ['deploy-cloud-agent-after-dependencies-sts', undefined],
  ]) {
    const steps = workers.jobs[job].steps;
    const deploy = steps.find(step => step.id === (selector ? 'deploy' : 'deploy-cloud-agent'));
    const retry = steps.find(step => step.name?.endsWith('(retry)'));
    const maps = steps.find(step => step.name === 'Upload Cloud Agent Sentry source maps');
    assert.equal(maps['continue-on-error'], true);
    const worker = selector ? ` && ${selector} == 'services/cloud-agent-next'` : '';
    assert.equal(
      maps.if,
      `(${SENTRY_SOURCE} != 'sts' || github.ref != 'refs/heads/main')${worker}`
    );
    assert.doesNotMatch(maps.if ?? '', /always\(|failure\(/);
    assert.ok(steps.indexOf(maps) > steps.indexOf(retry));
    assert.match(maps.run, /^pnpm run sentry:sourcemaps \|\| .*::warning::.*exit 1;/);
    assert.equal(maps.env.SENTRY_AUTH_TOKEN, '${{ secrets.SENTRY_AUTH_TOKEN }}');
    assert.equal(retry.if, `steps.${deploy.id}.outcome == 'failure'`);
    assert.equal(retry['continue-on-error'], undefined);
    assert.equal(deploy['continue-on-error'], true);
    assert.equal(workers.jobs[job]['continue-on-error'], undefined);
    assert.equal(retry.with.command, deploy.with.command);
    for (const upload of [deploy, retry]) {
      assert.equal(upload.env.CLOUD_AGENT_DEPLOY_ENVIRONMENT, '${{ inputs.target_environment }}');
      assert.equal(upload.with.preCommands.trim(), PREDEPLOY);
    }
  }
});

test('only the isolated upload job reads the Cloud Agent Sentry bundle', () => {
  const file = 'cloud-agent-sentry-sourcemaps.yml';
  const jobs = Object.keys(workers.jobs).filter(id =>
    /^(?:(?:deploy-manual|deploy-changed)(?:-sts)?|deploy-cloud-agent-after-dependencies-sts)$/.test(
      id
    )
  );
  assert.equal(jobs.length, 5);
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
  assert.deepEqual(caller.needs.toSorted(), jobs.toSorted());
  const enabled = `${SENTRY_SOURCE} == 'sts' && github.ref == 'refs/heads/main'`;
  assert.ok(caller.if.includes(`${enabled} &&`));
  assert.equal(caller.secrets, undefined);
  for (const [target_environment, source] of [
    ['production', 'sts'],
    ['staging', 'secret'],
  ]) {
    assert.equal(
      evaluateExpression(SENTRY_SOURCE, {
        inputs: { target_environment },
        vars: { SENTRY_CI_SECRET_SOURCE: 'sts', SENTRY_CI_SECRET_SOURCE_STAGING: 'secret' },
      }),
      source
    );
  }
  for (const id of jobs) {
    const { steps } = workers.jobs[id];
    const stage = steps.find(step => step.id === 'sentry-stage');
    const handoff = steps.find(step => step.name === 'Hand over Cloud Agent Sentry source maps');
    assert.ok(stage.if.startsWith(enabled));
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
  const [lookup, checkout, bundle, consume, warn] = upload.steps;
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
      vars: { SENTRY_CI_SECRET_SOURCE: 'sts' },
      inputs: {
        target_environment: 'production',
        worker_matrix: '["services/cloud-agent-next","services/kilo-ops"]',
      },
      needs: {
        'deploy-changed': { result: 'failure' },
        'deploy-changed-sts': { result: 'skipped' },
      },
    }),
    true
  );
  const [lookup, checkout, bundle, consume] = workflow('cloud-agent-sentry-sourcemaps').jobs.upload
    .steps;
  const dir = mkdtempSync(join(tmpdir(), 'sentry-matrix-'));
  try {
    const output = join(dir, 'output');
    const check = artifacts => {
      writeFileSync(output, '');
      const result = spawnSync(
        'bash',
        ['-c', `gh() { printf '%s' "$ARTIFACTS"; }\n${lookup.run}`],
        {
          env: {
            ...process.env,
            ARTIFACTS: JSON.stringify({ artifacts }),
            GITHUB_RUN_ATTEMPT: '2',
            GITHUB_RUN_ID: '23',
            GITHUB_REPOSITORY: 'Kilo-Org/cloud',
            GITHUB_OUTPUT: output,
          },
        }
      );
      assert.equal(result.status, 0, result.stderr.toString());
      return readFileSync(output, 'utf8').match(/^artifact_id=(\d+)\n$/)?.[1] ?? '';
    };
    const earlier = { name: 'cloud-agent-sentry-1', id: 120, expired: false };
    const current = { name: 'cloud-agent-sentry-2', id: 127, expired: false };
    const selected = check([earlier, current]);
    assert.equal(selected, '127', 'the successful Cloud Agent leg can upload its own maps');
    const absent = check([earlier]);
    assert.equal(absent, '', 'an earlier run attempt is not a handoff for this one');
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
    ['deploy-manual', 'inputs.worker'],
    ['deploy-changed', 'matrix.worker'],
  ]) {
    const steps = workers.jobs[job].steps;
    const checkIndex = steps.findIndex(step => step.id === 'usage_queues');
    const consumerIndex = steps.findIndex(step => step.name === 'Deploy to Cloudflare Workers');
    assert.ok(checkIndex > steps.findIndex(step => step.name === 'Install dependencies'));
    const prepareIndex = steps.findIndex(step => step.name === 'Prepare usage queues');
    assert.ok(checkIndex < prepareIndex && prepareIndex < consumerIndex);
    assert.equal(steps[prepareIndex].if, "steps.usage_queues.outputs.prepare_required == 'true'");
    assert.equal(
      steps[prepareIndex].env.CLOUDFLARE_API_TOKEN,
      '${{ secrets.CLOUDFLARE_API_TOKEN }}'
    );
    assert.equal(steps[prepareIndex].env.TARGET_ENVIRONMENT, '${{ inputs.target_environment }}');
    assert.equal(steps[checkIndex].env.TARGET_ENVIRONMENT, '${{ inputs.target_environment }}');
    assert.equal(
      steps[prepareIndex].run,
      'node scripts/provision-queues.mjs "$TARGET_ENVIRONMENT"'
    );
    assert.equal(
      steps[checkIndex].if,
      `${selector} == 'services/usage-ingest' && (inputs.target_environment == 'staging' || inputs.target_environment == 'production')`
    );
    assert.equal(steps[checkIndex]['working-directory'], 'services/usage-ingest');
    assert.equal(steps[checkIndex]['continue-on-error'], undefined);
    for (const [worker, environment, expected] of [
      ['services/usage-ingest', 'staging', true],
      ['services/usage-ingest', 'production', true],
      ['services/other-worker', 'staging', false],
      ['services/other-worker', 'production', false],
      ['services/usage-ingest', 'preview', false],
    ]) {
      assert.equal(
        runInNewContext(steps[checkIndex].if, {
          inputs: { worker, target_environment: environment },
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
      `\${{ ${selector} == 'services/cloud-agent-next' && format('{0} dist/worker/index.js --no-bundle --upload-source-maps', steps.runtime.outputs.command || (inputs.target_environment == 'production' && 'deploy' || format('deploy --env {0}', inputs.target_environment))) || (steps.runtime.outputs.command || (inputs.target_environment == 'production' && 'deploy' || format('deploy --env {0}', inputs.target_environment))) }} ` +
        "${{ steps.bundle.outputs.hash != '' && format('--tag {0}', steps.bundle.outputs.hash) || '' }} " +
        "${{ steps.usage_queues.outputs.queues_required == 'true' && '--experimental-provision=false' || '' }}"
    );
  }
});

test('both upload attempts preserve prepared commands and append artifacts only for Cloud Agent', () => {
  for (const job of [
    'deploy-manual',
    'deploy-changed',
    'deploy-cloud-agent-after-dependencies-sts',
  ]) {
    const uploads = workers.jobs[job].steps.filter(step =>
      step.uses?.startsWith('cloudflare/wrangler-action@')
    );
    assert.equal(uploads.length, 2);
    for (const step of uploads) {
      const expression = step.with.command.match(/^\$\{\{ (.*?) \}\}/)[1];
      const selectedWorkers =
        job === 'deploy-cloud-agent-after-dependencies-sts'
          ? ['services/cloud-agent-next']
          : ['services/cloud-agent-next', 'services/usage-ingest', 'services/other-worker'];
      for (const worker of selectedWorkers) {
        for (const environment of ['production', 'staging']) {
          for (const prepared of [undefined, 'deploy --config prepared.jsonc']) {
            const actual = runInNewContext(expression, {
              inputs: { worker, target_environment: environment },
              matrix: { worker },
              steps: { runtime: { outputs: { command: prepared } } },
              format: (template, ...values) =>
                template.replace(/\{(\d+)\}/g, (_, index) => values[Number(index)]),
            });
            const command =
              prepared || (environment === 'production' ? 'deploy' : 'deploy --env staging');
            assert.equal(
              actual,
              worker === 'services/cloud-agent-next'
                ? `${command} dist/worker/index.js --no-bundle --upload-source-maps`
                : command
            );
          }
        }
      }
    }
  }
});

test('both upload attempts disable native provisioning only when EU preparation is required', () => {
  for (const job of ['deploy-manual', 'deploy-changed']) {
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
    for (const job of ['deploy-manual', 'deploy-changed']) {
      const check = workers.jobs[job].steps.find(step => step.id === 'usage_queues');
      const prepare = workers.jobs[job].steps.find(step => step.name === 'Prepare usage queues');
      for (const scenario of [
        'historical-direct',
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
            env: {
              staging: {
                name: 'usage-ingest-staging',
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
                                : 'usage-ingest-processing-staging',
                          },
                        ],
                      },
                    }
                  : {}),
                ...(historicalRelay
                  ? {
                      services: [
                        { binding: 'USAGE_WRITER_RELAY', service: 'usage-writer-relay-staging' },
                      ],
                    }
                  : {}),
              },
            },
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
          appendFileSync(process.env.DEPLOY_CALLS, 'prepare\\n');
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
          wrangler deploy --env staging
        `,
          ],
          {
            cwd: directory,
            encoding: 'utf8',
            env: {
              ...process.env,
              GITHUB_OUTPUT: output,
              TARGET_ENVIRONMENT: 'staging',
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
          assert.deepEqual(deployed, [...(prepared ? ['prepare'] : []), 'deploy --env staging']);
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
    for (const job of ['deploy-manual', 'deploy-changed']) {
      const check = workers.jobs[job].steps.find(step => step.id === 'usage_queues');
      const prepare = workers.jobs[job].steps.find(step => step.name === 'Prepare usage queues');
      for (const scenario of [
        'legacy-missing',
        'legacy-staging-only',
        'legacy-retired-relay',
        'eu',
        'global-rollback',
        'eu-missing',
        'eu-staging-only',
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
                  services: [
                    { binding: 'USAGE_WRITER_RELAY', service: 'usage-writer-relay-staging' },
                  ],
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
          export const supportedEnvironments = ['staging', 'production'];
          if (process.argv[1]) appendFileSync(process.env.DEPLOY_CALLS, 'prepare production\\n');
        `
          );
        if (scenario.endsWith('staging-only'))
          writeFileSync(
            helper,
            `
          export async function prepareQueues() {}
          if (process.argv[1]) throw new Error('Historical helper supports staging only');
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
          [
            'eu-missing',
            'eu-staging-only',
            'eu-invalid',
            'renamed-invalid',
            'legacy-retired-relay',
          ].includes(scenario)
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

test('both deploys admit only canonical main push CI completions and keep the hourly poll', () => {
  for (const [name, deployment] of [
    ['production', production],
    ['staging', staging],
  ]) {
    assert.equal(deployment.on.push, undefined, `${name} must not deploy on every merge`);
    assert.deepEqual(deployment.on.workflow_run, {
      workflows: [ci.name],
      types: ['completed'],
      branches: ['main'],
    });
    assert.deepEqual(deployment.on.schedule, [{ cron: '7 * * * *' }]);
    assert.ok(Object.hasOwn(deployment.on, 'workflow_dispatch'));
    assert.equal(deployment.concurrency['cancel-in-progress'], false);
    assert.equal(deployment.jobs['check-changes'].with.workflow_file, `deploy-${name}.yml`);
    // One runner reservation per run: the admission guard lives on the job that
    // does the candidate lookup, so no guard-only job reserves a runner first.
    assert.equal(deployment.jobs['check-changes'].needs, undefined);
    assert.equal(
      Object.hasOwn(deployment.jobs, 'admit'),
      false,
      `${name} must not reserve a runner to evaluate the guard`
    );
    const mainPush = {
      event: 'push',
      conclusion: 'success',
      head_branch: 'main',
      head_repository: { full_name: 'Kilo-Org/cloud' },
    };
    const admitted = (eventName, workflowRun, repository = 'Kilo-Org/cloud') =>
      runInNewContext(deployment.jobs['check-changes'].if, {
        github: {
          repository,
          event_name: eventName,
          event: { workflow_run: workflowRun },
        },
      });
    assert.equal(admitted('workflow_run', mainPush), true);
    for (const conclusion of ['failure', 'cancelled', 'skipped', 'neutral', 'timed_out', null]) {
      assert.equal(
        admitted('workflow_run', { ...mainPush, conclusion }),
        false,
        `${name} must skip ${conclusion}`
      );
    }
    assert.equal(admitted('workflow_run', { ...mainPush, event: 'pull_request' }), false);
    assert.equal(admitted('workflow_run', { ...mainPush, head_branch: 'feature' }), false);
    assert.equal(
      admitted('workflow_run', { ...mainPush, head_repository: { full_name: 'fork/cloud' } }),
      false
    );
    assert.equal(admitted('schedule', null), true);
    assert.equal(admitted('workflow_dispatch', null), true);
    for (const eventName of ['workflow_run', 'schedule', 'workflow_dispatch']) {
      assert.equal(
        admitted(eventName, mainPush, 'fork/cloud'),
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
  assert.notEqual(production.concurrency.group, staging.concurrency.group);
});

test('deploy jobs use the pinned Blacksmith checkout and keep its required options', () => {
  const stage = workflow('stage-vercel-deployment');
  const mobile = workflow('kilo-app-release');
  for (const document of [
    production,
    staging,
    workers,
    stage,
    workflow('cloud-agent-runtime-publish'),
    workflow('kilo-mcp-release'),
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
    'Vercel staging needs an unfiltered LFS checkout of the selected source'
  );
  const preflight = mobile.jobs.preflight.steps.filter(step => step.uses?.includes('/checkout@'));
  assert.equal(preflight.length, 1, 'mobile preflight must check out once');
  assert.equal(preflight[0].with.lfs, true, 'mobile preflight still needs Git LFS objects');
});

test('change-detection gates keep full history on a checkout without a mirror refresh', () => {
  // These jobs diff the candidate against a base the run does not own, so they
  // need every commit: a shallow clone makes `git merge-base --is-ancestor`
  // unresolvable there, which for the deploy gate leaves target_sha empty and
  // silently stops every deployment. The direct checkout leaves blobs lazy
  // because the diffs compare trees only. The mirror's background refresh
  // can hold the job open long enough to exceed the gate's budget.
  for (const [workflow, job] of [
    [gate, 'check'],
    [workers, 'detect-changes'],
    [ci, 'changes'],
    [extensionCi, 'changes'],
  ]) {
    const name = `${workflow.name} ${job}`;
    const steps = workflow.jobs[job].steps;
    const checkouts = steps.filter(step => step.uses?.includes('checkout@'));
    assert.equal(checkouts.length, 1, `${name} must check out once`);
    const [checkout] = checkouts;
    assert.equal(checkout.uses, blacksmithCheckout, `${name} must use the pinned checkout`);
    assert.equal(checkout.env?.BLACKSMITH_VM_ID, '', `${name} must not refresh the mirror`);
    assert.equal(checkout.with['fetch-depth'], 0, `${name} must keep full history`);
    assert.equal(checkout.with.filter, 'blob:none', `${name} must not download blobs up front`);
    assert.equal(checkout.with['persist-credentials'], false, `${name} never pushes`);
    assert.ok(
      workflow.jobs[job]['timeout-minutes'] >= 10,
      `${name} must leave room for the checkout's work`
    );
  }
});

test('successful main CI selects the tested deployment SHA', () => {
  const check = gate.jobs.check.steps.find(step => step.id === 'changes');
  assert.match(check.run, /find_latest_successful_main_push\(\)/);
  assert.match(check.run, /actions\/workflows\/\$workflow_file\/runs\?per_page=100&page=\$page/);
  assert.match(
    check.run,
    /sort_by\(\.created_at\) \| reverse \| \.\[\] \| select\(\.head_branch == "main" and \.event == "push" and \.status == "completed" and \.conclusion == "success"\)/
  );
  assert.match(check.run, /find_latest_successful_main_push ci\.yml HEAD/);
  assert.match(check.run, /find_latest_successful_main_push "\$WORKFLOW_FILE"/);
  assert.match(check.run, /\[ "\$run_count" -lt 100 \]/);
  assert.doesNotMatch(check.run, /gh run list/);
  assert.doesNotMatch(check.run, /--branch main/);
  assert.doesNotMatch(check.run, /--event push/);
  assert.doesNotMatch(check.run, /--status success/);
  assert.match(check.run, /git merge-base --is-ancestor "\$sha" "\$ancestor_ref"/);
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
  for (const job of ['db-gate', 'deploy-app', 'deploy-ai-gateway', 'deploy-workers']) {
    assert.match(staging.jobs[job].if, /should_deploy == 'true'/);
    assert.ok([staging.jobs[job].needs].flat().includes('check-changes'));
  }
  assert.equal(staging.jobs['db-gate'].needs, 'check-changes');
});

test('web promotion waits for a completed or deliberately skipped gateway rollout', () => {
  const job = production.jobs['promote-app'];
  const condition = (job.if ?? 'success()')
    .replace(/^\$\{\{|\}\}$/g, '')
    .replace(/needs\.([\w-]+)\.result/g, 'needs["$1"].result');
  const expression = /\b(always|cancelled|failure|success)\(/.test(condition)
    ? condition
    : `success() && (${condition})`;
  for (const [stage, promotion, app, database, cancelled, expected] of [
    ['success', 'success', 'success', 'success', false, true],
    ['skipped', 'skipped', 'success', 'success', false, true],
    ['success', 'failure', 'success', 'success', false, false],
    ['failure', 'skipped', 'success', 'success', false, false],
    ['cancelled', 'skipped', 'success', 'success', false, false],
    ['success', 'cancelled', 'success', 'success', false, false],
    ['success', 'skipped', 'success', 'success', false, false],
    ['skipped', 'success', 'success', 'success', false, false],
    ['skipped', 'skipped', 'failure', 'success', false, false],
    ['success', 'success', 'success', 'failure', false, false],
    ['skipped', 'skipped', 'success', 'skipped', false, false],
    ['success', 'success', 'success', 'success', true, false],
  ]) {
    const results = {
      'stage-app': app,
      'db-gate': database,
      'stage-ai-gateway': stage,
      'promote-ai-gateway': promotion,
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
      JSON.stringify({ stage, promotion, app, database, cancelled })
    );
  }
});

test('Vercel callers do not forward repository deployment credentials', () => {
  for (const document of [production, redeploy, secureProxy]) {
    for (const [id, job] of Object.entries(document.jobs)) {
      if (
        !/\/(decide-vercel-apps|stage-vercel-deployment|promote-vercel-deployment)\.yml$/.test(
          job.uses ?? ''
        )
      )
        continue;
      assert.equal(job.with.use_sts, true, id);
      assert.equal(job.secrets, undefined, id);
    }
  }
});

test('production Vercel stage calls accept only the canonical main ref', () => {
  const needs = {
    'check-changes': { outputs: { should_deploy: 'true' } },
    'decide-apps': { outputs: { app: 'true', ai_gateway: 'true' } },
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

test('deploy callers forward only the rollback secrets needed by the selected Worker', () => {
  const secrets = {
    CLOUDFLARE_API_TOKEN: 'deploy-fixture',
    CLOUD_AGENT_RUNTIME_R2_ACCESS_KEY_ID: 'r2-id-fixture',
    CLOUD_AGENT_RUNTIME_R2_SECRET_ACCESS_KEY: 'r2-key-fixture',
    SENTRY_AUTH_TOKEN: 'sentry-fixture',
  };
  const evaluate = (raw, context) =>
    runInNewContext(
      raw
        .slice(3, -2)
        .replaceAll('needs.detect-workers', 'needs["detect-workers"]')
        .replaceAll(
          /\.(deploy-cloud-agent-after-session-(?:ingest|sync)|deploy-uts-feed-after-uts)\b/g,
          '["$1"]'
        ),
      context
    );
  const names = Object.keys(secrets);
  assert.deepEqual(Object.keys(workers.on.workflow_call.secrets), names);
  for (const [pipeline, environment, sentry] of [
    [production, 'PRODUCTION', 'SENTRY_CI_SECRET_SOURCE'],
    [staging, 'STAGING', 'SENTRY_CI_SECRET_SOURCE_STAGING'],
  ]) {
    assert.equal(pipeline.jobs['detect-workers'].secrets, undefined);
    const inputs = pipeline.jobs['deploy-workers'].secrets;
    assert.deepEqual(Object.keys(inputs), names);
    for (const [
      source,
      global,
      sentrySource,
      cloudAgent,
      ordered,
      ref,
      delivered,
      sync = false,
    ] of [
      ['sts', '', 'sts', true, false, 'main', []],
      ['sts', '', 'secret', true, false, 'main', ['SENTRY_AUTH_TOKEN']],
      ['', 'sts', 'sts', false, false, 'main', []],
      ['secret', 'sts', 'secret', false, false, 'main', ['CLOUDFLARE_API_TOKEN']],
      ['secret', '', 'secret', true, false, 'main', names],
      ['secret', '', 'sts', true, false, 'branch', names],
      ['secret', '', 'secret', false, false, 'main', ['SENTRY_AUTH_TOKEN'], true],
      ['sts', '', 'sts', false, false, 'main', [], true],
      [
        'secret',
        '',
        'secret',
        false,
        true,
        'main',
        environment === 'PRODUCTION'
          ? ['CLOUDFLARE_API_TOKEN', 'SENTRY_AUTH_TOKEN']
          : ['CLOUDFLARE_API_TOKEN'],
      ],
    ]) {
      const context = {
        vars: {
          DEPLOY_TOKEN_SOURCE: global,
          [`DEPLOY_TOKEN_SOURCE_${environment}`]: source,
          [sentry]: sentrySource,
        },
        needs: {
          'detect-workers': {
            outputs: {
              matrix: JSON.stringify(
                sync ? [] : [cloudAgent ? 'services/cloud-agent-next' : 'services/uts']
              ),
              'deploy-cloud-agent-after-session-ingest': String(ordered),
              'deploy-cloud-agent-after-session-sync': String(sync),
            },
          },
        },
        contains: (text, part) => text.includes(part),
        github: { ref: `refs/heads/${ref}` },
        secrets,
      };
      for (const [name, raw] of Object.entries(inputs)) {
        assert.equal(evaluate(raw, context), delivered.includes(name) ? secrets[name] : '', name);
      }
    }
    for (const [matrix, cloudAgent, uts, expected] of [
      ['[]', 'false', 'false', ''],
      ['', 'false', 'false', ''],
      ['[]', 'true', 'false', ''],
      ['[]', 'false', 'true', ''],
    ]) {
      const context = {
        vars: { [`DEPLOY_TOKEN_SOURCE_${environment}`]: 'secret' },
        needs: {
          'check-changes': { outputs: { should_deploy: 'true' } },
          'detect-workers': {
            outputs: {
              matrix,
              'deploy-cloud-agent-after-session-ingest': cloudAgent,
              'deploy-uts-feed-after-uts': uts,
            },
          },
        },
        secrets,
      };
      assert.equal(evaluate(inputs.CLOUDFLARE_API_TOKEN, context), expected);
    }
  }
  assert.equal(production.jobs['kilo-mcp-release'].secrets, undefined);
  const tag = workflow('kilo-mcp-release');
  assert.equal(tag.on.workflow_call.secrets, undefined);
  assert.equal(tag.jobs.tag.environment, 'release-kilo-mcp');
});

test('ai-gateway deploys with each scheduled release and its promotion waits for the gate', () => {
  const stageAiGateway = production.jobs['stage-ai-gateway'];
  assert.deepEqual(stageAiGateway.needs, ['check-changes', 'decide-apps', 'vercel-cli']);
  assert.match(stageAiGateway.if, /should_deploy == 'true'/);
  assert.equal(stageAiGateway.with.target_environment, 'production');
  assert.equal(stageAiGateway.with.vercel_project, 'ai-gateway');
  assert.equal(stageAiGateway.with.vercel_project_id_var, 'VERCEL_PROJECT_ID_AI_GATEWAY');
  assert.equal(stageAiGateway.with.vercel_cli_artifact, '${{ needs.vercel-cli.outputs.artifact }}');
  assert.equal(stageAiGateway.with.vercel_cli_sha256, '${{ needs.vercel-cli.outputs.sha256 }}');
  assert.equal(stageAiGateway.with.source_sha, '${{ needs.check-changes.outputs.target_sha }}');

  const promoteAiGateway = production.jobs['promote-ai-gateway'];
  assert.deepEqual(promoteAiGateway.needs, ['stage-ai-gateway', 'db-gate', 'vercel-cli']);
  assert.deepEqual(promoteAiGateway.with, {
    use_sts: true,
    deployment_url: '${{ needs.stage-ai-gateway.outputs.deployment_url }}',
    axiom_annotation_dataset: 'vercel',
    axiom_expected_project: 'kilocode-ai-gateway',
    vercel_cli_artifact: '${{ needs.vercel-cli.outputs.artifact }}',
    vercel_cli_sha256: '${{ needs.vercel-cli.outputs.sha256 }}',
  });

  const deployAiGateway = staging.jobs['deploy-ai-gateway'];
  assert.deepEqual(deployAiGateway.needs, ['check-changes', 'decide-apps', 'vercel-cli']);
  assert.equal(deployAiGateway.with.target_environment, 'staging');
  assert.equal(deployAiGateway.with.vercel_project, 'ai-gateway');
  assert.equal(deployAiGateway.with.vercel_project_id_var, 'VERCEL_PROJECT_ID_AI_GATEWAY');
  assert.equal(
    deployAiGateway.with.vercel_cli_artifact,
    '${{ needs.vercel-cli.outputs.artifact }}'
  );
  assert.equal(deployAiGateway.with.vercel_cli_sha256, '${{ needs.vercel-cli.outputs.sha256 }}');
  assert.equal(deployAiGateway.with.source_sha, '${{ needs.check-changes.outputs.target_sha }}');

  // Neither pipeline's Workers read anything the Vercel deploys produce, so both
  // start with the gate and the matrix lookup rather than with those deploys.
  // record-deployment below still requires the Vercel legs and the Worker deploy.
  for (const [name, deployment, expectedNeeds] of [
    [
      'production',
      production,
      ['check-changes', 'db-gate', 'deploy-github-app-relay', 'detect-workers'],
    ],
    ['staging', staging, ['check-changes', 'db-gate', 'detect-workers']],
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

  for (const [deployment, jobs] of [
    [production, ['stage-ai-gateway', 'promote-ai-gateway']],
    [staging, ['deploy-ai-gateway']],
  ]) {
    const record = deployment.jobs['record-deployment'];
    for (const job of jobs) {
      assert.ok(record.needs.includes(job));
      assert.match(record.if, new RegExp(`needs\\.${job}\\.result == 'success'`));
    }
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
  // The tokens stay optional: a run without them stages both apps.
  assert.equal(appGate.on.workflow_call.secrets.VERCEL_APP_TOKEN.required, false);
  assert.equal(appGate.on.workflow_call.secrets.VERCEL_AI_GATEWAY_TOKEN.required, false);
  for (const job of ['verify', 'decide']) {
    assert.equal(appGate.jobs[job]['timeout-minutes'], 8);
    assert.equal(appGate.jobs[job]['runs-on'], 'blacksmith-2vcpu-ubuntu-2404');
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
  assert.ok(stageFingerprint, 'the staging workflow stamps the deployed build');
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
  assert.equal(checkout.with['fetch-depth'], 0);
  assert.equal(checkout.with['persist-credentials'], false);

  const bundle = verifySteps.find(step => step.id === 'bundle');
  const live = verifySteps.find(step => step.id === 'live');
  assert.ok(bundle && live, 'the verify job reads the bundle and the serving commits');
  assert.equal(bundle.uses, './.github/actions/sts-bundle');
  assert.equal(bundle.with.workload, 'ci-vercel-decision');
  assert.equal(bundle.with.secrets, 'VERCEL_TOKEN_APP\nVERCEL_TOKEN_AI_GATEWAY\n');
  assert.equal(bundle.if, 'inputs.use_sts');
  assert.ok(verifySteps.indexOf(fingerprint) < verifySteps.indexOf(bundle));
  assert.ok(verifySteps.indexOf(bundle) < verifySteps.indexOf(live));
  assert.equal(live.env.WORKFLOW_FINGERPRINT, '${{ steps.fingerprint.outputs.sha }}');
  assert.match(live.run, /--workflow-sha "\$WORKFLOW_FINGERPRINT"/);
  assert.match(live.run, /no fingerprint for the running stage workflow/);

  // The token source is explicit: `sts` reads only the bundle, anything else
  // reads only the legacy secrets, and a failing bundle never falls through.
  assert.equal(
    live.env.APP_TOKEN,
    "${{ inputs.use_sts && steps.bundle.outputs.VERCEL_TOKEN_APP || !inputs.use_sts && secrets.VERCEL_APP_TOKEN || '' }}"
  );
  assert.equal(
    live.env.AI_GATEWAY_TOKEN,
    "${{ inputs.use_sts && steps.bundle.outputs.VERCEL_TOKEN_AI_GATEWAY || !inputs.use_sts && secrets.VERCEL_AI_GATEWAY_TOKEN || '' }}"
  );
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
    [
      staging,
      'staging',
      [
        ['deploy-app', 'app'],
        ['deploy-ai-gateway', 'ai_gateway'],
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
      assert.deepEqual(job.needs, ['check-changes', 'decide-apps', 'vercel-cli']);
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

  // Only the two deploy pipelines call the decision workflow. A new caller would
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
  assert.deepEqual(callers, ['deploy-production.yml', 'deploy-staging.yml']);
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
    { 'stage-ai-gateway': 'failure' },
    { 'promote-ai-gateway': 'failure' },
    { 'deploy-workers': 'failure' },
    { 'deploy-github-app-relay': 'failure' },
    { 'db-gate': 'failure' },
    { should_deploy: 'false' },
  ]) {
    assert.equal(
      run(productionRecord, failure),
      false,
      `a failed leg must not record the release: ${JSON.stringify(failure)}`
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

  const stagingRecord = staging.jobs['record-deployment'];
  assert.equal(run(stagingRecord, {}), true, 'staging records a full release');
  assert.ok(stagingRecord.needs.includes('decide-apps'));
  assert.equal(
    run(stagingRecord, { 'decide-apps': 'failure' }),
    true,
    'a failed staging decision does not block the record'
  );
  for (const skipped of [
    { 'deploy-app': 'skipped' },
    { 'deploy-ai-gateway': 'skipped' },
    { 'deploy-app': 'skipped', 'deploy-ai-gateway': 'skipped' },
  ]) {
    assert.equal(
      run(stagingRecord, skipped),
      true,
      `staging records a release whose app did not change: ${JSON.stringify(skipped)}`
    );
  }
  for (const failure of [
    { 'deploy-app': 'failure' },
    { 'deploy-ai-gateway': 'failure' },
    { 'deploy-workers': 'failure' },
    { 'db-gate': 'failure' },
  ]) {
    assert.equal(
      run(stagingRecord, failure),
      false,
      `a failed staging leg must not record the release: ${JSON.stringify(failure)}`
    );
  }
});

test('one direct database gate per deployment: production and staging hold the credential only', () => {
  const dbGateInstall =
    "pnpm install --frozen-lockfile --filter '@kilocode/db...' --filter kilocode-monorepo";
  // The deploy gate narrows its install to the workspace set the CI drizzle
  // check already proves: the probe and drizzle-kit both resolve there.
  const ciDrizzleInstall = ci.jobs['drizzle-check'].steps.find(
    step => step.name === 'Install dependencies'
  ).run;
  assert.equal(dbGateInstall, ciDrizzleInstall);

  // Production keeps one db-gate job behind the DB_MIGRATION_CREDENTIAL_SOURCE selector
  // (defaulting to POSTGRES_URL secret, or STS-issued short-lived lease when set to 'lease').
  const productionDbJobs = Object.keys(production.jobs).filter(
    job =>
      !production.jobs[job].uses &&
      (production.jobs[job].env?.POSTGRES_URL ||
        production.jobs[job].steps?.some(step => step.env?.POSTGRES_URL))
  );
  assert.deepEqual(productionDbJobs, ['db-gate'], 'production must gate the database with one job');
  const productionGate = production.jobs['db-gate'];
  assert.equal(productionGate.environment, 'production');
  assert.equal(productionGate['timeout-minutes'], 45);
  assert.deepEqual(productionGate.permissions, { contents: 'read', 'id-token': 'write' });
  assert.equal(productionGate.env.DATABASE_CA, '${{ secrets.DATABASE_CA }}');
  assert.equal(
    productionGate.env.POSTGRES_URL,
    undefined,
    'POSTGRES_URL is scoped to DB steps only'
  );
  const productionSteps = productionGate.steps;
  assert.equal(
    productionSteps.filter(step => step.uses === blacksmithCheckout).length,
    1,
    'production keeps one checkout'
  );
  assert.equal(productionSteps.filter(step => step.run === dbGateInstall).length, 1);
  const productionCheckout = productionSteps.find(step => step.uses === blacksmithCheckout);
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
  assert.equal(
    productionSteps[productionIssue].if,
    "vars.DB_MIGRATION_CREDENTIAL_SOURCE == 'lease'"
  );
  assert.equal(productionSteps[productionIssue].with.target, 'app');
  assert.equal(productionSteps[productionIssue].with['sts-url'], 'https://sts.kiloapps.io');
  assert.equal(
    productionSteps[productionRevoke].if,
    "always() && steps.db-lease.outputs.LEASE_ID != ''"
  );
  const expectedUrlExpr =
    "${{ vars.DB_MIGRATION_CREDENTIAL_SOURCE == 'lease' && steps.db-lease.outputs.DATABASE_URL || secrets.POSTGRES_URL }}";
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

  // Staging keeps the same dual-mode gate backed by sts-staging.
  const stagingGate = staging.jobs['db-gate'];
  assert.equal(stagingGate.needs, 'check-changes');
  assert.equal(stagingGate.environment, 'staging');
  assert.equal(stagingGate['timeout-minutes'], 15);
  assert.deepEqual(stagingGate.permissions, { contents: 'read', 'id-token': 'write' });
  assert.equal(stagingGate.env.DATABASE_CA, '${{ secrets.DATABASE_CA }}');
  assert.equal(stagingGate.env.POSTGRES_URL, undefined, 'POSTGRES_URL is scoped to DB steps only');
  assert.equal(staging.jobs['db-gate-selector'], undefined, 'staging has no selector');
  assert.equal(staging.jobs['db-gate-proxy'], undefined, 'staging has no proxy path');
  const stagingSteps = stagingGate.steps;
  assert.equal(stagingSteps.filter(step => step.uses === blacksmithCheckout).length, 1);
  assert.equal(stagingSteps.filter(step => step.run === dbGateInstall).length, 1);
  const stagingCheckout = stagingSteps.find(step => step.uses === blacksmithCheckout);
  assert.equal(stagingCheckout.with.ref, '${{ needs.check-changes.outputs.target_sha }}');
  assert.equal(stagingCheckout.with.lfs, undefined, 'staging db-gate checkout skips LFS');
  assert.equal(
    stagingCheckout.with['persist-credentials'],
    false,
    'the staging gate keeps no token'
  );
  const stagingIssue = stagingSteps.findIndex(
    step => step.uses === './.github/actions/sts-db-lease' && step.with?.mode !== 'revoke'
  );
  const stagingRevoke = stagingSteps.findIndex(
    step => step.uses === './.github/actions/sts-db-lease' && step.with?.mode === 'revoke'
  );
  const stagingStartup = stagingSteps.findIndex(
    step => step.name === 'Check staging DB startup path'
  );
  const stagingMigrate = stagingSteps.findIndex(step => step.name === 'Run Drizzle migrations');
  const stagingInstall = stagingSteps.findIndex(step => step.run === dbGateInstall);
  assert.ok(
    stagingInstall < stagingIssue &&
      stagingIssue < stagingStartup &&
      stagingStartup < stagingMigrate &&
      stagingMigrate < stagingRevoke
  );
  assert.equal(stagingSteps[stagingIssue].if, "vars.DB_MIGRATION_CREDENTIAL_SOURCE == 'lease'");
  assert.equal(stagingSteps[stagingIssue].with.target, 'app');
  assert.equal(stagingSteps[stagingIssue].with['sts-url'], 'https://sts-staging.kiloapps.io');
  assert.equal(stagingSteps[stagingRevoke].if, "always() && steps.db-lease.outputs.LEASE_ID != ''");
  assert.equal(stagingSteps[stagingStartup].env.POSTGRES_URL, expectedUrlExpr);
  assert.equal(stagingSteps[stagingMigrate].env.POSTGRES_URL, expectedUrlExpr);
  assert.match(stagingSteps[stagingStartup].run, /scripts\/check-production-db-startup\.ts/);
  assert.equal(stagingSteps[stagingMigrate].run, 'NODE_ENV=production pnpm run drizzle migrate');
  assert.equal(stagingSteps[stagingMigrate].if, undefined);
  assert.doesNotMatch(JSON.stringify(stagingGate), /migration proxy/i);
  // Counterweight to the skipped LFS above: the web build itself keeps its
  // objects, because next.config.mjs fails on the kilo-anim pointer file.
  const buildCheckout = ci.jobs['build'].steps.find(step =>
    step.uses?.startsWith('useblacksmith/checkout@')
  );
  assert.equal(buildCheckout.with.lfs, true, 'the web build checkout must keep LFS');

  for (const [deployment, jobs] of [
    [production, ['promote-app', 'promote-ai-gateway', 'deploy-workers', 'record-deployment']],
    [staging, ['deploy-workers', 'record-deployment']],
  ]) {
    for (const job of jobs) {
      assert.ok(deployment.jobs[job].needs.includes('db-gate'), `${job} must wait for db-gate`);
    }
  }
  // The staging Vercel deploys start with the SHA lookup, wait only for the
  // advisory app decision beside it, and reach the staging target on their own: a
  // custom environment cannot hold the traffic switch until the gate finishes, so
  // they run beside it. The Worker deploy and the release record below keep the
  // gate, so a failed migration still stops them.
  for (const job of ['deploy-app', 'deploy-ai-gateway']) {
    assert.deepEqual(
      [...staging.jobs[job].needs].sort(),
      ['check-changes', 'decide-apps', 'vercel-cli'],
      `${job} must start beside db-gate`
    );
  }
  assert.deepEqual(staging.jobs['vercel-cli'].needs, 'check-changes');
  // Both deployments name every needed result, so a skipped gate cannot skip the Worker deploy or
  // the release record through the join (actions/runner#2205).
  for (const [name, deployment] of [
    ['production', production],
    ['staging', staging],
  ]) {
    for (const job of ['deploy-workers', 'record-deployment']) {
      const condition = deployment.jobs[job].if;
      assert.match(condition, /!cancelled\(\)/, `${name} ${job} must not inherit a skip`);
      assert.match(
        condition,
        /needs\.check-changes\.outputs\.should_deploy == 'true'/,
        `${name} ${job} names the deploy guard`
      );
      assert.match(
        condition,
        /needs\.db-gate\.result == 'success'/,
        `${name} ${job} names the gate result`
      );
    }
  }
  assert.match(
    staging.jobs['deploy-workers'].if,
    /needs\.detect-workers\.result == 'success'/,
    'staging Worker deploy names the matrix result'
  );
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
    for (const job of ['deploy-manual', 'deploy-changed', ...ORDERED_WORKER_DEPLOYS]) {
      installRuns.push(
        ...workers.jobs[job].steps.filter(step => (step.run ?? '').includes('pnpm install'))
      );
    }
    assert.equal(installRuns.length, 7);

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
    ['deploy-manual', '${{ inputs.worker }}'],
    ['deploy-changed', '${{ matrix.worker }}'],
    ['deploy-session-ingest-sts', 'services/session-ingest'],
    ['deploy-session-sync-sts', 'services/session-sync'],
    ['deploy-cloud-agent-after-dependencies-sts', 'services/cloud-agent-next'],
    ['deploy-uts-sts', 'services/uts'],
    ['deploy-uts-feed-after-uts-sts', 'services/uts-feed'],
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

  // The change-detection job installs the root project alone: it only runs the
  // lockfile-dependent scripts that the root dependencies provide.
  assert.equal(
    workers.jobs['detect-changes'].steps.find(step => step.name === 'Install root dependencies')
      .run,
    'pnpm --filter kilocode-monorepo install --frozen-lockfile --ignore-scripts'
  );
});

test('staging and production Worker changes use independent deployment baselines', () => {
  assert.equal(workers.concurrency.group, 'deploy-workers-${{ inputs.target_environment }}');
  for (const [deployment, environment] of [
    [production, 'production'],
    [staging, 'staging'],
  ]) {
    const job = deployment.jobs['detect-workers'];
    assert.equal(job.with.base_sha, '${{ needs.check-changes.outputs.base_sha }}');
    assert.equal(job.with.source_sha, '${{ needs.check-changes.outputs.target_sha }}');
    if (environment === 'staging') {
      assert.equal(job.with.target_environment, 'staging');
    }
  }
  assert.equal(staging.jobs['deploy-workers'].with.target_environment, 'staging');
  assert.equal(
    staging.jobs['deploy-workers'].with.source_sha,
    '${{ needs.check-changes.outputs.target_sha }}'
  );
  // Detection runs in the call that carries the baseline and no matrix, so a
  // deploy call never repeats the diff work.
  assert.match(workers.jobs['detect-changes'].if, /inputs\.base_sha != ''/);
  assert.match(workers.jobs['detect-changes'].if, /inputs\.worker_matrix == ''/);
  const detect = workers.jobs['detect-changes'].steps.find(step => step.id === 'set-matrix');
  assert.match(detect.run, /has_named_environment "\$dir\/wrangler\.jsonc"/);
  assert.deepEqual(detect.env, {
    BASE_SHA: '${{ inputs.base_sha }}',
    TARGET_ENVIRONMENT: '${{ inputs.target_environment }}',
  });
  assert.ok(!detect.run.includes('${{'), 'detect-changes must pass inputs through env');
  for (const [name, deployment] of [
    ['production', production],
    ['staging', staging],
  ]) {
    assert.equal(deployment.jobs['record-deployment'].permissions.deployments, 'write');
    assert.match(
      deployment.jobs['record-deployment'].if,
      /needs\.deploy-workers\.result == 'success'/
    );
    assert.match(
      deployment.jobs['record-deployment'].steps[0].run,
      new RegExp(`scheduled-deploy-${name}`)
    );
    assert.equal(
      deployment.jobs['record-deployment'].steps[0].env.SOURCE_SHA,
      '${{ needs.check-changes.outputs.target_sha }}'
    );
  }
});

test('a manual nonproduction deploy requires the named Worker environment before any deploy work', () => {
  // Without its own env.<target> object Wrangler warns and deploys the top-level
  // production configuration, so the manual path stops before installing,
  // publishing a runtime, provisioning or calling Wrangler.
  const steps = workers.jobs['deploy-manual'].steps;
  const index = steps.findIndex(step => step.name === 'Require the named Worker environment');
  const preflight = steps[index];
  assert.equal(steps[index - 1].name, 'Setup Node.js');
  assert.equal(preflight.if, "inputs.target_environment != 'production'");
  assert.deepEqual(preflight.env, {
    WORKER: '${{ inputs.worker }}',
    TARGET_ENVIRONMENT: '${{ inputs.target_environment }}',
  });
  assert.ok(!preflight.run.includes('${{'), 'inputs reach the shell only through env');
  for (const earlier of steps.slice(0, index)) {
    assert.ok(!(earlier.run ?? '').includes('pnpm'), earlier.name);
    assert.ok(!(earlier.uses ?? '').startsWith('cloudflare/'), earlier.name);
  }
  // The matrix skip reads the same checker rather than a second parser.
  const detect = workers.jobs['detect-changes'].steps.find(step => step.id === 'set-matrix');
  assert.ok(
    detect.run.includes('node scripts/has-named-environment.mjs "$1" "$TARGET_ENVIRONMENT"')
  );
  assert.ok(!detect.run.includes('stripJsonComments'));

  const dir = mkdtempSync(join(tmpdir(), 'named-environment-'));
  try {
    symlinkSync(fileURLToPath(new URL('.', import.meta.url)), join(dir, 'scripts'));
    const write = (worker, contents) => {
      mkdirSync(join(dir, worker), { recursive: true });
      writeFileSync(join(dir, worker, 'wrangler.jsonc'), contents);
    };
    // Comment-looking text, escaped quotes and `,}` inside strings stay literal.
    write(
      'services/genuine',
      '{\n  // top level is production\n  "name": "w", /* note */\n  "env": { "staging": {\n    "name": "w-staging",\n    "route": "https://x.example/* not a comment */ // nor this",\n    "quoted": "a\\\\\\"b,}",\n  }, },\n}\n'
    );
    write('services/absent', '{ "name": "w", "env": { "production": {} } }');
    write('services/no-env', '{ "name": "w", "vars": { "env": { "staging": {} } } }');
    write('services/not-object', '{ "name": "w", "env": { "staging": true } }');
    write('services/malformed', '{ "name": "w", "env": { "staging": { ');
    write('services/unterminated', '{ "env": { "staging": {} } /* never closed ');
    write('services/merged', '{ "env": { "staging": {} }, "port": 80/**/80 }');
    write('services/empty-comma', '{ "env": { "staging": {} }, "routes": [,] }');
    mkdirSync(join(dir, 'services/missing'), { recursive: true });

    const run = (worker, environment = 'staging') =>
      spawnSync('bash', ['-e', '-c', preflight.run], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, WORKER: worker, TARGET_ENVIRONMENT: environment },
      });
    const admitted = run('services/genuine');
    assert.equal(admitted.status, 0, admitted.stderr);
    for (const worker of [
      'services/absent',
      'services/no-env',
      'services/not-object',
      'services/malformed',
      'services/missing',
      'services/unterminated',
      'services/merged',
      'services/empty-comma',
    ]) {
      const result = run(worker);
      assert.equal(result.status, 1, worker);
      assert.match(result.stderr, /refusing to deploy/, worker);
      assert.doesNotMatch(result.stderr, /Unexpected|ENOENT|"env"/, worker);
    }
    assert.equal(run('services/genuine', '').status, 1, 'an empty target fails closed');
    assert.equal(run('services/genuine', 'constructor').status, 1, 'only own keys count');
    assert.equal(run('services/genuine', '$(exit 0)').status, 1, 'the target is not evaluated');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Worker detection and deploy run beside the Vercel chain in both pipelines', () => {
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
    ['staging', staging, []],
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
    assert.equal(
      deploy.with.deploy_uts_feed_after_uts,
      '${{ needs.detect-workers.outputs.deploy-uts-feed-after-uts }}'
    );
    assert.equal(deploy.with.source_sha, '${{ needs.check-changes.outputs.target_sha }}');
    assert.equal(deploy.with.base_sha, undefined, `${name} deploy call must not run detection`);
  }
  for (const dependency of ['db-gate', 'detect-workers']) {
    assert.ok([staging.jobs['deploy-workers'].needs].flat().includes(dependency));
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
    workers.on.workflow_call.outputs['deploy-uts-feed-after-uts'].value,
    '${{ jobs.detect-changes.outputs.deploy-uts-feed-after-uts }}'
  );
  const changed = workers.jobs['deploy-changed'];
  assert.equal(changed.needs, undefined);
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
          GITHUB_OUTPUT: outputPath,
          GITHUB_STEP_SUMMARY: summaryPath,
          GITHUB_REPOSITORY: 'example/repo',
          LAST_SUCCESS_SHA: lastSuccessSha,
          CI_RUNS: ciRuns,
          LEGACY_RUNS: legacyRuns,
          FAIL_LOOKUP: failLookup,
          WORKFLOW_FILE: 'deploy-production.yml',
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

test('every Worker deployment path retries a deploy once', () => {
  // Cloudflare's upload validation rejected a script that it accepted with a
  // byte-identical bundle a moment earlier, so one retry stands between that
  // noise and a failed release.
  for (const [name, deployName, deployId] of [
    ['deploy-manual', 'Deploy to Cloudflare Workers', 'deploy'],
    ['deploy-changed', 'Deploy to Cloudflare Workers', 'deploy'],
    ['deploy-session-ingest-sts', 'Deploy to Cloudflare Workers', 'deploy'],
    ['deploy-session-sync-sts', 'Deploy to Cloudflare Workers', 'deploy'],
    ['deploy-cloud-agent-after-dependencies-sts', 'Deploy cloud-agent-next', 'deploy-cloud-agent'],
    ['deploy-uts-sts', 'Deploy uts', 'deploy'],
    ['deploy-uts-feed-after-uts-sts', 'Deploy uts-feed', 'deploy'],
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
  assert.equal(ingest.needs, undefined);
  assert.equal(jobRuns(ingest, { vars: {}, target_environment: 'production' }), true);
  assert.equal(ingest.environment, '${{ inputs.target_environment }}');
  assert.equal(ingest['timeout-minutes'], 25);

  const ordered = workers.jobs['deploy-cloud-agent-after-dependencies-sts'];
  assert.deepEqual([ordered.needs].flat(), [
    'deploy-session-ingest-sts',
    'deploy-session-sync-sts',
  ]);
  assert.match(ordered.if, /deploy_cloud_agent_after_session_ingest == 'true'/);
  assert.match(ordered.if, /needs\.deploy-session-ingest-sts\.result == 'success'/);
  assert.equal(ordered.environment, '${{ inputs.target_environment }}');

  // The order is a job dependency, so no job holds a runner while it waits: no
  // step reads the run's jobs or sleeps.
  for (const [name, job] of Object.entries(workers.jobs)) {
    if (job.uses) continue;
    for (const step of job.steps) {
      assert.doesNotMatch(step.name ?? '', /Wait for session-ingest/, name);
      assert.doesNotMatch(step.run ?? '', /actions\/runs\/.*\/jobs|sleep \d/, name);
    }
  }

  const prepare = ordered.steps.findIndex(step => step.id === 'runtime');
  const deploy = ordered.steps.findIndex(step => step.name === 'Deploy cloud-agent-next');
  assert.ok(prepare >= 0 && prepare < deploy);

  // A source SHA may not define `predeploy`; an unguarded call fails the deploy.
  const guardedPredeploy = `${PREDEPLOY}\n`;
  assert.equal(ordered.steps[deploy].with.preCommands, guardedPredeploy);
  assert.equal(ordered.steps[deploy + 1].with.preCommands, guardedPredeploy);
});

test('the ordered production path takes both workers out of the parallel matrix', () => {
  const detect = workers.jobs['detect-changes'];
  const script = detect.steps.find(step => step.id === 'set-matrix').run;
  const start = script.indexOf('FILTERED=()');
  const reassignment = 'CHANGED=("${FILTERED[@]}")';
  const end = script.indexOf(reassignment);
  assert.ok(start >= 0 && end > start, 'the matrix filter must exist');
  const loop = script.slice(start, end + reassignment.length);

  const filter = (changed, ordered, utsOrdered = 'false', syncOrdered = 'false') =>
    execFileSync(
      'bash',
      [
        '--noprofile',
        '--norc',
        '-eo',
        'pipefail',
        '-c',
        [
          `DEPLOY_CLOUD_AGENT_AFTER_SESSION_INGEST=${ordered}`,
          `DEPLOY_UTS_FEED_AFTER_UTS=${utsOrdered}`,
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
    ['services/session-ingest', 'services/cloud-agent-next'],
    'every other deployment path keeps both workers in the matrix'
  );
  assert.deepEqual(
    filter(['services/uts', 'services/uts-feed', 'services/scim-sync'], 'false', 'true'),
    ['services/scim-sync'],
    'the ordered UTS path owns both UTS workers'
  );
  assert.deepEqual(filter(['services/uts-feed'], 'false', 'false'), ['services/uts-feed']);
  assert.deepEqual(
    filter(['services/session-sync', 'services/cloud-agent-next'], 'false', 'false', 'true'),
    [],
    'the ordered Session Sync path owns both workers'
  );
  assert.deepEqual(filter(['services/session-sync', 'services/cloud-agent-next'], 'false'), [
    'services/session-sync',
    'services/cloud-agent-next',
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
      'false',
      'true'
    ),
    ['services/scim-sync'],
    'both prerequisites and Cloud Agent leave the matrix together'
  );
});

test('the UTS feed Worker deploys after the UTS mint Worker job when both change', () => {
  const detect = workers.jobs['detect-changes'];
  assert.equal(
    detect.outputs['deploy-uts-feed-after-uts'],
    '${{ steps.set-matrix.outputs.deploy-uts-feed-after-uts }}'
  );
  assert.equal(workers.on.workflow_call.inputs.deploy_uts_feed_after_uts.default, 'false');

  // The flag is set only when both UTS Workers are among the changed workers.
  const script = detect.steps.find(step => step.id === 'set-matrix').run;
  const start = script.indexOf('DEPLOY_UTS_FEED_AFTER_UTS=false');
  const end = script.indexOf('echo "deploy-uts-feed-after-uts=');
  assert.ok(start >= 0 && end > start, 'the UTS order decision must exist');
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
          'echo "$DEPLOY_UTS_FEED_AFTER_UTS"',
        ].join('\n'),
      ],
      { encoding: 'utf8' }
    ).trim();
  assert.equal(decide(['services/uts', 'services/uts-feed']), 'true');
  assert.equal(decide(['services/scim-sync', 'services/uts-feed', 'services/uts']), 'true');
  assert.equal(decide(['services/uts']), 'false');
  assert.equal(decide(['services/uts-feed']), 'false');
  assert.equal(decide(['services/uts-feedback', 'services/uts']), 'false');
  assert.equal(decide([]), 'false');

  const mint = workers.jobs['deploy-uts-sts'];
  assert.equal(mint.needs, undefined);
  assert.equal(jobRuns(mint, { vars: {}, target_environment: 'production' }), true);
  assert.equal(mint.environment, '${{ inputs.target_environment }}');

  const feed = workers.jobs['deploy-uts-feed-after-uts-sts'];
  assert.deepEqual([feed.needs].flat(), ['deploy-uts-sts']);
  assert.match(feed.if, /deploy_uts_feed_after_uts == 'true'/);
  assert.match(feed.if, /needs\.deploy-uts-sts\.result == 'success'/);
  assert.equal(feed.environment, '${{ inputs.target_environment }}');

  for (const [job, dir] of [
    [mint, 'services/uts'],
    [feed, 'services/uts-feed'],
  ]) {
    const deploys = job.steps.filter(step => step.uses?.startsWith('cloudflare/wrangler-action@'));
    assert.equal(deploys.length, 2);
    for (const step of deploys) {
      assert.equal(step.with.workingDirectory, dir);
      assert.equal(
        step.with.command,
        "${{ inputs.target_environment == 'production' && 'deploy' || format('deploy --env {0}', inputs.target_environment) }} ${{ steps.bundle.outputs.hash != '' && format('--tag {0}', steps.bundle.outputs.hash) || '' }}"
      );
    }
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
          'DEPLOYABLE=(services/pages services/pages-output)',
          `NARROW=${narrow === undefined ? 'false' : 'true'}`,
          'WORKSPACE_DIRS=$(printf "%s\\n" services/pages services/pages-output)',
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

  git('checkout', '-q', '-b', 'pin', base);
  commit({ 'services/pages/source.json': '{"tag":"pages-111111111111"}' }, 'pin');
  const both = ['services/pages', 'services/pages-output'];
  // The source.json rule selects the shell whatever the workspace rule says.
  assert.deepEqual(
    detected('pin'),
    both,
    'a pin move deploys the shell when workspace detection is unavailable'
  );
  assert.deepEqual(
    detected('pin', ['services/pages']),
    both,
    'a pin move deploys the shell when the workspace rule selected only Pages'
  );

  // A change to the shared archive code reaches the shell through the
  // workspace rule alone: the shell's build imports ../pages/scripts/, so
  // affected-workspaces.mjs selects it as a reader of services/pages.
  git('checkout', '-q', '-b', 'loader', base);
  commit({ 'services/pages/scripts/pinned.mjs': 'export {};' }, 'loader');
  assert.deepEqual(detected('loader', both), both, 'the workspace rule selects the reader');
  assert.deepEqual(detected('loader', ['services/pages']), ['services/pages']);

  git('checkout', '-q', '-b', 'docs', base);
  commit({ 'services/pages/README.md': 'Pages, again' }, 'docs');
  assert.deepEqual(detected('docs'), ['services/pages'], 'another Pages change leaves the shell');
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

  // Runs a step the way the runner does: bash -e, a stub vercel first on PATH
  // and at the handed-over location, the evaluated env, and a temporary
  // GITHUB_OUTPUT.
  const runStep = ({ document, name, context, deployOutput, githubSha }) => {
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

    // The repository variables, secrets and step outputs both arms read. The
    // STS arm's outputs are absent unless the test supplies them, so a missing
    // output exercises the no-fallback path.
    const contextFor = ({
      productionSource = 'legacy',
      stagingSource = 'legacy',
      target = 'production',
      ref = 'refs/heads/main',
      stsToken,
      stsAxiom,
      deploymentUrl = probeUrl,
      sourceSha = stagedSha,
      annotationDataset = 'kilocode-app',
    } = {}) => ({
      vars: {
        VERCEL_CI_SECRET_SOURCE: productionSource,
        VERCEL_CI_SECRET_SOURCE_STAGING: stagingSource,
        VERCEL_ORG_ID: 'team_test',
        VERCEL_PROJECT_ID_APP: 'prj_legacy',
        VERCEL_PROJECT_ID_APP_STS: 'prj_sts',
      },
      secrets: {
        VERCEL_PROJECT_TOKEN: 'legacy-token',
        VERCEL_TOKEN: 'legacy-token',
        AXIOM_ANNOTATION_TOKEN: 'legacy-axiom',
      },
      steps: {
        sts: {
          outputs:
            stsToken === undefined ? {} : { VERCEL_TOKEN: stsToken, VERCEL_TOKEN_APP: stsToken },
        },
        project: {
          outputs: { token_key: 'VERCEL_TOKEN_APP', project_id_var: 'VERCEL_PROJECT_ID_APP_STS' },
        },
        sts_axiom: {
          outputs: stsAxiom === undefined ? {} : { AXIOM_ANNOTATION_TOKEN: stsAxiom },
        },
        fingerprint: { outputs: { sha: WORKFLOW_FINGERPRINT } },
        'vercel-cli-cache': { outputs: { 'cache-hit': 'false' } },
      },
      inputs: {
        use_sts:
          (target === 'staging' ? stagingSource : productionSource) === 'sts' &&
          ref === 'refs/heads/main',
        target_environment: target,
        vercel_project: 'app',
        vercel_project_id_var: 'VERCEL_PROJECT_ID_APP',
        source_sha: sourceSha,
        deployment_url: deploymentUrl,
        axiom_annotation_dataset: annotationDataset,
      },
      github: { ref, sha: sourceSha },
    });

    // Reads a step's env value as the runner evaluates it.
    const envValue = (raw, context) => {
      const match = raw.match(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/);
      assert.ok(match, `the env value must be one expression: ${raw}`);
      return evaluate(match[1], context);
    };

    const promote = workflow('promote-vercel-deployment');
    const promoteStep = findStep(promote, 'Promote Vercel deployment');
    const promotedLegacy = runStep({
      document: promote,
      name: 'Promote Vercel deployment',
      context: contextFor(),
    });
    assert.equal(promotedLegacy.status, 0, promotedLegacy.stderr);
    assert.equal(markerExists(marker), false, 'the step passes the URL verbatim');
    const promoteIndex = promotedLegacy.argv.indexOf('promote');
    assert.ok(promoteIndex >= 0, `the stub must run promote: ${promotedLegacy.argv.join(' | ')}`);
    assert.equal(
      promotedLegacy.argv[promoteIndex + 1],
      probeUrl,
      'the deployment URL arrives as one argv element'
    );
    assert.ok(
      promotedLegacy.argv.includes('--token=legacy-token'),
      'the legacy arm promotes with the legacy secret'
    );
    assert.ok(promotedLegacy.argv.includes('--scope=kilocode'), 'the scope stays on the command');
    assert.equal(
      promotedLegacy.argv.find(entry => entry.startsWith('BIN ')),
      `BIN ${promotedLegacy.handedOverBin}`,
      'rollback uses the same verified CLI'
    );

    // The STS arm runs the handed-over CLI with the bundle token, on main only.
    const promotedSts = runStep({
      document: promote,
      name: 'Promote Vercel deployment',
      context: contextFor({ productionSource: 'sts', stsToken: 'sts-token' }),
    });
    assert.equal(promotedSts.status, 0, promotedSts.stderr);
    assert.ok(promotedSts.argv.includes('--token=sts-token'), 'the STS arm uses the bundle');
    assert.equal(
      promotedSts.argv.find(entry => entry.startsWith('BIN ')),
      `BIN ${promotedSts.handedOverBin}`,
      'the STS arm runs the handed-over CLI'
    );
    const promotedOffMain = runStep({
      document: promote,
      name: 'Promote Vercel deployment',
      context: contextFor({ productionSource: 'sts', ref: 'refs/heads/feature' }),
    });
    assert.equal(promotedOffMain.status, 0, promotedOffMain.stderr);
    assert.ok(
      promotedOffMain.argv.includes('--token=legacy-token'),
      'a run off main keeps the legacy secret even with the flag set'
    );

    // A missing STS output never falls back to the legacy secret in the STS arm.
    assert.equal(
      envValue(promoteStep.stepEnv.VERCEL_TOKEN, contextFor({ productionSource: 'sts' })),
      ''
    );
    assert.equal(envValue(promoteStep.stepEnv.VERCEL_TOKEN, contextFor()), 'legacy-token');

    // Annotation reads its token only when a dataset is requested, and a
    // failed read skips the annotation instead of falling back.
    const promoteSteps = promote.jobs.promote.steps;
    const tokenRead = promoteSteps.find(step => step.id === 'sts');
    const axiomRead = promoteSteps.find(step => step.id === 'sts_axiom');
    const annotated = contextFor({ productionSource: 'sts' });
    const unannotated = contextFor({ productionSource: 'sts', annotationDataset: '' });
    const verifyPromotionRead = condition => {
      assert.equal(evaluate(condition, annotated), true);
      assert.equal(evaluate(condition, unannotated), true);
      assert.equal(evaluate(condition, contextFor({ productionSource: 'secret' })), false);
      assert.equal(evaluate(condition, contextFor({ productionSource: '' })), false);
      assert.equal(
        evaluate(condition, contextFor({ productionSource: 'sts', ref: 'refs/heads/feature' })),
        false
      );
    };
    verifyPromotionRead(tokenRead.if);
    assert.throws(
      () => verifyPromotionRead("github.ref == 'refs/heads/main'"),
      assert.AssertionError
    );
    assert.equal(envValue(promote.jobs.promote.environment, annotated), 'production');
    assert.equal(
      envValue(promote.jobs.promote.environment, unannotated),
      'production-vercel-promote-secure-proxy'
    );
    assert.equal(envValue(tokenRead.with.workload, annotated), 'ci-vercel-promote');
    assert.equal(envValue(tokenRead.with.workload, unannotated), 'ci-vercel-promote-secure-proxy');
    assert.equal(tokenRead.with.secrets, 'VERCEL_TOKEN');
    assert.equal(tokenRead['continue-on-error'], undefined, 'the promote token read fails closed');
    assert.equal(axiomRead['continue-on-error'], true, 'a failed annotation read only skips');
    assert.match(axiomRead.if, /inputs\.axiom_annotation_dataset != ''/);
    const annotate = findStep(promote, 'Annotate production deployment in Axiom');
    assert.equal(
      envValue(annotate.stepEnv.AXIOM_ANNOTATION_TOKEN, contextFor({ productionSource: 'sts' })),
      '',
      'a missing annotation token never falls back to the legacy secret'
    );
    assert.equal(envValue(annotate.stepEnv.AXIOM_ANNOTATION_TOKEN, contextFor()), 'legacy-axiom');

    // The secure proxy promotes without annotation: no dataset, no Axiom secret.
    const securePromote = secureProxy.jobs['promote-secure-proxy'];
    assert.equal(securePromote.with.axiom_annotation_dataset, undefined);
    assert.equal(securePromote.secrets?.AXIOM_ANNOTATION_TOKEN, undefined);

    const stage = workflow('stage-vercel-deployment');
    const blacksmithCheckout = 'useblacksmith/checkout@41cdeedae8edb2e684ba22896a5fd2a3cb85db6b';
    const promotionCheckout = promote.jobs.promote.steps.find(
      step => step.name === 'Checkout the STS action'
    );
    assert.equal(promotionCheckout.uses, blacksmithCheckout);
    assert.equal(
      workflow('install-vercel-cli').jobs.install['runs-on'],
      'blacksmith-2vcpu-ubuntu-2404'
    );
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
      envValue(stageStep.stepEnv.VERCEL_PROJECT_TOKEN, contextFor({ productionSource: 'sts' })),
      '',
      'a missing stage token never falls back to the legacy secret'
    );
    assert.equal(envValue(stageStep.stepEnv.VERCEL_PROJECT_TOKEN, contextFor()), 'legacy-token');
    assert.equal(
      envValue(stageStep.stepEnv.VERCEL_PROJECT_TOKEN, contextFor({ productionSource: undefined })),
      'legacy-token',
      'an unset family variable is the legacy arm'
    );
    // The stage job reads its bundle from the run-commit action before the
    // deployed commit reaches the runner, and only in the STS arm.
    const stageSteps = stage.jobs.stage.steps;
    const sideCheckout = stageSteps.findIndex(step => step.with?.path === 'sts-action');
    const stageRead = stageSteps.findIndex(step => step.id === 'sts');
    const sourceCheckout = stageSteps.findIndex(
      step => step.with?.ref === '${{ inputs.source_sha || github.sha }}'
    );
    assert.ok(
      sideCheckout < stageRead && stageRead < sourceCheckout,
      'read before the deploy tree'
    );
    assert.equal(stageSteps[sideCheckout].uses, blacksmithCheckout);
    assert.equal(stageSteps[sideCheckout].with.ref, '${{ github.workflow_sha || github.sha }}');
    assert.match(
      stageSteps[sideCheckout].with['sparse-checkout'],
      /\.github\/actions\/sts-bundle\//
    );
    assert.equal(stageFingerprint['working-directory'], 'sts-action');
    assert.equal(stageSteps[stageRead].uses, './sts-action/.github/actions/sts-bundle');
    assert.equal(stageSteps[stageRead].if, "inputs.use_sts && github.ref == 'refs/heads/main'");
    assert.equal(stageSteps[stageRead]['continue-on-error'], undefined);

    const staged = runStep({
      document: stage,
      name: 'Stage Vercel deployment',
      context: contextFor(),
      deployOutput: 'Vercel CLI 59.5.0\nhttps://probe-deployment.vercel.app',
    });
    assert.equal(staged.status, 0, staged.stderr);
    assert.equal(staged.output, 'deployment_url=https://probe-deployment.vercel.app\n');
    assert.ok(staged.argv.includes('--token=legacy-token'));
    assert.ok(staged.argv.includes('PROJECT prj_legacy'), 'the legacy arm uses its project var');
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

    // The STS arm runs the handed-over CLI with the bundle project token.
    const stagedSts = runStep({
      document: stage,
      name: 'Stage Vercel deployment',
      context: contextFor({ productionSource: 'sts', stsToken: 'sts-token' }),
      deployOutput: 'https://probe-sts.vercel.app',
    });
    assert.equal(stagedSts.status, 0, stagedSts.stderr);
    assert.ok(stagedSts.argv.includes('--token=sts-token'));
    assert.ok(stagedSts.argv.includes('PROJECT prj_sts'));
    assert.equal(
      stagedSts.argv.find(entry => entry.startsWith('BIN ')),
      `BIN ${stagedSts.handedOverBin}`
    );

    // A staging deploy stamps the same commit without the production-only flags,
    // and switches on its own variable.
    const stagingStep = runStep({
      document: stage,
      name: 'Stage Vercel deployment',
      context: contextFor({ target: 'staging' }),
      deployOutput: 'https://probe-staging.vercel.app',
    });
    assert.equal(stagingStep.status, 0, stagingStep.stderr);
    assert.equal(
      stagingStep.argv[stagingStep.argv.indexOf('--meta') + 1],
      `kiloCommitSha=${stagedSha}`
    );
    assert.ok(stagingStep.argv.includes('--target=staging'));
    assert.ok(!stagingStep.argv.includes('--prod'));
    assert.ok(
      stagingStep.argv.includes('--token=legacy-token'),
      'production sts does not switch staging'
    );
    assert.equal(
      stagingStep.argv.find(entry => entry.startsWith('BIN ')),
      `BIN ${stagingStep.handedOverBin}`
    );
    const stagingStsStep = runStep({
      document: stage,
      name: 'Stage Vercel deployment',
      context: contextFor({ stagingSource: 'sts', target: 'staging', stsToken: 'sts-token' }),
      deployOutput: 'https://probe-staging-sts.vercel.app',
    });
    assert.equal(stagingStsStep.status, 0, stagingStsStep.stderr);
    assert.ok(stagingStsStep.argv.includes('--token=sts-token'));
    assert.equal(
      stagingStsStep.argv.find(entry => entry.startsWith('BIN ')),
      `BIN ${stagingStsStep.handedOverBin}`
    );

    // The job's GitHub environment picks the fence of the arm it runs.
    const stageJob = stage.jobs.stage;
    const environment = stageJob.environment.match(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/);
    assert.ok(environment, 'the stage environment is one expression');
    assert.equal(evaluate(environment[1], contextFor()), 'production');
    assert.equal(
      evaluate(environment[1], contextFor({ productionSource: 'sts' })),
      'production-vercel-app'
    );
    assert.equal(evaluate(environment[1], contextFor({ target: 'staging' })), 'staging');
    assert.equal(
      evaluate(environment[1], contextFor({ target: 'staging', stagingSource: 'sts' })),
      'staging-vercel-app'
    );
    assert.equal(
      evaluate(environment[1], contextFor({ productionSource: 'sts', ref: 'refs/heads/feature' })),
      'production',
      'off main the flag keeps the legacy environment'
    );

    // Anything but a full SHA would poison the stamp the gate reads back.
    for (const bad of ['', 'main', '5ab290ae']) {
      const unstamped = runStep({
        document: stage,
        name: 'Stage Vercel deployment',
        context: contextFor({ sourceSha: bad }),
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
      context: contextFor({ sourceSha: '' }),
      githubSha: runnerSha,
      deployOutput: 'https://probe-fallback.vercel.app',
    });
    assert.equal(fallback.status, 0, fallback.stderr);
    assert.equal(fallback.argv[fallback.argv.indexOf('--meta') + 1], `kiloCommitSha=${runnerSha}`);

    const rejected = runStep({
      document: stage,
      name: 'Stage Vercel deployment',
      context: contextFor(),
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
      context: contextFor(),
      deployOutput: 'https://probe.vercel.app$(id)',
    });
    assert.notEqual(substituted.status, 0, 'the stage step accepts only a single https host');
    assert.equal(substituted.output, '');
  } finally {
    rmSync(markerDirectory, { recursive: true, force: true });
  }
});

// The STS deploy-token twins (services/sts/README.md, "Cloudflare deploy tokens"): each target
// environment's switch (DEPLOY_TOKEN_SOURCE_STAGING for `staging`, DEPLOY_TOKEN_SOURCE_PRODUCTION
// for every other target, each falling back to the repo-wide DEPLOY_TOKEN_SOURCE while it is
// unset) picks the deploy job (unset or `secret`) or its `-sts` twin (exactly `sts`).
test('only Vercel stage, promotion, decision, db-gate, Worker deploy and MCP release may hold OIDC', () => {
  // Each deploy-workers call carries id-token as the ceiling of its called jobs, of which only the
  // `-sts` twins request it (see the STS twin tests below); their tokens name deploy-workers.yml.
  // Detection calls the same workflow, and GitHub checks every job in it, so the ceiling is needed
  // even though the matrix-only call skips those jobs.
  for (const [name, deployment, bundles] of [
    [
      'production',
      production,
      ['stage-app', 'stage-ai-gateway', 'promote-app', 'promote-ai-gateway'],
    ],
    ['staging', staging, ['deploy-app', 'deploy-ai-gateway']],
    ['redeploy-web', redeploy, ['stage-app', 'promote-app']],
    ['deploy-ai-gateway-secure-proxy', secureProxy, ['stage-secure-proxy', 'promote-secure-proxy']],
  ]) {
    assert.equal(deployment.permissions['id-token'], undefined, `${name} workflow-level block`);
    const minting = Object.entries(deployment.jobs)
      .filter(([, job]) => job.permissions?.['id-token'] !== undefined)
      .map(([id, job]) => [id, job.permissions['id-token']]);
    assert.deepEqual(
      minting.sort(),
      [
        ...bundles.map(id => [id, 'write']),
        ...(name === 'production' || name === 'staging'
          ? [
              ['db-gate', 'write'],
              ['decide-apps', 'write'],
              ['deploy-workers', 'write'],
              ['detect-workers', 'write'],
            ]
          : []),
        ...(name === 'production'
          ? [
              ['deploy-github-app-relay', 'write'],
              ['kilo-mcp-release', 'write'],
            ]
          : []),
      ].sort(),
      `${name} jobs with id-token`
    );
    for (const id of bundles) {
      assert.deepEqual(deployment.jobs[id].permissions, {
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
        'id-token': 'write',
      });
    }
  }
});

const runtimePublish = workflow('cloud-agent-runtime-publish');
const mcpCatalog = workflow('kilo-mcp-catalog');
const STS_TWINS = [
  [workers, 'deploy-manual'],
  [workers, 'deploy-changed'],
  [runtimePublish, 'publish'],
];
const ORDERED_WORKER_DEPLOYS = [
  'deploy-session-ingest-sts',
  'deploy-session-sync-sts',
  'deploy-cloud-agent-after-dependencies-sts',
  'deploy-uts-sts',
  'deploy-uts-feed-after-uts-sts',
];
// Workers use their target's switch; runtime publication and the catalog index select independently.
const WORKERS_TOKEN_SOURCE =
  "vars[inputs.target_environment == 'staging' && 'DEPLOY_TOKEN_SOURCE_STAGING' || 'DEPLOY_TOKEN_SOURCE_PRODUCTION'] || vars.DEPLOY_TOKEN_SOURCE";
const RUNTIME_TOKEN_SOURCE = 'vars.DEPLOY_TOKEN_SOURCE_RUNTIME';
const CATALOG_TOKEN_SOURCE = 'vars.DEPLOY_TOKEN_SOURCE_CATALOG';
const STS_ONLY_STEPS = new Set([
  'Check DEPLOY_TOKEN_SOURCE',
  'Checkout publisher tooling from the workflow revision',
  'Checkout runtime preparation tooling from the workflow revision',
  'Wait for the pinned runtime publisher before minting credentials',
  'Get a runtime token from STS',
  'Get a deploy token from STS',
  'Get temporary R2 credentials',
  'Revoke the runtime token',
  'Inherit Secrets Store bindings',
  'Revoke the deploy token',
]);
const STORED_DEPLOY_SECRET = /secrets\.(CLOUDFLARE_API_TOKEN|CLOUD_AGENT_RUNTIME_R2_)/;

/**
 * A twin as its secret-path job would read: the STS-only steps dropped, each minted value
 * replaced by the secret it stands for, and the condition, permissions and `needs` suffix that
 * the switch adds removed.
 */
function asSecretJob(job) {
  const copy = structuredClone(job);
  delete copy.if;
  delete copy.permissions;
  copy.steps = copy.steps
    .filter(step => !STS_ONLY_STEPS.has(step.name))
    .map(step => {
      const text = JSON.stringify(step)
        .replaceAll('${{ steps.sts.outputs.token }}', '${{ secrets.CLOUDFLARE_API_TOKEN }}')
        .replaceAll('${{ steps.sts_runtime.outputs.token }}', '${{ secrets.CLOUDFLARE_API_TOKEN }}')
        .replaceAll(
          '${{ steps.r2.outputs.access_key_id }}',
          '${{ secrets.CLOUD_AGENT_RUNTIME_R2_ACCESS_KEY_ID }}'
        )
        .replaceAll(
          '${{ steps.r2.outputs.secret_access_key }}',
          '${{ secrets.CLOUD_AGENT_RUNTIME_R2_SECRET_ACCESS_KEY }}'
        );
      const mapped = JSON.parse(text);
      if (mapped.env !== undefined) delete mapped.env.RUNTIME_R2_SESSION_TOKEN;
      if (mapped.id === 'runtime') {
        mapped.run = mapped.run.replace(
          'timeout --kill-after=10s 55m pnpm --dir "$GITHUB_WORKSPACE/.wrangler/runtime-deploy-workflow/services/cloud-agent-next" exec tsx scripts/prepare-runtime-deploy.ts "$TARGET_ENVIRONMENT" "$SOURCE_SHA" "$PWD"',
          'pnpm exec tsx scripts/prepare-runtime-deploy.ts "$TARGET_ENVIRONMENT" "$SOURCE_SHA"'
        );
      }
      return mapped;
    });
  return copy;
}

/** The switch a file's twins compare against 'sts'. */
const tokenSource = file => {
  if (file === workers) return WORKERS_TOKEN_SOURCE;
  if (file === runtimePublish) return RUNTIME_TOKEN_SOURCE;
  assert.equal(file, mcpCatalog);
  return CATALOG_TOKEN_SOURCE;
};

test('each STS twin is its deploy job plus only the token steps', () => {
  for (const [file, id] of STS_TWINS) {
    const job = file.jobs[id];
    const twin = file.jobs[`${id}-sts`];
    assert.ok(twin, `${id} has an STS twin`);
    const legacy = structuredClone(job);
    delete legacy.if;
    delete legacy.permissions;
    assert.deepEqual(asSecretJob(twin), legacy, `${id}-sts must stay in step with ${id}`);
    // The same condition, with the switch flipped.
    assert.ok(job.if.endsWith(` (${tokenSource(file)}) != 'sts'`), `${id} condition: ${job.if}`);
    assert.equal(twin.if.replace(/ == 'sts'$/, " != 'sts'"), job.if, `${id}-sts condition`);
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
        if (token === 'contains') {
          const haystack = text(disjunction()).toLowerCase();
          take(',');
          const needle = text(disjunction()).toLowerCase();
          take(')');
          return haystack.includes(needle);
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
    deploy_uts_feed_after_uts: 'true',
    target_environment: 'production',
  },
  needs: {
    'deploy-session-ingest-sts': { result: 'success' },
    'deploy-session-sync-sts': { result: 'success' },
    'deploy-uts-sts': { result: 'success' },
    admit: { outputs: { needed: 'true' } },
    'catalog-merge': { outputs: { catalog: 'true' } },
  },
};

function jobRuns(job, { vars, target_environment }) {
  const value = evaluateExpression(job.if, {
    ...satisfiedConditions,
    inputs: { ...satisfiedConditions.inputs, target_environment },
    vars,
  });
  return value !== '' && value !== false && value !== undefined && value !== null;
}

test('the deploy-token switch isolates Worker targets, runtime publication and the catalog index', () => {
  // Only Worker deploys fall back to the repository-wide switch.
  const selected = (vars, target_environment) =>
    (target_environment === 'staging'
      ? vars.DEPLOY_TOKEN_SOURCE_STAGING
      : vars.DEPLOY_TOKEN_SOURCE_PRODUCTION) ??
    vars.DEPLOY_TOKEN_SOURCE ??
    '';
  const VAR_SETS = [
    // Both per-environment variables unset: the repo-wide variable decides, as it did before.
    ['nothing set', {}],
    ['repo-wide secret', { DEPLOY_TOKEN_SOURCE: 'secret' }],
    ['repo-wide sts', { DEPLOY_TOKEN_SOURCE: 'sts' }],
    // One environment moves alone, which is the point of the change.
    ['staging sts', { DEPLOY_TOKEN_SOURCE_STAGING: 'sts' }],
    ['production sts', { DEPLOY_TOKEN_SOURCE_PRODUCTION: 'sts' }],
    ['both sts', { DEPLOY_TOKEN_SOURCE_STAGING: 'sts', DEPLOY_TOKEN_SOURCE_PRODUCTION: 'sts' }],
    // A set per-environment variable overrides the repo-wide fallback.
    [
      'repo-wide sts, staging secret',
      { DEPLOY_TOKEN_SOURCE: 'sts', DEPLOY_TOKEN_SOURCE_STAGING: 'secret' },
    ],
    [
      'repo-wide sts, production secret',
      { DEPLOY_TOKEN_SOURCE: 'sts', DEPLOY_TOKEN_SOURCE_PRODUCTION: 'secret' },
    ],
    ['uppercase', { DEPLOY_TOKEN_SOURCE_STAGING: 'STS' }],
    ['runtime sts', { DEPLOY_TOKEN_SOURCE_RUNTIME: 'sts' }],
    ['runtime rollback', { DEPLOY_TOKEN_SOURCE_RUNTIME: 'secret', DEPLOY_TOKEN_SOURCE: 'sts' }],
    ['catalog sts', { DEPLOY_TOKEN_SOURCE_CATALOG: 'sts' }],
    ['catalog rollback', { DEPLOY_TOKEN_SOURCE_CATALOG: 'secret', DEPLOY_TOKEN_SOURCE: 'sts' }],
  ];
  const pairs = [...STS_TWINS, [mcpCatalog, 'catalog-index']];
  for (const [file, id] of pairs) {
    // runtime-publish and kilo-mcp-catalog are production only: no target environment reaches them.
    const targets = file === workers ? ['production', 'staging'] : ['production'];
    for (const target_environment of targets) {
      for (const [name, vars] of VAR_SETS) {
        const where = `${id} with ${name} for ${target_environment}`;
        const source =
          file === runtimePublish
            ? vars.DEPLOY_TOKEN_SOURCE_RUNTIME
            : file === mcpCatalog
              ? vars.DEPLOY_TOKEN_SOURCE_CATALOG
              : selected(vars, target_environment);
        const wantSts = source?.toLowerCase() === 'sts';
        assert.equal(
          jobRuns(file.jobs[`${id}-sts`], { vars, target_environment }),
          wantSts,
          `${where}: the -sts twin`
        );
        assert.equal(
          jobRuns(file.jobs[id], { vars, target_environment }),
          !wantSts,
          `${where}: the stored-secret job`
        );
      }
    }
  }
});

const PUBLISHER_TOOLING_PATH = '.wrangler/runtime-publisher-workflow';
const PUBLISHER_STS_HELPER = `bash "$GITHUB_WORKSPACE/${PUBLISHER_TOOLING_PATH}/scripts/ci/sts-deploy-token.sh"`;

test('runtime publication shares one queue and waits for the STS slot without changing cleanup', () => {
  assert.deepEqual(runtimePublish.concurrency, {
    group: 'cloud-agent-runtime-publisher',
    queue: 'max',
    'cancel-in-progress': false,
  });
  for (const id of ['publish', 'publish-sts']) {
    assert.equal(runtimePublish.jobs[id].concurrency, undefined);
  }
  const { steps } = runtimePublish.jobs['publish-sts'];
  const source = steps.find(step => step.with?.ref === '${{ needs.admit.outputs.source_sha }}');
  const tooling = steps.find(step => step.with?.path === PUBLISHER_TOOLING_PATH);
  assert.ok(source && tooling && steps.indexOf(source) < steps.indexOf(tooling));
  assert.deepEqual(tooling.with, {
    ref: '${{ github.workflow_sha }}',
    path: PUBLISHER_TOOLING_PATH,
    'sparse-checkout': 'scripts/ci',
    'persist-credentials': false,
  });
  assert.equal(
    steps.find(step => step.name === 'Publish verified runtime and exact-SHA handoff')?.env
      .SOURCE_SHA,
    '${{ needs.admit.outputs.source_sha }}'
  );
  const mint = steps.find(step => step.id === 'sts');
  assert.equal(mint.env.STS_DEPLOY_TOKEN_WAIT_FOR_ACTIVE_SLOT, '1');
  assert.ok(steps.indexOf(tooling) < steps.indexOf(mint));
  assert.equal(mint.run, `${PUBLISHER_STS_HELPER} mint`);
  const revoke = steps.at(-1);
  assert.equal(revoke.if, "always() && steps.sts.outputs.token_id != ''");
  assert.equal(revoke.run, `${PUBLISHER_STS_HELPER} revoke "$TOKEN_ID"`);
});

test('the STS twins check the switch their environment reads, and only exactly `sts`', () => {
  const check = workers.jobs['deploy-manual-sts'].steps[0];
  assert.equal(check.name, 'Check DEPLOY_TOKEN_SOURCE');
  const status = value =>
    spawnSync('bash', ['-c', check.run], {
      encoding: 'utf8',
      env: { ...process.env, DEPLOY_TOKEN_SOURCE: value },
    }).status;
  // `STS` reaches the twin (the condition compares without case) and stops at the check.
  for (const [value, expected] of [
    ['', 1],
    ['secret', 1],
    ['STS', 1],
    [' sts', 1],
    ['sts', 0],
  ]) {
    assert.equal(status(value), expected, `DEPLOY_TOKEN_SOURCE ${JSON.stringify(value)}`);
  }
  // The step reads the effective value, not the raw variable: the environment's variable, else
  // the repo-wide one.
  assert.equal(check.env.DEPLOY_TOKEN_SOURCE, `\${{ ${WORKERS_TOKEN_SOURCE} }}`);
  const inner = value => value.replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '');
  const effective = (vars, target_environment) =>
    evaluateExpression(inner(check.env.DEPLOY_TOKEN_SOURCE), {
      ...satisfiedConditions,
      inputs: { ...satisfiedConditions.inputs, target_environment },
      vars,
    });
  // A variable that is not set renders as the empty string, as GitHub writes it into env.
  const effectiveText = (vars, target_environment) => effective(vars, target_environment) ?? '';
  assert.equal(effectiveText({ DEPLOY_TOKEN_SOURCE_STAGING: 'sts' }, 'staging'), 'sts');
  assert.equal(effectiveText({ DEPLOY_TOKEN_SOURCE_STAGING: 'sts' }, 'production'), '');
  assert.equal(effectiveText({ DEPLOY_TOKEN_SOURCE: 'secret' }, 'production'), 'secret');
  assert.equal(effectiveText({ DEPLOY_TOKEN_SOURCE_PRODUCTION: 'sts' }, 'production'), 'sts');
});

test('only deploy-token jobs and isolated bundle readers hold OIDC, with no stored deploy secrets', () => {
  const deployers = [
    ...STS_TWINS.map(([file, id]) => [file, `${id}-sts`]),
    ...ORDERED_WORKER_DEPLOYS.map(id => [workers, id]),
    [mcpCatalog, 'catalog-index-sts'],
  ];
  for (const file of [workers, runtimePublish, mcpCatalog]) {
    assert.equal(file.permissions['id-token'], undefined, 'no workflow-level id-token');
    for (const [id, job] of Object.entries(file.jobs)) {
      const sts = deployers.some(
        ([deployFile, deployId]) => deployFile === file && deployId === id
      );
      const pinned = file === workers && id === 'deploy-pinned-version';
      const bundleReader =
        (file === workers && id === 'upload-cloud-agent-sentry') ||
        (file === mcpCatalog && id === 'catalog-merge');
      assert.equal(
        job.permissions?.['id-token'],
        sts || pinned || bundleReader ? 'write' : undefined,
        `${id} id-token`
      );
      if (pinned || bundleReader) assert.doesNotMatch(JSON.stringify(job), STORED_DEPLOY_SECRET);
      const text = JSON.stringify(job);
      if (sts) {
        assert.doesNotMatch(text, STORED_DEPLOY_SECRET, `${id} reads no stored deploy secret`);
        if (!ORDERED_WORKER_DEPLOYS.includes(id)) {
          assert.ok(job.if.endsWith(` (${tokenSource(file)}) == 'sts'`), `${id} runs only on sts`);
        }
      } else if (STORED_DEPLOY_SECRET.test(text)) {
        // P2-9: a stored deploy secret sits only in a job that `sts` skips.
        assert.ok(job.if.endsWith(` (${tokenSource(file)}) != 'sts'`), `${id} is skipped on sts`);
      }
    }
  }
  for (const [file, id] of deployers) {
    const steps = file.jobs[id].steps;
    if (!ORDERED_WORKER_DEPLOYS.includes(id)) {
      assert.equal(
        steps[0].name,
        'Check DEPLOY_TOKEN_SOURCE',
        `${id} checks the exact value first`
      );
      // The step validates the same value the condition compared.
      assert.equal(
        steps[0].env.DEPLOY_TOKEN_SOURCE,
        `\${{ ${tokenSource(file)} }}`,
        `${id} checks the switch it ran on`
      );
      assert.match(steps[0].run, /\[\[ \$DEPLOY_TOKEN_SOURCE != sts \]\]/);
    }
    const mint = steps.findIndex(step => step.id === 'sts');
    const helper =
      file === runtimePublish ? PUBLISHER_STS_HELPER : 'bash scripts/ci/sts-deploy-token.sh';
    assert.equal(steps[mint].run, `${helper} mint`, id);
    assert.match(
      steps[mint].env.STS_ENVIRONMENT,
      /^(production|\$\{\{ inputs\.target_environment \}\})$/
    );
    // The token reaches only steps after the mint, through the step output, never the job env.
    assert.equal(file.jobs[id].env, undefined, `${id} has no job-level env`);
    steps.forEach((step, index) => {
      if (JSON.stringify(step).includes('steps.sts.outputs.token }}')) {
        assert.ok(index > mint, `${id}: ${step.name ?? step.uses} uses the token after the mint`);
      }
      assert.ok(
        !(step.run ?? '').includes('steps.sts.outputs.token'),
        `${id}: the token goes through env, never into a script's text`
      );
    });
    const revoke = steps.at(-1);
    assert.equal(revoke.name, 'Revoke the deploy token', `${id} revokes last`);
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
  for (const id of [
    'deploy-manual-sts',
    'deploy-changed-sts',
    'deploy-cloud-agent-after-dependencies-sts',
  ]) {
    const steps = workers.jobs[id].steps;
    const at = predicate => steps.findIndex(predicate);
    const publisherWait = at(
      step => step.name === 'Wait for the pinned runtime publisher before minting credentials'
    );
    const tooling = at(step => step.with?.path === '.wrangler/runtime-deploy-workflow');
    const runtimeMint = at(step => step.id === 'sts_runtime');
    const r2 = at(step => step.id === 'r2');
    const handoff = at(step => step.id === 'runtime');
    const runtimeRevoke = at(step => step.name === 'Revoke the runtime token');
    const deployMint = at(step => step.id === 'sts');
    assert.ok(
      tooling >= 0 &&
        tooling < publisherWait &&
        publisherWait < runtimeMint &&
        runtimeMint < r2 &&
        r2 < handoff &&
        handoff < runtimeRevoke,
      `${id}: publisher queue wait precedes the runtime credential lifetime`
    );
    assert.equal(steps[publisherWait].env.SOURCE_SHA, '${{ inputs.source_sha || github.sha }}');
    assert.equal(steps[publisherWait].env.GITHUB_TOKEN, '${{ github.token }}');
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
      /pnpm --dir "\$tooling\/services\/cloud-agent-next" exec tsx scripts\/wait-for-runtime-publication\.ts "\$SOURCE_SHA"/
    );
    assert.match(
      steps[handoff].run,
      /timeout --kill-after=10s 55m pnpm --dir "\$GITHUB_WORKSPACE\/\.wrangler\/runtime-deploy-workflow\/services\/cloud-agent-next"/
    );
    assert.match(
      steps[handoff].run,
      /scripts\/prepare-runtime-deploy\.ts "\$TARGET_ENVIRONMENT" "\$SOURCE_SHA" "\$PWD"/
    );
    assert.equal(steps[handoff]['working-directory'], 'services/cloud-agent-next');
    assert.match(String(workers.jobs[id]['timeout-minutes']), /\b90\b/);
    assert.ok(deployMint > handoff, `${id}: the deploy token is minted after the handoff step`);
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
  assert.equal(workflow('cloud-agent-e2e').jobs.deploy['timeout-minutes'], 90);
  const publisher = runtimePublish.jobs['publish-sts'].steps.find(step => step.id === 'r2');
  assert.equal(
    publisher.env.RUNTIME_R2_PERMISSION,
    'object-read-write',
    'only the publisher writes'
  );
});

test('the STS Worker deploys name the right STS for each target environment', () => {
  for (const id of WORKER_DEPLOY_JOBS.filter(job => job.endsWith('-sts'))) {
    const mint = workers.jobs[id].steps.find(step => step.id === 'sts');
    assert.equal(mint.env.STS_ENVIRONMENT, '${{ inputs.target_environment }}', id);
  }
  // A target environment is production or staging (the dispatch choice and both callers).
  assert.deepEqual(workers.on.workflow_dispatch.inputs.target_environment.options, [
    'production',
    'staging',
  ]);
  assert.equal(staging.jobs['deploy-workers'].with.target_environment, 'staging');
  assert.equal(production.jobs['deploy-workers'].with.target_environment, undefined);
});

/**
 * Workers kept out of automatic deployment (deploy-workers.yml EXCLUDED) but eligible for a pinned
 * production deploy and the production deploy token. Manual-only eligibility is separate from the
 * automatic list so staging and change detection keep their existing scope.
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

/** The deployable Workers deploy-workers.yml discovers, with their production and staging names. */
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
      const staging = config.env?.staging;
      return {
        dir,
        config,
        production: config.name,
        staging: staging === undefined ? undefined : (staging.name ?? `${config.name}-staging`),
      };
    });
}

test('the STS deploy policies intend exactly the Workers deploy-workers.yml can deploy', () => {
  const deployable = deployableWorkers();
  for (const [policy, names] of [
    [
      'ci-deploy-cloud',
      [...deployable.map(worker => worker.production), ...PRODUCTION_MANUAL_ONLY_WORKERS],
    ],
    ['ci-deploy-cloud-staging', deployable.map(worker => worker.staging).filter(Boolean)],
  ]) {
    const source = load(
      readFileSync(new URL(`../services/sts/policy/${policy}.yaml`, import.meta.url), 'utf8')
    );
    const [grant] = source.dynamic;
    assert.deepEqual([...grant.intendedScripts].sort(), [...names].sort(), policy);
    assert.deepEqual(source.identity.jobWorkflowRefs, [
      'Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main',
    ]);
    // One token per deploy job of a run, plus cloud-agent-next's runtime token and one spare for an
    // ordered job that follows: maxPerRun covers the most a run can mint.
    assert.ok(
      grant.maxPerRun >= names.length + 2,
      `${policy} maxPerRun covers ${names.length} jobs and the follow-on tokens`
    );
  }
});

test('the automatic deploy filter drops the manual-only Worker and keeps a control', () => {
  assert.deepEqual(filteredDeployableWorkers(['services/user-data-export', 'services/sts']), [
    'services/sts',
  ]);
});

test('production manual-only Workers stay out of automatic and staging deployment', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const excluded = excludedWorkerDirs();
  const deployable = deployableWorkers();
  const automatic = deployable.map(worker => worker.production);
  const stagingPolicy = load(
    readFileSync(
      new URL('../services/sts/policy/ci-deploy-cloud-staging.yaml', import.meta.url),
      'utf8'
    )
  );
  const [stagingGrant] = stagingPolicy.dynamic;
  for (const worker of PRODUCTION_MANUAL_ONLY_WORKERS) {
    const dir = `services/${worker}`;
    assert.ok(excluded.includes(dir), `${dir} stays out of automatic deployment`);
    assert.ok(!automatic.includes(worker), `${worker} is not an automatic production deploy`);
    assert.ok(!stagingGrant.intendedScripts.includes(worker), `${worker} has no staging grant`);
    const config = JSON.parse(
      jsoncToJson(readFileSync(new URL(`../${dir}/wrangler.jsonc`, import.meta.url), 'utf8'))
    );
    assert.equal(config.name, worker, `${dir} deploys the ${worker} production name`);
    // deploy-workers.yml's manual staging preflight rejects a Worker without env.staging.
    const preflight = spawnSync(
      'node',
      ['scripts/has-named-environment.mjs', `${dir}/wrangler.jsonc`, 'staging'],
      { cwd: root, encoding: 'utf8' }
    );
    assert.notEqual(preflight.status, 0, `${worker} must have no staging environment to deploy`);
  }
  const control = deployable.find(worker => worker.staging !== undefined);
  assert.ok(control, 'a staging-configured Worker is available as a preflight control');
  const accepted = spawnSync(
    'node',
    ['scripts/has-named-environment.mjs', `${control.dir}/wrangler.jsonc`, 'staging'],
    { cwd: root, encoding: 'utf8' }
  );
  assert.equal(accepted.status, 0, `${control.dir} passes the staging preflight`);
});

test('KiloClaw production manual deploys require the serving image before deciding the bundle', () => {
  for (const job of ['deploy-manual', 'deploy-manual-sts']) {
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
  const pin = workers.jobs['deploy-pinned-version'].steps.find(step => step.id === 'pin');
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
  assert.deepEqual(caller.permissions, { contents: 'read', actions: 'read', 'id-token': 'write' });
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
  for (const { if: guard } of [caller, job]) {
    assert.equal(evaluateExpression(guard, { github }), true);
    assert.equal(
      evaluateExpression(guard, { github: { ...github, ref: 'refs/tags/main' } }),
      false
    );
    assert.equal(
      evaluateExpression(guard, { github: { ...github, repository: 'fork/cloud' } }),
      false
    );
  }
  assert.equal(
    evaluateExpression(job.if, { github: { ...github, event_name: 'schedule' } }),
    false
  );
  assert.equal(
    evaluateExpression(job.if, {
      github: {
        ...github,
        workflow_ref: 'Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main',
      },
    }),
    false
  );

  const mint = job.steps.findIndex(step => step.id === 'sts');
  assert.equal(job.steps[mint].run, 'bash scripts/ci/sts-deploy-token.sh mint');
  assert.deepEqual(job.steps[mint].env, { STS_ENVIRONMENT: 'production' });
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
  const jobs = (workflow, inputs, tokenSource, pinResult) => {
    const context = {
      github: {
        ...satisfiedConditions.github,
        workflow_ref: `Kilo-Org/cloud/.github/workflows/${workflow}.yml@refs/heads/main`,
      },
      inputs: { ...defaults, ...inputs },
      needs: { [pinned]: { result: pinResult } },
      vars: { DEPLOY_TOKEN_SOURCE_PRODUCTION: tokenSource, SENTRY_CI_SECRET_SOURCE: 'sts' },
      cancelled: false,
    };
    return Object.entries(workers.jobs)
      .filter(([, job]) => evaluateExpression(job.if, context))
      .map(([name]) => name);
  };
  const selection = {
    pinned_worker: 'sts',
    pinned_version_id: 'unused',
    pinned_reason: 'incident',
  };
  for (const source of ['secret', 'sts']) {
    assert.deepEqual(jobs('worker-version-deploy', selection, source, 'success'), [pinned]);
    assert.deepEqual(jobs('worker-version-deploy', selection, source, 'failure'), [pinned]);
    assert.deepEqual(jobs('deploy-workers', selection, source, 'skipped'), ['missing-selection']);
    assert.deepEqual(jobs('deploy-workers', { worker: 'services/sts' }, source, 'skipped'), [
      source === 'sts' ? 'deploy-manual-sts' : 'deploy-manual',
    ]);
  }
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
    [{ WORKER: 'session-sync-staging' }, /worker is not in the production Worker list/],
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
  const policy = load(
    readFileSync(new URL('../services/sts/policy/ci-deploy-cloud.yaml', import.meta.url), 'utf8')
  );
  const [grant] = policy.dynamic;
  const configs = deployableWorkers().map(({ config }) => config);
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
});

function routeMatchesHost(pattern, hostname) {
  const host = pattern
    .replace(/^https?:\/\//i, '')
    .split('/')[0]
    .toLowerCase();
  const target = hostname.toLowerCase();
  return host.startsWith('*') ? target.endsWith(host.slice(1)) : target === host;
}

test('staging host comparison handles Cloudflare route schemes and wildcards', () => {
  const host = 'audit-relay-staging.kiloapps.io';
  for (const pattern of [
    'audit-relay-staging.kiloapps.io/*',
    'https://audit-relay-staging.kiloapps.io/*',
    'HTTP://AUDIT-RELAY-STAGING.KILOAPPS.IO/*',
    '*.kiloapps.io/*',
    '*kiloapps.io/*',
  ]) {
    assert.equal(routeMatchesHost(pattern, host), true, pattern);
  }
  for (const pattern of ['audit-relay.kiloapps.io/*', '*.cloud-agent.kiloapps.ai/*']) {
    assert.equal(routeMatchesHost(pattern, host), false, pattern);
  }
});

test('ci-deploy-cloud-staging reads only the zones of staging custom domains', () => {
  const policy = load(
    readFileSync(
      new URL('../services/sts/policy/ci-deploy-cloud-staging.yaml', import.meta.url),
      'utf8'
    )
  );
  const [grant] = policy.dynamic;
  const workers = deployableWorkers();
  const routes = workers.flatMap(({ config }) => {
    const staging = config.env?.staging;
    return [...(staging?.routes ?? []), ...(staging?.route === undefined ? [] : [staging.route])];
  });
  assert.deepEqual(routes.map(route => route.pattern).sort(), [
    'audit-relay-staging.kiloapps.io',
    'sts-staging.kiloapps.io',
    'uts-feed-staging.kiloapps.io',
    'uts-staging.kiloapps.io',
  ]);
  const productionPatterns = workers
    .flatMap(({ config }) => [...(config.routes ?? []), ...(config.route ? [config.route] : [])])
    .map(route => (typeof route === 'string' ? route : route.pattern));
  for (const { pattern } of routes) {
    assert.ok(
      productionPatterns.every(productionPattern => !routeMatchesHost(productionPattern, pattern)),
      `${pattern} must not match a production route`
    );
  }
  const zones = new Set(
    routes.map(route => {
      assert.ok(route.custom_domain === true, `${route.pattern} must not publish a zone route`);
      assert.ok(
        Object.hasOwn(ROUTE_ZONE_IDS, route.zone_name),
        `${route.pattern} names a pinned zone`
      );
      return ROUTE_ZONE_IDS[route.zone_name];
    })
  );
  assert.deepEqual([...grant.zones].sort(), [...zones].sort());
  assert.deepEqual(
    grant.permissionGroups.filter(group => group.scope === 'zone').map(group => group.name),
    ['Workers Routes Read', 'Zone Read']
  );
});

const WORKER_DEPLOY_JOBS = [
  'deploy-manual',
  'deploy-manual-sts',
  'deploy-changed',
  'deploy-changed-sts',
  ...ORDERED_WORKER_DEPLOYS,
];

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
      id.endsWith('-sts')
        ? '${{ steps.sts.outputs.token }}'
        : '${{ secrets.CLOUDFLARE_API_TOKEN }}',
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
    if (id.endsWith('-sts')) {
      assert.ok(
        steps.some(step => step.name === 'Inherit Secrets Store bindings'),
        `${id} has the inheritance step it gates`
      );
    }

    // The live tag is the only previous state: no step writes one.
    assert.equal(
      steps.some(step => String(step.run ?? '').includes('deploy-bundle.mjs record')),
      false,
      `${id} writes no record`
    );
    assert.equal(job.permissions?.deployments, undefined, `${id} needs no deployments grant`);

    if (id.endsWith('-sts')) {
      // The gate reads Cloudflare with the job's own token, so the mint comes
      // first; a skip still revokes it, because that step is `always()`.
      const mint = at(step => step.id === 'sts');
      assert.ok(mint >= 0 && mint < gateIndex, `${id} mints before reading the live tag`);
      const revoke = steps.find(step => step.name === 'Revoke the deploy token');
      assert.match(String(revoke?.if), /^always\(\)/, `${id} revokes even when the gate skips`);
    }
  }
  // Detection deploys nothing, so it never hashes a bundle.
  assert.equal(
    workers.jobs['detect-changes'].steps.some(step => step.id === 'bundle'),
    false
  );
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
  assert.equal(sync.needs, undefined);
  assert.equal(
    sync.if,
    "github.repository == 'Kilo-Org/cloud' && inputs.deploy_cloud_agent_after_session_sync == 'true'"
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
  for (const vars of [{}, { DEPLOY_TOKEN_SOURCE: 'secret' }, { DEPLOY_TOKEN_SOURCE: 'sts' }]) {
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
        vars,
        cancelled,
      });
      return value !== '' && value !== false && value !== undefined && value !== null;
    };
    const where = `deploy-cloud-agent-after-dependencies-sts (${vars.DEPLOY_TOKEN_SOURCE ?? 'unset'})`;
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
          GITHUB_OUTPUT: outputPath,
          GITHUB_STEP_SUMMARY: summaryPath,
          GITHUB_REPOSITORY: 'example/repo',
          WORKFLOW_FILE: 'deploy-production.yml',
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

test('services/github-app-relay/deploy/deploy.sh verifies artifacts, retires legacy unit after health check, and rolls back on failure', () => {
  const scriptPath = fileURLToPath(
    new URL('../services/github-app-relay/deploy/deploy.sh', import.meta.url)
  );
  const syntax = spawnSync('bash', ['-n', scriptPath], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);

  const fixture = mkdtempSync(join(tmpdir(), 'relay-deploy-script-'));
  try {
    const relayDir = join(fixture, 'services', 'github-app-relay');
    mkdirSync(join(relayDir, 'dist'), { recursive: true });
    mkdirSync(join(relayDir, 'deploy'), { recursive: true });
    writeFileSync(join(relayDir, 'dist', 'server.mjs'), 'console.log("relay");\n');
    writeFileSync(join(relayDir, 'deploy', 'Caddyfile'), 'github-app-relay.kiloapps.io {}\n');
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
    mkdirSync(join(relayDir, 'dist'), { recursive: true });
    mkdirSync(join(relayDir, 'deploy'), { recursive: true });
    writeFileSync(join(relayDir, 'dist', 'server.mjs'), 'console.log("app-relay-v1");\n');
    writeFileSync(join(relayDir, 'deploy', 'Caddyfile'), 'github-app-relay.kiloapps.io {}\n');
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
    writeFileSync(join(caddyDir, 'Caddyfile'), 'github-relay.kiloapps.io {}\n');
    writeFileSync(join(stateDir, 'active-github-relay'), '1');
    writeFileSync(join(stateDir, 'enabled-github-relay'), '1');
    writeFileSync(join(stateDir, 'active-caddy'), '1');

    const bin = join(fixture, 'bin');
    mkdirSync(bin);
    // Fake sudo executes the command directly in the sandboxed VM environment.
    writeFileSync(join(bin, 'sudo'), '#!/usr/bin/env bash\nexec "$@"\n', { mode: 0o755 });
    writeFileSync(join(bin, 'journalctl'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(bin, 'caddy'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
    // Stateful fake systemctl tracks active/enabled unit state on disk.
    writeFileSync(
      join(bin, 'systemctl'),
      `#!/usr/bin/env bash
set -euo pipefail
cmd="$1"; shift
case "$cmd" in
  daemon-reload) exit 0 ;;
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

    // 1. Fail first cutover during remote loopback verification.
    const failLoopback1 = runHarness('500', 'ok', '403');
    assert.equal(failLoopback1.status, 1);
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

    // 5. Post-cutover failed update rolls back to previous github-app-relay server.mjs.
    writeFileSync(join(relayDir, 'dist', 'server.mjs'), 'console.log("app-relay-v2-bad");\n');
    const postCutoverFail = runHarness('ok', '502', '403');
    assert.equal(postCutoverFail.status, 1);
    assert.equal(existsSync(join(stateDir, 'active-github-app-relay')), true);
    assert.equal(
      readFileSync(join(optDir, 'server.mjs'), 'utf8'),
      'console.log("app-relay-v1");\n'
    );
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
