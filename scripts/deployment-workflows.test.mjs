import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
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
import { liveCommit } from './vercel-live-commit.mjs';

function workflow(name) {
  return load(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
}

const production = workflow('deploy-production');
const staging = workflow('deploy-staging');
const gate = workflow('check-deployment-changes');
const workers = workflow('deploy-workers');
const ci = workflow('ci');
const extensionCi = workflow('extension-ci');

test('Cloud Agent source-map uploads are best-effort without masking build or deploy failures', () => {
  for (const [job, selector] of [
    ['deploy-manual', 'inputs.worker'],
    ['deploy-changed', 'matrix.worker'],
    ['deploy-cloud-agent-after-session-ingest', undefined],
  ]) {
    const steps = workers.jobs[job].steps;
    const deploy = steps.find(step => step.id === (selector ? 'deploy' : 'deploy-cloud-agent'));
    const retry = steps.find(step => step.name?.endsWith('(retry)'));
    const maps = steps.find(step => step.name === 'Upload Cloud Agent Sentry source maps');
    assert.equal(maps['continue-on-error'], true);
    assert.equal(maps.if, selector ? `${selector} == 'services/cloud-agent-next'` : undefined);
    assert.doesNotMatch(maps.if ?? '', /always\(|failure\(/);
    assert.ok(steps.indexOf(maps) > steps.indexOf(retry));
    assert.equal(maps.run, 'pnpm run sentry:sourcemaps');
    assert.equal(maps.env.SENTRY_AUTH_TOKEN, '${{ secrets.SENTRY_AUTH_TOKEN }}');
    assert.equal(retry.if, `steps.${deploy.id}.outcome == 'failure'`);
    assert.equal(retry['continue-on-error'], undefined);
    assert.equal(deploy['continue-on-error'], true);
    assert.equal(workers.jobs[job]['continue-on-error'], undefined);
    assert.equal(retry.with.command, deploy.with.command);
    for (const upload of [deploy, retry]) {
      assert.equal(upload.env.CLOUD_AGENT_DEPLOY_ENVIRONMENT, '${{ inputs.target_environment }}');
      assert.equal(
        upload.with.preCommands.trim(),
        'if [ "$(jq -r \'.scripts.predeploy // empty\' package.json)" != "" ]; then pnpm run predeploy; fi'
      );
    }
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
    'deploy-cloud-agent-after-session-ingest',
  ]) {
    const uploads = workers.jobs[job].steps.filter(step =>
      step.uses?.startsWith('cloudflare/wrangler-action@')
    );
    assert.equal(uploads.length, 2);
    for (const step of uploads) {
      const expression = step.with.command.match(/^\$\{\{ (.*?) \}\}/)[1];
      const selectedWorkers =
        job === 'deploy-cloud-agent-after-session-ingest'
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

test('both deploys start from a successful main CI run and keep an hourly catch-up poll', () => {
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
    const admitted = (eventName, conclusion, repository = 'Kilo-Org/cloud') =>
      runInNewContext(deployment.jobs['check-changes'].if, {
        github: {
          repository,
          event_name: eventName,
          event: { workflow_run: { conclusion } },
        },
      });
    assert.equal(admitted('workflow_run', 'success'), true);
    for (const conclusion of ['failure', 'cancelled', 'skipped', 'neutral', 'timed_out', null]) {
      assert.equal(admitted('workflow_run', conclusion), false, `${name} must skip ${conclusion}`);
    }
    assert.equal(admitted('schedule', null), true);
    assert.equal(admitted('workflow_dispatch', null), true);
    for (const eventName of ['workflow_run', 'schedule', 'workflow_dispatch']) {
      assert.equal(
        admitted(eventName, 'success', 'fork/cloud'),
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

test('change-detection gates keep full history on a checkout without a mirror refresh', () => {
  // These jobs diff the candidate against a base the run does not own, so they
  // need every commit: a shallow clone makes `git merge-base --is-ancestor`
  // unresolvable there, which for the deploy gate leaves target_sha empty and
  // silently stops every deployment. They also run on a short budget, and
  // useblacksmith/checkout's post-step mirror refresh (~400 s: 3 x 120 s fetch
  // attempts plus waits) cancelled them in a slowdown, taking the deployment
  // behind the gate with it. actions/checkout has no mirror to refresh; blobs
  // stay lazy because the diffs compare trees only.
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
    assert.equal(
      checkout.uses,
      'actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd',
      `${name} must not use a checkout that refreshes a runner mirror`
    );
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
    predicate.includes('git diff --quiet "$base_sha" "$target_sha" -- .'),
    'the deploy predicate must diff the whole tree'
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

  for (const job of ['db-gate', 'stage-app']) {
    assert.equal(production.jobs[job].needs, 'check-changes');
    assert.match(production.jobs[job].if, /should_deploy == 'true'/);
  }
  for (const job of ['db-gate', 'deploy-app', 'deploy-workers']) {
    assert.match(staging.jobs[job].if, /should_deploy == 'true'/);
    assert.ok([staging.jobs[job].needs].flat().includes('check-changes'));
  }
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
        github: { repository: 'Kilo-Org/cloud' },
        cancelled: () => cancelled,
        success: () => Object.values(needs).every(dependency => dependency.result === 'success'),
      }),
      expected,
      JSON.stringify({ stage, promotion, app, database, cancelled })
    );
  }
});

test('ai-gateway deploys with each scheduled release and its promotion waits for the gate', () => {
  const stageAiGateway = production.jobs['stage-ai-gateway'];
  assert.equal(stageAiGateway.needs, 'check-changes');
  assert.match(stageAiGateway.if, /should_deploy == 'true'/);
  assert.equal(stageAiGateway.with.target_environment, 'production');
  assert.equal(stageAiGateway.with.vercel_project_id_var, 'VERCEL_PROJECT_ID_AI_GATEWAY');
  assert.equal(stageAiGateway.with.source_sha, '${{ needs.check-changes.outputs.target_sha }}');
  assert.equal(
    stageAiGateway.secrets.VERCEL_PROJECT_TOKEN,
    '${{ secrets.VERCEL_TOKEN_AI_GATEWAY }}'
  );

  const promoteAiGateway = production.jobs['promote-ai-gateway'];
  assert.deepEqual(promoteAiGateway.needs, ['stage-ai-gateway', 'db-gate']);
  assert.deepEqual(promoteAiGateway.with, {
    deployment_url: '${{ needs.stage-ai-gateway.outputs.deployment_url }}',
    axiom_annotation_dataset: 'vercel',
    axiom_expected_project: 'kilocode-ai-gateway',
  });
  assert.equal(
    promoteAiGateway.secrets.AXIOM_ANNOTATION_TOKEN,
    '${{ secrets.AXIOM_ANNOTATION_TOKEN }}'
  );

  const deployAiGateway = staging.jobs['deploy-ai-gateway'];
  assert.equal(deployAiGateway.needs, 'check-changes');
  assert.equal(deployAiGateway.with.target_environment, 'staging');
  assert.equal(deployAiGateway.with.vercel_project_id_var, 'VERCEL_PROJECT_ID_AI_GATEWAY');
  assert.equal(deployAiGateway.with.source_sha, '${{ needs.check-changes.outputs.target_sha }}');
  assert.equal(
    deployAiGateway.secrets.VERCEL_PROJECT_TOKEN,
    '${{ secrets.VERCEL_TOKEN_AI_GATEWAY }}'
  );

  // Neither pipeline's Workers read anything the Vercel deploys produce, so both
  // start with the gate and the matrix lookup rather than with those deploys.
  // record-deployment below still requires the Vercel legs and the Worker deploy.
  for (const [name, deployment] of [
    ['production', production],
    ['staging', staging],
  ]) {
    assert.deepEqual(
      [...deployment.jobs['deploy-workers'].needs].sort(),
      ['check-changes', 'db-gate', 'detect-workers'],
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

test('one database gate per deployment checks out, installs and migrates once', () => {
  const dbGateInstall =
    "pnpm install --frozen-lockfile --filter '@kilocode/db...' --filter kilocode-monorepo";
  // The deploy gate narrows its install to the workspace set the CI drizzle
  // check already proves: the probe and drizzle-kit both resolve there.
  const ciDrizzleInstall = ci.jobs['drizzle-check'].steps.find(
    step => step.name === 'Install dependencies'
  ).run;
  assert.equal(dbGateInstall, ciDrizzleInstall);

  for (const [name, deployment, startupStep, migrateStep, environment] of [
    [
      'production',
      production,
      'Check production DB startup path',
      'Run Drizzle migrations',
      'production',
    ],
    ['staging', staging, 'Check staging DB startup path', 'Run Drizzle migrations', 'staging'],
  ]) {
    const dbJobs = Object.keys(deployment.jobs).filter(
      job => !deployment.jobs[job].uses && deployment.jobs[job].env?.POSTGRES_URL
    );
    assert.deepEqual(dbJobs, ['db-gate'], `${name} must gate the database with one job`);

    const job = deployment.jobs['db-gate'];
    assert.equal(job.environment, environment);
    assert.equal(job.env.POSTGRES_URL, '${{ secrets.POSTGRES_URL }}');
    assert.equal(job.env.DATABASE_CA, '${{ secrets.DATABASE_CA }}');

    const steps = job.steps;
    assert.equal(steps.filter(step => step.uses?.startsWith('useblacksmith/checkout@')).length, 1);
    assert.equal(steps.filter(step => step.run === dbGateInstall).length, 1);
    const checkout = steps.find(step => step.uses?.startsWith('useblacksmith/checkout@'));
    assert.equal(checkout.with.ref, '${{ needs.check-changes.outputs.target_sha }}');
    // The job installs two workspaces and migrates; it never builds apps/web, so
    // it must not pay for the LFS objects only the web build reads.
    assert.equal(checkout.with.lfs, undefined, `${name} db-gate checkout must skip LFS`);

    const startupIndex = steps.findIndex(step => step.name === startupStep);
    const migrateIndex = steps.findIndex(step => step.name === migrateStep);
    const installIndex = steps.findIndex(step => step.run === dbGateInstall);
    assert.ok(installIndex < startupIndex && startupIndex < migrateIndex);
    assert.match(steps[startupIndex].run, /scripts\/check-production-db-startup\.ts/);
    assert.equal(steps[migrateIndex].run, 'NODE_ENV=production pnpm run drizzle migrate');
    assert.equal(steps[migrateIndex].if, undefined);
  }

  assert.equal(production.jobs['db-gate']['timeout-minutes'], 45);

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
  // The staging Vercel deploys start with the SHA lookup and reach the staging
  // target on their own: a custom environment cannot hold the traffic switch
  // until the gate finishes, so they run beside it. The Worker deploy and the
  // release record below keep the gate, so a failed migration still stops them.
  for (const job of ['deploy-app', 'deploy-ai-gateway']) {
    assert.equal(staging.jobs[job].needs, 'check-changes', `${job} must start beside db-gate`);
  }
  // Production names the gate result explicitly so a skipped gate cannot let the
  // Worker deploy run ahead of the migrations; staging relies on the default
  // needs-success behaviour for the same gate.
  for (const job of ['deploy-workers', 'record-deployment']) {
    assert.match(production.jobs[job].if, /needs\.db-gate\.result == 'success'/);
  }
  assert.match(staging.jobs['record-deployment'].if, /needs\.db-gate\.result == 'success'/);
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
    for (const job of [
      'deploy-manual',
      'deploy-changed',
      'deploy-session-ingest',
      'deploy-cloud-agent-after-session-ingest',
      'deploy-uts',
      'deploy-uts-feed-after-uts',
    ]) {
      installRuns.push(
        ...workers.jobs[job].steps.filter(step => (step.run ?? '').includes('pnpm install'))
      );
    }
    assert.equal(installRuns.length, 6);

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
    ['deploy-session-ingest', 'services/session-ingest'],
    ['deploy-cloud-agent-after-session-ingest', 'services/cloud-agent-next'],
    ['deploy-uts', 'services/uts'],
    ['deploy-uts-feed-after-uts', 'services/uts-feed'],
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
  assert.equal(
    missing.if,
    "inputs.worker == '' && inputs.worker_matrix == '' && inputs.base_sha == ''"
  );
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
    ['deploy-session-ingest', 'Deploy to Cloudflare Workers', 'deploy'],
    ['deploy-cloud-agent-after-session-ingest', 'Deploy cloud-agent-next', 'deploy-cloud-agent'],
    ['deploy-uts', 'Deploy uts', 'deploy'],
    ['deploy-uts-feed-after-uts', 'Deploy uts-feed', 'deploy'],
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

  const ingest = workers.jobs['deploy-session-ingest'];
  assert.equal(ingest.needs, undefined);
  assert.equal(
    ingest.if,
    "github.repository == 'Kilo-Org/cloud' && inputs.deploy_cloud_agent_after_session_ingest == 'true' && vars.DEPLOY_TOKEN_SOURCE != 'sts'"
  );
  assert.equal(ingest.environment, '${{ inputs.target_environment }}');
  assert.equal(ingest['timeout-minutes'], 25);

  const ordered = workers.jobs['deploy-cloud-agent-after-session-ingest'];
  assert.deepEqual([ordered.needs].flat(), ['deploy-session-ingest']);
  assert.match(ordered.if, /deploy_cloud_agent_after_session_ingest == 'true'/);
  assert.match(ordered.if, /needs\.deploy-session-ingest\.result == 'success'/);
  assert.equal(ordered.environment, '${{ inputs.target_environment }}');

  // The order is a job dependency, so no job holds a runner while it waits: no
  // step reads the run's jobs or sleeps.
  for (const [name, job] of Object.entries(workers.jobs)) {
    for (const step of job.steps) {
      assert.doesNotMatch(step.name ?? '', /Wait for session-ingest/, name);
      assert.doesNotMatch(step.run ?? '', /actions\/runs\/.*\/jobs|sleep \d/, name);
    }
  }

  const prepare = ordered.steps.findIndex(step => step.id === 'runtime');
  const deploy = ordered.steps.findIndex(step => step.name === 'Deploy cloud-agent-next');
  assert.ok(prepare >= 0 && prepare < deploy);

  // A source SHA may not define `predeploy`; an unguarded call fails the deploy.
  const guardedPredeploy =
    'if [ "$(jq -r \'.scripts.predeploy // empty\' package.json)" != "" ]; then pnpm run predeploy; fi\n';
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

  const filter = (changed, ordered, utsOrdered = 'false') =>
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

  const mint = workers.jobs['deploy-uts'];
  assert.equal(mint.needs, undefined);
  assert.equal(
    mint.if,
    "github.repository == 'Kilo-Org/cloud' && inputs.deploy_uts_feed_after_uts == 'true' && vars.DEPLOY_TOKEN_SOURCE != 'sts'"
  );
  assert.equal(mint.environment, '${{ inputs.target_environment }}');

  const feed = workers.jobs['deploy-uts-feed-after-uts'];
  assert.deepEqual([feed.needs].flat(), ['deploy-uts']);
  assert.match(feed.if, /deploy_uts_feed_after_uts == 'true'/);
  assert.match(feed.if, /needs\.deploy-uts\.result == 'success'/);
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
    'for argument in "$@"; do',
    '  printf \'%s\\n\' "$argument" >> "$ARGV_LOG"',
    'done',
    'if [ "$1" = deploy ]; then',
    '  printf \'%s\\n\' "$DEPLOY_OUTPUT"',
    'fi',
    'exit 0',
    '',
  ].join('\n');

  // Reads one step of a loaded workflow by its name.
  const namedStep = (document, name) => {
    const steps = Object.values(document.jobs).flatMap(job => job.steps ?? []);
    const step = steps.find(candidate => candidate.name === name);
    assert.ok(step, `the workflow must define a step named ${name}`);
    return { env: step.env ?? {}, run: step.run };
  };

  // Applies the runner expression substitution with the supplied values.
  const substituteExpressions = (text, values) =>
    text.replace(/\$\{\{\s*([^{}]*?)\s*\}\}/g, (_, expression) => {
      assert.ok(expression in values, `the test supplies no value for ${expression}`);
      return values[expression];
    });

  // Runs a step the way the runner does: bash -e, a stub vercel first on PATH,
  // the substituted env, and a temporary GITHUB_OUTPUT.
  const runStep = ({ document, name, values, deployOutput }) => {
    const step = namedStep(document, name);
    const directory = mkdtempSync(join(tmpdir(), 'vercel-step-'));
    try {
      const bin = join(directory, 'bin');
      const runnerTemp = join(directory, 'runner-temp');
      const argvLog = join(directory, 'argv');
      const githubOutput = join(directory, 'github-output');
      mkdirSync(bin);
      mkdirSync(runnerTemp);
      writeFileSync(argvLog, '');
      writeFileSync(githubOutput, '');
      writeFileSync(join(bin, 'vercel'), VERCEL_STUB, { mode: 0o755 });
      const substitutions = {
        'runner.temp': runnerTemp,
        'steps.vercel-cli-cache.outputs.cache-hit': 'false',
        ...values,
      };
      const env = {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        ARGV_LOG: argvLog,
        DEPLOY_OUTPUT: deployOutput ?? '',
        GITHUB_OUTPUT: githubOutput,
        RUNNER_TEMP: runnerTemp,
      };
      for (const [key, value] of Object.entries(step.env)) {
        env[key] = substituteExpressions(value, substitutions);
      }
      const result = spawnSync(
        'bash',
        ['-e', '-c', substituteExpressions(step.run, substitutions)],
        {
          cwd: directory,
          encoding: 'utf8',
          env,
        }
      );
      return {
        status: result.status,
        stderr: result.stderr,
        argv: readFileSync(argvLog, 'utf8').split('\n').filter(Boolean),
        output: readFileSync(githubOutput, 'utf8'),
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

    const promote = workflow('promote-vercel-deployment');
    const probeUrl = `https://probe.vercel.app"; touch ${marker}; echo "`;
    const promoted = runStep({
      document: promote,
      name: 'Promote Vercel deployment',
      values: {
        'inputs.deployment_url': probeUrl,
        'secrets.VERCEL_TOKEN': 'probe-token',
      },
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
    assert.ok(
      promoted.argv.includes('--token=probe-token'),
      'the token arrives as its own argv element'
    );
    assert.ok(promoted.argv.includes('--scope=kilocode'), 'the scope stays on the command');

    const stage = workflow('stage-vercel-deployment');
    const stageValues = {
      'secrets.VERCEL_PROJECT_TOKEN': 'probe-token',
      'inputs.source_sha || github.sha': 'a'.repeat(40),
    };

    const staged = runStep({
      document: stage,
      name: 'Stage Vercel deployment',
      values: stageValues,
      deployOutput: 'Vercel CLI 59.5.0\nhttps://probe-deployment.vercel.app',
    });
    assert.equal(staged.status, 0, staged.stderr);
    assert.equal(staged.output, 'deployment_url=https://probe-deployment.vercel.app\n');
    // The gate reads this meta back from whatever deployment is live, so every
    // staged deployment records the commit it built.
    const meta = staged.argv.indexOf('-m');
    assert.ok(meta >= 0, `the stage step stamps the commit: ${staged.argv.join(' | ')}`);
    assert.equal(staged.argv[meta + 1], `kiloCommitSha=${'a'.repeat(40)}`);

    const rejected = runStep({
      document: stage,
      name: 'Stage Vercel deployment',
      values: stageValues,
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
      values: stageValues,
      deployOutput: 'https://probe.vercel.app$(id)',
    });
    assert.notEqual(substituted.status, 0, 'the stage step accepts only a single https host');
    assert.equal(substituted.output, '');
  } finally {
    rmSync(markerDirectory, { recursive: true, force: true });
  }
});

// The STS deploy-token twins (services/sts/README.md, "Cloudflare deploy tokens"): the repository
// variable DEPLOY_TOKEN_SOURCE runs each deploy job (unset or `secret`) or its `-sts` twin (`sts`).
test('only the Worker deploy calls may hold an OIDC token in a deploy workflow', () => {
  // Each deploy-workers call carries id-token as the ceiling of its called jobs, of which only the
  // `-sts` twins request it (see the STS twin tests below); their tokens name deploy-workers.yml.
  // Detection calls the same workflow, and GitHub checks every job in it, so the ceiling is needed
  // even though the matrix-only call skips those jobs.
  for (const [name, deployment] of [
    ['production', production],
    ['staging', staging],
  ]) {
    assert.equal(deployment.permissions['id-token'], undefined, `${name} workflow-level block`);
    const minting = Object.entries(deployment.jobs)
      .filter(([, job]) => job.permissions?.['id-token'] !== undefined)
      .map(([id, job]) => [id, job.permissions['id-token']]);
    assert.deepEqual(
      minting.sort(),
      [
        ['deploy-workers', 'write'],
        ['detect-workers', 'write'],
      ].sort(),
      `${name} jobs with id-token`
    );
    // Both calls must grant what every job of the called workflow requests, even
    // the jobs a detection-only call skips: GitHub validates the whole workflow.
    for (const id of ['detect-workers', 'deploy-workers']) {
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
  [workers, 'deploy-session-ingest'],
  [workers, 'deploy-cloud-agent-after-session-ingest'],
  [workers, 'deploy-uts'],
  [workers, 'deploy-uts-feed-after-uts'],
  [runtimePublish, 'publish'],
];
const STS_ONLY_STEPS = new Set([
  'Check DEPLOY_TOKEN_SOURCE',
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
  if (copy.needs !== undefined) copy.needs = copy.needs.replace(/-sts$/, '');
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
      return mapped;
    });
  return copy;
}

test('each STS twin is its deploy job plus only the token steps', () => {
  for (const [file, id] of STS_TWINS) {
    const job = file.jobs[id];
    const twin = file.jobs[`${id}-sts`];
    assert.ok(twin, `${id} has an STS twin`);
    const legacy = structuredClone(job);
    delete legacy.if;
    delete legacy.permissions;
    assert.deepEqual(asSecretJob(twin), legacy, `${id}-sts must stay in step with ${id}`);
    // The same condition, with the switch flipped and the ordered predecessor's twin.
    assert.match(job.if, / && \s*vars\.DEPLOY_TOKEN_SOURCE != 'sts'$/, `${id} condition`);
    assert.equal(
      twin.if.replace("vars.DEPLOY_TOKEN_SOURCE == 'sts'", "vars.DEPLOY_TOKEN_SOURCE != 'sts'"),
      job.if.replace(/(deploy-session-ingest|deploy-uts)\.result/, '$1-sts.result'),
      `${id}-sts condition`
    );
  }
});

test('only the STS twins hold an OIDC token, and none reads the stored deploy secrets', () => {
  const twins = [
    ...STS_TWINS.map(([file, id]) => [file, `${id}-sts`]),
    [mcpCatalog, 'catalog-index-sts'],
  ];
  for (const file of [workers, runtimePublish, mcpCatalog]) {
    assert.equal(file.permissions['id-token'], undefined, 'no workflow-level id-token');
    for (const [id, job] of Object.entries(file.jobs)) {
      const sts = twins.some(([twinFile, twinId]) => twinFile === file && twinId === id);
      assert.equal(job.permissions?.['id-token'], sts ? 'write' : undefined, `${id} id-token`);
      const text = JSON.stringify(job);
      if (sts) {
        assert.doesNotMatch(text, STORED_DEPLOY_SECRET, `${id} reads no stored deploy secret`);
        assert.match(job.if, /vars\.DEPLOY_TOKEN_SOURCE == 'sts'$/, `${id} runs only on sts`);
      } else if (STORED_DEPLOY_SECRET.test(text)) {
        // P2-9: a stored deploy secret sits only in a job that `sts` skips.
        assert.match(job.if, /vars\.DEPLOY_TOKEN_SOURCE != 'sts'$/, `${id} is skipped on sts`);
      }
    }
  }
  for (const [file, id] of twins) {
    const steps = file.jobs[id].steps;
    const names = steps.map(step => step.name);
    assert.equal(names[0], 'Check DEPLOY_TOKEN_SOURCE', `${id} checks the exact value first`);
    assert.match(steps[0].run, /\[\[ \$DEPLOY_TOKEN_SOURCE != sts \]\]/);
    const mint = steps.findIndex(step => step.id === 'sts');
    assert.equal(steps[mint].run, 'bash scripts/ci/sts-deploy-token.sh mint', id);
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
    assert.equal(revoke.run, 'bash scripts/ci/sts-deploy-token.sh revoke "$TOKEN_ID"');
    assert.equal(revoke.env.STS_ENVIRONMENT, steps[mint].env.STS_ENVIRONMENT);
  }
  // Every Worker deploy step of a twin runs after the inherit step, which rewrites the config the
  // deploy reads.
  for (const [file, id] of STS_TWINS.filter(([file]) => file === workers)) {
    const steps = file.jobs[`${id}-sts`].steps;
    const inherit = steps.findIndex(step => step.name === 'Inherit Secrets Store bindings');
    assert.ok(inherit > 0, `${id}-sts inherits its Secrets Store bindings`);
    steps.forEach((step, index) => {
      if (step.uses?.startsWith('cloudflare/wrangler-action@') || step.run === 'pnpm run deploy') {
        assert.ok(index > inherit, `${id}-sts: ${step.name} deploys after the inherit step`);
      }
    });
  }
});

test('cloud-agent-next mints its deploy token after the runtime handoff wait', () => {
  // The preparation waits up to 45 minutes (HANDOFF_WAIT_MS) for the runtime handoff; a 1-hour
  // token minted before it could expire before the deploy and its retry.
  for (const id of [
    'deploy-manual-sts',
    'deploy-changed-sts',
    'deploy-cloud-agent-after-session-ingest-sts',
  ]) {
    const steps = workers.jobs[id].steps;
    const at = predicate => steps.findIndex(predicate);
    const runtimeMint = at(step => step.id === 'sts_runtime');
    const r2 = at(step => step.id === 'r2');
    const handoff = at(step => step.id === 'runtime');
    const runtimeRevoke = at(step => step.name === 'Revoke the runtime token');
    const deployMint = at(step => step.id === 'sts');
    assert.ok(
      runtimeMint >= 0 && runtimeMint < r2 && r2 < handoff && handoff < runtimeRevoke,
      `${id}: the runtime token serves the handoff wait alone`
    );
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
  const publisher = runtimePublish.jobs['publish-sts'].steps.find(step => step.id === 'r2');
  assert.equal(
    publisher.env.RUNTIME_R2_PERMISSION,
    'object-read-write',
    'only the publisher writes'
  );
});

test('the STS twins name the right STS for each target environment', () => {
  for (const [file, id] of STS_TWINS.filter(([file]) => file === workers)) {
    const mint = file.jobs[`${id}-sts`].steps.find(step => step.id === 'sts');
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

/** The deployable Workers deploy-workers.yml discovers, with their production and staging names. */
function deployableWorkers() {
  const detect = workers.jobs['detect-changes'].steps.find(step => step.id === 'set-matrix').run;
  const excluded = [
    ...detect
      .slice(detect.indexOf('EXCLUDED=('), detect.indexOf(')\n', detect.indexOf('EXCLUDED=(')))
      .matchAll(/^\s+(services\/[a-z0-9-]+)/gm),
  ].map(match => match[1]);
  assert.ok(excluded.includes('services/migration-proxy'), 'the exclusion list was read');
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
    ['ci-deploy-cloud', deployable.map(worker => worker.production)],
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

/** Zone ids of the zones deploy-workers.yml routes to (CLOUDFLARE_DEPLOY_PINS, production). */
const ROUTE_ZONE_IDS = {
  'kiloapps.io': '9f7103cbcadbe93a052c120f231e8507',
  'kiloapps.ai': '1417bcc629d528e478b1da6615ea3799',
};

test('every zone route a production Worker deploys is in ci-deploy-cloud zones and intended routes', () => {
  const policy = load(
    readFileSync(new URL('../services/sts/policy/ci-deploy-cloud.yaml', import.meta.url), 'utf8')
  );
  const [grant] = policy.dynamic;
  const routes = deployableWorkers().flatMap(({ config }) =>
    [...(config.routes ?? []), ...(config.route === undefined ? [] : [config.route])].filter(
      route => typeof route === 'string' || route.custom_domain !== true
    )
  );
  assert.ok(routes.length > 0, 'zone routes were read');
  for (const route of routes) {
    const pattern = typeof route === 'string' ? route : route.pattern;
    const zone = typeof route === 'string' ? undefined : route.zone_name;
    assert.ok(zone, `${pattern} names its zone`);
    assert.ok(grant.intendedRoutes.includes(pattern), `${pattern} is an intended route`);
    assert.ok(ROUTE_ZONE_IDS[zone], `${zone} (${pattern}) has a known zone id`);
    assert.ok(grant.zones.includes(ROUTE_ZONE_IDS[zone]), `${zone} (${pattern}) is a policy zone`);
  }
});

const WORKER_DEPLOY_JOBS = [
  'deploy-manual',
  'deploy-changed',
  'deploy-session-ingest',
  'deploy-cloud-agent-after-session-ingest',
  'deploy-uts',
  'deploy-uts-feed-after-uts',
].flatMap(id => [id, `${id}-sts`]);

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
    assert.match(gate.run, /--worker "/, id);
    assert.match(gate.run, /--environment "\$DEPLOY_ENVIRONMENT"/, id);
    assert.match(gate.run, /--args "\$WRANGLER_DEPLOY_ARGS"/, id);
    assert.doesNotMatch(gate.run, /--sha/, `${id} needs no commit to read the live tag`);
    assert.equal(gate.env.DEPLOY_ENVIRONMENT, '${{ inputs.target_environment }}', id);
    assert.equal(gate.env.GH_TOKEN, undefined, `${id} reads no GitHub state`);
    // The live read uses the token that deploys, so no new grant is needed.
    assert.equal(
      gate.env.CLOUDFLARE_API_TOKEN,
      id.endsWith('-sts')
        ? '${{ steps.sts.outputs.token }}'
        : '${{ secrets.CLOUDFLARE_API_TOKEN }}',
      `${id} reads the live version with the deploy token`
    );
    assert.ok(
      gate.env.WRANGLER_DEPLOY_ARGS.includes('inputs.target_environment'),
      `${id} hashes the environment's config`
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

test('a Vercel app stages only when its own build inputs changed', () => {
  assert.equal(
    gate.on.workflow_call.outputs.deploy_app.value,
    '${{ jobs.check.outputs.deploy_app }}'
  );
  assert.equal(
    gate.on.workflow_call.outputs.deploy_ai_gateway.value,
    '${{ jobs.check.outputs.deploy_ai_gateway }}'
  );
  assert.equal(gate.jobs.check.outputs.deploy_app, '${{ steps.vercel.outputs.app }}');
  assert.equal(gate.jobs.check.outputs.deploy_ai_gateway, '${{ steps.vercel.outputs.ai_gateway }}');

  const step = gate.jobs.check.steps.find(candidate => candidate.id === 'vercel');
  assert.equal(step.if, "steps.changes.outputs.should_deploy == 'true'");
  // The previous state is each app's live deployment, read with the project
  // token the stage job holds; the detector runs from that commit to the target.
  assert.match(step.run, /scripts\/vercel-live-commit\.mjs/);
  assert.match(step.run, /node scripts\/affected-workspaces\.mjs "\$live"/);
  assert.match(step.run, /\.base_valid/);
  assert.match(step.run, /\.full/);
  assert.match(step.run, /grep -Fxq "\$workspace"/);
  assert.match(step.run, /apps\/web/);
  assert.match(step.run, /apps\/ai-gateway/);
  assert.equal(step.env.APP_TOKEN, '${{ secrets.VERCEL_APP_TOKEN }}');
  assert.equal(step.env.AI_GATEWAY_TOKEN, '${{ secrets.VERCEL_AI_GATEWAY_TOKEN }}');
  assert.equal(step.env.TARGET_ENVIRONMENT, '${{ inputs.target_environment }}');
  // Fail open: both apps stage unless the detector names neither.
  assert.match(step.run, /^\s*app=true$/m);
  assert.match(step.run, /^\s*ai_gateway=true$/m);
  // The gate receives the environment and both project tokens, and the callers
  // pass the stage job's own token for each app.
  assert.equal(gate.on.workflow_call.inputs.target_environment.default, 'production');
  assert.equal(gate.on.workflow_call.secrets.VERCEL_APP_TOKEN.required, false);
  assert.equal(gate.on.workflow_call.secrets.VERCEL_AI_GATEWAY_TOKEN.required, false);
  for (const [deployment, environment] of [
    [production, 'production'],
    [staging, 'staging'],
  ]) {
    const call = deployment.jobs['check-changes'];
    assert.equal(call.with.target_environment, environment);
    assert.equal(call.secrets.VERCEL_APP_TOKEN, '${{ secrets.VERCEL_TOKEN_APP }}');
    assert.equal(call.secrets.VERCEL_AI_GATEWAY_TOKEN, '${{ secrets.VERCEL_TOKEN_AI_GATEWAY }}');
  }
  // The detector parses a dependency input with the root dependencies.
  const install = gate.jobs.check.steps.find(
    candidate => candidate.name === 'Install root dependencies'
  );
  assert.equal(
    install.run,
    'pnpm --filter kilocode-monorepo install --frozen-lockfile --ignore-scripts'
  );
  assert.ok(
    gate.jobs.check.steps.indexOf(install) < gate.jobs.check.steps.indexOf(step),
    'the detector runs after its install'
  );
  // The install is off the release's critical path: the SHAs resolve first, and
  // a failed install leaves the app decision on its fail-open default.
  const changes = gate.jobs.check.steps.find(candidate => candidate.id === 'changes');
  assert.ok(
    gate.jobs.check.steps.indexOf(changes) < gate.jobs.check.steps.indexOf(install),
    'the change check runs before any install'
  );
  assert.equal(install['continue-on-error'], true);
  assert.equal(install.if, "steps.changes.outputs.should_deploy == 'true'");
  for (const name of ['Setup pnpm', 'Setup Node.js']) {
    const setup = gate.jobs.check.steps.find(candidate => candidate.name === name);
    assert.equal(setup.if, "steps.changes.outputs.should_deploy == 'true'", name);
  }

  for (const [deployment, legs] of [
    [
      production,
      [
        ['stage-app', 'deploy_app'],
        ['stage-ai-gateway', 'deploy_ai_gateway'],
      ],
    ],
    [
      staging,
      [
        ['deploy-app', 'deploy_app'],
        ['deploy-ai-gateway', 'deploy_ai_gateway'],
      ],
    ],
  ]) {
    for (const [id, output] of legs) {
      const job = deployment.jobs[id];
      assert.equal(job.needs, 'check-changes');
      assert.ok(job.if.includes(`${output} == 'true'`), `${id} gates on ${output}`);
      assert.ok(job.if.includes("should_deploy == 'true'"), `${id} still gates on the release`);
      const condition = job.if.replace(/needs\.([\w-]+)\./g, 'needs["$1"].');
      const evaluate = (shouldDeploy, app) =>
        runInNewContext(condition, {
          github: { repository: 'Kilo-Org/cloud' },
          needs: { 'check-changes': { outputs: { should_deploy: shouldDeploy, [output]: app } } },
        });
      assert.equal(evaluate('true', 'true'), true, id);
      assert.equal(evaluate('true', 'false'), false, `${id} skips an unchanged app`);
      assert.equal(evaluate('false', 'true'), false, id);
      assert.equal(evaluate('true', ''), false, `${id}: an absent output skips nothing else`);
    }
    // The gateway promotion needs its own stage: a skipped stage skips it.
    if (deployment === production) {
      assert.ok(
        production.jobs['promote-ai-gateway'].if.includes(
          "needs.stage-ai-gateway.result == 'success'"
        )
      );
    }
  }
});

test('a skipped Vercel leg still records the release and a failed one does not', () => {
  const run = (job, results, cancelled = false) => {
    const condition = job.if
      .replace(/^\$\{\{|\}\}$/g, '')
      .replace(/needs\.([\w-]+)\./g, 'needs["$1"].');
    const expression = /\b(always|cancelled|failure|success)\(/.test(condition)
      ? condition
      : `success() && (${condition})`;
    const needs = Object.fromEntries(
      job.needs.map(id => [
        id,
        {
          result: results[id] ?? 'success',
          outputs: { should_deploy: results.should_deploy ?? 'true' },
        },
      ])
    );
    return runInNewContext(expression, {
      needs,
      github: { repository: 'Kilo-Org/cloud' },
      cancelled: () => cancelled,
      success: () => Object.values(needs).every(dependency => dependency.result === 'success'),
    });
  };

  const productionRecord = run(production.jobs['record-deployment'], {});
  assert.equal(productionRecord, true, 'a fully deployed release records');
  for (const skipped of [
    { 'stage-app': 'skipped', 'promote-app': 'skipped' },
    { 'stage-ai-gateway': 'skipped', 'promote-ai-gateway': 'skipped' },
    {
      'stage-app': 'skipped',
      'promote-app': 'skipped',
      'stage-ai-gateway': 'skipped',
      'promote-ai-gateway': 'skipped',
    },
  ]) {
    assert.equal(
      run(production.jobs['record-deployment'], skipped),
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
    { 'db-gate': 'failure' },
    { should_deploy: 'false' },
  ]) {
    assert.equal(
      run(production.jobs['record-deployment'], failure),
      false,
      `a failed leg must not record the release: ${JSON.stringify(failure)}`
    );
  }
  assert.equal(run(production.jobs['record-deployment'], {}, true), false, 'a cancelled run');
  assert.equal(
    run(staging.jobs['record-deployment'], { 'deploy-app': 'skipped' }),
    true,
    'staging records a release whose app did not change'
  );
  assert.equal(run(staging.jobs['record-deployment'], { 'deploy-workers': 'failure' }), false);
});

test('the app decision reads each live deployment, and stages what it cannot', () => {
  // The step reads the commit each app actually serves, then runs the selection
  // CI already trusts from that commit to the candidate. A document that names
  // an app keeps its stage; anything else (an unreadable live deployment, an
  // unreadable detector, a widened one) stages the app.
  const step = gate.jobs.check.steps.find(candidate => candidate.id === 'vercel');
  const dir = mkdtempSync(join(tmpdir(), 'vercel-inputs-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'git'),
    '#!/usr/bin/env bash\necho "git $*" >> "$CALLS"\n[ -z "$GIT_FAIL" ] || exit 1\nexit 0\n',
    { mode: 0o755 }
  );
  // The stub stands in for scripts/vercel-live-commit.mjs (its `--project` names
  // the LIVE_<project> variable) and for scripts/affected-workspaces.mjs.
  writeFileSync(
    join(bin, 'node'),
    [
      '#!/usr/bin/env bash',
      'echo "node $*" >> "$CALLS"',
      'case "$1" in',
      '  *vercel-live-commit.mjs*)',
      '    project=""',
      '    while [ $# -gt 0 ]; do',
      '      if [ "$1" = "--project" ]; then project="$2"; fi',
      '      shift',
      '    done',
      '    eval "sha=\\${LIVE_$project:-}"',
      '    [ -n "$sha" ] || exit 3',
      '    printf \'%s\' "$sha"',
      '    ;;',
      '  *)',
      '    [ -n "$AFFECTED" ] || exit 3',
      '    printf \'%s\' "$AFFECTED"',
      '    ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );
  const LIVE = 'c'.repeat(40);
  try {
    const run = (affected, { liveApp = LIVE, liveGateway = LIVE, gitFail = false } = {}) => {
      const output = join(dir, 'output');
      const calls = join(dir, 'calls');
      writeFileSync(output, '');
      writeFileSync(calls, '');
      const result = spawnSync('bash', ['-e', '-c', step.run], {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_WORKSPACE: dir,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: join(dir, 'summary'),
          TARGET_SHA: 'b'.repeat(40),
          TARGET_ENVIRONMENT: 'production',
          APP_PROJECT_ID: 'app',
          AI_GATEWAY_PROJECT_ID: 'ai_gateway',
          APP_TOKEN: 'app-token',
          AI_GATEWAY_TOKEN: 'gateway-token',
          LIVE_app: liveApp,
          LIVE_ai_gateway: liveGateway,
          AFFECTED: affected,
          GIT_FAIL: gitFail ? '1' : '',
          CALLS: calls,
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
        calls: readFileSync(calls, 'utf8').trim().split('\n'),
      };
    };
    const document = (dirs, extra = {}) =>
      JSON.stringify({ base_valid: true, full: false, dirs, ...extra });

    const both = run(document(['apps/web', 'apps/ai-gateway', 'services/sts']));
    assert.deepEqual(both.outputs, { app: 'true', ai_gateway: 'true' });
    // The diff starts at what is live, not at a release record.
    assert.ok(
      both.calls.some(call => call === `node scripts/affected-workspaces.mjs ${LIVE}`),
      both.calls.join(' | ')
    );
    assert.ok(both.calls.some(call => call.startsWith(`git checkout --detach `)));
    assert.ok(
      both.calls.some(
        call => call.includes('vercel-live-commit.mjs') && call.includes('--project app')
      )
    );
    assert.ok(
      both.calls.some(
        call => call.includes('vercel-live-commit.mjs') && call.includes('--project ai_gateway')
      )
    );

    assert.deepEqual(run(document(['apps/web'])).outputs, { app: 'true', ai_gateway: 'false' });
    assert.deepEqual(run(document(['services/sts', 'packages/db'])).outputs, {
      app: 'false',
      ai_gateway: 'false',
    });
    // An app whose live commit is unknown stages, and only it does.
    assert.deepEqual(run(document(['apps/web']), { liveGateway: '' }).outputs, {
      app: 'true',
      ai_gateway: 'true',
    });
    assert.deepEqual(run(document([]), { liveGateway: '' }).outputs, {
      app: 'false',
      ai_gateway: 'true',
    });
    // Fail open: a widened detector, an unreadable base or a broken detector
    // stages both.
    assert.deepEqual(run(document([], { full: true })).outputs, {
      app: 'true',
      ai_gateway: 'true',
    });
    assert.deepEqual(run(document(['apps/web'], { base_valid: false })).outputs, {
      app: 'true',
      ai_gateway: 'true',
    });
    assert.deepEqual(run('').outputs, { app: 'true', ai_gateway: 'true' });
    // Without a candidate checkout there is no diff to attribute.
    assert.deepEqual(run(document(['services/sts']), { gitFail: true }).outputs, {
      app: 'true',
      ai_gateway: 'true',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
