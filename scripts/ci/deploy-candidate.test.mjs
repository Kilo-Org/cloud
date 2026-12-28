import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import {
  CANONICAL_WORKFLOW_PATH,
  DEPLOY_GATE_JOB_NAME,
  ENFORCING_MARKER_STEP,
  VERDICT_JOB_NAME,
  collectEvidence,
  decideAdmission,
  decideLatestAdmitted,
  deployGateMode,
  parseCliArgs,
} from './deploy-candidate.mjs';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const D = 'd'.repeat(40);
const CHAIN = [D, C, B, A];
const WORKFLOW = { id: 4242, path: CANONICAL_WORKFLOW_PATH };

function markerStep(overrides = {}) {
  return { name: ENFORCING_MARKER_STEP, status: 'completed', conclusion: 'success', ...overrides };
}

function gateJobs(overrides = {}) {
  return [
    {
      name: VERDICT_JOB_NAME,
      status: 'completed',
      conclusion: 'success',
      started_at: '2026-12-28T00:00:00Z',
      steps: [markerStep()],
      ...(overrides.verdict ?? {}),
    },
    {
      name: DEPLOY_GATE_JOB_NAME,
      status: 'completed',
      conclusion: 'success',
      started_at: '2026-12-28T00:05:00Z',
      steps: [markerStep()],
      ...(overrides.gate ?? {}),
    },
  ];
}

let nextRunId = 100;

function run(sha, conclusion, overrides = {}) {
  nextRunId += 1;
  return {
    id: nextRunId,
    workflow_id: WORKFLOW.id,
    path: CANONICAL_WORKFLOW_PATH,
    event: 'push',
    head_branch: 'main',
    head_sha: sha,
    status: 'completed',
    conclusion,
    run_attempt: 1,
    repository: { full_name: 'Kilo-Org/cloud' },
    head_repository: { full_name: 'Kilo-Org/cloud' },
    ...(conclusion === 'success' || conclusion === 'cancelled' ? { jobs: gateJobs() } : {}),
    ...overrides,
  };
}

function evidence(runs, overrides = {}) {
  return { workflow: WORKFLOW, runs, runsComplete: true, firstParentChain: CHAIN, ...overrides };
}

function admit(sha, runs, extra = {}) {
  return decideAdmission({ mode: 'enforce', sha, evidence: evidence(runs), ...extra });
}

test('mode mapping keeps off, absent and shadow on the legacy path and never admits invalid values', () => {
  assert.equal(deployGateMode(undefined), 'legacy');
  assert.equal(deployGateMode(''), 'legacy');
  assert.equal(deployGateMode('off'), 'legacy');
  assert.equal(deployGateMode('shadow'), 'legacy');
  assert.equal(deployGateMode('enforce'), 'enforce');
  assert.equal(deployGateMode('hold'), 'hold');
  assert.equal(deployGateMode('ENFORCE'), 'invalid');
  assert.equal(deployGateMode('on'), 'invalid');
  assert.deepEqual(decideAdmission({ mode: 'off', sha: D }), { kind: 'legacy' });
  assert.deepEqual(decideAdmission({ mode: 'shadow', sha: D }), { kind: 'legacy' });
  assert.equal(
    decideAdmission({ mode: 'hold', sha: D, evidence: evidence([run(D, 'success')]) }).kind,
    'held'
  );
  assert.equal(
    decideAdmission({ mode: 'bogus', sha: D, evidence: evidence([run(D, 'success')]) }).kind,
    'held'
  );
});

test('a qualifying green at the newest position is admitted with its run and attempt', () => {
  const green = run(D, 'success', { run_attempt: 2 });
  const decision = admit(D, [green]);
  assert.deepEqual(decision, { kind: 'admitted', sha: D, runId: green.id, runAttempt: 2 });
});

test('green then red then green admits only the newest green', () => {
  const runs = [run(A, 'success'), run(B, 'failure'), run(C, 'success')];
  assert.equal(admit(C, runs).kind, 'admitted');
  assert.equal(admit(A, runs).kind, 'held');
  assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence: evidence(runs) }).sha, C);
});

test('an older green behind a newer red is held by first-parent position, not completion time', () => {
  const olderGreenCompletedLater = run(A, 'success', { run_attempt: 3 });
  const newerRed = run(B, 'failure');
  assert.equal(admit(A, [newerRed, olderGreenCompletedLater]).kind, 'held');
  assert.equal(
    decideLatestAdmitted({
      mode: 'enforce',
      evidence: evidence([newerRed, olderGreenCompletedLater]),
    }).kind,
    'held'
  );
});

test('a late rerun of an older run does not override a newer red', () => {
  const runs = [run(C, 'timed_out'), run(B, 'success', { run_attempt: 4 })];
  assert.equal(admit(B, runs).kind, 'held');
});

