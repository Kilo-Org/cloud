import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { load } from 'js-yaml';

import {
  DEFAULT_WINDOW_MS,
  DEPLOY_OWNER,
  HEALTH_FALLBACK_STEP,
  HEALTH_JOB,
  HEALTH_MARKER_STEP,
  HEALTH_NOTIFY_STEP,
  LEDGER_PREFIX,
  MAX_WINDOW_MS,
  STALE_AFTER_MS,
  STS_SCRIPTS,
  UNEXPECTED_DEPLOY_RUNBOOK,
  WATCH_JOB,
  WATCH_STALE_RUNBOOK,
  WINDOW_OVERLAP_MS,
  deployJobSpans,
  escapeMrkdwn,
  health,
  healthFailure,
  healthPayload,
  isStale,
  ledgerEntries,
  runsToCheck,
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
const at = iso => Date.parse(iso);
const SINCE = at('2026-11-27T11:00:00Z');
const GUARD = "github.repository == 'Kilo-Org/cloud' && github.ref == 'refs/heads/main'";

// The previous successful scheduled watch run (the window watermark) and the newest successful
// check (the receipt source).
const previousWatch = { id: 41, run_started_at: '2026-11-27T11:45:00Z' };
const previousHealth = { id: 51, run_started_at: '2026-11-27T11:40:00Z' };
const LOG_URL = 'https://productionresultssa12.blob.core.windows.net/actions-results/run/1/log.txt';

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

  const steps = watchWorkflow.jobs.watch.steps;
  const check = steps.find(item => item.id === 'watch');
  assert.equal(check.run, 'node scripts/sts-deployment-watch.mjs watch');
  assert.equal(check.name, 'Compare STS deployments with deploy jobs');
  assert.equal(check.env.CLOUDFLARE_TOKEN, '${{ secrets.STS_WATCH_CLOUDFLARE_TOKEN }}');
  assert.deepEqual(steps.map(step => step.if).filter(Boolean), [
    "steps.watch.outputs.payload != ''",
  ]);
  assert.equal(steps.at(-1).with.payload, '${{ steps.watch.outputs.payload }}');

  const healthSteps = healthWorkflow.jobs.health.steps;
  const healthCheck = healthSteps.find(item => item.id === 'health');
  assert.equal(healthCheck.run, 'node scripts/sts-deployment-watch.mjs health');
  assert.equal(healthCheck.env.CLOUDFLARE_TOKEN, undefined);
  const posted = healthSteps.filter(step => step.name.startsWith('Notify Slack'));
  assert.equal(posted.length, 2);
  assert.equal(posted[0].name, HEALTH_NOTIFY_STEP);
  assert.equal(posted[0].if, "(success() || failure()) && steps.health.outputs.notify == 'true'");
  assert.equal(posted[0].with.payload, '${{ steps.health.outputs.payload }}');
  assert.equal(posted[1].name, HEALTH_FALLBACK_STEP);
  assert.equal(
    posted[1].if,
    "failure() && steps.health.outputs.notify == '' && steps.health.outputs.alreadyPaged == ''"
  );
  assert.doesNotMatch(posted[1].with.payload, /steps\.health\.outputs/);
  assert.match(posted[1].with.payload, /bot: STS deployment watch health check failed/);
  const marker = healthSteps.find(step => step.name === HEALTH_MARKER_STEP);
  assert.equal(
    marker.if,
    "(success() || failure()) && steps.health.outputs.alreadyPaged == 'true'"
  );
  assert.equal(marker.run, 'echo "this episode is already paged"');
  assert.deepEqual(healthWorkflow.concurrency, {
    group: 'sts-deployment-watch-health',
    'cancel-in-progress': false,
  });
});

test('watches the STS script names that services/sts/wrangler.jsonc deploys', () => {
  assert.match(stsConfig, /^ {2}"name": "sts",$/m);
  assert.match(stsConfig, /"name": "sts-staging",/);
  assert.deepEqual(STS_SCRIPTS, { production: 'sts', staging: 'sts-staging' });
});

