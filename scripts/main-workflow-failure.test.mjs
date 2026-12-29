import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import { load } from 'js-yaml';

function readWorkflow(name) {
  return load(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
}

const workflow = readWorkflow('notify-main-failure');
const job = workflow.jobs.notify;
const failedRun = {
  id: 123,
  name: 'CI',
  conclusion: 'failure',
  event: 'push',
  head_branch: 'main',
  head_repository: { full_name: 'Kilo-Org/cloud' },
  head_sha: '1234567890abcdef1234567890abcdef12345678',
  html_url: 'https://github.com/Kilo-Org/cloud/actions/runs/36890981580',
  actor: { login: 'merge-author' },
  run_attempt: 2,
};
// The mobile release submits on a twice-daily schedule, never on push.
const releaseRun = { ...failedRun, name: 'kilo-app Release', event: 'schedule' };

function shouldNotify(run, mode = '') {
  return (
    workflow.on.workflow_run.workflows.includes(run.name) &&
    runInNewContext(job.if, {
      vars: { CI_DEPLOY_GATE: mode },
      github: {
        ref: 'refs/heads/main',
        repository: 'Kilo-Org/cloud',
        event: { workflow_run: run },
      },
    })
  );
}

test('watches completed main workflows without checkout and with only Actions read access', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_run']);
  assert.deepEqual(workflow.on.workflow_run.types, ['completed']);
  assert.deepEqual(workflow.on.workflow_run.branches, ['main']);
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(job.permissions, { actions: 'read' });
  assert.equal(workflow.concurrency, undefined);
  assert.equal(job['timeout-minutes'], 5);
  assert.ok(job.steps.every(step => step.uses && !step.uses.includes('checkout')));
});

test('covers every push workflow and the scheduled mobile release', () => {
  const directory = new URL('../.github/workflows/', import.meta.url);
  const pushWorkflows = readdirSync(directory)
    .filter(name => /\.ya?ml$/.test(name))
    .map(name => load(readFileSync(new URL(name, directory), 'utf8')))
    .filter(item => item.on?.push)
    .map(item => item.name);
  // The mobile release is scheduled only, and it is watched on purpose: a
  // failed twice-daily store submission must reach Slack. Exact equality keeps
  // the list from drifting in either direction.
  assert.deepEqual(
    [...workflow.on.workflow_run.workflows].sort(),
    [...pushWorkflows, 'kilo-app Release'].sort()
  );
});

test('notifies for the failed mobile release and CI including initial change-detection failures', () => {
  assert.equal(shouldNotify(failedRun), true);
  assert.equal(shouldNotify(releaseRun), true);
  assert.equal(readWorkflow('ci').jobs['notify-main-failure'], undefined);
});

test('notifies for the mobile release only on its scheduled run', () => {
  for (const event of ['workflow_dispatch', 'pull_request', 'workflow_run']) {
    assert.equal(
      shouldNotify({ ...releaseRun, event }),
      false,
      `a ${event} mobile release run must not notify`
    );
  }
  // A scheduled run of any other watched workflow is not a release run.
  assert.equal(shouldNotify({ ...failedRun, event: 'schedule' }), false);
});

test('scheduled Secret Scanning failures notify on canonical main', () => {
  const scan = { ...failedRun, name: 'Secret Scanning', event: 'schedule' };
  assert.equal(shouldNotify(scan), true);
  assert.equal(shouldNotify({ ...scan, event: 'push' }), true);
  assert.equal(shouldNotify({ ...scan, conclusion: 'success' }), false);
  for (const conclusion of ['cancelled', 'timed_out']) {
    const interrupted = { ...scan, conclusion };
    assert.equal(shouldNotify(interrupted), true, conclusion);
    assert.equal(shouldNotify({ ...interrupted, event: 'push' }), false);
    assert.equal(shouldNotify({ ...interrupted, head_branch: 'feature/test' }), false);
    assert.equal(shouldNotify({ ...interrupted, name: 'Sync Non-Secret Env Vars' }), false);
  }
  for (const event of ['pull_request', 'merge_group', 'workflow_dispatch']) {
    assert.equal(shouldNotify({ ...scan, event }), false, event);
  }
  assert.equal(shouldNotify({ ...scan, head_branch: 'feature/test' }), false);
  assert.equal(shouldNotify({ ...scan, head_repository: { full_name: 'fork/cloud' } }), false);
});

