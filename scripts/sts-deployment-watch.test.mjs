import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { load } from 'js-yaml';

import {
  COVERAGE_PREFIX,
  DEFAULT_WINDOW_MS,
  DEPLOY_OWNER,
  HEALTH_FALLBACK_STEP,
  HEALTH_JOB,
  HEALTH_MARKER_STEP,
  HEALTH_NOTIFY_STEP,
  HEALTH_RECEIPT_PREFIX,
  LEDGER_PREFIX,
  MAX_WINDOW_MS,
  PINNED_STS_SCRIPT_TAG,
  STALE_AFTER_MS,
  KILO_STS_ZONE_ID,
  STS_HOSTNAME,
  STS_SCRIPTS,
  UNEXPECTED_DEPLOY_RUNBOOK,
  WATCH_JOB,
  WATCH_STALE_RUNBOOK,
  WINDOW_OVERLAP_MS,
  buildProductionDeployWorkloadGrants,
  deployJobSpans,
  escapeMrkdwn,
  health,
  healthFailure,
  healthPayload,
  healthReceipt,
  healthReceiptLine,
  integrityFindings,
  isEphemeralStsDeployToken,
  isStale,
  ledgerEntries,
  routeInterceptsHostname,
  routeInterceptsSts,
  runsToCheck,
  scheduledWatermark,
  slackPayload,
  unexpectedDeployments,
  watch,
  windowStart,
} from './sts-deployment-watch.mjs';