test('the runbook links name headings that services/sts/README.md has', () => {
  // GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens.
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
    /ci-deploy-cloud`\) or `deploy-staging\.yml` \(policy `ci-deploy-cloud-staging/
  );
});

test('opens the window at the previous success less the overlap, and says when it clamped', () => {
  assert.deepEqual(windowStart(NOW, null), { since: NOW - DEFAULT_WINDOW_MS, clamped: false });
  assert.deepEqual(windowStart(NOW, NOW - 900_000), {
    since: NOW - 900_000 - WINDOW_OVERLAP_MS,
    clamped: false,
  });
  const stale = NOW - 30 * 24 * 3600_000;
  assert.deepEqual(windowStart(NOW, stale), { since: NOW - MAX_WINDOW_MS, clamped: true });
  // A check inside the 7 days covered the older span; the coverage loss is not re-posted.
  assert.deepEqual(windowStart(NOW, stale, NOW - 6 * 24 * 3600_000), {
    since: NOW - MAX_WINDOW_MS,
    clamped: false,
  });
  assert.deepEqual(windowStart(NOW, stale, stale), {
    since: NOW - MAX_WINDOW_MS,
    clamped: true,
  });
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
      run('.github/workflows/deploy-staging.yml', [
        job('deploy-workers / Deploy services/sts', '2026-11-27T11:40:00Z', null),
      ]),
    ],
    NOW
  );
  assert.deepEqual(
    unexpectedDeployments(
      [
        deployment('production', '2026-11-27T11:51:00Z'),
        deployment('staging', '2026-11-27T11:59:00Z'),
      ],
      spans,
      SINCE
    ),
    []
  );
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
  assert.match(
    slackPayload({ found, clamped: false, since: SINCE }, 'https://run').text,
    /no STS deploy job made \(7\)/
  );
});

test('a deployment listed twice in overlapping reads is reported once', () => {
  const twice = deployment('production', '2026-11-27T11:55:00Z', 'same-deployment');
  assert.deepEqual(
    unexpectedDeployments([twice, { ...twice }], productionSpans, SINCE).map(
      item => item.deployment.id
    ),
    ['same-deployment']
  );
  // Cloudflare always gives an id; without one the report must not collapse two deployments.
  const base = deployment('production', '2026-11-27T11:55:00Z', 'no-id');
  const noId = { ...base, deployment: { ...base.deployment, id: undefined } };
  assert.equal(unexpectedDeployments([noId, { ...noId }], productionSpans, SINCE).length, 2);
});

test('a manual Worker deploy of STS covers either environment', () => {
  const spans = deployJobSpans(
    [
      run('.github/workflows/deploy-workers.yml', [
        job('Deploy services/sts', '2026-11-27T11:50:00Z', '2026-11-27T11:52:00Z'),
      ]),
    ],
    NOW
  );
  assert.deepEqual(
    unexpectedDeployments([deployment('staging', '2026-11-27T11:51:00Z')], spans, SINCE),
    []
  );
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
});

