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

test('covers every push workflow and the scheduled mobile release and secret scan', () => {
  const directory = new URL('../.github/workflows/', import.meta.url);
  const pushWorkflows = readdirSync(directory)
    .filter(name => /\.ya?ml$/.test(name))
    .map(name => load(readFileSync(new URL(name, directory), 'utf8')))
    .filter(item => item.on?.push)
    .map(item => item.name);
  // The mobile release and Secret Scanning are scheduled only, and both are
  // watched on purpose: a failed store submission or interrupted history scan
  // must reach Slack. Exact equality keeps the list from drifting.
  assert.deepEqual(
    [...workflow.on.workflow_run.workflows].sort(),
    [...pushWorkflows, 'kilo-app Release', 'Secret Scanning'].sort()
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
  test(`only a cancelled CI push needs further inspection for ${conclusion}`, () => {
    assert.equal(shouldNotify({ ...failedRun, conclusion }), conclusion === 'cancelled');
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

const holdMessage =
  'New production releases are held until main is green. An admitted release can still finish.';

test('cancelled CI with a failed required aggregate notifies in every mode; other starts only in enforce', async () => {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const script = new AsyncFunction(
    'context',
    'core',
    'process',
    'github',
    job.steps[0].with.script
  );
  const skipped = { status: 'completed', conclusion: 'skipped', runner_id: null, steps: [] };
  const checkout = {
    name: 'vercel-firewall-rules / verify',
    status: 'completed',
    conclusion: 'cancelled',
    runner_id: 2,
    steps: [
      {
        name: 'Checkout trusted main verifier',
        status: 'completed',
        conclusion: 'cancelled',
        started_at: '2026-12-29T02:26:51Z',
        completed_at: '2026-12-29T02:34:49Z',
      },
    ],
  };
  const aggregate = {
    name: 'test',
    status: 'completed',
    conclusion: 'failure',
    runner_id: 3,
    steps: [{ name: 'Check test results', status: 'completed', conclusion: 'failure' }],
  };
  const incident = [
    checkout,
    aggregate,
    { ...skipped, name: 'full-tests' },
    { ...skipped, name: 'deploy-gate' },
  ];
  const run = { ...failedRun, conclusion: 'cancelled' };
  const repo = { owner: 'Kilo-Org', repo: 'cloud' };
  const passingTest = { ...aggregate, conclusion: 'success', steps: [] };
  for (const [jobs, expected, totals = []] of [
    [incident, 'always'],
    [[...Array(100).fill(skipped), ...incident], 'always'],
    [[passingTest, { ...aggregate, name: 'typecheck' }], 'always'],
    [[passingTest, { ...aggregate, name: 'lint' }], 'always'],
    [[{ ...aggregate, name: 'test (web)' }], 'enforce'],
    [[checkout, { ...skipped, name: 'test' }], 'enforce'],
    [[{ ...skipped, runner_id: 2 }], 'enforce'],
    [[{ ...skipped, status: 'in_progress' }], 'enforce'],
    [[{ ...skipped, steps: [{ status: 'completed', conclusion: 'cancelled' }] }], 'enforce'],
    [
      [{ ...skipped, steps: [{ started_at: '2026-01-01T00:00:00Z', status: 'queued' }] }],
      'enforce',
    ],
    [[], 'never'],
    [[skipped], 'never'],
    [
      [
        {
          ...skipped,
          steps: [
            { started_at: '2026-01-01T00:00:00Z', status: 'completed', conclusion: 'skipped' },
          ],
        },
      ],
      'never',
    ],
    [new Error('HTTP 429'), 'uncertain'],
    [new Error('HTTP 502'), 'uncertain'],
    [[skipped], 'uncertain', [2]],
    [Array(101).fill(skipped), 'uncertain', [101, 102]],
    [[skipped, { ...skipped, id: 1 }], 'uncertain'],
    [[{ ...skipped, name: 'test', conclusion: null }], 'uncertain'],
    [[{ ...skipped, name: 'typecheck', conclusion: null }], 'uncertain'],
    [[{ ...skipped, name: 'lint', conclusion: null }], 'uncertain'],
  ]) {
    for (const mode of ['', 'shadow', 'off', 'hold', 'Enforce', 'enforce']) {
      assert.equal(shouldNotify(run, mode), true);
      assert.equal(shouldNotify({ ...run, name: 'Kilo MCP catalog' }, mode), false);
      const outputs = [];
      const reads = [];
      const warnings = [];
      await script(
        { payload: { workflow_run: run }, serverUrl: 'https://github.com', repo },
        {
          warning: message => warnings.push(message),
          setOutput: (name, value) => outputs.push([name, value]),
        },
        { env: { CI_DEPLOY_GATE: mode } },
        {
          paginate: async (route, params, map) => {
            reads.push([route, params]);
            if (jobs instanceof Error) throw jobs;
            const rows = jobs.map((item, index) => ({ id: index + 1, name: 'other', ...item }));
            const pages = [rows.slice(0, 100)];
            if (rows.length > 100) pages.push(rows.slice(100));
            return pages.flatMap((data, page) =>
              map({ data: Object.assign(data, { total_count: totals[page] ?? rows.length }) })
            );
          },
        }
      );
      assert.deepEqual(reads, [
        [
          'GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs',
          { ...repo, run_id: run.id, attempt_number: run.run_attempt, per_page: 100 },
        ],
      ]);
      assert.equal(warnings.length, expected === 'uncertain' ? 1 : 0);
      const send =
        expected === 'always' ||
        expected === 'uncertain' ||
        (expected === 'enforce' && mode === 'enforce');
      assert.equal(outputs.length, Number(send), `${mode}: ${expected}`);
      const payload = Object.fromEntries(outputs).payload ?? '';
      assert.equal(
        runInNewContext(job.steps[1].if, { steps: { payload: { outputs: { payload } } } }),
        send
      );
      if (send) assert.equal(JSON.parse(payload).text.includes(holdMessage), mode === 'enforce');
    }
  }
});

test('timeouts and startup failures remain exclusive to enforcing main CI pushes', async () => {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const script = new AsyncFunction('context', 'core', 'process', job.steps[0].with.script);
  for (const conclusion of ['startup_failure', 'timed_out']) {
    const run = { ...failedRun, conclusion };
    for (const mode of ['', 'shadow', 'off', 'hold', 'enforce']) {
      assert.equal(shouldNotify(run, mode), mode === 'enforce');
      assert.equal(shouldNotify({ ...run, name: 'Kilo MCP catalog' }, mode), false);
    }
    for (const mode of ['Enforce', 'enforce']) {
      const sent = [];
      await script(
        { payload: { workflow_run: run }, repo: { owner: 'Kilo-Org', repo: 'cloud' } },
        { setOutput: (_, value) => sent.push(JSON.parse(value)) },
        { env: { CI_DEPLOY_GATE: mode } }
      );
      assert.equal(sent.length, Number(mode === 'enforce'));
      if (sent.length) assert.ok(sent[0].text.includes(holdMessage));
    }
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
    assert.equal(sent[0].text.includes(holdMessage), held);
    assert.equal(
      sent[0].blocks.some(block => block.text?.text === holdMessage),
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