const readWorkflow = name =>
  load(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
const watchWorkflow = readWorkflow('sts-deployment-watch');
const healthWorkflow = readWorkflow('sts-deployment-watch-health');
const stsConfig = readFileSync(new URL('../services/sts/wrangler.jsonc', import.meta.url), 'utf8');
const stsReadme = readFileSync(new URL('../services/sts/README.md', import.meta.url), 'utf8');

const NOW = Date.parse('2026-11-27T12:00:00Z');
const SINCE = Date.parse('2026-11-27T11:00:00Z');
const GUARD = "github.repository == 'Kilo-Org/cloud' && github.ref == 'refs/heads/main'";
const LOG_URL = 'https://productionresultssa12.blob.core.windows.net/actions-results/watch-log.txt';
const HEALTH_LOG_URL =
  'https://productionresultssa12.blob.core.windows.net/actions-results/health-log.txt';

const scheduleRow = (over = {}) => ({
  id: 41,
  run_attempt: 1,
  event: 'schedule',
  head_branch: 'main',
  status: 'completed',
  conclusion: 'success',
  run_started_at: '2026-11-27T11:45:00Z',
  ...over,
});
const healthRow = (over = {}) => ({
  id: 51,
  run_attempt: 1,
  event: 'schedule',
  head_branch: 'main',
  status: 'completed',
  conclusion: 'success',
  run_started_at: '2026-11-27T11:40:00Z',
  ...over,
});

function run(path, jobs) {
  return { run: { id: 1, path }, jobs };
}

function job(
  name,
  started,
  completed,
  conclusion = completed ? 'success' : null,
  status = completed ? 'completed' : 'in_progress'
) {
  return {
    name,
    started_at: started,
    completed_at: completed,
    conclusion,
    status,
    html_url: `https://x/${name}`,
  };
}

function deployment(environment, created, id = created, extra = {}) {
  return {
    environment,
    script: STS_SCRIPTS[environment],
    deployment: {
      id,
      created_on: created,
      source: 'wrangler',
      annotations: { 'workers/triggered_by': 'deployment' },
      ...extra,
    },
  };
}

const productionSpans = deployJobSpans(
  [
    run('.github/workflows/deploy-production.yml', [
      job('deploy-workers / Deploy services/sts', '2026-11-27T11:50:00Z', '2026-11-27T11:52:00Z'),
    ]),
  ],
  NOW
);

test('both workflows run on main of the canonical repository with read-only permissions', () => {
  for (const workflow of [watchWorkflow, healthWorkflow]) {
    assert.deepEqual(Object.keys(workflow.on).sort(), ['schedule', 'workflow_dispatch']);
    assert.deepEqual(workflow.permissions, { actions: 'read', contents: 'read' });
  }
  assert.equal(watchWorkflow.jobs.watch.if, GUARD);
  assert.equal(healthWorkflow.jobs.health.if, GUARD);
  assert.deepEqual(healthWorkflow.concurrency, {
    group: 'sts-deployment-watch-health',
    'cancel-in-progress': false,
  });

  const steps = watchWorkflow.jobs.watch.steps;
  const check = steps.find(item => item.id === 'watch');
  assert.equal(check.run, 'node scripts/sts-deployment-watch.mjs watch');
  assert.equal(check.name, 'Compare STS deployments with deploy jobs');
  assert.equal(check.env.CLOUDFLARE_TOKEN, '${{ secrets.STS_WATCH_CLOUDFLARE_TOKEN }}');
  assert.deepEqual(steps.map(step => step.if).filter(Boolean), [
    "steps.watch.outputs.payload != ''",
  ]);

  const healthSteps = healthWorkflow.jobs.health.steps;
  const healthCheck = healthSteps.find(item => item.id === 'health');
  assert.equal(healthCheck.run, 'node scripts/sts-deployment-watch.mjs health');
  assert.equal(healthCheck.env.CLOUDFLARE_TOKEN, undefined);
  const primary = healthSteps.find(step => step.name === HEALTH_NOTIFY_STEP);
  assert.equal(primary.if, "(success() || failure()) && steps.health.outputs.notify == 'true'");
  assert.equal(primary.with.payload, '${{ steps.health.outputs.payload }}');
  // The script writes its own receipt on failure too, so no inline fallback may read or write one.
  assert.deepEqual(
    healthSteps.map(step => step.name),
    [
      'Checkout code',
      'Check the last successful watch run',
      HEALTH_NOTIFY_STEP,
      'Notify Slack of a check that could not start',
    ]
  );
});

test('watches the live production STS script and the retired sts-staging name', () => {
  assert.match(stsConfig, /^ {2}"name": "sts",$/m);
  assert.doesNotMatch(stsConfig, /"name": "sts-staging",/);
  assert.deepEqual(STS_SCRIPTS, { production: 'sts', staging: 'sts-staging' });
});

test('the runbook links name headings that services/sts/README.md has', () => {
  const anchor = heading =>
    heading
      .toLowerCase()
      .replace(/[^\w\s-]/g, '')
      .trim()
      .replace(/\s+/g, '-');
  for (const [heading, url] of [
    ['Unexpected STS deployment (runbook)', UNEXPECTED_DEPLOY_RUNBOOK],
    ['STS deployment watch stale (runbook)', WATCH_STALE_RUNBOOK],
  ]) {
    assert.ok(stsReadme.includes(`### ${heading}`), `README heading "${heading}"`);
    assert.equal(new URL(url).hash, `#${anchor(heading)}`, `anchor for "${heading}"`);
    assert.ok(url.startsWith('https://github.com/Kilo-Org/cloud/blob/main/'), url);
  }
  assert.match(
    DEPLOY_OWNER,
    /`deploy-production\.yml` \(policy `ci-deploy-sts`\), a production `deploy-workers\.yml` dispatch/
  );
  assert.match(DEPLOY_OWNER, /production pin from `worker-version-deploy\.yml`/);
});

test('opens the window at the previous automatic success, and names a clamp', () => {
  assert.deepEqual(windowStart(NOW, null), {
    since: NOW - DEFAULT_WINDOW_MS,
    clamped: false,
    clampReason: null,
    floor: NOW - MAX_WINDOW_MS,
  });
  assert.deepEqual(windowStart(NOW, NOW - 900_000), {
    since: NOW - 900_000 - WINDOW_OVERLAP_MS,
    clamped: false,
    clampReason: null,
    floor: NOW - MAX_WINDOW_MS,
  });
  const stale = NOW - 30 * 24 * 3600_000;
  assert.equal(windowStart(NOW, stale).clampReason, 'old-success');
  assert.equal(
    windowStart(NOW, stale, { lastCheckStartedAt: NOW - 6 * 24 * 3600_000 }).clamped,
    false
  );
  assert.equal(windowStart(NOW, null, { exhausted: true }).clampReason, 'exhausted');
  assert.equal(windowStart(NOW, null, { exhausted: true }).since, NOW - MAX_WINDOW_MS);
  assert.equal(
    windowStart(NOW, null, {
      exhausted: true,
      workflowCreatedAt: NOW - 2 * 24 * 3600_000,
    }).clampReason,
    'exhausted'
  );
  assert.equal(
    windowStart(NOW, null, {
      exhausted: true,
      workflowCreatedAt: NOW - 3_600_000,
    }).clamped,
    false
  );
  assert.equal(
    windowStart(NOW, null, { workflowCreatedAt: NOW - 2 * 24 * 3600_000 }).clampReason,
    'no-baseline'
  );
  assert.equal(windowStart(NOW, null, { workflowCreatedAt: NOW - 3_600_000 }).clamped, false);
});

test('checks only runs of this repository on main, from a deploy event, updated in the window', () => {
  const base = {
    head_branch: 'main',
    head_repository: { full_name: 'Kilo-Org/cloud' },
    event: 'push',
  };
  const runs = [
    { ...base, id: 1, updated_at: '2026-11-27T10:00:00Z' },
    { ...base, id: 2, updated_at: '2026-11-27T10:59:00Z' },
    { ...base, id: 3, updated_at: '2026-11-27T11:30:00Z' },
    { ...base, id: 4, updated_at: '2026-11-27T11:30:00Z', head_branch: 'feature' },
    {
      ...base,
      id: 5,
      updated_at: '2026-11-27T11:30:00Z',
      head_repository: { full_name: 'fork/cloud' },
    },
    { ...base, id: 6, updated_at: '2026-11-27T11:30:00Z', event: 'pull_request' },
    { ...base, id: 7, updated_at: '2026-11-27T11:30:00Z', event: 'workflow_dispatch' },
  ];
  assert.deepEqual(
    runsToCheck(runs, SINCE, 'Kilo-Org/cloud').map(item => item.id),
    [2, 3, 7]
  );
});

test('a wrangler deployment inside an STS deploy job of its environment is expected', () => {
  const spans = deployJobSpans(
    [
      run('.github/workflows/deploy-production.yml', [
        job('deploy-workers / Deploy services/sts', '2026-11-27T11:50:00Z', '2026-11-27T11:52:00Z'),
      ]),
    ],
    NOW
  );
  assert.deepEqual(
    unexpectedDeployments([deployment('production', '2026-11-27T11:51:00Z')], spans, SINCE),
    []
  );
});

const pinWorkflow = '.github/workflows/worker-version-deploy.yml';
const pinRun = {
  id: 731,
  path: pinWorkflow,
  run_attempt: 7,
  status: 'completed',
  created_at: '2026-11-25T09:00:00Z',
  run_started_at: '2026-11-27T11:50:00Z',
  event: 'workflow_dispatch',
  head_branch: 'main',
  head_repository: { full_name: 'Kilo-Org/cloud' },
  updated_at: '2026-11-27T11:52:00Z',
  html_url: 'https://github.com/Kilo-Org/cloud/actions/runs/731',
};
const pinAttempt = `${pinRun.id}:${pinRun.run_attempt}`;
const pinAttemptUrl = `${pinRun.html_url}/attempts/${pinRun.run_attempt}`;
const pinDeploymentId = '01234567-89ab-4def-89ab-0123456789ab';
const pinnedJob = readWorkflow('deploy-sts').jobs.deploy;
const pinDeployStep = pinnedJob.steps.find(step => step.id === 'pin');
const pinStep = pinnedJob.steps.find(step => step.name.startsWith('Record STS deployment '));
const pinJob = {
  ...job(
    `deploy-sts / ${pinnedJob.name}`,
    '2026-11-27T11:50:00Z',
    '2026-11-27T11:52:00Z',
    'failure'
  ),
  run_id: pinRun.id,
  run_attempt: pinRun.run_attempt,
  steps: [
    {
      name: pinStep.name.replace('${{ steps.pin.outputs.deployment_id }}', pinDeploymentId),
      conclusion: 'success',
    },
  ],
};
const pinDeployment = (
  environment = 'production',
  id = pinDeploymentId,
  at = '2026-11-27T11:51:00Z'
) =>
  deployment(environment, at, id, {
    annotations: { 'workers/message': `${pinAttemptUrl}: Restore the previous version` },
  });

test('a pin accounts only for the recorded production deployment of its exact workflow job and run', () => {
  assert.equal(pinStep.if, "always() && steps.pin.outputs.deployment_id != ''");
  const spansOf = (run, job) => deployJobSpans([{ run, jobs: [job] }], NOW);
  const spans = spansOf(pinRun, pinJob);
  assert.deepEqual(unexpectedDeployments([pinDeployment()], spans, SINCE), []);
  for (const item of [pinDeployment('staging'), pinDeployment('production', 'unknown-id')]) {
    assert.deepEqual(unexpectedDeployments([item], spans, SINCE), [item]);
  }
  const otherRun = pinDeployment();
  otherRun.deployment.annotations['workers/message'] = `${pinAttemptUrl}0: Different attempt`;
  assert.deepEqual(unexpectedDeployments([otherRun], spans, SINCE), [otherRun]);
  for (const [run, job] of [
    [{ ...pinRun, path: '.github/workflows/deploy-workers.yml' }, pinJob],
    [{ ...pinRun, event: 'schedule' }, pinJob],
    [pinRun, { ...pinJob, name: 'unrelated / Deploy pinned sts' }],
    [pinRun, { ...pinJob, run_id: 732 }],
    [pinRun, { ...pinJob, run_attempt: 8 }],
    [pinRun, { ...pinJob, steps: [] }],
    [pinRun, { ...pinJob, steps: [{ ...pinJob.steps[0], conclusion: 'skipped' }] }],
  ]) {
    assert.deepEqual(unexpectedDeployments([pinDeployment()], spansOf(run, job), SINCE), [
      pinDeployment(),
    ]);
  }
});

test('a deployment no STS deploy job covers, or not made by wrangler deploy, is reported', () => {
  const spans = deployJobSpans(
    [
      run('.github/workflows/deploy-production.yml', [
        job('deploy-workers / Deploy services/sts', '2026-11-27T11:50:00Z', '2026-11-27T11:52:00Z'),
        job(
          'deploy-workers / Deploy services/usage-ingest',
          '2026-11-27T11:30:00Z',
          '2026-11-27T11:32:00Z'
        ),
        job(
          'deploy-workers / Deploy services/sts',
          '2026-11-27T11:20:00Z',
          '2026-11-27T11:22:00Z',
          'skipped'
        ),
      ]),
      run('.github/workflows/ci.yml', [
        job('Deploy services/sts', '2026-11-27T11:10:00Z', '2026-11-27T11:12:00Z'),
      ]),
    ],
    NOW
  );
  const found = unexpectedDeployments(
    [
      deployment('production', '2026-11-27T11:31:00Z', 'during-another-worker'),
      deployment('production', '2026-11-27T11:21:00Z', 'during-skipped-job'),
      deployment('production', '2026-11-27T11:11:00Z', 'from-another-workflow'),
      deployment('production', '2026-11-27T11:55:00Z', 'after-the-margin'),
      deployment('staging', '2026-11-27T11:51:00Z', 'other-environment'),
      deployment('production', '2026-11-27T11:51:00Z', 'rollback-in-span', {
        source: 'dash',
        annotations: { 'workers/triggered_by': 'rollback' },
      }),
      deployment('production', '2026-11-27T11:51:30Z', 'secret-in-span', {
        annotations: { 'workers/triggered_by': 'secret' },
      }),
      deployment('production', '2026-11-27T10:59:00Z', 'before-the-window'),
    ],
    spans,
    SINCE
  );
  assert.deepEqual(
    found.map(item => item.deployment.id),
    [
      'during-another-worker',
      'during-skipped-job',
      'from-another-workflow',
      'after-the-margin',
      'other-environment',
      'rollback-in-span',
      'secret-in-span',
    ]
  );
});

test('a manual Worker deploy of STS covers production only', () => {
  const spans = deployJobSpans(
    [
      run('.github/workflows/deploy-workers.yml', [
        job('Deploy services/sts', '2026-11-27T11:50:00Z', '2026-11-27T11:52:00Z'),
      ]),
    ],
    NOW
  );
  assert.deepEqual(
    unexpectedDeployments([deployment('production', '2026-11-27T11:51:00Z')], spans, SINCE),
    []
  );
  assert.deepEqual(
    unexpectedDeployments(
      [deployment('staging', '2026-11-27T11:51:00Z', 'staging-in-manual-span')],
      spans,
      SINCE
    ).map(item => item.deployment.id),
    ['staging-in-manual-span']
  );
});

test('a deployment listed twice is reported once; an id-less one is never collapsed', () => {
  const twice = deployment('production', '2026-11-27T11:55:00Z', 'same-deployment');
  assert.deepEqual(
    unexpectedDeployments([twice, { ...twice }], productionSpans, SINCE).map(
      item => item.deployment.id
    ),
    ['same-deployment']
  );
  const base = deployment('production', '2026-11-27T11:55:00Z', 'no-id');
  const noId = { ...base, deployment: { ...base.deployment, id: undefined } };
  assert.equal(unexpectedDeployments([noId, { ...noId }], productionSpans, SINCE).length, 2);
});

test('a queued or waiting job, or a finished one that did not run, gives no span', () => {
  const sts = 'deploy-workers / Deploy services/sts';
  const spansOf = jobs =>
    deployJobSpans([run('.github/workflows/deploy-production.yml', jobs)], NOW);
  assert.deepEqual(spansOf([job(sts, '2026-11-27T11:50:00Z', null, null, 'queued')]), []);
  assert.deepEqual(spansOf([job(sts, '2026-11-27T11:50:00Z', null, null, 'waiting')]), []);
  for (const conclusion of ['cancelled', 'skipped', 'timed_out', 'neutral']) {
    assert.deepEqual(
      spansOf([job(sts, '2026-11-27T11:50:00Z', '2026-11-27T11:52:00Z', conclusion)]),
      []
    );
  }
  assert.equal(spansOf([job(sts, '2026-11-27T11:50:00Z', null)]).length, 1);
  assert.equal(
    spansOf([job(sts, '2026-11-27T11:50:00Z', '2026-11-27T11:52:00Z', 'success')]).length,
    1
  );
  assert.equal(
    spansOf([job(sts, '2026-11-27T11:50:00Z', '2026-11-27T11:52:00Z', 'failure')]).length,
    1
  );
});

test('Cloudflare text in the alert carries no Slack markup', () => {
  assert.equal(escapeMrkdwn('<!channel> `x` *b* & _i_'), '&lt;!channel&gt; x b &amp; i');
  const found = unexpectedDeployments(
    [deployment('production', '2026-11-27T11:30:00Z', '<https://evil|click>')],
    productionSpans,
    SINCE
  );
  const text = slackPayload({ found, clamped: false, since: SINCE }, 'https://run').blocks[1].text
    .text;
  assert.doesNotMatch(text, /<https:\/\/evil/);
});

test('the alert names the first action, the deploy owner and its runbook', () => {
  const found = unexpectedDeployments(
    [deployment('production', '2026-11-27T11:30:00Z')],
    productionSpans,
    SINCE
  );
  const payload = JSON.stringify(
    slackPayload({ found, clamped: false, clampReason: null, since: SINCE }, 'https://run')
  );
  assert.match(JSON.parse(payload).text, /^bot: /);
  assert.match(payload, /First action: compare the deployed Worker version and timestamp/);
  assert.match(payload, /contact the STS incident owner immediately if they do not match/);
  assert.match(payload, /Containment is the incident owner's decision/);
  assert.doesNotMatch(payload, /roll the environment's Cloudflare minting token/);
  assert.doesNotMatch(payload, /delete every/);
  assert.ok(payload.includes(UNEXPECTED_DEPLOY_RUNBOOK));
  assert.doesNotMatch(payload, /deploy-bouncer/);
});

test('each clamped reason is stated, with the coverage runbook', () => {
  for (const [reason, pattern] of [
    ['exhausted', /No automatic scheduled success was found in the inspected history/],
    ['no-baseline', /No earlier successful scheduled run exists/],
    ['old-success', /older than 7 days/],
  ]) {
    const payload = JSON.stringify(
      slackPayload({ found: [], clamped: true, clampReason: reason, since: SINCE }, 'https://run')
    );
    assert.match(JSON.parse(payload).text, /^bot: /);
    assert.match(payload, pattern);
    assert.match(payload, /were not checked/);
    assert.ok(payload.includes(WATCH_STALE_RUNBOOK));
  }
});

test('health is stale after 45 minutes without a successful run, counting from creation at first', () => {
  assert.equal(isStale(NOW, NOW - STALE_AFTER_MS + 1, 0), false);
  assert.equal(isStale(NOW, NOW - STALE_AFTER_MS - 1, 0), true);
  assert.equal(isStale(NOW, null, NOW - 10 * 60_000), false);
  assert.equal(isStale(NOW, null, NOW - STALE_AFTER_MS - 1), true);
});

test('the health page says what to do and links its runbook', () => {
  const stale = healthPayload(
    { reason: 'stale', workflowUrl: 'https://gh/workflows/sts-deployment-watch.yml' },
    'https://gh/run'
  );
  assert.match(stale.text, /^bot: /);
  assert.match(stale.text, /First action: open the newest failed watch run/);
  assert.match(stale.text, /next automatic scheduled run succeeds/);
  assert.ok(stale.text.includes(WATCH_STALE_RUNBOOK));
  const failed = healthPayload({ reason: 'failed' }, 'https://gh/run');
  assert.match(failed.text, /^bot: /);
  assert.match(failed.text, /First action: open this run/);
  assert.ok(failed.text.includes(WATCH_STALE_RUNBOOK));
});

test('a health receipt round-trips and rejects anything but the exact shape', () => {
  const line = `2026-11-27T11:45:00.0000000Z ${healthReceiptLine({ watermark: '41', outcome: 'quiet', verified: true })}`;
  assert.deepEqual(healthReceipt(line), { watermark: '41', outcome: 'quiet', verified: true });
  assert.match(line, new RegExp(`^2026-[^ ]+Z ${HEALTH_RECEIPT_PREFIX}`));
  const prefix = '2026-11-27T11:45:00.0000000Z ';
  for (const bad of [
    `${prefix}${HEALTH_RECEIPT_PREFIX}not json`,
    `${prefix}${HEALTH_RECEIPT_PREFIX}{"watermark":"41","outcome":"quiet"}`,
    `${prefix}${HEALTH_RECEIPT_PREFIX}{"watermark":"41","outcome":"quiet","verified":"true"}`,
    `${prefix}${HEALTH_RECEIPT_PREFIX}{"watermark":"41","outcome":"posted","verified":true}`,
    `${prefix}${HEALTH_RECEIPT_PREFIX}{"watermark":"41","outcome":"quiet","verified":true,"x":1}`,
    `${HEALTH_RECEIPT_PREFIX}{"watermark":"41","outcome":"quiet","verified":true}`,
  ])
    assert.equal(healthReceipt(bad), null, bad);
  assert.deepEqual(healthReceipt(`x\n${line}\r\n`), {
    watermark: '41',
    outcome: 'quiet',
    verified: true,
  });
});

test('the ledger carries acknowledged receipts forward', () => {
  const a = deployment('production', '2026-11-27T11:41:00Z', 'A');
  const b = deployment('production', '2026-11-27T11:55:00Z', 'B');
  const candidates = unexpectedDeployments([a, b], productionSpans, SINCE);
  assert.deepEqual(ledgerEntries(candidates, [candidates[1]]), [
    { key: 'production:A', outcome: 'acknowledged' },
    { key: 'production:B', outcome: 'reported' },
  ]);
});

const ENV = {
  CLOUDFLARE_TOKEN: 'cf',
  GITHUB_TOKEN: 'gh',
  GITHUB_REPOSITORY: 'Kilo-Org/cloud',
  GITHUB_RUN_ID: '9',
};

const GH = { api: 'https://api.github.com/repos/Kilo-Org/cloud', headers: {} };

const ledgerLine = ({ key, outcome }) =>
  `2026-11-27T11:45:00.0000000Z ${LEDGER_PREFIX}${JSON.stringify({ key, outcome })}`;

function stubFetch({
  scheduleRows = [scheduleRow()],
  schedulePages = null,
  staleScheduleRows = [],
  attempt1 = {},
  attempts = {},
  lastRun = scheduleRow(),
  successRows = null,
  currentAttempt = 1,
  previousAttempt = null,
  ledger = [],
  logLines = [],
  coverageLines = [],
  logLocation = LOG_URL,
  logStatus = 200,
  logBytes = null,
  logChunks = null,
  healthRows = [healthRow()],
  healthPages = null,
  staleHealthRows = [],
  healthNotify = 'skipped',
  healthFallback = 'skipped',
  healthMarker = 'skipped',
  healthReceiptLog = null,
  healthAttemptLogs = {},
  healthAttemptSteps = {},
  healthRunReceipts = {},
  healthRunSteps = {},
  cloudflare = () => ({ success: true, result: { deployments: [] } }),
  cloudflareStatus = 200,
  routes = [{ id: 'route-clean', pattern: 'kilo.kiloapps.io/*', script: 'kilo' }],
  dnsRecords = [{ id: 'dns-sts', name: STS_HOSTNAME, type: 'A', proxied: true }],
  dnsPages = null,
  dnsResultInfo = null,
  wafRules = [],
  domains = [{ id: 'dom-sts', hostname: STS_HOSTNAME, service: 'sts' }],
  domainPages = null,
  domainResultInfo = null,
  tokenResultInfo = null,
  scriptTag = PINNED_STS_SCRIPT_TAG,
  scriptList = null,
  tokens = [],
  integrityStatus = {},
  deployRuns = [],
  pinAttempts = {},
  workflowCreatedAt = '2026-11-20T00:00:00Z',
} = {}) {
  const calls = [];
  const requests = [];
  const state = { cancelled: false, healthAttempt: 1, healthRun: null };
  const ledgerText = [...logLines, ...coverageLines, ...ledger.map(ledgerLine)].join('\n');
  const receiptOf = attempt => {
    const byRun = state.healthRun !== null ? healthRunReceipts[state.healthRun] : undefined;
    const receipt =
      byRun !== undefined
        ? byRun
        : attempt in healthAttemptLogs
          ? healthAttemptLogs[attempt]
          : attempt === 1
            ? healthReceiptLog
            : null;
    return receipt ? `2026-11-27T11:40:10.0000000Z ${healthReceiptLine(receipt)}` : '';
  };
  const headers = entries => ({ get: name => entries[name.toLowerCase()] ?? null });
  const filteredRuns = url => /[?&](branch|event|status)=/.test(url);
  const pageOf = url => Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? 1);
  const rowsOfPage = (pages, rows, url) => (pages ? (pages[pageOf(url) - 1] ?? []) : rows);
  const fetchImpl = async (url, init) => {
    calls.push(url);
    requests.push({ url, init });
    const respond = (status, body) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: headers({}),
      json: async () => body,
    });
    const respondText = (status, body, extra = {}) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: headers(extra),
      text: async () => body,
    });
    if (url.includes('api.cloudflare.com')) {
      if (url.includes('/dns_records'))
        return respond(integrityStatus.dns ?? 200, {
          success: true,
          result: dnsPages ? (dnsPages[pageOf(url) - 1] ?? []) : dnsRecords,
          result_info: dnsResultInfo ?? { total_pages: dnsPages ? dnsPages.length : 1 },
        });
      if (url.includes('/rulesets/phases/http_request_firewall_custom/entrypoint'))
        return respond(integrityStatus.waf ?? 200, {
          success: true,
          result: { rules: wafRules },
        });
      if (url.endsWith('/workers/routes'))
        return respond(integrityStatus.routes ?? 200, {
          success: true,
          result: routes,
        });
      if (url.includes('/workers/domains?') || url.endsWith('/workers/domains'))
        return respond(integrityStatus.domains ?? 200, {
          success: true,
          result: domainPages ? (domainPages[pageOf(url) - 1] ?? []) : domains,
          result_info: domainResultInfo ?? {
            total_pages: domainPages ? domainPages.length : 1,
          },
        });
      if (url.includes('/tokens?'))
        return respond(integrityStatus.tokens ?? 200, {
          success: true,
          result: tokens,
          result_info: tokenResultInfo ?? { total_pages: 1 },
        });
      // The script tag comes from the LIST endpoint (one answer for every script), not the
      // single-script download endpoint.
      if (url.endsWith('/workers/scripts'))
        return respond(integrityStatus.script ?? 200, {
          success: true,
          result: scriptList ?? [
            { id: 'kilo', tag: 'other-script-tag' },
            { id: 'sts', tag: scriptTag },
          ],
        });
      return respond(cloudflareStatus, cloudflare(url));
    }
    if (url === logLocation || url === HEALTH_LOG_URL) {
      const text = url === HEALTH_LOG_URL ? receiptOf(state.healthAttempt) : ledgerText;
      if (logChunks !== null && url === logLocation) {
        let index = 0;
        return {
          ok: true,
          status: 200,
          headers: headers({}),
          body: {
            getReader: () => ({
              read: async () =>
                index < logChunks.length
                  ? { done: false, value: logChunks[index++] }
                  : { done: true, value: undefined },
              cancel: async () => {
                state.cancelled = true;
              },
            }),
          },
        };
      }
      return respondText(logStatus, text, logBytes === null ? {} : { 'content-length': logBytes });
    }
    if (url.includes('/actions/jobs/')) {
      const id = Number(url.match(/\/actions\/jobs\/(\d+)\//)?.[1] ?? 0);
      if (id >= 200) state.healthAttempt = id - 200;
      return {
        ok: false,
        status: 302,
        headers: headers({ location: id >= 200 ? HEALTH_LOG_URL : logLocation }),
        text: async () => '',
      };
    }
    if (url.includes('/jobs?')) {
      const attempt = Number(url.match(/\/attempts\/(\d+)\/jobs\?/)?.[1] ?? 1);
      const runId = Number(url.match(/\/actions\/runs\/(\d+)\//)?.[1] ?? 0);
      const pinned = pinAttempts[`${runId}:${attempt}`];
      if (pinned) return respond(200, { jobs: pinned.jobs });
      state.healthRun = runId;
      const override = healthRunSteps[runId] ?? healthAttemptSteps[attempt] ?? {};
      const healthJob = {
        id: 200 + attempt,
        name: HEALTH_JOB,
        steps: [
          { name: HEALTH_NOTIFY_STEP, conclusion: override.notify ?? healthNotify },
          { name: HEALTH_FALLBACK_STEP, conclusion: override.fallback ?? healthFallback },
          { name: HEALTH_MARKER_STEP, conclusion: override.marker ?? healthMarker },
        ],
      };
      const watchJob = { id: 100, name: WATCH_JOB };
      return respond(200, { jobs: [watchJob, healthJob] });
    }
    const pinRef = /\/actions\/runs\/(\d+)\/attempts\/(\d+)$/.exec(url);
    if (pinRef) {
      const key = `${pinRef[1]}:${pinRef[2]}`;
      if (key in pinAttempts) {
        const pinned = pinAttempts[key];
        return pinned ? respond(200, pinned.run) : respond(404, {});
      }
    }
    if (/\/actions\/runs\/9\/attempts\/\d+$/.test(url)) {
      const number = Number(url.split('/').at(-1));
      const earlier = attempts[number] ?? previousAttempt;
      if (!earlier) return respond(404, {});
      return respond(200, earlier);
    }
    if (/\/actions\/runs\/\d+\/attempts\/1$/.test(url)) {
      const id = Number(url.match(/\/actions\/runs\/(\d+)\/attempts\/1$/)[1]);
      if (!attempt1[id]) return respond(404, {});
      return respond(200, attempt1[id]);
    }
    if (/\/actions\/runs\/\d+$/.test(url))
      return respond(200, { id: Number(url.split('/').at(-1)), run_attempt: currentAttempt });
    if (url.includes('sts-deployment-watch-health.yml/runs'))
      return respond(200, {
        workflow_runs: filteredRuns(url)
          ? staleHealthRows
          : rowsOfPage(healthPages, healthRows, url),
      });
    if (url.includes('sts-deployment-watch.yml/runs')) {
      if (filteredRuns(url)) {
        // The watch's own receipt read still uses the filtered listing.
        if (/[?&]event=schedule/.test(url))
          return respond(200, { workflow_runs: staleScheduleRows });
        return respond(200, { workflow_runs: successRows ?? (lastRun ? [lastRun] : []) });
      }
      return respond(200, { workflow_runs: rowsOfPage(schedulePages, scheduleRows, url) });
    }
    if (url.endsWith('/workflows/sts-deployment-watch.yml'))
      return respond(200, { created_at: workflowCreatedAt });
    if (url.includes('/runs?created=')) return respond(200, { workflow_runs: deployRuns });
    throw new Error(`unexpected ${url}`);
  };
  return { fetchImpl, calls, requests, state };
}

test('the scheduled watermark reads the unfiltered history, not a frozen filtered page', async () => {
  const stale = scheduleRow({ id: 44, run_started_at: '2026-12-02T16:21:19Z' });
  const fresh = scheduleRow({ id: 48, run_started_at: '2026-12-02T16:45:36Z' });
  const stub = stubFetch({
    staleScheduleRows: [stale],
    scheduleRows: [
      scheduleRow({ id: 90, event: 'workflow_dispatch' }),
      scheduleRow({ id: 91, head_branch: 'release' }),
      fresh,
      stale,
    ],
  });
  assert.deepEqual(await scheduledWatermark(stub.fetchImpl, GH), {
    id: '48',
    startedAt: '2026-12-02T16:45:36Z',
    rows: 1,
  });
  assert.ok(
    stub.calls.some(url => url.includes('sts-deployment-watch.yml/runs?per_page=100')),
    'the unfiltered listing was not read'
  );
  assert.ok(
    stub.calls.every(url => !url.includes('event=schedule') && !url.includes('branch=main')),
    'the frozen filtered listing was read'
  );
});

test('a full first page of unrelated runs is paged to the scheduled success', async () => {
  const dispatch = Array.from({ length: 100 }, (_, index) =>
    scheduleRow({
      id: 1000 + index,
      event: 'workflow_dispatch',
      run_started_at: '2026-11-27T11:50:00Z',
    })
  );
  const success = scheduleRow({ id: 48, run_started_at: '2026-11-27T11:45:00Z' });
  const stub = stubFetch({
    schedulePages: [dispatch, [success]],
    cloudflare: deploymentsOf([
      deployment('production', '2026-11-27T11:41:00Z', 'after-baseline').deployment,
      deployment('production', '2026-11-27T11:30:00Z', 'before-baseline').deployment,
    ]),
  });
  assert.deepEqual(await scheduledWatermark(stub.fetchImpl, GH), {
    id: '48',
    startedAt: '2026-11-27T11:45:00Z',
    rows: 1,
  });
  assert.ok(
    stub.calls.some(url => url.includes('page=2')),
    'the second page was not read'
  );
  // The baseline from page 2 opens the window; the older deployment stays outside it.
  const result = await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
  assert.equal(result.found, '1');
  assert.match(result.payload, /after-baseline/);
  assert.doesNotMatch(result.payload, /before-baseline/);
});

test('a queued run that started after a newer-created page still supplies the baseline', async () => {
  // The listing is ordered by creation: the first page's rows were created later but started
  // before the old floor, while the success on page 2 was created earlier and started after it.
  const queued = Array.from({ length: 100 }, (_, index) =>
    scheduleRow({
      id: 3000 + index,
      event: 'workflow_dispatch',
      created_at: '2026-11-19T00:00:00Z',
      run_started_at: '2026-11-19T01:00:00Z',
    })
  );
  const success = scheduleRow({
    id: 48,
    created_at: '2026-11-18T00:00:00Z',
    run_started_at: '2026-11-27T11:45:00Z',
  });
  const stub = stubFetch({ schedulePages: [queued, [success]] });
  assert.deepEqual(await scheduledWatermark(stub.fetchImpl, GH), {
    id: '48',
    startedAt: '2026-11-27T11:45:00Z',
    rows: 1,
  });
  assert.ok(
    stub.calls.some(url => url.includes('page=2')),
    'the second page was not read'
  );
});

test('the page bound reports unknown while a short history reports none', async () => {
  const rows = Array.from({ length: 100 }, (_, index) =>
    scheduleRow({ id: 2000 + index, event: 'workflow_dispatch' })
  );
  const truncated = stubFetch({ schedulePages: Array.from({ length: 30 }, () => rows) });
  assert.deepEqual(await scheduledWatermark(truncated.fetchImpl, GH), {
    exhausted: true,
    rows: 0,
  });
  const result = await watch({ env: ENV, fetch: truncated.fetchImpl, now: NOW });
  assert.equal(result.clamped, 'true');
  // A short page of non-scheduled runs is the whole history, so it is genuinely empty.
  const absent = stubFetch({ scheduleRows: [scheduleRow({ event: 'workflow_dispatch' })] });
  assert.deepEqual(await scheduledWatermark(absent.fetchImpl, GH), { none: true });
});

const deploymentsOf =
  (production, staging = []) =>
  url => ({
    success: true,
    result: { deployments: url.endsWith('/sts/deployments') ? production : staging },
  });

/**
 * Cloudflare script answers by script name: `{ deployments }` is a 200 list, `json` is an exact 200
 * body, and an answer with a `status` is that failure. A script missing from the map answers 404.
 */
const scriptsOf = (stub, answers) => (url, init) => {
  const script = /\/workers\/scripts\/([^/]+)\/deployments$/.exec(url)?.[1];
  if (script === undefined) return stub.fetchImpl(url, init);
  const answer = answers[script];
  const status = answer === undefined ? 404 : (answer.status ?? 200);
  return Promise.resolve({
    ok: status === 200,
    status,
    json: async () => {
      if (status !== 200) return { success: false };
      if ('json' in answer) return answer.json;
      return { success: true, result: { deployments: answer.deployments } };
    },
  });
};

test('a 200 with a null body rejects instead of skipping the deployment envelope', async () => {
  for (const script of ['sts', 'sts-staging']) {
    const answers = {
      sts: { deployments: [] },
      'sts-staging': { deployments: [] },
      [script]: { json: null },
    };
    await assert.rejects(
      watch({ env: ENV, fetch: scriptsOf(stubFetch(), answers), now: NOW }),
      new RegExp(`Cloudflare deployments of ${script} could not be read`)
    );
  }
});

test('a 404 on the retired sts-staging script counts as zero deployments', async () => {
  const result = await watch({
    env: ENV,
    fetch: scriptsOf(stubFetch(), { sts: { deployments: [] } }),
    now: NOW,
  });
  assert.equal(result.found, '0');
});

test('watch reads no deploy run when no deployment falls inside the window', async () => {
  const outside = deployment('production', '2026-11-27T10:00:00Z', 'before-the-window');
  const quiet = stubFetch({ cloudflare: deploymentsOf([outside.deployment]) });
  assert.equal((await watch({ env: ENV, fetch: quiet.fetchImpl, now: NOW })).found, '0');
  assert.ok(quiet.calls.every(url => !url.includes('/runs?created=')));
  const inside = deployment('production', '2026-11-27T11:51:00Z', 'inside-the-window');
  const busy = stubFetch({ cloudflare: deploymentsOf([inside.deployment]) });
  assert.equal((await watch({ env: ENV, fetch: busy.fetchImpl, now: NOW })).found, '1');
  assert.ok(busy.calls.some(url => url.includes('/runs?created=')));
});

test('a deployment on a recreated sts-staging Worker is reported and ledger-deduplicated', async () => {
  const staging = deployment('staging', '2026-11-27T11:51:00Z', 'recreated-staging');
  const answers = {
    sts: { deployments: [] },
    'sts-staging': { deployments: [staging.deployment] },
  };
  const result = await watch({
    env: ENV,
    fetch: scriptsOf(stubFetch(), answers),
    now: NOW,
  });
  assert.equal(result.found, '1');
  assert.match(result.payload, /sts-staging/);
  assert.match(result.payload, /recreated-staging/);
  // A staging ledger receipt from that check suppresses it on the next poll.
  const next = stubFetch({
    ledger: [{ key: 'staging:recreated-staging', outcome: 'reported' }],
  });
  assert.equal((await watch({ env: ENV, fetch: scriptsOf(next, answers), now: NOW })).found, '0');
});

test('a 404 on production sts still rejects the watch', async () => {
  await assert.rejects(
    watch({
      env: ENV,
      fetch: scriptsOf(stubFetch(), { 'sts-staging': { deployments: [] } }),
      now: NOW,
    }),
    /workers\/scripts\/sts\/deployments answered 404/
  );
});

test('a non-404 failure on sts-staging still rejects the watch', async () => {
  await assert.rejects(
    watch({
      env: ENV,
      fetch: scriptsOf(stubFetch(), {
        sts: { deployments: [] },
        'sts-staging': { status: 403 },
      }),
      now: NOW,
    }),
    /workers\/scripts\/sts-staging\/deployments answered 403/
  );
});

test('watch finds a fresh pin attempt on an old run and still reports unrelated deployments', async () => {
  const expected = pinDeployment().deployment;
  const other = pinDeployment('production', 'different-id-same-run-url').deployment;
  const stub = stubFetch({
    scheduleRows: [scheduleRow({ run_started_at: '2026-11-27T11:50:00Z' })],
    pinAttempts: { [pinAttempt]: { run: pinRun, jobs: [pinJob] } },
    cloudflare: deploymentsOf([expected, other]),
  });
  const result = await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
  assert.equal(result.found, '1');
  assert.match(result.payload, /different-id-same-run-url/);
  assert.doesNotMatch(result.payload, new RegExp(pinDeploymentId));
  const path = `/actions/runs/${pinRun.id}/attempts/${pinRun.run_attempt}`;
  assert.equal(stub.calls.filter(url => url.endsWith(path)).length, 1);
  assert.equal(stub.calls.filter(url => url.includes(`${path}/jobs?`)).length, 1);
  assert.ok(stub.calls.every(url => !url.includes('worker-version-deploy.yml/runs?created=')));
});

test('watch only looks up canonical attempt references and a missing attempt still alerts', async () => {
  const missing = pinDeployment('production', 'missing-pin-attempt').deployment;
  const spoofed = pinDeployment('production', 'off-repo-pin').deployment;
  spoofed.annotations['workers/message'] =
    `${pinAttemptUrl.replace('Kilo-Org/', 'fake-org/')}: untrusted`;
  const stub = stubFetch({
    pinAttempts: { [pinAttempt]: null },
    cloudflare: deploymentsOf([missing, spoofed]),
  });
  const result = await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
  assert.equal(result.found, '2');
  assert.equal(stub.calls.filter(url => url.includes(`/actions/runs/${pinRun.id}/`)).length, 1);
  assert.ok(stub.calls.every(url => !url.includes('fake-org')));
});

test('watch gives a running STS pin one poll for its exact receipt, then checks or alerts', async t => {
  const at = '2026-11-27T11:59:00Z';
  const expected = pinDeployment('production', pinDeploymentId, at).deployment;
  const running = { ...pinRun, status: 'in_progress', updated_at: at };
  const runningJob = {
    ...pinJob,
    status: 'in_progress',
    conclusion: null,
    completed_at: null,
    steps: [{ name: pinDeployStep.name, started_at: at, status: 'in_progress' }],
  };
  const log = t.mock.method(console, 'log', () => {});
  const check = async ({ run = running, job = runningJob, ledger = [], now = NOW } = {}) => {
    const stub = stubFetch({
      ledger,
      pinAttempts: { [pinAttempt]: { run, jobs: [job] } },
      cloudflare: deploymentsOf([expected]),
    });
    return watch({ env: ENV, fetch: stub.fetchImpl, now });
  };
  assert.equal((await check()).payload, undefined);
  const pending = log.mock.calls.find(call => call.arguments[0].startsWith(LEDGER_PREFIX));
  const entry = JSON.parse(pending.arguments[0].slice(LEDGER_PREFIX.length));
  assert.deepEqual(entry, { key: `production:${pinDeploymentId}`, outcome: 'pending' });
  assert.equal((await check({ ledger: [entry], now: NOW + 30_000 })).found, '1');
  assert.equal((await check({ now: NOW + 15 * 60_000 })).found, '1');
  assert.equal((await check({ run: pinRun })).found, '1');
  assert.equal((await check({ job: { ...runningJob, steps: [] } })).found, '1');
  assert.equal(
    (await check({ job: { ...runningJob, name: 'deploy / Deploy pinned uts' } })).found,
    '1'
  );
  const completedJob = { ...pinJob, completed_at: '2026-11-27T12:00:30Z' };
  assert.equal((await check({ run: pinRun, job: completedJob, ledger: [entry] })).found, '0');
});

test('the watch opens from the automatic attempt, even on a rerun row', async () => {
  const stub = stubFetch({
    scheduleRows: [
      scheduleRow({
        id: 41,
        run_attempt: 2,
        conclusion: 'success',
        run_started_at: '2026-12-01T00:00:00Z',
      }),
    ],
    attempt1: { 41: { conclusion: 'success', run_started_at: '2026-11-27T11:45:00Z' } },
    cloudflare: deploymentsOf([
      deployment('production', '2026-11-27T11:41:00Z', 'in-the-automatic-window').deployment,
    ]),
  });
  assert.equal((await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW })).found, '1');
  assert.ok(stub.calls.some(url => url.includes('/actions/runs/41/attempts/1')));
});