for (const conclusion of ['cancelled', 'success', 'skipped', 'neutral', 'timed_out', null]) {
  test(`does not notify for a ${conclusion} CI or mobile release run`, () => {
    assert.equal(shouldNotify({ ...failedRun, conclusion }), false);
    assert.equal(shouldNotify({ ...releaseRun, conclusion }), false);
  });
}

for (const event of ['pull_request', 'workflow_dispatch', 'schedule', 'workflow_run']) {
  test(`does not notify for a CI ${event} run`, () => {
    assert.equal(shouldNotify({ ...failedRun, event }), false);
  });
}

test('does not notify for another branch or repository', () => {
  assert.equal(shouldNotify({ ...failedRun, head_branch: 'feature/test' }), false);
  assert.equal(shouldNotify({ ...failedRun, head_repository: { full_name: 'fork/cloud' } }), false);
});

test('Slack payload uses the failed run metadata and safely serializes special characters', async () => {
  const run = {
    ...failedRun,
    name: 'Release "quoted"\n<test>',
    actor: { login: 'original-actor' },
  };
  let payload;
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  await new AsyncFunction('context', 'core', job.steps[0].with.script)(
    {
      payload: { workflow_run: run },
      serverUrl: 'https://github.com',
      repo: { owner: 'Kilo-Org', repo: 'cloud' },
      sha: 'different-notification-workflow-sha',
      actor: 'different-notification-actor',
    },
    {
      setOutput(name, value) {
        assert.equal(name, 'payload');
        payload = JSON.parse(value);
      },
    }
  );
  assert.equal(payload.text, `bot: ${run.name} failed on main: ${run.html_url}`);
  assert.deepEqual(payload.blocks[0].text, {
    type: 'plain_text',
    text: 'bot: Workflow failed on main',
  });
  assert.deepEqual(payload.blocks[1].text, { type: 'plain_text', text: run.name });
  assert.deepEqual(payload.blocks[2].fields, [
    {
      type: 'mrkdwn',
      text: `*Commit:*\n<https://github.com/Kilo-Org/cloud/commit/${run.head_sha}|1234567>`,
    },
    { type: 'plain_text', text: 'Triggered by: original-actor' },
    { type: 'plain_text', text: 'Attempt: 2' },
  ]);
  assert.equal(payload.blocks[3].text.text, `<${run.html_url}|View failed workflow run>`);
});