test('skipped verdict or deploy-gate jobs never qualify', () => {
  const skippedVerdict = run(D, 'success', {
    jobs: gateJobs({ verdict: { conclusion: 'skipped' } }),
  });
  const skippedGate = run(D, 'success', { jobs: gateJobs({ gate: { conclusion: 'skipped' } }) });
  assert.equal(admit(D, [skippedVerdict]).kind, 'held');
  assert.equal(admit(D, [skippedGate]).kind, 'held');
});

test('a pre-cutover success without the enforcing marker step never qualifies', () => {
  const noMarker = run(D, 'success', {
    jobs: gateJobs({
      gate: { steps: [{ name: 'Record result', status: 'completed', conclusion: 'success' }] },
    }),
  });
  const failedMarker = run(D, 'success', {
    jobs: gateJobs({ verdict: { steps: [markerStep({ conclusion: 'failure' })] } }),
  });
  assert.equal(admit(D, [noMarker]).kind, 'held');
  assert.equal(admit(D, [failedMarker]).kind, 'held');
});

test('a pending run replaced before any job started is ignored', () => {
  const replaced = run(C, 'cancelled', {
    jobs: [
      { name: VERDICT_JOB_NAME, status: 'queued', conclusion: null, started_at: null, steps: [] },
    ],
  });
  const noJobsAtAll = run(C, 'cancelled', { jobs: [] });
  assert.equal(admit(B, [replaced, run(B, 'success')]).kind, 'admitted');
  assert.equal(admit(B, [noJobsAtAll, run(B, 'success')]).kind, 'admitted');
});

test('a cancelled run that started executing holds older greens', () => {
  const interrupted = run(C, 'cancelled', {
    jobs: [
      {
        name: VERDICT_JOB_NAME,
        status: 'completed',
        conclusion: 'cancelled',
        started_at: '2026-12-28T00:00:00Z',
        steps: [],
      },
    ],
  });
  assert.equal(admit(B, [interrupted, run(B, 'success')]).kind, 'held');
});

test('incomplete or inconsistent evidence is an error, never an admission', () => {
  const green = run(D, 'success');
  assert.equal(
    decideAdmission({
      mode: 'enforce',
      sha: D,
      evidence: evidence([green], { runsComplete: false }),
    }).kind,
    'error'
  );
  assert.equal(
    decideAdmission({ mode: 'enforce', sha: D, evidence: evidence([green, { ...green }]) }).kind,
    'error'
  );
  const missingJobs = run(D, 'success');
  delete missingJobs.jobs;
  assert.equal(admit(D, [missingJobs]).kind, 'error');
  const malformed = run(D, 'success', { head_sha: 'not-a-sha' });
  assert.equal(admit(D, [malformed]).kind, 'error');
  assert.equal(
    decideAdmission({
      mode: 'enforce',
      sha: D,
      evidence: evidence([green], { workflow: { id: 1, path: '.github/workflows/other.yml' } }),
    }).kind,
    'error'
  );
});

test('non-canonical runs cannot qualify or block', () => {
  const forkGreen = run(D, 'success', { head_repository: { full_name: 'someone/cloud' } });
  const dispatchGreen = run(D, 'success', { event: 'workflow_dispatch' });
  const branchGreen = run(D, 'success', { head_branch: 'feature' });
  const otherWorkflowGreen = run(D, 'success', { workflow_id: 99 });
  for (const candidate of [forkGreen, dispatchGreen, branchGreen, otherWorkflowGreen]) {
    assert.equal(admit(D, [candidate]).kind, 'held');
  }
});

test('the candidate must sit on the first-parent chain and not predate the deployed baseline', () => {
  const outside = 'e'.repeat(40);
  assert.equal(admit(outside, [run(outside, 'success')]).kind, 'held');
  assert.equal(admit(B, [run(B, 'success')], { baselineSha: C }).kind, 'held');
  assert.equal(admit(C, [run(C, 'success')], { baselineSha: C }).kind, 'admitted');
  assert.equal(admit(C, [run(C, 'success')], { baselineSha: outside }).kind, 'error');
  assert.equal(admit('xyz', []).kind, 'error');
});

test('a running newer candidate neither displaces a green nor clears a red', () => {
  const running = run(D, null, { status: 'in_progress' });
  delete running.jobs;
  assert.equal(admit(C, [running, run(C, 'success')]).kind, 'admitted');
  assert.equal(admit(B, [running, run(C, 'startup_failure'), run(B, 'success')]).kind, 'held');
});

test('latest returns the newest admitted SHA and holds when the newest completed decision is red', () => {
  const redTip = [run(D, 'failure'), run(C, 'success')];
  assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence: evidence(redTip) }).kind, 'held');
  const greenTip = [run(D, 'success'), run(C, 'failure'), run(B, 'success')];
  const latest = decideLatestAdmitted({ mode: 'enforce', evidence: evidence(greenTip) });
  assert.equal(latest.kind, 'admitted');
  assert.equal(latest.sha, D);
  assert.equal(decideLatestAdmitted({ mode: 'hold', evidence: evidence(greenTip) }).kind, 'held');
  assert.deepEqual(decideLatestAdmitted({ mode: 'shadow' }), { kind: 'legacy' });
});