test('a newer dispatch does not shorten the scheduled window', async () => {
  const stub = stubFetch({
    scheduleRows: [scheduleRow({ id: 41, run_started_at: '2026-11-27T11:45:00Z' })],
    lastRun: scheduleRow({ id: 58, run_started_at: '2026-11-27T11:58:00Z' }),
    cloudflare: deploymentsOf([
      deployment('production', '2026-11-27T11:41:00Z', 'in-the-scheduled-window').deployment,
    ]),
  });
  assert.equal((await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW })).found, '1');
});

test('a rerun cannot supply the scheduled baseline when attempt 1 failed', async () => {
  const stub = stubFetch({
    scheduleRows: [scheduleRow({ id: 41, run_attempt: 2, conclusion: 'success' })],
    attempt1: { 41: { conclusion: 'failure', run_started_at: '2026-11-27T10:00:00Z' } },
  });
  const outputs = await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
  assert.equal(outputs.clamped, 'true');
  assert.match(JSON.parse(outputs.payload).blocks[1].text.text, /inspected history/);
});

test('no scheduled baseline reports the blind interval by workflow age', async () => {
  const old = await watch({
    env: ENV,
    fetch: stubFetch({ scheduleRows: [], lastRun: null, workflowCreatedAt: '2026-11-20T00:00:00Z' })
      .fetchImpl,
    now: NOW,
  });
  assert.equal(old.clamped, 'true');
  assert.match(JSON.parse(old.payload).blocks[1].text.text, /No earlier successful scheduled run/);
  const young = await watch({
    env: ENV,
    fetch: stubFetch({ scheduleRows: [], lastRun: null, workflowCreatedAt: '2026-11-29T00:00:00Z' })
      .fetchImpl,
    now: NOW,
  });
  assert.equal(young.clamped, 'false');
});