test('enforcing CI notifies once for every red conclusion and skips unstarted cancellations', async () => {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const script = new AsyncFunction(
    'context',
    'core',
    'process',
    'github',
    job.steps[0].with.script
  );
  for (const [conclusion, startedJob, expected] of [
    ['failure', null, true],
    ['timed_out', null, true],
    ['startup_failure', null, true],
    ['cancelled', null, false],
    ['cancelled', new Error('HTTP 429'), true],
    ['cancelled', new Error('HTTP 502'), true],
    ['cancelled', { runner_id: 2 }, true],
    ['cancelled', { status: 'in_progress' }, true],
    ['cancelled', { steps: [{ status: 'completed', conclusion: 'cancelled' }] }, true],
    ['cancelled', { steps: [{ started_at: '2026-01-01T00:00:00Z', status: 'queued' }] }, true],
    [
      'cancelled',
      {
        steps: [{ started_at: '2026-01-01T00:00:00Z', status: 'completed', conclusion: 'skipped' }],
      },
      false,
    ],
  ]) {
    const run = { ...failedRun, conclusion };
    assert.equal(shouldNotify(run, 'enforce'), true, conclusion);
    for (const mode of ['', 'shadow', 'off', 'hold'])
      assert.equal(shouldNotify(run, mode), conclusion === 'failure');
    assert.equal(
      shouldNotify({ ...run, name: 'Kilo MCP catalog' }, 'enforce'),
      conclusion === 'failure'
    );
    const outputs = {};
    const repo = { owner: 'Kilo-Org', repo: 'cloud' };
    if (conclusion !== 'failure') {
      await script(
        { payload: { workflow_run: run }, repo },
        { setOutput: () => assert.fail('Only exact enforce can send this notification') },
        { env: { CI_DEPLOY_GATE: 'Enforce' } },
        { paginate: () => assert.fail('Only exact enforce can inspect cancelled jobs') }
      );
    }
    const reads = [];
    const warnings = [];
    await script(
      { payload: { workflow_run: run }, serverUrl: 'https://github.com', repo },
      {
        warning: message => warnings.push(message),
        setOutput: (name, value) => {
          outputs[name] = value;
        },
      },
      { env: { CI_DEPLOY_GATE: 'enforce' } },
      {
        paginate: async (route, params) => {
          reads.push([route, params]);
          if (startedJob instanceof Error) throw startedJob;
          const skipped = { status: 'completed', runner_id: 0, steps: [] };
          return [...Array(100).fill(skipped), { ...skipped, ...startedJob }];
        },
      }
    );
    const lookup = [
      'GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs',
      { ...repo, run_id: run.id, attempt_number: run.run_attempt, per_page: 100 },
    ];
    assert.deepEqual(reads, conclusion === 'cancelled' ? [lookup] : []);
    assert.equal(warnings.length, startedJob instanceof Error ? 1 : 0);
    const delivered = runInNewContext(job.steps[1].if, {
      steps: { payload: { outputs: { payload: '', ...outputs } } },
    });
    assert.equal(delivered, expected, conclusion);
    if (expected) assert.match(JSON.parse(outputs.payload).text, /held until main is green/);
  }
});

test('one completed enforcing CI failure owns the hold page, not the held consumers', async () => {
  const payloadStep = job.steps[0];
  assert.equal(payloadStep.env.CI_DEPLOY_GATE, '${{ vars.CI_DEPLOY_GATE }}');
  assert.equal(job.steps.filter(step => step.uses?.startsWith('slackapi/')).length, 1);
  assert.equal(
    shouldNotify({ ...failedRun, name: 'Kilo MCP catalog', conclusion: 'success' }),
    false
  );
  assert.equal(shouldNotify({ ...releaseRun, conclusion: 'success' }), false);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  for (const [run, mode, held] of [
    [failedRun, 'enforce', true],
    [failedRun, 'shadow', false],
    [failedRun, 'off', false],
    [failedRun, '', false],
    [releaseRun, 'enforce', false],
  ]) {
    assert.equal(shouldNotify(run), true);
    const sent = [];
    await new AsyncFunction('context', 'core', 'process', payloadStep.with.script)(
      {
        payload: { workflow_run: run },
        serverUrl: 'https://github.com',
        repo: { owner: 'Kilo-Org', repo: 'cloud' },
      },
      { setOutput: (_, value) => sent.push(JSON.parse(value)) },
      { env: { CI_DEPLOY_GATE: mode } }
    );
    assert.equal(sent.length, 1);
    const sentence = 'Production deployments are held until main is green.';
    assert.equal(sent[0].text.includes(sentence), held);
    assert.equal(
      sent[0].blocks.some(block => block.text?.text === sentence),
      held
    );
  }
});

test('sends the serialized payload to the CI Slack incoming webhook', () => {
  const slack = job.steps[1];
  assert.match(slack.uses, /^slackapi\/slack-github-action@[a-f0-9]{40}$/);
  assert.equal(slack.with.webhook, '${{ secrets.DEPLOY_NOTIFY_SLACK_WEBHOOK_CI_URL }}');
  assert.equal(slack.with['webhook-type'], 'incoming-webhook');
  assert.equal(slack.with.payload, '${{ steps.payload.outputs.payload }}');
});