test('an in-progress job, and a finished one that succeeded or failed, gives a span', () => {
  const sts = 'deploy-workers / Deploy services/sts';
  const spansOf = jobs =>
    deployJobSpans([run('.github/workflows/deploy-production.yml', jobs)], NOW);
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
    slackPayload({ found, clamped: false, since: SINCE }, 'https://run')
  );
  assert.match(JSON.parse(payload).text, /^bot: /);
  assert.match(payload, /First action: compare the deployed Worker version and timestamp/);
  assert.match(payload, /contact the STS incident owner immediately if they do not match/);
  assert.match(payload, /Containment is the incident owner's decision/);
  assert.doesNotMatch(payload, /roll the environment's Cloudflare minting token/);
  assert.doesNotMatch(payload, /delete every/);
  assert.match(
    payload,
    /ci-deploy-cloud`\) or `deploy-staging\.yml` \(policy `ci-deploy-cloud-staging/
  );
  assert.ok(payload.includes(UNEXPECTED_DEPLOY_RUNBOOK));
  assert.doesNotMatch(payload, /deploy-bouncer/);
});

test('a clamped window is a coverage-loss page that carries its own runbook', () => {
  const payload = JSON.stringify(
    slackPayload({ found: [], clamped: true, since: SINCE }, 'https://run')
  );
  assert.match(JSON.parse(payload).text, /^bot: /);
  assert.match(payload, /older than 7 days/);
  assert.match(payload, /First action: compare the/);
  assert.ok(payload.includes(WATCH_STALE_RUNBOOK));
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
  assert.ok(stale.text.includes(WATCH_STALE_RUNBOOK));
  const failed = healthPayload({ reason: 'failed' }, 'https://gh/run');
  assert.match(failed.text, /^bot: /);
  assert.match(failed.text, /First action: open this run/);
  assert.ok(failed.text.includes(WATCH_STALE_RUNBOOK));
});

test('the ledger carries acknowledged receipts forward, so a quiet run loses none', () => {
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

const ledgerLine = ({ key, outcome }) =>
  `2026-11-27T11:45:00.0000000Z ${LEDGER_PREFIX}${JSON.stringify({ key, outcome })}`;

function stubFetch({
  lastRun = previousWatch,
  lastScheduleRun,
  currentAttempt = 1,
  previousAttempt = null,
  ledger = [],
  logLines = [],
  logLocation = LOG_URL,
  logStatus = 200,
  logBytes = null,
  lastHealth = previousHealth,
  healthNotify = 'skipped',
  healthFallback = 'skipped',
  healthMarker = 'skipped',
  logChunks = null,
  cloudflare = () => ({ success: true, result: { deployments: [] } }),
  cloudflareStatus = 200,
  deployRuns = [],
} = {}) {
  const calls = [];
  const state = { cancelled: false };
  const text = [...logLines, ...ledger.map(ledgerLine)].join('\n');
  const headers = entries => ({ get: name => entries[name.toLowerCase()] ?? null });
  const fetchImpl = async url => {
    calls.push(url);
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
    if (url.includes('api.cloudflare.com')) return respond(cloudflareStatus, cloudflare(url));
    if (url === logLocation) {
      if (logChunks !== null) {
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
    if (url.includes('/actions/jobs/'))
      return {
        ok: false,
        status: 302,
        headers: headers(logLocation === null ? {} : { location: logLocation }),
        text: async () => '',
      };
    if (url.includes('/jobs?')) {
      const healthJob = {
        name: HEALTH_JOB,
        steps: [
          { name: HEALTH_NOTIFY_STEP, conclusion: healthNotify },
          { name: HEALTH_FALLBACK_STEP, conclusion: healthFallback },
          { name: HEALTH_MARKER_STEP, conclusion: healthMarker },
        ],
      };
      const watchJob = { id: 100, name: WATCH_JOB };
      if (url.includes('/attempts/')) return respond(200, { jobs: [watchJob, healthJob] });
      const id = Number(url.match(/\/actions\/runs\/(\d+)\//)[1]);
      if (lastHealth && id === lastHealth.id) return respond(200, { jobs: [healthJob] });
      return respond(200, { jobs: [watchJob] });
    }
    if (/\/actions\/runs\/\d+\/attempts\/\d+$/.test(url)) {
      if (!previousAttempt) return respond(404, {});
      return respond(200, previousAttempt);
    }
    if (/\/actions\/runs\/\d+$/.test(url))
      return respond(200, { id: Number(url.split('/').at(-1)), run_attempt: currentAttempt });
    if (url.includes('sts-deployment-watch-health.yml/runs'))
      return respond(200, { workflow_runs: lastHealth ? [lastHealth] : [] });
    if (url.includes('sts-deployment-watch.yml/runs')) {
      const scheduled = url.includes('event=schedule') ? (lastScheduleRun ?? lastRun) : lastRun;
      return respond(200, { workflow_runs: scheduled ? [scheduled] : [] });
    }
    if (url.endsWith('/workflows/sts-deployment-watch.yml'))
      return respond(200, { created_at: '2026-11-20T00:00:00Z' });
    if (url.includes('/runs?created=')) return respond(200, { workflow_runs: deployRuns });
    throw new Error(`unexpected ${url}`);
  };
  return { fetchImpl, calls, state };
}

const deploymentsOf =
  (production, staging = []) =>
  url => ({
    success: true,
    result: { deployments: url.endsWith('/sts/deployments') ? production : staging },
  });

test('the window follows the scheduled lane while receipts follow the newest check', async () => {
  const dispatch = { id: 58, run_started_at: '2026-11-27T11:58:00Z' };
  const { fetchImpl, calls } = stubFetch({
    lastRun: dispatch,
    lastScheduleRun: previousWatch,
    cloudflare: deploymentsOf([
      deployment('production', '2026-11-27T11:41:00Z', 'in-the-scheduled-window').deployment,
    ]),
  });
  // 11:41 is before the dispatch's window (11:53) and inside the scheduled one (11:40).
  assert.equal((await watch({ env: ENV, fetch: fetchImpl, now: NOW })).found, '1');
  assert.ok(
    calls.some(url =>
      url.includes('sts-deployment-watch.yml/runs?status=success&branch=main&per_page=1')
    )
  );
  assert.ok(
    calls.some(url =>
      url.includes('sts-deployment-watch.yml/runs?status=success&branch=main&event=schedule')
    )
  );
});

test('the newest check log removes only the deployments it handled', async () => {
  const dispatch = { id: 58, run_started_at: '2026-11-27T11:58:00Z' };
  const { fetchImpl } = stubFetch({
    lastRun: dispatch,
    lastScheduleRun: previousWatch,
    ledger: [{ key: 'production:reported-before', outcome: 'reported' }],
    cloudflare: deploymentsOf([
      deployment('production', '2026-11-27T11:50:00Z', 'after-the-check').deployment,
      deployment('production', '2026-11-27T11:41:00Z', 'reported-before').deployment,
      deployment('production', '2026-11-27T11:41:00Z', 'late-discovery').deployment,
      deployment('production', '2026-11-27T11:30:00Z', 'outside-the-window').deployment,
    ]),
  });
  const outputs = await watch({ env: ENV, fetch: fetchImpl, now: NOW });
  assert.equal(outputs.found, '2');
  const body = JSON.parse(outputs.payload).blocks[1].text.text;
  assert.match(body, /after-the-check/);
  assert.match(body, /late-discovery/);
  assert.doesNotMatch(body, /reported-before/);
  assert.doesNotMatch(body, /outside-the-window/);
});

test('a quiet run carries the receipt: the run after it still suppresses the deployment', async () => {
  // Run 2 saw A, found nothing new, and logged it as acknowledged. Run 3 reads that line back.
  const a = deployment('production', '2026-11-27T11:41:00Z', 'A');
  const candidates = unexpectedDeployments([a], productionSpans, SINCE);
  const quiet = ledgerEntries(candidates, []);
  assert.deepEqual(quiet, [{ key: 'production:A', outcome: 'acknowledged' }]);
  const lines = quiet.map(
    entry => `2026-11-27T11:45:00.0000000Z ${LEDGER_PREFIX}${JSON.stringify(entry)}`
  );
  const { fetchImpl } = stubFetch({ logLines: lines, cloudflare: deploymentsOf([a.deployment]) });
  assert.equal((await watch({ env: ENV, fetch: fetchImpl, now: NOW })).found, '0');
});

test('a forged or malformed ledger line cannot suppress a deployment', async () => {
  const prefix = `2026-11-27T11:45:00.0000000Z ${LEDGER_PREFIX}`;
  const { fetchImpl } = stubFetch({
    logLines: [
      `${prefix}not json`,
      `${prefix}{"key":"production:A"}`,
      `${prefix}{"key":"other:A","outcome":"reported"}`,
      `${prefix}{"key":"production:A","outcome":"posted"}`,
      `${prefix}{"key":"production:A","outcome":"reported","extra":1}`,
      `${prefix}{"key":"production:A","outcome":"reported"} trailing`,
      // No runner timestamp, or a timestamp shape the runner never writes.
      `${LEDGER_PREFIX}{"key":"production:A","outcome":"reported"}`,
      `2026-11-27 11:45 ${LEDGER_PREFIX}{"key":"production:A","outcome":"reported"}`,
    ],
    cloudflare: deploymentsOf([deployment('production', '2026-11-27T11:41:00Z', 'A').deployment]),
  });
  assert.equal((await watch({ env: ENV, fetch: fetchImpl, now: NOW })).found, '1');
});

test('a well-formed ledger line behind the log BOM still counts', async () => {
  const line = `\uFEFF2026-11-27T11:45:00.0000000Z ${LEDGER_PREFIX}${JSON.stringify({ key: 'production:A', outcome: 'reported' })}`;
  const { fetchImpl } = stubFetch({
    logLines: [line],
    cloudflare: deploymentsOf([deployment('production', '2026-11-27T11:41:00Z', 'A').deployment]),
  });
  assert.equal((await watch({ env: ENV, fetch: fetchImpl, now: NOW })).found, '0');
});

test('an oversized log body is cancelled even without a content-length', async () => {
  const chunk = Buffer.alloc(3 * 1024 * 1024, 0x20);
  const stub = stubFetch({
    logChunks: [chunk, chunk],
    cloudflare: deploymentsOf([
      deployment('production', '2026-11-27T11:41:00Z', 'inside-the-overlap').deployment,
    ]),
  });
  assert.equal((await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW })).found, '1');
  assert.equal(stub.state.cancelled, true);
});

test('an unreadable, off-host or oversized log repeats the overlap instead of skipping', async () => {
  const deployments = deploymentsOf([
    deployment('production', '2026-11-27T11:41:00Z', 'inside-the-overlap').deployment,
  ]);
  const key = [{ key: 'production:inside-the-overlap', outcome: 'reported' }];
  for (const options of [
    { logStatus: 404, ledger: key },
    { logLocation: 'https://evil.example.com/log.txt', ledger: key },
    { logLocation: null, ledger: key },
    { logBytes: 5 * 1024 * 1024, ledger: key },
  ]) {
    const stub = stubFetch({ ...options, cloudflare: deployments });
    assert.equal((await watch({ env: ENV, fetch: stub.fetchImpl, now: NOW })).found, '1');
    assert.ok(!stub.calls.some(url => url.includes('evil.example.com')));
  }
});

test('a re-run reads its own earlier attempt and does not page twice', async () => {
  const { fetchImpl, calls } = stubFetch({
    currentAttempt: 2,
    previousAttempt: {
      id: 9,
      run_attempt: 1,
      conclusion: 'success',
      run_started_at: '2026-11-27T11:59:30Z',
    },
    ledger: [{ key: 'production:already-read', outcome: 'reported' }],
    cloudflare: deploymentsOf([
      deployment('production', '2026-11-27T11:59:00Z', 'already-read').deployment,
    ]),
  });
  assert.equal((await watch({ env: ENV, fetch: fetchImpl, now: NOW })).found, '0');
  assert.ok(calls.some(url => url.includes('/actions/runs/9/attempts/1/jobs?')));
});

test('a re-run after a failed attempt covers that attempt window again', async () => {
  const { fetchImpl } = stubFetch({
    currentAttempt: 2,
    previousAttempt: { id: 9, run_attempt: 1, conclusion: 'failure', run_started_at: null },
    cloudflare: deploymentsOf([
      deployment('production', '2026-11-27T11:50:00Z', 'never-delivered').deployment,
    ]),
  });
  assert.equal((await watch({ env: ENV, fetch: fetchImpl, now: NOW })).found, '1');
});

test('the first run has no ledger and reads no log', async () => {
  const { fetchImpl, calls } = stubFetch({ lastRun: null, lastScheduleRun: null });
  assert.equal((await watch({ env: ENV, fetch: fetchImpl, now: NOW })).found, '0');
  assert.ok(!calls.some(url => url.includes('/actions/jobs/')));
});

test('the window opens at the previous success, and the clamp is posted once', async () => {
  const found = await watch({
    env: ENV,
    fetch: stubFetch({
      cloudflare: deploymentsOf([
        deployment('production', '2026-11-27T11:50:00Z', 'unexpected').deployment,
      ]),
    }).fetchImpl,
    now: NOW,
  });
  assert.equal(found.found, '1');
  assert.ok(found.payload);
  const clamped = await watch({
    env: ENV,
    fetch: stubFetch({
      lastRun: { id: 40, run_started_at: '2026-10-01T00:00:00Z' },
      lastScheduleRun: { id: 40, run_started_at: '2026-10-01T00:00:00Z' },
    }).fetchImpl,
    now: NOW,
  });
  assert.equal(clamped.clamped, 'true');
  assert.match(JSON.parse(clamped.payload).blocks[1].text.text, /older than 7 days/);
  // The clamped run succeeds, so the next scheduled run starts from it and is not clamped again.
  assert.equal(windowStart(NOW, NOW - 15 * 60_000).clamped, false);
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

test('health needs no Cloudflare token and reports a stale watch', async () => {
  const env = { GITHUB_TOKEN: 'gh', GITHUB_REPOSITORY: 'Kilo-Org/cloud' };
  const fresh = stubFetch();
  assert.deepEqual(await health({ env, fetch: fresh.fetchImpl, now: NOW }), {
    stale: 'false',
    notify: 'false',
    alreadyPaged: 'false',
  });
  assert.ok(fresh.calls.some(url => url.includes('status=success&branch=main&event=schedule')));
  assert.ok(!fresh.calls.some(url => url.includes('sts-deployment-watch-health.yml')));
  const stale = stubFetch({ lastScheduleRun: { id: 40, run_started_at: '2026-11-27T10:00:00Z' } });
  assert.deepEqual(await health({ env, fetch: stale.fetchImpl, now: NOW }), {
    stale: 'true',
    notify: 'true',
    alreadyPaged: 'false',
  });
});

test('health pages once per episode and carries the receipt through quiet runs', async () => {
  const env = { GITHUB_TOKEN: 'gh', GITHUB_REPOSITORY: 'Kilo-Org/cloud' };
  const lastScheduleRun = { id: 40, run_started_at: '2026-11-27T10:00:00Z' };
  for (const [healthNotify, healthFallback, healthMarker, notify, alreadyPaged] of [
    ['success', 'skipped', 'skipped', 'false', 'true'],
    ['skipped', 'success', 'skipped', 'false', 'true'],
    ['skipped', 'skipped', 'success', 'false', 'true'],
    ['skipped', 'skipped', 'skipped', 'true', 'false'],
    ['failure', 'skipped', 'skipped', 'true', 'false'],
    [null, null, 'skipped', 'true', 'false'],
  ]) {
    const stub = stubFetch({ lastScheduleRun, healthNotify, healthFallback, healthMarker });
    const outputs = await health({ env, fetch: stub.fetchImpl, now: NOW });
    assert.equal(outputs.notify, notify);
    assert.equal(outputs.alreadyPaged, alreadyPaged);
    assert.ok(
      stub.calls.some(url =>
        url.includes('sts-deployment-watch-health.yml/runs?status=completed&branch=main')
      )
    );
  }
  const first = stubFetch({ lastScheduleRun, lastHealth: null });
  const outputs = await health({ env, fetch: first.fetchImpl, now: NOW });
  assert.equal(outputs.notify, 'true');
  assert.equal(outputs.alreadyPaged, 'false');
});

test('three stale runs page once: run 1 pages, run 2 marks, run 3 stays quiet', async () => {
  const env = { GITHUB_TOKEN: 'gh', GITHUB_REPOSITORY: 'Kilo-Org/cloud' };
  const lastScheduleRun = { id: 40, run_started_at: '2026-11-27T10:00:00Z' };
  // Run 1's page step succeeded. Run 2 sees it and leaves the marker. Run 3 sees the marker.
  const run2 = await health({
    env,
    fetch: stubFetch({ lastScheduleRun, healthNotify: 'success' }).fetchImpl,
    now: NOW,
  });
  const run3 = await health({
    env,
    fetch: stubFetch({ lastScheduleRun, healthMarker: 'success' }).fetchImpl,
    now: NOW,
  });
  assert.deepEqual(
    [run2.notify, run2.alreadyPaged, run3.notify, run3.alreadyPaged],
    ['false', 'true', 'false', 'true']
  );
});

test('a healthy run re-arms the next stale episode', async () => {
  const env = { GITHUB_TOKEN: 'gh', GITHUB_REPOSITORY: 'Kilo-Org/cloud' };
  const healthy = await health({ env, fetch: stubFetch().fetchImpl, now: NOW });
  assert.deepEqual(healthy, { stale: 'false', notify: 'false', alreadyPaged: 'false' });
  const next = await health({
    env,
    fetch: stubFetch({
      lastScheduleRun: { id: 40, run_started_at: '2026-11-27T10:00:00Z' },
      healthNotify: 'skipped',
      healthFallback: 'skipped',
      healthMarker: 'skipped',
    }).fetchImpl,
    now: NOW,
  });
  assert.equal(next.notify, 'true');
  assert.equal(next.alreadyPaged, 'false');
});

test('a scheduled watch success after the paged run ends that episode', async () => {
  const env = { GITHUB_TOKEN: 'gh', GITHUB_REPOSITORY: 'Kilo-Org/cloud' };
  // The marker came from 10:00, but the watch succeeded at 10:30 and went stale again.
  const stub = stubFetch({
    lastScheduleRun: { id: 40, run_started_at: '2026-11-27T10:30:00Z' },
    lastHealth: { id: 51, run_started_at: '2026-11-27T10:00:00Z' },
    healthMarker: 'success',
  });
  const outputs = await health({ env, fetch: stub.fetchImpl, now: NOW });
  assert.equal(outputs.notify, 'true');
  assert.equal(outputs.alreadyPaged, 'false');
});

test('a health failure stays quiet after a delivered page and fails loud without a receipt', async () => {
  const paged = stubFetch({
    lastScheduleRun: { id: 40, run_started_at: '2026-11-27T10:00:00Z' },
    healthNotify: 'success',
  });
  assert.deepEqual(await healthFailure({ env: ENV, fetch: paged.fetchImpl }), {
    alreadyPaged: 'true',
  });
  const unpaged = stubFetch({
    lastScheduleRun: { id: 40, run_started_at: '2026-11-27T10:00:00Z' },
  });
  const failed = await healthFailure({ env: ENV, fetch: unpaged.fetchImpl });
  assert.equal(failed.notify, 'true');
  assert.match(JSON.parse(failed.payload).text, /^bot: /);
  assert.match(JSON.parse(failed.payload).text, /actions\/runs\/9/);
  // An unreadable history is not proof: page.
  const broken = await healthFailure({
    env: ENV,
    fetch: async () => {
      throw new Error('github down');
    },
  });
  assert.equal(broken.notify, 'true');
});

test('a health re-run reads its own earlier attempt', async () => {
  const env = { GITHUB_TOKEN: 'gh', GITHUB_REPOSITORY: 'Kilo-Org/cloud', GITHUB_RUN_ID: '9' };
  const stub = stubFetch({
    lastScheduleRun: { id: 40, run_started_at: '2026-11-27T10:00:00Z' },
    currentAttempt: 2,
    previousAttempt: { id: 9, run_attempt: 1, conclusion: 'success' },
    healthNotify: 'success',
  });
  assert.equal((await health({ env, fetch: stub.fetchImpl, now: NOW })).notify, 'false');
  assert.ok(stub.calls.some(url => url.includes('/actions/runs/9/attempts/1/jobs?')));
});