test('the newest successful check supplies the receipts, not an older rerun attempt', async () => {
  // The current run is a re-run whose earlier attempt is older than an intervening delivery.
  const stub = stubFetch({
    currentAttempt: 2,
    previousAttempt: {
      id: 9,
      run_attempt: 1,
      conclusion: 'success',
      run_started_at: '2026-11-27T11:50:00Z',
    },
    lastRun: scheduleRow({ id: 42, run_started_at: '2026-11-27T11:58:00Z' }),
    ledger: [{ key: 'production:A', outcome: 'reported' }],
    cloudflare: deploymentsOf([deployment('production', '2026-11-27T11:41:00Z', 'A').deployment]),
  });
  assert.equal((await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW })).found, '0');
  assert.ok(stub.calls.some(url => url.includes('/actions/runs/42/attempts/1/jobs?')));
  assert.ok(!stub.calls.some(url => url.includes('/actions/runs/9/attempts/1/jobs?')));
});

test('a re-run whose earlier attempt is the newest check suppresses from it', async () => {
  const stub = stubFetch({
    currentAttempt: 2,
    previousAttempt: {
      id: 9,
      run_attempt: 1,
      conclusion: 'success',
      run_started_at: '2026-11-27T11:59:30Z',
    },
    lastRun: scheduleRow({ id: 41, run_started_at: '2026-11-27T11:45:00Z' }),
    ledger: [{ key: 'production:A', outcome: 'reported' }],
    cloudflare: deploymentsOf([deployment('production', '2026-11-27T11:41:00Z', 'A').deployment]),
  });
  assert.equal((await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW })).found, '0');
  assert.ok(stub.calls.some(url => url.includes('/actions/runs/9/attempts/1/jobs?')));
});

test('a re-run after a failed attempt covers that attempt window again', async () => {
  const stub = stubFetch({
    currentAttempt: 2,
    previousAttempt: {
      id: 9,
      run_attempt: 1,
      conclusion: 'failure',
      run_started_at: '2026-11-27T11:50:00Z',
    },
    cloudflare: deploymentsOf([
      deployment('production', '2026-11-27T11:50:00Z', 'never-delivered').deployment,
    ]),
  });
  assert.equal((await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW })).found, '1');
});

test('a late rerun of an older run supplies the receipt by its attempt time', async () => {
  const stub = stubFetch({
    successRows: [
      scheduleRow({ id: 50, run_started_at: '2026-11-27T11:50:00Z' }),
      scheduleRow({ id: 41, run_attempt: 2, run_started_at: '2026-11-27T11:59:00Z' }),
    ],
    ledger: [{ key: 'production:A', outcome: 'reported' }],
    cloudflare: deploymentsOf([deployment('production', '2026-11-27T11:41:00Z', 'A').deployment]),
  });
  assert.equal((await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW })).found, '0');
  assert.ok(stub.calls.some(url => url.includes('/actions/runs/41/attempts/2/jobs')));
});

test('a late rerun deep in the row list still supplies the receipt', async () => {
  const rows = Array.from({ length: 7 }, (_, index) =>
    scheduleRow({ id: 60 + index, run_started_at: `2026-11-27T11:${20 + index}:00Z` })
  );
  rows.push(scheduleRow({ id: 41, run_attempt: 2, run_started_at: '2026-11-27T11:59:00Z' }));
  const stub = stubFetch({
    successRows: rows,
    ledger: [{ key: 'production:A', outcome: 'reported' }],
    cloudflare: deploymentsOf([deployment('production', '2026-11-27T11:41:00Z', 'A').deployment]),
  });
  assert.equal((await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW })).found, '0');
  assert.ok(stub.calls.some(url => url.includes('/actions/runs/41/attempts/2/jobs')));
});

test('the receipt removes only deployments it handled, including acknowledged ones', async () => {
  const stub = stubFetch({
    ledger: [
      { key: 'production:reported-before', outcome: 'reported' },
      { key: 'production:acknowledged', outcome: 'acknowledged' },
    ],
    cloudflare: deploymentsOf([
      deployment('production', '2026-11-27T11:50:00Z', 'after-the-check').deployment,
      deployment('production', '2026-11-27T11:41:00Z', 'reported-before').deployment,
      deployment('production', '2026-11-27T11:41:00Z', 'acknowledged').deployment,
      deployment('production', '2026-11-27T11:41:00Z', 'late-discovery').deployment,
    ]),
  });
  const outputs = await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
  assert.equal(outputs.found, '2');
  const text = JSON.parse(outputs.payload).blocks[1].text.text;
  assert.match(text, /after-the-check/);
  assert.match(text, /late-discovery/);
  assert.doesNotMatch(text, /reported-before/);
  assert.doesNotMatch(text, /acknowledged/);
});

test('a quiet run carries the receipt: the run after it still suppresses', async () => {
  const a = deployment('production', '2026-11-27T11:41:00Z', 'A');
  const candidates = unexpectedDeployments([a], productionSpans, SINCE);
  const quiet = ledgerEntries(candidates, []);
  assert.deepEqual(quiet, [{ key: 'production:A', outcome: 'acknowledged' }]);
  const lines = quiet.map(entry => ledgerLine(entry));
  const stub = stubFetch({ logLines: lines, cloudflare: deploymentsOf([a.deployment]) });
  assert.equal((await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW })).found, '0');
});

test('no candidate and no clamp means no receipt I/O at all', async () => {
  const stub = stubFetch();
  assert.equal((await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW })).found, '0');
  assert.ok(!stub.calls.some(url => url.includes('/actions/runs/9')));
  assert.ok(!stub.calls.some(url => url.includes('/actions/jobs/')));
});

test('a receipt read failure never fails the watch', async () => {
  const stub = stubFetch({
    cloudflare: deploymentsOf([deployment('production', '2026-11-27T11:41:00Z', 'A').deployment]),
  });
  const broken = async (url, init) => {
    if (url.endsWith('/actions/runs/9')) throw new Error('github down');
    return stub.fetchImpl(url, init);
  };
  assert.equal((await watch({ env: ENV, fetch: broken, now: NOW })).found, '1');
});

test('the job-log request is manual and the signed Blob gets no authorization', async () => {
  const stub = stubFetch({
    ledger: [{ key: 'production:A', outcome: 'reported' }],
    cloudflare: deploymentsOf([deployment('production', '2026-11-27T11:41:00Z', 'A').deployment]),
  });
  await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
  const api = stub.requests.find(request => request.url.includes('/actions/jobs/100/logs'));
  assert.equal(api.init.redirect, 'manual');
  assert.match(api.init.headers.authorization, /^Bearer /);
  const blob = stub.requests.find(request => request.url === LOG_URL);
  assert.equal(blob.init.headers, undefined);
  assert.equal(blob.init.redirect, 'error');
});

test('a forged ledger line cannot suppress, and a BOM-prefixed real one does', async () => {
  const prefix = `2026-11-27T11:45:00.0000000Z ${LEDGER_PREFIX}`;
  const forged = stubFetch({
    logLines: [
      `${prefix}not json`,
      `${prefix}{"key":"production:A"}`,
      `${prefix}{"key":"other:A","outcome":"reported"}`,
      `${prefix}{"key":"production:A","outcome":"posted"}`,
      `${prefix}{"key":"production:A","outcome":"reported","extra":1}`,
      `${prefix}{"key":"production:A","outcome":"reported"} trailing`,
      `${LEDGER_PREFIX}{"key":"production:A","outcome":"reported"}`,
      `2026-11-27 11:45 ${LEDGER_PREFIX}{"key":"production:A","outcome":"reported"}`,
    ],
    cloudflare: deploymentsOf([deployment('production', '2026-11-27T11:41:00Z', 'A').deployment]),
  });
  assert.equal((await watch({ env: ENV, fetch: forged.fetchImpl, now: NOW })).found, '1');
  const bom = stubFetch({
    logLines: [`\uFEFF${prefix}{"key":"production:A","outcome":"reported"}`],
    cloudflare: deploymentsOf([deployment('production', '2026-11-27T11:41:00Z', 'A').deployment]),
  });
  assert.equal((await watch({ env: ENV, fetch: bom.fetchImpl, now: NOW })).found, '0');
});