test('CLI argument parsing is exact', () => {
  assert.deepEqual(parseCliArgs(['require', '--sha', A]), {
    command: 'require',
    sha: A,
    baselineSha: null,
  });
  assert.deepEqual(parseCliArgs(['latest', '--baseline', B]), {
    command: 'latest',
    sha: null,
    baselineSha: B,
  });
  assert.equal(parseCliArgs(['require', '--sha', 'abc']), null);
  assert.equal(parseCliArgs(['require', '--sha', A, '--extra', 'x']), null);
  assert.equal(parseCliArgs(['latest', '--sha', A]), null);
  assert.equal(parseCliArgs(['admit', '--sha', A]), null);
  assert.equal(parseCliArgs(['require', '--sha', A, '--sha', B]), null);
});

test('CLI exits non-zero without touching the network in legacy, hold and invalid modes', () => {
  const script = new URL('./deploy-candidate.mjs', import.meta.url).pathname;
  for (const [mode, reason] of [
    ['off', 'legacy'],
    ['shadow', 'legacy'],
    ['hold', 'hold'],
    ['bogus', 'invalid'],
  ]) {
    const result = spawnSync(process.execPath, [script, 'require', '--sha', A], {
      encoding: 'utf8',
      env: { ...process.env, CI_DEPLOY_GATE: mode, GITHUB_TOKEN: '', GH_TOKEN: '' },
    });
    assert.equal(result.status, 1, mode);
    assert.match(result.stderr, new RegExp(reason));
    assert.equal(result.stdout, '');
  }
  const usage = spawnSync(process.execPath, [script, 'require', '--sha', 'nope'], {
    encoding: 'utf8',
    env: process.env,
  });
  assert.equal(usage.status, 2);
});

function fakeResponse(payload, status = 200) {
  return { status, json: async () => payload };
}

test('the adapter paginates runs and same-attempt jobs and sends the token only to api.github.com', async () => {
  const green = run(D, 'success');
  const { jobs, ...greenWithoutJobs } = green;
  const filler = Array.from({ length: 99 }, (_, index) =>
    run(A, null, { id: 5000 + index, status: 'queued', head_sha: A })
  );
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    assert.ok(url.startsWith('https://api.github.com/'), url);
    assert.equal(init.headers.authorization, 'Bearer test-token');
    if (url.endsWith('/actions/workflows/ci.yml'))
      return fakeResponse({ id: WORKFLOW.id, path: CANONICAL_WORKFLOW_PATH });
    if (url.includes(`/actions/workflows/${WORKFLOW.id}/runs?per_page=100&page=1`)) {
      return fakeResponse({ total_count: 101, workflow_runs: [greenWithoutJobs, ...filler] });
    }
    if (url.includes(`/actions/workflows/${WORKFLOW.id}/runs?per_page=100&page=2`)) {
      return fakeResponse({ total_count: 101, workflow_runs: [run(C, 'failure', { id: 6001 })] });
    }
    if (url.includes(`/actions/runs/${green.id}/attempts/1/jobs?per_page=100&page=1`)) {
      return fakeResponse({ total_count: jobs.length, jobs });
    }
    throw new Error(`unexpected url ${url}`);
  };
  const collected = await collectEvidence({
    fetchFn,
    token: 'test-token',
    repository: 'Kilo-Org/cloud',
    firstParentChain: CHAIN,
  });
  assert.equal(collected.runs.length, 101);
  assert.equal(collected.runsComplete, true);
  assert.equal(decideAdmission({ mode: 'enforce', sha: D, evidence: collected }).kind, 'admitted');
  assert.ok(calls.length >= 4);
});

test('the adapter fails closed on incomplete pages, foreign hosts and non-200 responses', async () => {
  const incomplete = async url => {
    if (url.endsWith('/actions/workflows/ci.yml'))
      return fakeResponse({ id: WORKFLOW.id, path: CANONICAL_WORKFLOW_PATH });
    return fakeResponse({ total_count: 500, workflow_runs: [] });
  };
  await assert.rejects(
    collectEvidence({
      fetchFn: incomplete,
      token: 't',
      repository: 'Kilo-Org/cloud',
      firstParentChain: CHAIN,
    }),
    /incomplete/
  );
  await assert.rejects(
    collectEvidence({
      fetchFn: incomplete,
      token: 't',
      repository: 'Kilo-Org/cloud',
      firstParentChain: CHAIN,
      apiBase: 'https://evil.example',
    }),
    /not-allowed/
  );
  await assert.rejects(
    collectEvidence({
      fetchFn: async () => fakeResponse({}, 503),
      token: 't',
      repository: 'Kilo-Org/cloud',
      firstParentChain: CHAIN,
    }),
    /status-503/
  );
  await assert.rejects(
    collectEvidence({
      fetchFn: incomplete,
      token: '',
      repository: 'Kilo-Org/cloud',
      firstParentChain: CHAIN,
    }),
    /token-missing/
  );
});