test('an off-host or missing log repeats the overlap instead of skipping', async () => {
  for (const options of [{ logLocation: 'https://evil.example.com/log.txt' }, { logStatus: 404 }]) {
    const stub = stubFetch({
      ...options,
      ledger: [{ key: 'production:A', outcome: 'reported' }],
      cloudflare: deploymentsOf([deployment('production', '2026-11-27T11:41:00Z', 'A').deployment]),
    });
    assert.equal((await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW })).found, '1');
    assert.ok(!stub.calls.some(url => url.includes('evil.example.com')));
  }
});

test('an oversized log body is cancelled even without a content-length', async () => {
  const chunk = Buffer.alloc(3 * 1024 * 1024, 0x20);
  const stub = stubFetch({
    logChunks: [chunk, chunk],
    cloudflare: deploymentsOf([deployment('production', '2026-11-27T11:41:00Z', 'A').deployment]),
  });
  assert.equal((await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW })).found, '1');
  assert.equal(stub.state.cancelled, true);
});

test('watch fails, so the next run repeats its window, when it cannot check', async () => {
  await assert.rejects(
    watch({
      env: ENV,
      fetch: stubFetch({ cloudflare: () => ({ success: false, errors: [] }) }).fetchImpl,
      now: NOW,
    }),
    /could not be read/
  );
  await assert.rejects(
    watch({ env: ENV, fetch: stubFetch({ cloudflareStatus: 403 }).fetchImpl, now: NOW }),
    /answered 403/
  );
  await assert.rejects(
    watch({ env: { ...ENV, CLOUDFLARE_TOKEN: '' }, fetch: stubFetch().fetchImpl, now: NOW }),
    /CLOUDFLARE_TOKEN is not set/
  );
});

test('the health receipt chain reads the unfiltered listing, not a frozen filtered page', async () => {
  const stub = stubFetch({
    scheduleRows: [scheduleRow({ run_started_at: '2026-11-27T10:00:00Z' })],
    staleHealthRows: [],
    healthRows: [healthRow({ id: 59, run_started_at: '2026-11-27T11:55:00Z' })],
    healthRunReceipts: { 59: { watermark: '41', outcome: 'quiet', verified: true } },
  });
  const outputs = await health({ env: ENV, fetch: stub.fetchImpl, now: NOW });
  assert.equal(outputs.notify, 'false');
  assert.equal(outputs.alreadyPaged, 'true');
  assert.ok(
    stub.calls.some(url => url.includes('sts-deployment-watch-health.yml/runs?per_page=100')),
    'the unfiltered listing was not read'
  );
  assert.ok(
    stub.calls.every(
      url =>
        !url.includes('sts-deployment-watch-health.yml/runs?status=') &&
        !url.includes('sts-deployment-watch-health.yml/runs?branch=')
    ),
    'the frozen filtered listing was read'
  );
});

test('a delivered rerun sixth by creation is read before the receipt cutoff', async () => {
  const rows = [
    healthRow({ id: 51, run_started_at: '2026-11-27T11:40:00Z' }),
    healthRow({ id: 52, run_started_at: '2026-11-27T11:41:00Z' }),
    healthRow({ id: 53, run_started_at: '2026-11-27T11:42:00Z' }),
    healthRow({ id: 54, run_started_at: '2026-11-27T11:43:00Z' }),
    healthRow({ id: 55, run_started_at: '2026-11-27T11:44:00Z' }),
    healthRow({ id: 56, run_attempt: 2, run_started_at: '2026-11-27T11:59:00Z' }),
  ];
  const stub = stubFetch({
    scheduleRows: [scheduleRow({ id: 41, run_started_at: '2026-11-27T10:00:00Z' })],
    healthRows: rows,
    healthRunReceipts: { 56: { watermark: '41', outcome: 'quiet', verified: true } },
  });
  const outputs = await health({ env: ENV, fetch: stub.fetchImpl, now: NOW });
  assert.equal(outputs.notify, 'false');
  assert.equal(outputs.alreadyPaged, 'true');
  assert.ok(stub.calls.some(url => url.includes('/actions/runs/56/attempts/2/jobs?')));
});

test('a manual health run on main supplies its delivered receipt', async () => {
  const stub = stubFetch({
    scheduleRows: [scheduleRow({ run_started_at: '2026-11-27T10:00:00Z' })],
    healthRows: [
      healthRow({
        id: 60,
        event: 'workflow_dispatch',
        run_started_at: '2026-11-27T11:55:00Z',
      }),
    ],
    healthRunReceipts: { 60: { watermark: '41', outcome: 'quiet', verified: true } },
  });
  const outputs = await health({ env: ENV, fetch: stub.fetchImpl, now: NOW });
  assert.equal(outputs.notify, 'false');
  assert.equal(outputs.alreadyPaged, 'true');
});

test('health is quiet only with a proved page or a verified quiet receipt', async () => {
  const cases = [
    [
      {
        healthReceiptLog: { watermark: '41', outcome: 'paged', verified: true },
        healthNotify: 'success',
      },
      'false',
    ],
    [
      {
        healthReceiptLog: { watermark: '41', outcome: 'paged', verified: true },
        healthNotify: 'failure',
      },
      'true',
    ],
    [{ healthReceiptLog: { watermark: '41', outcome: 'quiet', verified: true } }, 'false'],
    [{ healthReceiptLog: { watermark: '41', outcome: 'quiet', verified: false } }, 'true'],
    [
      {
        healthReceiptLog: { watermark: '40', outcome: 'paged', verified: true },
        healthNotify: 'success',
      },
      'true',
    ],
    [{ healthReceiptLog: null }, 'true'],
  ];
  for (const [options, notify] of cases) {
    const stub = stubFetch({
      scheduleRows: [scheduleRow({ run_started_at: '2026-11-27T10:00:00Z' })],
      ...options,
    });
    const outputs = await health({ env: ENV, fetch: stub.fetchImpl, now: NOW });
    assert.equal(outputs.notify, notify, JSON.stringify(options));
    assert.equal(outputs.alreadyPaged, notify === 'false' ? 'true' : 'false');
  }
});

test('health is armed when fresh and pages once when the automatic success is old', async () => {
  const fresh = stubFetch();
  assert.deepEqual(await health({ env: ENV, fetch: fresh.fetchImpl, now: NOW }), {
    stale: 'false',
    notify: 'false',
    alreadyPaged: 'false',
  });
  // An automatic success decides on its own: the workflow's creation time is not read.
  assert.ok(fresh.calls.every(url => !url.endsWith('/workflows/sts-deployment-watch.yml')));
  const stale = stubFetch({
    scheduleRows: [scheduleRow({ run_started_at: '2026-11-27T10:00:00Z' })],
  });
  assert.deepEqual(await health({ env: ENV, fetch: stale.fetchImpl, now: NOW }), {
    stale: 'true',
    notify: 'true',
    alreadyPaged: 'false',
  });
});

test('three stale runs page once, and a healthy run re-arms the next episode', async () => {
  const stale = scheduleRow({ run_started_at: '2026-11-27T10:00:00Z' });
  const sequence = [
    { healthReceiptLog: null },
    {
      healthReceiptLog: { watermark: '41', outcome: 'paged', verified: true },
      healthNotify: 'success',
    },
    { healthReceiptLog: { watermark: '41', outcome: 'quiet', verified: true } },
  ];
  const pages = [];
  for (const options of sequence) {
    const stub = stubFetch({ scheduleRows: [stale], ...options });
    pages.push((await health({ env: ENV, fetch: stub.fetchImpl, now: NOW })).notify);
  }
  assert.deepEqual(pages, ['true', 'false', 'false']);
  const armed = await health({ env: ENV, fetch: stubFetch().fetchImpl, now: NOW });
  assert.deepEqual(armed, { stale: 'false', notify: 'false', alreadyPaged: 'false' });
  const next = await health({
    env: ENV,
    fetch: stubFetch({
      scheduleRows: [stale],
      healthReceiptLog: { watermark: '41', outcome: 'armed', verified: false },
    }).fetchImpl,
    now: NOW,
  });
  assert.equal(next.notify, 'true');
});

test('a health re-run reads its own earlier attempt', async () => {
  const stub = stubFetch({
    scheduleRows: [scheduleRow({ run_started_at: '2026-11-27T10:00:00Z' })],
    currentAttempt: 2,
    previousAttempt: {
      id: 9,
      run_attempt: 1,
      conclusion: 'success',
      run_started_at: '2026-11-27T11:58:00Z',
    },
    healthReceiptLog: { watermark: '41', outcome: 'paged', verified: true },
    healthNotify: 'success',
  });
  assert.equal((await health({ env: ENV, fetch: stub.fetchImpl, now: NOW })).notify, 'false');
  assert.ok(stub.calls.some(url => url.includes('/actions/runs/9/attempts/1/jobs?')));
});

test('an in-progress rerun row keeps its completed attempt 1 as the baseline', async () => {
  const stub = stubFetch({
    scheduleRows: [
      scheduleRow({ id: 41, run_attempt: 2, status: 'in_progress', conclusion: null }),
    ],
    attempt1: { 41: { conclusion: 'success', run_started_at: '2026-11-27T11:45:00Z' } },
    cloudflare: deploymentsOf([
      deployment('production', '2026-11-27T11:41:00Z', 'in-the-window').deployment,
    ]),
  });
  assert.equal((await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW })).found, '1');
});

test('an in-progress first attempt cannot supply a baseline', async () => {
  const stub = stubFetch({
    scheduleRows: [
      scheduleRow({ id: 41, run_attempt: 1, status: 'in_progress', conclusion: null }),
    ],
  });
  assert.equal((await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW })).clamped, 'true');
});

test('one coverage page per blind interval, even across manual checks', async () => {
  const created = '2026-11-20T00:00:00Z';
  const key = `no-baseline:${Date.parse(created)}`;
  const first = await watch({
    env: ENV,
    fetch: stubFetch({ scheduleRows: [], workflowCreatedAt: created }).fetchImpl,
    now: NOW,
  });
  assert.equal(first.clamped, 'true');
  const second = await watch({
    env: ENV,
    fetch: stubFetch({
      scheduleRows: [],
      workflowCreatedAt: created,
      coverageLines: [
        `2026-11-27T11:45:00.0000000Z ${COVERAGE_PREFIX}${JSON.stringify({ key, checkedThrough: NOW })}`,
      ],
    }).fetchImpl,
    now: NOW,
  });
  assert.equal(second.clamped, 'false');
  // The same key without continuity (the check ended before this window opened) pages again.
  const uncovered = await watch({
    env: ENV,
    fetch: stubFetch({
      scheduleRows: [],
      workflowCreatedAt: created,
      coverageLines: [
        `2026-11-27T11:45:00.0000000Z ${COVERAGE_PREFIX}${JSON.stringify({ key, checkedThrough: NOW - 2 * 86_400_000 })}`,
      ],
    }).fetchImpl,
    now: NOW,
  });
  assert.equal(uncovered.clamped, 'true');
});

test('a delivered receipt survives a failed middle attempt', async () => {
  const stub = stubFetch({
    scheduleRows: [scheduleRow({ run_started_at: '2026-11-27T10:00:00Z' })],
    currentAttempt: 3,
    attempts: {
      1: { conclusion: 'success', run_started_at: '2026-11-27T11:40:00Z' },
      2: { conclusion: 'failure', run_started_at: '2026-11-27T11:50:00Z' },
    },
    healthAttemptLogs: { 1: { watermark: '41', outcome: 'paged', verified: true }, 2: null },
    healthAttemptSteps: { 1: { notify: 'success' }, 2: { notify: 'failure' } },
  });
  assert.equal((await health({ env: ENV, fetch: stub.fetchImpl, now: NOW })).notify, 'false');
});

test('an armed newer receipt resets the earlier page', async () => {
  const stub = stubFetch({
    scheduleRows: [scheduleRow({ run_started_at: '2026-11-27T10:00:00Z' })],
    currentAttempt: 3,
    attempts: {
      1: { conclusion: 'success', run_started_at: '2026-11-27T11:40:00Z' },
      2: { conclusion: 'success', run_started_at: '2026-11-27T11:55:00Z' },
    },
    healthAttemptLogs: {
      1: { watermark: '41', outcome: 'paged', verified: true },
      2: { watermark: '41', outcome: 'armed', verified: false },
    },
    healthAttemptSteps: { 1: { notify: 'success' }, 2: { notify: 'skipped' } },
  });
  assert.equal((await health({ env: ENV, fetch: stub.fetchImpl, now: NOW })).notify, 'true');
});

test('a fallback-delivered page holds the chain; three failures page once', async () => {
  const stale = scheduleRow({ run_started_at: '2026-11-27T10:00:00Z' });
  const first = await healthFailure({
    env: ENV,
    fetch: stubFetch({ scheduleRows: [stale], healthReceiptLog: null }).fetchImpl,
  });
  assert.equal(first.notify, 'true');
  const second = await healthFailure({
    env: ENV,
    fetch: stubFetch({
      scheduleRows: [stale],
      healthReceiptLog: { watermark: '41', outcome: 'paged', verified: true },
      healthNotify: 'skipped',
      healthFallback: 'success',
    }).fetchImpl,
  });
  assert.deepEqual(second, { alreadyPaged: 'true' });
  const third = await healthFailure({
    env: ENV,
    fetch: stubFetch({
      scheduleRows: [stale],
      healthReceiptLog: { watermark: '41', outcome: 'quiet', verified: true },
    }).fetchImpl,
  });
  assert.deepEqual(third, { alreadyPaged: 'true' });
});

test('a newly observed scheduled success resets a failed health receipt', async () => {
  const stub = stubFetch({
    scheduleRows: [scheduleRow({ id: 42, run_started_at: '2026-11-27T10:30:00Z' })],
    healthReceiptLog: { watermark: '41', outcome: 'paged', verified: true },
    healthNotify: 'success',
  });
  assert.equal((await healthFailure({ env: ENV, fetch: stub.fetchImpl })).notify, 'true');
});

test('a check that cannot start pages from a static message, with no inline lookup', () => {
  const steps = healthWorkflow.jobs.health.steps;
  assert.ok(!steps.some(step => step.id === 'receipt'), 'the inline receipt step is back');
  assert.ok(!steps.some(step => step.uses?.startsWith('actions/github-script')));
  assert.doesNotMatch(JSON.stringify(steps), /steps\.receipt\b/);
  const startup = steps.find(step => step.name === 'Notify Slack of a check that could not start');
  assert.equal(
    startup.if,
    "failure() && steps.health.outputs.notify == '' && steps.health.outputs.alreadyPaged == ''"
  );
  assert.match(startup.with.payload, /\$\{\{ github\.run_id \}\}/);
  assert.match(startup.with.payload, /sts-deployment-watch-stale-runbook/);
  assert.doesNotMatch(startup.with.payload, /github\.rest|listWorkflowRuns|api\.github/);
});

test('a late armed fourth-by-creation row is chosen before the quiet receipt', async () => {
  const rows = [
    healthRow({ id: 51, run_started_at: '2026-11-27T11:40:00Z' }),
    healthRow({ id: 52, run_started_at: '2026-11-27T11:41:00Z' }),
    healthRow({ id: 53, run_started_at: '2026-11-27T11:42:00Z' }),
    healthRow({ id: 54, run_started_at: '2026-11-27T11:59:00Z' }),
    healthRow({ id: 55, run_started_at: '2026-11-27T11:43:00Z' }),
  ];
  const quiet = { watermark: '41', outcome: 'quiet', verified: true };
  const stub = stubFetch({
    scheduleRows: [scheduleRow({ run_started_at: '2026-11-27T10:00:00Z' })],
    healthRows: rows,
    healthRunReceipts: {
      51: quiet,
      52: quiet,
      53: quiet,
      54: { watermark: '41', outcome: 'armed', verified: false },
      55: quiet,
    },
    healthRunSteps: { 54: { notify: 'skipped' } },
  });
  // Sorting by actual attempt time puts the fourth row first; its armed receipt resets.
  assert.equal((await health({ env: ENV, fetch: stub.fetchImpl, now: NOW })).notify, 'true');
});

test('health skips a cancelled prior run and uses the next completed one', async () => {
  const stub = stubFetch({
    scheduleRows: [scheduleRow({ run_started_at: '2026-11-27T10:00:00Z' })],
    healthRows: [
      healthRow({ id: 52, conclusion: 'cancelled', run_started_at: '2026-11-27T11:50:00Z' }),
      healthRow(),
    ],
    healthReceiptLog: { watermark: '41', outcome: 'paged', verified: true },
    healthNotify: 'success',
  });
  const outputs = await health({ env: ENV, fetch: stub.fetchImpl, now: NOW });
  assert.equal(outputs.notify, 'false');
  assert.ok(!stub.calls.some(url => url.includes('/actions/runs/52/attempts/')));
});

test('an exhausted or unreadable scheduled read uses a verified receipt first', async () => {
  const exhausted = stubFetch({
    scheduleRows: [scheduleRow({ id: 41, run_attempt: 2, conclusion: 'success' })],
    attempt1: { 41: { conclusion: 'failure', run_started_at: '2026-11-27T10:00:00Z' } },
    healthReceiptLog: { watermark: '40', outcome: 'quiet', verified: true },
  });
  // The current watermark is unknown, so the verified quiet receipt still holds the chain.
  assert.equal((await health({ env: ENV, fetch: exhausted.fetchImpl, now: NOW })).notify, 'false');

  const stub = stubFetch({
    healthReceiptLog: { watermark: '41', outcome: 'quiet', verified: true },
  });
  const broken = async (url, init) => {
    if (url.includes('sts-deployment-watch.yml/runs')) throw new Error('scheduled read down');
    return stub.fetchImpl(url, init);
  };
  const failure = await healthFailure({ env: ENV, fetch: broken });
  assert.deepEqual(failure, { alreadyPaged: 'true' });
});

test('health fails closed when scheduled run_started_at is unparseable', async () => {
  const stub = stubFetch({
    scheduleRows: [scheduleRow({ run_started_at: 'not-a-timestamp' })],
    healthRows: [],
  });
  const missingCreatedAt = async (url, init) => {
    if (url.endsWith('/actions/workflows/sts-deployment-watch.yml')) {
      return new Response(JSON.stringify({ id: 1, created_at: '2026-11-26T00:00:00Z' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return stub.fetchImpl(url, init);
  };
  const outputs = await health({ env: ENV, fetch: missingCreatedAt, now: NOW });
  assert.equal(outputs.notify, 'true');
});

test('health fails closed when no scheduled success exists and workflow created_at is absent', async () => {
  const stub = stubFetch({ scheduleRows: [], healthRows: [] });
  const missingCreatedAt = async (url, init) => {
    if (url.endsWith('/actions/workflows/sts-deployment-watch.yml')) {
      return new Response(JSON.stringify({ id: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return stub.fetchImpl(url, init);
  };
  const outputs = await health({ env: ENV, fetch: missingCreatedAt, now: NOW });
  assert.equal(outputs.notify, 'true');
});

test('health failure pages when no verified receipt holds', async () => {
  const stub = stubFetch({
    scheduleRows: [scheduleRow({ run_started_at: '2026-11-27T10:00:00Z' })],
    healthReceiptLog: { watermark: '41', outcome: 'paged', verified: true },
    healthNotify: 'failure',
  });
  const failure = await healthFailure({ env: ENV, fetch: stub.fetchImpl });
  assert.equal(failure.notify, 'true');
  assert.match(JSON.parse(failure.payload).text, /^bot: /);
  assert.match(JSON.parse(failure.payload).text, /actions\/runs\/9/);
});

const TOKEN_ENV = { ...ENV, STS_WATCH_ALLOWED_TOKEN_IDS: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' };
const futureExpiry = '2027-01-01T00:00:00Z';
const ephemeralNotBefore = '2026-11-27T11:55:00Z';
const ephemeralExpiry = '2026-11-27T12:55:00Z';
const validCloudDeployPolicies = [
  {
    effect: 'allow',
    permission_groups: [
      { id: '7e79ec33834341f28dd431ab73884400', name: 'Individual Workers Editor' },
    ],
    resources: {
      'com.cloudflare.api.account.e115e769bcdd4c3d66af59d3332cb394': {
        'com.cloudflare.edge.worker.script.8c6033e858144f09ae5de7b12bab0b3c': '*',
      },
    },
  },
  {
    effect: 'allow',
    permission_groups: [
      { id: '28f4b596e7d643029c524985477ae49a', name: 'Workers Routes Write' },
      { id: 'c8fed203ed3043cba015a93ad1616f1f', name: 'Zone Read' },
    ],
    resources: {
      'com.cloudflare.api.account.zone.9f7103cbcadbe93a052c120f231e8507': '*',
    },
  },
];

test('a route that can intercept sts.kilo-sts.dev is a finding, an unrelated route is not', () => {
  for (const pattern of [
    'sts.kilo-sts.dev/*',
    '*.kilo-sts.dev/*',
    '*sts.kilo-sts.dev*',
    'sts.kilo-sts.dev',
    'https://sts.kilo-sts.dev/*',
    'http://sts.kilo-sts.dev/*',
    '*://sts.kilo-sts.dev/*',
    'https://sts.kilo-sts.dev/oauth*',
    'sts.kilo-sts.dev/v1/*',
    'sts.kilo-sts.dev/.well-known/*',
    '*.kilo-sts.dev/token*',
    '*',
    'STS.KILO-STS.DEV/*',
  ])
    assert.equal(routeInterceptsSts(pattern), true, pattern);
  for (const pattern of [
    'kilo.kiloapps.io/*',
    'sts.kilo-sts.dev.evil.example/*',
    '*.kiloclaw.ai/*',
    'other.kiloapps.io/*',
    'evil-sts.kilo-sts.dev/*',
    'https://other.kiloapps.io/*',
  ])
    assert.equal(routeInterceptsSts(pattern), false, pattern);
  const findings = integrityFindings({
    routes: [{ id: 'r1', pattern: 'sts.kilo-sts.dev/*', script: 'evil-worker' }],
    domains: [{ id: 'd1', hostname: 'sts.kilo-sts.dev', service: 'sts' }],
    scriptTag: PINNED_STS_SCRIPT_TAG,
    expectedTag: PINNED_STS_SCRIPT_TAG,
    tokens: null,
    allowedTokenIds: [],
    now: NOW,
  });
  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /evil-worker/);
  assert.match(findings[0].key, /^integrity:route-r1$/);
});

test('a wildcard route to an evil worker pages through watch', async () => {
  const stub = stubFetch({
    routes: [{ id: 'r-evil', pattern: '*.kilo-sts.dev/*', script: 'evil-worker' }],
  });
  const outputs = await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
  assert.equal(outputs.integrity, '1');
  assert.match(JSON.parse(outputs.payload).text, /same-account integrity/);
  assert.match(outputs.payload, /evil-worker/);
});

test('a Custom Domain repointed away from sts, or missing, pages through watch', async () => {
  const repointed = stubFetch({
    domains: [{ id: 'd-evil', hostname: 'sts.kilo-sts.dev', service: 'evil-worker' }],
  });
  const out1 = await watch({ env: ENV, fetch: repointed.fetchImpl, now: NOW });
  assert.equal(out1.integrity, '1');
  assert.match(out1.payload, /evil-worker/);

  const missing = stubFetch({ domains: [] });
  const out2 = await watch({ env: ENV, fetch: missing.fetchImpl, now: NOW });
  assert.equal(out2.integrity, '1');
  assert.match(out2.payload, /is missing/);
});

test('an STS script tag other than the pinned tag pages through watch', async () => {
  const stub = stubFetch({ scriptTag: 'deadbeefdeadbeefdeadbeefdeadbeef' });
  const outputs = await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
  assert.equal(outputs.integrity, '1');
  assert.match(outputs.payload, /script tag is deadbeef/);
  assert.match(outputs.payload, /deleted and recreated/);
  // The tag is read from the script LIST endpoint, never the single-script download.
  assert.ok(stub.calls.some(url => url.endsWith('/workers/scripts')));
  assert.ok(!stub.calls.some(url => /\/workers\/scripts\/sts$/.test(url)));

  // An absent `sts` list entry, or a non-string tag, is a missing tag finding.
  for (const scriptList of [
    [{ id: 'kilo', tag: 'other-script-tag' }],
    [{ id: 'sts', tag: 42 }],
    [{ id: 'sts' }],
  ]) {
    const missing = stubFetch({ scriptList });
    const out = await watch({ env: ENV, fetch: missing.fetchImpl, now: NOW });
    assert.equal(out.integrity, '1');
    assert.match(out.payload, /script tag is missing/);
  }
});

test('an unallowlisted active account token pages; allowlisted and ephemeral STS tokens do not', async () => {
  const stub = stubFetch({
    tokens: [
      { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', name: 'watch-token', status: 'active' },
      {
        id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        name: 'sts-production-ci-deploy-cloud-123-1',
        status: 'active',
        not_before: ephemeralNotBefore,
        expires_on: ephemeralExpiry,
        policies: validCloudDeployPolicies,
      },
      { id: 'cccccccccccccccccccccccccccccccc', name: 'rogue-token', status: 'active' },
      { id: 'dddddddddddddddddddddddddddddddd', name: 'old-token', status: 'disabled' },
    ],
  });
  const outputs = await watch({ env: TOKEN_ENV, fetch: stub.fetchImpl, now: NOW });
  assert.equal(outputs.integrity, '1');
  assert.match(outputs.payload, /rogue-token/);
  assert.doesNotMatch(outputs.payload, /watch-token \(id/);
  assert.doesNotMatch(outputs.payload, /sts-production-ci-deploy-cloud-123-1/);
});

test('Bouncer plan requires the read-only role on exactly both Workers', async () => {
  const account = 'com.cloudflare.api.account.e115e769bcdd4c3d66af59d3332cb394';
  const bouncer = 'com.cloudflare.edge.worker.script.a542c210332645b7bad8e8424ef5cedb';
  const watchWorker = 'com.cloudflare.edge.worker.script.d844de0c3b4b4606bf2bc5ce8f3c381b';
  const both = { [bouncer]: '*', [watchWorker]: '*' };
  const read = '1b68681d11f443a4979c6d08c3211f13';
  const editor = '7e79ec33834341f28dd431ab73884400';
  const plan = 'ci-deploy-bouncer-plan';
  const deploy = 'ci-deploy-bouncer';
  for (const [label, workload, role, scope, accepted] of [
    ['read both', plan, read, both, true],
    ['edit both', deploy, editor, both, true],
    ['edit in plan', plan, editor, both, false],
    ['another role', plan, 'afa629b86102452b8b744a5485b870e1', both, false],
    ['missing watch', plan, read, { [bouncer]: '*' }, false],
    [
      'extra Worker',
      plan,
      read,
      { ...both, [`com.cloudflare.edge.worker.script.${PINNED_STS_SCRIPT_TAG}`]: '*' },
      false,
    ],
    ['whole account', plan, read, '*', false],
    ['wrong deploy role', deploy, read, both, false],
    ['unknown workload', 'unknown', read, both, false],
  ]) {
    const token = {
      id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      name: `sts-production-${workload}-999-0`,
      status: 'active',
      not_before: ephemeralNotBefore,
      expires_on: '2026-11-27T12:04:00Z',
      policies: [
        { effect: 'allow', permission_groups: [{ id: role }], resources: { [account]: scope } },
      ],
    };
    const stub = stubFetch({ tokens: [token] });
    const outputs = await watch({ env: TOKEN_ENV, fetch: stub.fetchImpl, now: NOW });
    assert.equal(outputs.integrity, accepted ? '0' : '1', label);
    if (!accepted) assert.match(outputs.payload, new RegExp(token.id), label);
  }
});

test('attacker-named tokens posing as ephemeral STS deploy tokens still raise integrity findings', async () => {
  const baseValid = {
    id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    name: 'sts-production-ci-deploy-cloud-123-1',
    status: 'active',
    not_before: ephemeralNotBefore,
    expires_on: ephemeralExpiry,
    policies: validCloudDeployPolicies,
  };
  assert.equal(isEphemeralStsDeployToken(baseValid, NOW), true);

  // Multi-script allowAllScripts workload (ci-deploy-bouncer) is valid within its 900s TTL.
  assert.equal(
    isEphemeralStsDeployToken(
      {
        id: '11111111111111111111111111111111',
        name: 'sts-production-ci-deploy-bouncer-999-0',
        status: 'active',
        not_before: '2026-11-27T11:55:00Z',
        expires_on: '2026-11-27T12:10:00Z',
        policies: [
          {
            effect: 'allow',
            permission_groups: [{ id: '7e79ec33834341f28dd431ab73884400' }],
            resources: {
              'com.cloudflare.api.account.e115e769bcdd4c3d66af59d3332cb394': {
                'com.cloudflare.edge.worker.script.a542c210332645b7bad8e8424ef5cedb': '*',
                'com.cloudflare.edge.worker.script.d844de0c3b4b4606bf2bc5ce8f3c381b': '*',
              },
            },
          },
        ],
      },
      NOW
    ),
    true
  );

  const spoofedCases = [
    [
      'unknown workload name',
      {
        ...baseValid,
        id: 'e1000000000000000000000000000001',
        name: 'sts-production-attacker-123-1',
      },
    ],
    [
      'retired sts-staging prefix',
      {
        ...baseValid,
        id: 'e1000000000000000000000000000002',
        name: 'sts-staging-ci-deploy-cloud-123-1',
      },
    ],
    [
      'missing runId/slot suffix',
      {
        ...baseValid,
        id: 'e1000000000000000000000000000003',
        name: 'sts-production-ci-deploy-cloud',
      },
    ],
    [
      'long expiry exceeding workload TTL',
      { ...baseValid, id: 'e1000000000000000000000000000004', expires_on: futureExpiry },
    ],
    [
      'missing not_before',
      { ...baseValid, id: 'e1000000000000000000000000000005', not_before: undefined },
    ],
    [
      'post-dated not_before in the future',
      {
        ...baseValid,
        id: 'e1000000000000000000000000000006',
        not_before: '2026-12-01T00:00:00Z',
        expires_on: '2026-12-01T01:00:00Z',
      },
    ],
    [
      'missing policies',
      { ...baseValid, id: 'e1000000000000000000000000000007', policies: undefined },
    ],
    [
      'over-privileged account-wide Workers Scripts Write on script-tagged workload',
      {
        ...baseValid,
        id: 'e1000000000000000000000000000008',
        policies: [
          {
            effect: 'allow',
            permission_groups: [{ id: 'e086da7e2179491d91ee5f35b3ca210a' }],
            resources: { 'com.cloudflare.api.account.e115e769bcdd4c3d66af59d3332cb394': '*' },
          },
        ],
      },
    ],
    [
      'unauthorized STS script tag under ci-deploy-cloud',
      {
        ...baseValid,
        id: 'e1000000000000000000000000000009',
        policies: [
          {
            effect: 'allow',
            permission_groups: [{ id: '7e79ec33834341f28dd431ab73884400' }],
            resources: {
              'com.cloudflare.api.account.e115e769bcdd4c3d66af59d3332cb394': {
                'com.cloudflare.edge.worker.script.1c85818c62ee49379f27b2592db9330a': '*',
              },
            },
          },
        ],
      },
    ],
    [
      'unauthorized Account API Tokens Write permission group',
      {
        ...baseValid,
        id: 'e1000000000000000000000000000010',
        policies: [
          {
            effect: 'allow',
            permission_groups: [{ id: '0cc3a61731504c89b99ec1be78b77aa0' }],
            resources: { 'com.cloudflare.api.account.e115e769bcdd4c3d66af59d3332cb394': '*' },
          },
        ],
      },
    ],
    [
      'unauthorized zone resource',
      {
        ...baseValid,
        id: 'e1000000000000000000000000000011',
        policies: [
          {
            effect: 'allow',
            permission_groups: [{ id: '28f4b596e7d643029c524985477ae49a' }],
            resources: { 'com.cloudflare.api.account.zone.9015982a6cbafaed20fc9ed84b5fdaca': '*' },
          },
        ],
      },
    ],
    [
      'malformed expires_on fails closed instead of skipping',
      { ...baseValid, id: 'e1000000000000000000000000000012', expires_on: 'not-a-timestamp' },
    ],
    [
      'splitting two allowed script tags across two policy objects is rejected',
      {
        ...baseValid,
        id: 'e1000000000000000000000000000013',
        policies: [
          {
            effect: 'allow',
            permission_groups: [{ id: '7e79ec33834341f28dd431ab73884400' }],
            resources: {
              'com.cloudflare.api.account.e115e769bcdd4c3d66af59d3332cb394': {
                'com.cloudflare.edge.worker.script.8c6033e858144f09ae5de7b12bab0b3c': '*',
              },
            },
          },
          {
            effect: 'allow',
            permission_groups: [{ id: '7e79ec33834341f28dd431ab73884400' }],
            resources: {
              'com.cloudflare.api.account.e115e769bcdd4c3d66af59d3332cb394': {
                'com.cloudflare.edge.worker.script.9889c4fa567048e3801f182a4f0f8972': '*',
              },
            },
          },
        ],
      },
    ],
    [
      'zero script-tag policies on a script-tagged workload is rejected',
      {
        ...baseValid,
        id: 'e1000000000000000000000000000014',
        policies: [
          {
            effect: 'allow',
            permission_groups: [{ id: '09b2857d1c31407795e75e3fed8617a1' }],
            resources: { 'com.cloudflare.api.account.e115e769bcdd4c3d66af59d3332cb394': '*' },
          },
        ],
      },
    ],
    [
      'zero script-tag policies on an allowAllScripts workload (ci-deploy-bouncer) is rejected',
      {
        id: 'e1000000000000000000000000000019',
        name: 'sts-production-ci-deploy-bouncer-999-0',
        status: 'active',
        not_before: '2026-11-27T11:55:00Z',
        expires_on: '2026-11-27T12:10:00Z',
        policies: [
          {
            effect: 'allow',
            permission_groups: [{ id: 'bdbcd690c763475a985e8641dddc09f7' }],
            resources: { 'com.cloudflare.api.account.e115e769bcdd4c3d66af59d3332cb394': '*' },
          },
        ],
      },
    ],
    [
      'account-level permission group belonging to a different script is rejected',
      {
        ...baseValid,
        id: 'e1000000000000000000000000000015',
        policies: [
          ...validCloudDeployPolicies,
          // D1 Write belongs to pages/auto-routing-benchmark, not latency-ingest.
          {
            effect: 'allow',
            permission_groups: [{ id: '09b2857d1c31407795e75e3fed8617a1' }],
            resources: { 'com.cloudflare.api.account.e115e769bcdd4c3d66af59d3332cb394': '*' },
          },
        ],
      },
    ],
    [
      'zone belonging to a different script in the same workload is rejected',
      {
        ...baseValid,
        id: 'e1000000000000000000000000000016',
        policies: [
          validCloudDeployPolicies[0],
          // kiloclaw.ai zone belongs to kiloclaw, not latency-ingest.
          {
            effect: 'allow',
            permission_groups: [{ id: '28f4b596e7d643029c524985477ae49a' }],
            resources: { 'com.cloudflare.api.account.zone.3edc43fcb932d0f7678af035a2dc1faf': '*' },
          },
        ],
      },
    ],
  ];

  for (const [label, token] of spoofedCases) {
    assert.equal(isEphemeralStsDeployToken(token, NOW), false, label);
    const stub = stubFetch({ tokens: [token] });
    const outputs = await watch({ env: TOKEN_ENV, fetch: stub.fetchImpl, now: NOW });
    assert.equal(outputs.integrity, '1', `${label} must page`);
    assert.match(outputs.payload, new RegExp(token.id), `${label} must name the token id`);
  }

  // Omitted ttlSeconds defaults to 3600 when compiling grants; non-finite/non-positive TTLs
  // throw on grant load and fail closed if passed directly to isEphemeralStsDeployToken.
  const compiledWithDefaultTtl = {
    'ci-deploy-default.yaml': {
      workload: 'ci-deploy-default',
      environments: ['production'],
      dynamic: [
        {
          grant: 'cloudflare-deploy',
          permissionGroups: [
            {
              id: 'bdbcd690c763475a985e8641dddc09f7',
              name: 'Workers Containers Write',
              scope: 'account',
            },
          ],
        },
      ],
    },
  };
  const defaultedGrants = buildProductionDeployWorkloadGrants(compiledWithDefaultTtl);
  assert.equal(defaultedGrants.get('ci-deploy-default').ttlSeconds, 3600);
  assert.equal(
    isEphemeralStsDeployToken(
      {
        id: '22222222222222222222222222222222',
        name: 'sts-production-ci-deploy-default-123-0',
        status: 'active',
        not_before: ephemeralNotBefore,
        expires_on: ephemeralExpiry,
        policies: [
          {
            effect: 'allow',
            permission_groups: [{ id: 'bdbcd690c763475a985e8641dddc09f7' }],
            resources: { 'com.cloudflare.api.account.e115e769bcdd4c3d66af59d3332cb394': '*' },
          },
        ],
      },
      NOW,
      defaultedGrants
    ),
    true
  );
  for (const badTtl of [Number.NaN, 0, -60, Number.POSITIVE_INFINITY, 7200, '3600']) {
    assert.throws(
      () =>
        buildProductionDeployWorkloadGrants({
          'bad.yaml': {
            workload: 'ci-deploy-bad',
            environments: ['production'],
            dynamic: [{ grant: 'cloudflare-deploy', ttlSeconds: badTtl, permissionGroups: [] }],
          },
        }),
      /Invalid cloudflare-deploy ttlSeconds/
    );
    const badGrants = new Map([
      [
        'ci-deploy-cloud',
        {
          ttlSeconds: badTtl,
          accountGroupIds: new Set(),
          zoneGroupIds: new Set([
            '28f4b596e7d643029c524985477ae49a',
            'c8fed203ed3043cba015a93ad1616f1f',
          ]),
          zones: new Set(['9f7103cbcadbe93a052c120f231e8507']),
          scriptTags: new Set(['8c6033e858144f09ae5de7b12bab0b3c']),
          hasScriptTags: true,
          allowAllScripts: false,
        },
      ],
    ]);
    assert.equal(
      isEphemeralStsDeployToken(baseValid, NOW, badGrants),
      false,
      `must fail closed for grant ttlSeconds=${String(badTtl)}`
    );
  }
});

test('clean integrity state stays quiet, and the token check is off without an allowlist', async () => {
  const stub = stubFetch({
    tokens: [{ id: 'cccccccccccccccccccccccccccccccc', name: 'rogue-token', status: 'active' }],
  });
  const outputs = await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
  assert.equal(outputs.integrity, '0');
  assert.equal(outputs.payload, undefined);
  assert.ok(!stub.calls.some(url => url.includes('/tokens?')), 'token endpoint was read');
});

test('a Cloudflare read failure in an enabled integrity check fails the run, never quiet', async () => {
  for (const [integrityStatus, env] of [
    [{ routes: 403 }, ENV],
    [{ domains: 500 }, ENV],
    [{ script: 500 }, ENV],
    [{ tokens: 403 }, TOKEN_ENV],
  ]) {
    const stub = stubFetch({ integrityStatus });
    await assert.rejects(watch({ env, fetch: stub.fetchImpl, now: NOW }));
  }
});

test('Custom Domains are paged to the last page: a sts domain only on page 2 is seen', async () => {
  const stub = stubFetch({
    domainPages: [
      [{ id: 'dom-kilo', hostname: 'kilo.kiloapps.io', service: 'kilo' }],
      [{ id: 'dom-sts', hostname: 'sts.kilo-sts.dev', service: 'sts' }],
    ],
  });
  const outputs = await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
  // Reading only page 1 would report the Custom Domain missing.
  assert.equal(outputs.integrity, '0');
  assert.ok(stub.calls.some(url => url.includes('/workers/domains?') && url.includes('page=1')));
  assert.ok(stub.calls.some(url => url.includes('/workers/domains?') && url.includes('page=2')));
});

test('Custom Domains paging derives total_pages from total_count and per_page when total_pages is omitted', async () => {
  const singlePageStub = stubFetch({
    domainResultInfo: { count: 1, page: 1, per_page: 100, total_count: 1 },
  });
  const singlePageOut = await watch({ env: ENV, fetch: singlePageStub.fetchImpl, now: NOW });
  assert.equal(singlePageOut.integrity, '0');
  assert.ok(
    singlePageStub.calls.some(url => url.includes('/workers/domains?') && url.includes('page=1'))
  );
  assert.ok(
    !singlePageStub.calls.some(url => url.includes('/workers/domains?') && url.includes('page=2'))
  );

  const multiPageStub = stubFetch({
    domainPages: [
      [{ id: 'dom-kilo', hostname: 'kilo.kiloapps.io', service: 'kilo' }],
      [{ id: 'dom-sts', hostname: 'sts.kilo-sts.dev', service: 'sts' }],
    ],
    domainResultInfo: { count: 1, page: 1, per_page: 1, total_count: 2 },
  });
  const multiPageOut = await watch({ env: ENV, fetch: multiPageStub.fetchImpl, now: NOW });
  assert.equal(multiPageOut.integrity, '0');
  assert.ok(
    multiPageStub.calls.some(url => url.includes('/workers/domains?') && url.includes('page=2'))
  );
});

test('malformed result_info fails closed in the domains and account-tokens paging', async () => {
  for (const domainResultInfo of [
    {},
    { total_pages: '2' },
    { total_count: -1, per_page: 100 },
    { total_count: 1, per_page: 0 },
    { total_count: '1', per_page: 100 },
  ]) {
    const stub = stubFetch({ domainResultInfo });
    await assert.rejects(watch({ env: ENV, fetch: stub.fetchImpl, now: NOW }));
  }
  for (const tokenResultInfo of [{}, { total_pages: '1' }]) {
    const stub = stubFetch({ tokenResultInfo });
    await assert.rejects(watch({ env: TOKEN_ENV, fetch: stub.fetchImpl, now: NOW }));
  }
});

test('routes and Custom Domains checks always run unconditionally and fail closed on read error', async () => {
  const stub = stubFetch({
    integrityStatus: { routes: 403 },
  });
  await assert.rejects(watch({ env: ENV, fetch: stub.fetchImpl, now: NOW }));
  assert.ok(stub.calls.some(url => url.endsWith('/workers/routes')));
});

test('a handled integrity finding is acknowledged in the ledger and not re-paged', async () => {
  const stub = stubFetch({
    routes: [{ id: 'r-evil', pattern: 'sts.kilo-sts.dev/*', script: 'evil-worker' }],
    ledger: [{ key: 'integrity:route-r-evil', outcome: 'reported' }],
  });
  const outputs = await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
  assert.equal(outputs.integrity, '0');
  assert.equal(outputs.payload, undefined);
});

test('routeInterceptsHostname matches the named hostname, not only the STS one', () => {
  assert.equal(routeInterceptsHostname('sts.example.test/*', 'sts.example.test'), true);
  assert.equal(routeInterceptsHostname('*.example.test/*', 'sts.example.test'), true);
  assert.equal(routeInterceptsHostname('sts.kilo-sts.dev/*', 'sts.example.test'), false);
  assert.equal(routeInterceptsHostname('other.example.test/*', 'sts.example.test'), false);
});

test('a clean dedicated zone stays quiet, an empty WAF entrypoint included', async () => {
  for (const integrityStatus of [{}, { waf: 404 }]) {
    const stub = stubFetch({ integrityStatus, wafRules: [{ id: 'waf-block', action: 'block' }] });
    const outputs = await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
    assert.equal(outputs.integrity, '0');
    assert.equal(outputs.payload, undefined);
    assert.ok(stub.calls.some(url => url.includes('/dns_records?page=1&per_page=100')));
    assert.ok(
      stub.calls.some(url =>
        url.includes('/rulesets/phases/http_request_firewall_custom/entrypoint')
      )
    );
    assert.ok(stub.calls.some(url => url.includes(`/zones/${KILO_STS_ZONE_ID}/workers/routes`)));
  }
});

test('an intercepting route in the dedicated zone pages through watch', async () => {
  const stub = stubFetch({
    routes: [{ id: 'r-dedicated-evil', pattern: `${STS_HOSTNAME}/*`, script: 'evil-worker' }],
  });
  const outputs = await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
  assert.equal(outputs.integrity, '1');
  assert.match(outputs.payload, /evil-worker/);
  assert.match(outputs.payload, /sts\.kilo-sts\.dev/);
});

test('a stray or unproxied DNS record in the dedicated zone pages through watch', async () => {
  const stray = stubFetch({
    dnsRecords: [
      { id: 'dns-sts', name: STS_HOSTNAME, type: 'A', proxied: true },
      { id: 'dns-stray', name: 'stray.kilo-sts.dev', type: 'A', proxied: true },
    ],
  });
  const strayOut = await watch({ env: ENV, fetch: stray.fetchImpl, now: NOW });
  assert.equal(strayOut.integrity, '1');
  assert.match(strayOut.payload, /stray\.kilo-sts\.dev/);

  const unproxied = stubFetch({
    dnsRecords: [{ id: 'dns-sts', name: STS_HOSTNAME, type: 'A', proxied: false }],
  });
  const unproxiedOut = await watch({ env: ENV, fetch: unproxied.fetchImpl, now: NOW });
  assert.equal(unproxiedOut.integrity, '1');
  assert.match(unproxiedOut.payload, /is not proxied/);
});

test('apex NS, SOA and allowlisted CAA records stay quiet beside a proxied watched hostname', async () => {
  for (const type of ['A', 'AAAA', 'CNAME']) {
    const stub = stubFetch({
      dnsRecords: [
        { id: 'dns-ns', name: 'kilo-sts.dev', type: 'NS', proxied: false },
        { id: 'dns-soa', name: 'kilo-sts.dev', type: 'SOA', proxied: false },
        {
          id: 'dns-caa-1',
          name: 'kilo-sts.dev',
          type: 'CAA',
          content: '0 issue "letsencrypt.org"',
          proxied: false,
        },
        {
          id: 'dns-caa-2',
          name: 'kilo-sts.dev',
          type: 'CAA',
          content: '0 issue "pki.goog"',
          proxied: false,
        },
        { id: 'dns-sts', name: STS_HOSTNAME, type, proxied: true },
      ],
    });
    const outputs = await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
    assert.equal(outputs.integrity, '0', type);
    assert.equal(outputs.payload, undefined);
  }
});

test('non-apex NS/CAA and unexpected apex CAA records are findings while allowlisted apex records stay clean', () => {
  const base = {
    routes: null,
    domains: null,
    scriptTag: PINNED_STS_SCRIPT_TAG,
    expectedTag: PINNED_STS_SCRIPT_TAG,
    tokens: null,
    allowedTokenIds: [],
    now: NOW,
  };
  const apex = integrityFindings({
    ...base,
    zone: {
      dnsRecords: [
        { id: 'dns-ns', name: 'kilo-sts.dev', type: 'NS', proxied: false },
        { id: 'dns-soa', name: 'kilo-sts.dev', type: 'SOA', proxied: false },
        {
          id: 'dns-caa',
          name: 'kilo-sts.dev',
          type: 'CAA',
          content: '0 issue "letsencrypt.org"',
          proxied: false,
        },
        { id: 'dns-sts', name: STS_HOSTNAME, type: 'A', proxied: true },
      ],
      wafRules: [],
    },
  });
  assert.deepEqual(apex, []);
  const unexpected = integrityFindings({
    ...base,
    zone: {
      dnsRecords: [
        { id: 'dns-ns', name: 'kilo-sts.dev', type: 'NS', proxied: false },
        { id: 'dns-sub-ns', name: 'sub.kilo-sts.dev', type: 'NS', proxied: false },
        {
          id: 'dns-sub-caa',
          name: 'sub.kilo-sts.dev',
          type: 'CAA',
          content: '0 issue "letsencrypt.org"',
          proxied: false,
        },
        {
          id: 'dns-apex-caa-deny',
          name: 'kilo-sts.dev',
          type: 'CAA',
          content: '0 issue ";"',
          proxied: false,
        },
        { id: 'dns-sts', name: STS_HOSTNAME, type: 'A', proxied: true },
      ],
      wafRules: [],
    },
  });
  assert.equal(unexpected.length, 3);
  assert.equal(unexpected[0].kind, 'dns-record');
  assert.match(unexpected[0].message, /sub\.kilo-sts\.dev/);
  assert.equal(unexpected[1].kind, 'dns-record');
  assert.match(unexpected[1].message, /sub\.kilo-sts\.dev/);
  assert.equal(unexpected[2].kind, 'dns-record');
  assert.match(unexpected[2].message, /dns-apex-caa-deny/);
});

test('integrity finding messages over 120 chars are not truncated mid-sentence and chunk across Slack blocks', async () => {
  const strayRecords = Array.from({ length: 22 }, (_, i) => ({
    id: `4b5950d34345ecbff052e55ad8281c${String(i).padStart(2, '0')}`,
    name: `stray-${i}.kilo-sts.dev`,
    type: 'A',
    proxied: true,
  }));
  const stub = stubFetch({
    dnsRecords: [...strayRecords, { id: 'dns-sts', name: STS_HOSTNAME, type: 'A', proxied: true }],
  });
  const outputs = await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
  assert.equal(outputs.integrity, '22');
  const payload = JSON.parse(outputs.payload);
  const sectionBlocks = payload.blocks.filter(b => b.type === 'section');
  assert.ok(sectionBlocks.length >= 4, 'expected findings to split across multiple section blocks');
  for (const block of sectionBlocks) {
    assert.ok(
      block.text.text.length <= 3000,
      `section block exceeded 3000 chars: ${block.text.text.length}`
    );
  }
  assert.match(
    outputs.payload,
    /DNS record stray-0\.kilo-sts\.dev \(id 4b5950d34345ecbff052e55ad8281c00\) exists in the dedicated STS zone of sts\.kilo-sts\.dev; only that hostname may/
  );
  assert.match(
    outputs.payload,
    /DNS record stray-21\.kilo-sts\.dev \(id 4b5950d34345ecbff052e55ad8281c21\) exists in the dedicated STS zone of sts\.kilo-sts\.dev; only that hostname may/
  );
});

test('STS_WATCH_ZONE_ID pointing at the retired shared zone fails closed', async () => {
  const stub = stubFetch();
  await assert.rejects(
    watch({
      env: { ...ENV, STS_WATCH_ZONE_ID: '9f7103cbcadbe93a052c120f231e8507' },
      fetch: stub.fetchImpl,
      now: NOW,
    }),
    /STS_WATCH_ZONE_ID must not point to the retired shared zone/
  );
});

test('an unproxied A, AAAA or CNAME record for the watched hostname pages through watch', async () => {
  for (const type of ['A', 'AAAA', 'CNAME']) {
    const stub = stubFetch({
      dnsRecords: [{ id: 'dns-sts', name: STS_HOSTNAME, type, proxied: false }],
    });
    const outputs = await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
    assert.equal(outputs.integrity, '1', type);
    assert.match(outputs.payload, /is not proxied/);
  }
});

test('DNS records are paged to the last page: a stray record only on page 2 is caught', async () => {
  const stub = stubFetch({
    dnsPages: [
      [{ id: 'dns-sts', name: STS_HOSTNAME, type: 'A', proxied: true }],
      [{ id: 'dns-stray', name: 'stray.kilo-sts.dev', type: 'TXT', proxied: false }],
    ],
  });
  const outputs = await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
  assert.equal(outputs.integrity, '1');
  assert.match(outputs.payload, /stray\.kilo-sts\.dev/);
  assert.ok(stub.calls.some(url => url.includes('/dns_records?') && url.includes('page=2')));
});

test('malformed or overflowing DNS result_info fails closed', async () => {
  for (const dnsResultInfo of [{}, { total_pages: '2' }, { total_pages: 21 }]) {
    const stub = stubFetch({ dnsResultInfo });
    await assert.rejects(watch({ env: ENV, fetch: stub.fetchImpl, now: NOW }));
  }
});

test('a WAF skip or allow rule in the dedicated zone pages through watch', async () => {
  for (const action of ['skip', 'allow']) {
    const stub = stubFetch({ wafRules: [{ id: `waf-${action}`, action }] });
    const outputs = await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
    assert.equal(outputs.integrity, '1', action);
    assert.match(outputs.payload, new RegExp(`action ${action}`));
  }
});

test('a duplicated Custom Domain for the STS hostname pages through watch', async () => {
  const duplicate = stubFetch({
    domains: [
      { id: 'dom-sts', hostname: STS_HOSTNAME, service: 'sts' },
      { id: 'dom-sts-2', hostname: STS_HOSTNAME, service: 'sts' },
    ],
  });
  const duplicateOut = await watch({ env: ENV, fetch: duplicate.fetchImpl, now: NOW });
  assert.equal(duplicateOut.integrity, '1');
  assert.match(duplicateOut.payload, /2 Worker Custom Domains claim sts\.kilo-sts\.dev/);
});

test('a disabled WAF skip or allow rule stays quiet while an active one pages', async () => {
  for (const wafRules of [
    [{ id: 'waf-off', action: 'skip', enabled: false }],
    [{ id: 'waf-off', action: 'allow', disabled: true }],
  ]) {
    const stub = stubFetch({ wafRules });
    const outputs = await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
    assert.equal(outputs.integrity, '0');
    assert.equal(outputs.payload, undefined);
  }
  for (const wafRules of [
    [{ id: 'waf-on', action: 'skip', enabled: true }],
    [{ id: 'waf-on', action: 'allow', disabled: false }],
  ]) {
    const stub = stubFetch({ wafRules });
    const outputs = await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
    assert.equal(outputs.integrity, '1');
    assert.match(outputs.payload, /WAF custom rule/);
  }
});

test('zero DNS records for the dedicated hostname pages through watch', async () => {
  const stub = stubFetch({ dnsRecords: [] });
  const outputs = await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW });
  assert.equal(outputs.integrity, '1');
  assert.match(outputs.payload, /No A, AAAA or CNAME DNS record for sts\.kilo-sts\.dev exists/);
});

test('the watch workflow wires the integrity env vars', () => {
  const check = watchWorkflow.jobs.watch.steps.find(item => item.id === 'watch');
  assert.equal(check.env.STS_WATCH_ROUTES_DOMAINS_ENABLED, undefined);
  assert.equal(check.env.STS_WATCH_ALLOWED_TOKEN_IDS, '${{ vars.STS_WATCH_ALLOWED_TOKEN_IDS }}');
  assert.equal(check.env.STS_WATCH_ZONE_ID, '${{ vars.STS_WATCH_ZONE_ID }}');
  assert.equal(
    check.env.STS_WATCH_EXPECTED_SCRIPT_TAG,
    '${{ vars.STS_WATCH_EXPECTED_SCRIPT_TAG }}'
  );
});

test('both workflows sparse-checkout only the watch script and its two policy files', () => {
  for (const workflow of [watchWorkflow, healthWorkflow]) {
    const job = Object.values(workflow.jobs)[0];
    const checkout = job.steps.find(step => step.name === 'Checkout code');
    assert.deepEqual(checkout.with, {
      'fetch-depth': 1,
      filter: 'blob:none',
      'persist-credentials': false,
      'sparse-checkout-cone-mode': false,
      'sparse-checkout':
        '/scripts/sts-deployment-watch.mjs\n' +
        '/services/sts/src/policy/cloudflare-catalog.json\n' +
        '/services/sts/src/policy/compiled.generated.json\n',
    });
  }
});
