import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  const row = {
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
  if (row.jobs) {
    row.jobs = row.jobs.map((job, index) => ({
      id: index + 1,
      run_id: row.id,
      run_attempt: row.run_attempt,
      head_sha: row.head_sha,
      ...job,
    }));
  }
  return row;
}

function evidence(runs, overrides = {}) {
  return { workflow: WORKFLOW, runs, runsComplete: true, firstParentChain: CHAIN, ...overrides };
}

function admit(sha, runs, extra = {}) {
  return decideAdmission({ mode: 'enforce', sha, evidence: evidence(runs), ...extra });
}

test('only an unambiguous active exact push can request another catalog check', () => {
  for (const status of ['queued', 'in_progress', 'requested', 'waiting', 'pending']) {
    const pending = run(C, null, { status });
    assert.deepEqual(admit(C, [pending]), { kind: 'held', reason: 'main-run-pending' });
    for (const sha of [C, D])
      assert.equal(
        admit(C, [pending, run(sha, 'failure')]).reason,
        'newer-or-equal-main-run-is-red'
      );
    assert.equal(
      decideLatestAdmitted({ mode: 'enforce', evidence: evidence([pending, run(B, 'success')]) })
        .sha,
      B
    );
  }
  for (const runs of [
    [],
    [run(C, 'cancelled')],
    [run(C, 'cancelled', { jobs: [] })],
    [run(C, 'success', { jobs: [] })],
  ]) {
    const result = admit(C, runs);
    assert.notEqual(result.kind, 'admitted');
    assert.notEqual(result.reason, 'main-run-pending');
  }
});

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
        runner_id: 7,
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
  assert.equal(admit(outside, []).kind, 'held');
  assert.equal(admit(D, [run(D, 'success'), run(outside, 'failure')]).kind, 'error');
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

test('an independent same-SHA red blocks even a later green; a green rerun clears its own red', () => {
  const green = run(D, 'success', { run_attempt: 2 });
  const red = run(D, 'failure', { run_attempt: 3 });
  for (const runs of [
    [green, red],
    [red, green],
  ]) {
    assert.equal(admit(D, runs).kind, 'held');
    assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence: evidence(runs) }).kind, 'held');
  }
  green.previous = run(D, 'failure', { id: green.id });
  assert.equal(admit(D, [green]).kind, 'admitted');
  assert.equal(admit(D, [run(D, 'failure', { run_attempt: 2, previous: green })]).kind, 'held');
});

test('indeterminate status or conclusion fails closed even behind a newer running main push', () => {
  for (const [status, conclusion] of [
    ['completed', null],
    ['unknown', 'failure'],
    ['completed', 'unknown'],
    ['queued', 'success'],
    ['in_progress', 'failure'],
    ['completed', 'queued'],
  ]) {
    const rows = [
      run(D, null, { status: 'queued' }),
      run(C, conclusion, { status }),
      run(B, 'success'),
    ];
    assert.equal(admit(B, rows).kind, 'error');
    assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence: evidence(rows) }).kind, 'error');
  }
});

test('unstarted terminal cancellation is ignored unless a step executed', () => {
  const cancelled = run(D, 'cancelled', {
    jobs: [
      { name: 'test', status: 'completed', conclusion: 'cancelled', started_at: null, steps: [] },
    ],
  });
  const rows = [cancelled, run(C, 'success')];
  assert.equal(admit(C, rows).kind, 'admitted');
  cancelled.jobs[0].steps.push(markerStep({ conclusion: 'skipped' }));
  assert.equal(admit(C, rows).kind, 'admitted');
  cancelled.jobs[0].steps.push(markerStep());
  assert.equal(admit(C, rows).kind, 'held');
});

test('mixed job identities or duplicate IDs cannot prove the selected run', () => {
  for (const invalid of [{ run_attempt: 1 }, { run_id: 1 }, { head_sha: C }, { id: 2 }]) {
    const row = run(D, 'success', { run_attempt: 2 });
    Object.assign(row.jobs[0], invalid);
    assert.equal(admit(D, [row]).kind, 'error');
  }
});

test('duplicate jobs, duplicate markers and decorated names cannot qualify', () => {
  for (const index of [0, 1]) {
    const row = run(D, 'success');
    const job = row.jobs[index];
    row.jobs.push({ ...job, id: 3 });
    assert.equal(admit(D, [row]).kind, 'error');
    row.jobs.pop();
    job.steps.push(markerStep());
    assert.equal(admit(D, [row]).kind, 'held');
    job.steps.pop();
    job.name += ' (matrix)';
    assert.equal(admit(D, [row]).kind, 'held');
  }
});

test('workflow path and repository are independently required for both red and green', () => {
  for (const mismatch of [
    { path: '.github/workflows/copied.yml' },
    { repository: { full_name: 'fork/cloud' } },
  ]) {
    assert.equal(admit(D, [run(D, 'success', mismatch)]).kind, 'held');
    assert.equal(admit(C, [run(D, 'failure', mismatch), run(C, 'success')]).kind, 'admitted');
  }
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

function adapter(rows, respond, options = {}) {
  const calls = [];
  const fetchFn = async (url, init) => {
    const { origin, pathname, searchParams } = new URL(url);
    calls.push(url);
    assert.equal(origin, 'https://api.github.com');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.headers.authorization, 'Bearer test-token');
    if (pathname.endsWith('/actions/workflows/ci.yml')) return fakeResponse(WORKFLOW);
    if (pathname.endsWith(`/actions/workflows/${WORKFLOW.id}/runs`)) {
      assert.equal(searchParams.get('branch'), 'main');
      assert.equal(searchParams.get('event'), 'push');
      if (!searchParams.has('head_sha')) {
        assert.equal(searchParams.get('page'), '1');
        return fakeResponse({
          total_count: options.total ?? rows.length,
          workflow_runs: structuredClone(rows),
        });
      }
    }
    return fakeResponse(structuredClone(await respond(pathname, searchParams)));
  };
  return {
    calls,
    collect: args =>
      collectEvidence({
        fetchFn,
        repository: 'Kilo-Org/cloud',
        token: 'test-token',
        firstParentChain: CHAIN,
        ...args,
      }),
  };
}

test('40,000-run history settles at the tip without jobs from unrelated or older runs', async () => {
  const tip = run(D, 'success');
  const { jobs, ...listed } = tip;
  const rows = [listed, run(C, 'success'), run(B, 'cancelled'), run(A, 'failure')];
  while (rows.length < 100) rows.push({ event: 'pull_request', head_repository: null });
  const api = adapter(
    rows,
    (path, params) => {
      if (params.get('head_sha') === D) return { total_count: 1, workflow_runs: [listed] };
      assert.ok(path.endsWith(`/runs/${tip.id}/attempts/1/jobs`));
      return { total_count: jobs.length, jobs };
    },
    { total: 40_000 }
  );
  const collected = await api.collect();
  assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence: collected }).sha, D);
  assert.ok(api.calls.length <= 6);
});

test('exact pagination finds a same-SHA red beyond the visible history prefix', async () => {
  const green = run(D, 'success');
  const page = [green, ...Array.from({ length: 99 }, () => run(D, null, { status: 'queued' }))];
  const api = adapter(
    page,
    (path, params) => {
      if (path.endsWith('/jobs')) return { total_count: 2, jobs: green.jobs };
      return {
        total_count: 101,
        workflow_runs: params.get('page') === '1' ? page : [run(D, 'failure')],
      };
    },
    { total: 40_000 }
  );
  assert.equal(
    decideLatestAdmitted({ mode: 'enforce', evidence: await api.collect() }).kind,
    'held'
  );
});

test('odd noncanonical rows cannot trigger jobs or invalidate evidence', async () => {
  const green = run(C, 'success');
  const rows = [
    run(D, 'success', { repository: null, id: 'bad', head_branch: 'feature' }),
    run(D, 'cancelled', { event: 'pull_request', head_repository: null, status: null }),
    run(D, 'success', { path: 'elsewhere', run_attempt: null }),
    run(D, 'success'),
    green,
    run(B, 'success'),
  ];
  const api = adapter(rows, path => {
    assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
    return { total_count: 2, jobs: green.jobs };
  });
  assert.equal(admit(C, [], { evidence: await api.collect({ sha: C }) }).kind, 'admitted');
  assert.equal(api.calls.filter(url => url.includes('/jobs?')).length, 1);
});

test('pending and cancelled reruns retain earlier reds for latest and require', async () => {
  for (const status of ['queued', 'in_progress', 'completed']) {
    for (const conclusion of ['failure', 'timed_out', 'startup_failure']) {
      const current = run(D, status === 'completed' ? 'cancelled' : null, {
        status,
        run_attempt: 3,
      });
      const second = run(D, 'cancelled', { id: current.id, run_attempt: 2 });
      const first = run(D, conclusion, { id: current.id });
      const green = run(C, 'success');
      const api = adapter([current, green], path => {
        if (path.endsWith(`/runs/${green.id}/attempts/1/jobs`)) {
          return { total_count: 2, jobs: green.jobs };
        }
        if (path.endsWith('/jobs')) return { total_count: 0, jobs: [] };
        if (path.endsWith(`/runs/${current.id}/attempts/2`)) return second;
        assert.ok(path.endsWith(`/runs/${current.id}/attempts/1`));
        return first;
      });
      assert.equal(
        decideLatestAdmitted({ mode: 'enforce', evidence: await api.collect() }).kind,
        'held'
      );
      assert.equal(admit(C, [], { evidence: await api.collect({ sha: C }) }).kind, 'held');
      // The exact same older green must pass when no red preceded the replacement.
      first.conclusion = 'cancelled';
      assert.equal(admit(C, [], { evidence: await api.collect({ sha: C }) }).kind, 'admitted');
    }
  }
});

test('a pending retry cannot erase a red even when an older green is proven', () => {
  const prior = run(D, 'failure');
  const green = run(C, 'success');
  for (const status of ['queued', 'in_progress', 'completed']) {
    const current = run(D, status === 'completed' ? 'cancelled' : null, {
      status,
      jobs: [],
      id: prior.id,
      run_attempt: 2,
      previous: prior,
    });
    assert.equal(admit(C, [current, green]).kind, 'held');
    assert.equal(admit(C, [green]).kind, 'admitted');
  }
});

test('a same-SHA red settles the window without fetching sibling jobs', async () => {
  const api = adapter([run(D, 'success'), run(D, 'failure')], () => assert.fail('unneeded jobs'));
  const collected = await api.collect({ sha: D });
  assert.equal(admit(D, [], { evidence: collected }).kind, 'held');
  assert.equal(api.calls.length, 2);
});

test('a pending rerun cannot authorize from a prior green or mix attempt identities', async () => {
  const current = run(D, null, { status: 'queued', run_attempt: 2 });
  const prior = run(D, 'success', { id: current.id });
  const api = adapter([current], path =>
    path.endsWith('/jobs') ? { total_count: 2, jobs: prior.jobs } : prior
  );
  assert.equal(
    decideLatestAdmitted({ mode: 'enforce', evidence: await api.collect() }).kind,
    'held'
  );
  prior.head_sha = C;
  await assert.rejects(api.collect(), /invalid-previous-attempt/);
});

test('job pagination rejects changing totals, mixed attempts and repeated IDs across pages', async () => {
  const green = run(D, 'success', { run_attempt: 2 });
  const [verdict, gate] = green.jobs;
  const page = Array.from({ length: 30 }, (_, i) => ({ ...gate, id: i + 3, name: `other-${i}` }));
  page[0] = verdict;
  for (const [total, last, expected] of [
    [32, gate, /total-count-changed/],
    [31, { ...gate, run_attempt: 1 }, /job-identity/],
    [31, { ...gate, id: 1 }, /job-identity/],
    [31, gate, null],
  ]) {
    const api = adapter([green], (path, params) => {
      assert.ok(path.endsWith(`/runs/${green.id}/attempts/2/jobs`));
      return params.get('page') === '1'
        ? { total_count: 31, jobs: page }
        : { total_count: total, jobs: [last] };
    });
    if (expected) await assert.rejects(api.collect(), expected);
    else
      assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence: await api.collect() }).sha, D);
  }
});

test('request cap and total deadline stop unbounded evidence collection', async () => {
  const api = adapter(
    [run(D, null, { status: 'queued' })],
    () => ({ total_count: 0, workflow_runs: [] }),
    { total: 1000 }
  );
  const chain = Array.from({ length: 110 }, (_, i) => i.toString(16).padStart(40, '0'));
  chain.push(D);
  await assert.rejects(api.collect({ firstParentChain: chain, deadline: 0 }), /deadline/);
  assert.equal(api.calls.length, 0);
  await assert.rejects(api.collect({ firstParentChain: chain }), /request-limit/);
  assert.equal(api.calls.length, 100);
});

test('missing identity on an otherwise matching red is indeterminate in both windows', async () => {
  const green = run(C, 'success');
  for (const field of [
    'workflow_id',
    'event',
    'path',
    'head_branch',
    'repository',
    'head_repository',
  ]) {
    const red = run(D, 'failure');
    delete red[field];
    assert.equal(admit(C, [red, green]).kind, 'error');
    for (const truncated of [true, false]) {
      const api = adapter(
        truncated ? [green] : [red, green],
        (path, params) => {
          if (path.endsWith('/jobs')) return { total_count: 2, jobs: green.jobs };
          const matches = [red, green].filter(row => row.head_sha === params.get('head_sha'));
          return { total_count: matches.length, workflow_runs: matches };
        },
        truncated ? { total: 40_000 } : {}
      );
      await assert.rejects(api.collect({ sha: C }), /incomplete-run-identity/);
    }
  }
});

test('runner assignment and active jobs count as execution, synthetic start timestamps do not', () => {
  for (const [status, conclusion, runner_id, started_at, expected] of [
    ['completed', 'skipped', 0, '2026-12-28T00:00:00Z', 'admitted'],
    ['completed', 'cancelled', 0, '2026-12-28T00:00:00Z', 'admitted'],
    ['completed', 'cancelled', 1, null, 'held'],
    ['in_progress', null, 0, null, 'held'],
  ]) {
    const row = run(D, 'cancelled', {
      jobs: [{ name: 'test', runner_id, started_at, status, conclusion, steps: [] }],
    });
    assert.equal(admit(C, [row, run(C, 'success')]).kind, expected);
  }
});

test('window refresh catches red, membership and attempt changes while jobs load at a fixed tip', async () => {
  for (const change of ['red', 'membership', 'retry', 'conclusion']) {
    for (const truncated of [true, false]) {
      for (const sha of [null, C]) {
        const newer =
          change === 'conclusion' ? run(D, 'skipped') : run(D, null, { status: 'queued' });
        const green = run(C, 'success');
        const rows = [newer, green];
        const api = adapter(
          rows,
          (path, params) => {
            if (path.endsWith('/jobs')) {
              if (change === 'membership') rows.push(run(D, 'failure'));
              else if (change === 'retry') newer.run_attempt = 2;
              else Object.assign(newer, { status: 'completed', conclusion: 'failure' });
              return { total_count: 2, jobs: green.jobs };
            }
            if (path.endsWith('/attempts/1')) return run(D, 'failure', { id: newer.id });
            const matches = rows.filter(row => row.head_sha === params.get('head_sha'));
            return { total_count: matches.length, workflow_runs: matches };
          },
          truncated ? { total: 40_000 } : {}
        );
        const collected = await api.collect({ sha });
        const decision = sha
          ? admit(C, [], { evidence: collected })
          : decideLatestAdmitted({ mode: 'enforce', evidence: collected });
        assert.equal(decision.kind, 'held', `${change}/${truncated}/${sha}`);
      }
    }
  }
});

test('a tip failure between closing batches blocks both commands at the final main-push snapshot', async () => {
  const chain = ['e'.repeat(40), ...CHAIN];
  for (const sha of [null, A]) {
    const rows = chain.map(head =>
      run(head, head === A ? 'success' : null, head === A ? {} : { status: 'queued' })
    );
    let candidateReads = 0;
    const api = adapter(
      rows,
      (path, params) => {
        if (path.endsWith('/jobs')) return { total_count: 2, jobs: rows.at(-1).jobs };
        const head = params.get('head_sha');
        if (head === A && ++candidateReads === 2) {
          Object.assign(rows[0], { status: 'completed', conclusion: 'failure' });
        }
        return { total_count: 1, workflow_runs: rows.filter(row => row.head_sha === head) };
      },
      { total: 40_000 }
    );
    const collected = await api.collect({ sha, firstParentChain: chain });
    assert.equal(candidateReads, 2);
    const decision = sha
      ? admit(A, [], { evidence: collected })
      : decideLatestAdmitted({ mode: 'enforce', evidence: collected });
    assert.equal(decision.kind, 'held');
  }
});

test('one closing page must cover all exact run IDs or admission holds', async () => {
  const green = run(C, 'success');
  const extra = run(D, null, { status: 'queued' });
  const api = adapter(
    [green],
    (path, params) => {
      if (path.endsWith('/jobs')) return { total_count: 2, jobs: green.jobs };
      return { total_count: 1, workflow_runs: [params.get('head_sha') === D ? extra : green] };
    },
    { total: 40_000 }
  );
  await assert.rejects(api.collect({ sha: C }), /run-window-uncovered/);
});

test('three queued runs starting during a read admit an older green within one window', async () => {
  for (const truncated of [true, false]) {
    const green = run(A, 'success');
    const rows = [D, C, B].map(head => run(head, null, { status: 'queued' }));
    rows.push(green);
    let jobReads = 0;
    const api = adapter(
      rows,
      (path, params) => {
        if (path.endsWith('/jobs')) {
          jobReads++;
          for (const row of rows.slice(0, 3)) row.status = 'in_progress';
          return { total_count: 2, jobs: green.jobs };
        }
        return {
          total_count: 1,
          workflow_runs: rows.filter(row => row.head_sha === params.get('head_sha')),
        };
      },
      truncated ? { total: 40_000 } : {}
    );
    const collected = await api.collect({ sha: A });
    assert.equal(admit(A, [], { evidence: collected }).kind, 'admitted');
    assert.equal(jobReads, 1);
    const last = new URL(api.calls.at(-1));
    assert.ok(last.pathname.endsWith('/runs'));
    assert.equal(last.searchParams.has('head_sha'), false);
  }
});

test('inconsistent prefix and exact row restart the window; persistent drift never admits', async () => {
  const green = run(D, 'success');
  for (const persistent of [false, true]) {
    let count = 0;
    const api = adapter(
      [green],
      (path, params) => {
        if (path.endsWith('/jobs')) return { total_count: 2, jobs: green.jobs };
        if (params.get('head_sha') !== D) return { total_count: 0, workflow_runs: [] };
        count++;
        return {
          total_count: 1,
          workflow_runs: [persistent || count === 1 ? { ...green, id: 9999 } : green],
        };
      },
      { total: 40_000 }
    );
    if (persistent) await assert.rejects(api.collect(), /run-window-changed/);
    else
      assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence: await api.collect() }).sha, D);
    assert.ok(count > 1);
  }
});

test('exact and baseline windows cannot be replayed; a second green ID is ambiguous', async () => {
  const green = run(D, 'success');
  const api = adapter([green], () => ({ total_count: 2, jobs: green.jobs }));
  const collected = await api.collect({ sha: D, baselineSha: C });
  assert.equal(
    admit(D, [], { evidence: collected, baselineSha: B }).reason,
    'wrong-evidence-window'
  );
  assert.equal(
    decideLatestAdmitted({ mode: 'enforce', evidence: collected, baselineSha: C }).reason,
    'wrong-evidence-window'
  );
  assert.equal(admit(D, [green, run(D, 'success')]).reason, 'multiple-green-runs-for-one-sha');
});

test('an unmarked attempt-two success cannot clear a newer failure', async () => {
  const rerun = run(D, 'success', { run_attempt: 2 });
  const green = run(C, 'success');
  const api = adapter([rerun, green], path => {
    if (path.endsWith(`/runs/${rerun.id}/attempts/1`)) return run(D, 'failure', { id: rerun.id });
    if (path.endsWith(`/runs/${rerun.id}/attempts/2/jobs`)) return { total_count: 0, jobs: [] };
    return { total_count: 2, jobs: green.jobs };
  });
  assert.equal(admit(C, [], { evidence: await api.collect({ sha: C }) }).kind, 'held');
});

test('large rerun uses bounded concurrent thirty-job pages, including its last verdict', async () => {
  const green = run(D, 'success', { run_attempt: 2 });
  const jobs = Array.from({ length: 225 }, (_, i) => ({
    ...green.jobs[0],
    id: i + 3,
    name: `other-${i}`,
  }));
  jobs[0] = green.jobs[0];
  jobs[224] = green.jobs[1];
  let active = 0;
  let peak = 0;
  const api = adapter([green], async (_path, params) => {
    assert.equal(params.get('per_page'), '30');
    const page = Number(params.get('page'));
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return { total_count: jobs.length, jobs: jobs.slice((page - 1) * 30, page * 30) };
  });
  assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence: await api.collect() }).sha, D);
  assert.ok(peak >= 2 && peak <= 4);
});

test('forty newer queued commits fit the budget with bounded concurrent exact queries', async () => {
  const chain = Array.from({ length: 40 }, (_, i) => i.toString(16).padStart(40, '0'));
  const rows = chain.map(sha => run(sha, null, { status: 'queued' }));
  chain.push(C);
  const green = run(C, 'success');
  rows.push(green);
  let active = 0;
  let peak = 0;
  const api = adapter(
    rows,
    async (path, params) => {
      if (path.endsWith('/jobs')) {
        assert.ok(peak >= 2 && peak <= 4);
        return { total_count: 2, jobs: green.jobs };
      }
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return {
        total_count: 1,
        workflow_runs: rows.filter(row => row.head_sha === params.get('head_sha')),
      };
    },
    { total: 40_000 }
  );
  const collected = await api.collect({ firstParentChain: chain, sha: C });
  assert.equal(admit(C, [], { evidence: collected }).kind, 'admitted');
  assert.ok(peak >= 2 && peak <= 4);
  assert.ok(api.calls.length <= 100);
});

test('baseline bounds job reads even if older positions have completed successes', async () => {
  const api = adapter([run(D, 'skipped'), run(C, 'success')], () => assert.fail('past baseline'));
  const collected = await api.collect({ baselineSha: D });
  assert.equal(
    decideLatestAdmitted({ mode: 'enforce', evidence: collected, baselineSha: D }).kind,
    'held'
  );
});

test('the total deadline includes the final response body', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const api = adapter([run(D, 'cancelled')], () => {
    now = 1001;
    return { total_count: 0, jobs: [] };
  });
  await assert.rejects(api.collect({ deadline: 1000, sha: D }), /deadline-exceeded/);
});

test('a stale checkout sees a newer main red and fails closed on a moving live tip', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'deploy-live-'));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_ALLOW_PROTOCOL: 'file',
    CI_DEPLOY_GATE: 'enforce',
    GITHUB_API_URL: 'https://api.github.com',
    GITHUB_TOKEN: 'test-token',
    GITHUB_REPOSITORY: 'Kilo-Org/cloud',
  };
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  try {
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'test');
    git('config', 'user.email', 'test@example.com');
    git('config', `url.file://${cwd}.insteadOf`, 'https://github.com/Kilo-Org/cloud.git');
    git('commit', '-qm', 'green', '--allow-empty');
    const pinned = git('rev-parse', 'HEAD');
    git('commit', '-qm', 'newer', '--allow-empty');
    const live = git('rev-parse', 'HEAD');
    git('checkout', '-q', '--detach', pinned);
    const green = run(pinned, 'success');
    const script = new URL('./deploy-candidate.mjs', import.meta.url).pathname;
    for (const [newer, tip, expected] of [
      [run(live, 'failure'), live, 1],
      [run(live, null, { status: 'queued', run_started_at: new Date().toISOString() }), live, 0],
      [run(live, null, { status: 'queued' }), pinned, 2],
    ]) {
      writeFileSync(
        join(cwd, 'api.mjs'),
        `
        globalThis.fetch = async url => {
          const body = url.endsWith('ci.yml') ? ${JSON.stringify(WORKFLOW)}
            : url.includes('/runs?') ? ${JSON.stringify({ total_count: 2, workflow_runs: [newer, green] })}
            : url.includes('/jobs?') ? ${JSON.stringify({ total_count: 2, jobs: green.jobs })}
            : url.endsWith('/git/ref/heads/main') ? {object: {sha: '${tip}'}} : null;
          return {status: 200, json: async () => body};
        };`
      );
      if (tip === live) {
        const summary = join(cwd, 'summary');
        const pending = newer.status === 'queued';
        for (const [mode, reason] of [
          ['hold', 'deploy-gate-hold'],
          ['enforce', pending ? 'verdict-pending' : 'newer-or-equal-main-run-is-red'],
        ]) {
          writeFileSync(summary, '');
          const result = spawnSync(
            process.execPath,
            ['--import', './api.mjs', script, '--entry', 'latest', '--baseline', pinned],
            {
              cwd,
              encoding: 'utf8',
              env: { ...env, GITHUB_SHA: live, GITHUB_STEP_SUMMARY: summary, CI_DEPLOY_GATE: mode },
            }
          );
          assert.equal(result.status, 1, result.stderr);
          const decision = JSON.parse(result.stdout);
          assert.equal(decision.reason, reason);
          assert.equal(decision.sha, live);
          const text = readFileSync(summary, 'utf8');
          for (const expected of [
            'held',
            reason,
            live,
            mode === 'hold' ? 'actions/workflows/ci.yml' : 'actions/runs/' + newer.id,
          ])
            assert.ok(text.includes(String(expected)), text);
        }
      }
      for (const args of [['require', '--sha', pinned], ['latest']]) {
        const result = spawnSync(process.execPath, ['--import', './api.mjs', script, ...args], {
          cwd,
          env,
          encoding: 'utf8',
        });
        assert.equal(result.status, expected, result.stderr);
        assert.equal(result.stdout, expected === 0 ? `${pinned}\n` : '');
      }
    }
    const ago = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
    const active = (sha, minutes) =>
      run(sha, null, { status: 'queued', run_started_at: ago(minutes) });
    const retry = { ...active(live, 1), created_at: ago(180), run_attempt: 2 };
    for (const [rows, expected, status, previous] of [
      [[retry], 'verdict-pending', 1, 'skipped'],
      [[retry], 'newer-or-equal-main-run-is-red', 1, 'failure'],
      [[{ ...retry, run_started_at: ago(121) }], 'verdict-pending-too-long', 2, 'skipped'],
      [[active(live, 27 * 24 * 60)], 'verdict-pending-too-long', 2],
      [[active(live, 1), active(pinned, 119)], 'verdict-pending', 1],
      [[active(live, 1), active(pinned, 121)], 'verdict-pending-too-long', 2],
      [[run(live, null, { status: 'waiting' })], 'invalid-pending-run-age', 2],
      [
        [run(live, null, { status: 'waiting', run_started_at: null })],
        'invalid-pending-run-age',
        2,
      ],
      [[active(live, 1), active(live, 2), green], 'entry-run-missing-or-ambiguous', 2],
      [[green], 'no-new-admitted-commit', 1],
    ]) {
      writeFileSync(
        join(cwd, 'api.mjs'),
        `globalThis.fetch=async url=>{
        if(url.endsWith('/attempts/1'))return {status:200,json:async()=>(${JSON.stringify({ ...retry, status: 'completed', run_attempt: 1, conclusion: previous })})};
        const body=url.endsWith('ci.yml')?${JSON.stringify(WORKFLOW)}:url.includes('/runs?')?${JSON.stringify({ total_count: rows.length, workflow_runs: rows })}:url.includes('/jobs?')?${JSON.stringify({ total_count: green.jobs.length, jobs: green.jobs })}:{object:{sha:'${live}'}};
        return {status:200,json:async()=>body};}`
      );
      const summary = join(cwd, 'active-summary');
      writeFileSync(summary, '');
      const result = spawnSync(
        process.execPath,
        ['--import', './api.mjs', script, '--entry', 'latest', '--baseline', pinned],
        { cwd, encoding: 'utf8', env: { ...env, GITHUB_SHA: live, GITHUB_STEP_SUMMARY: summary } }
      );
      assert.equal(result.status, status, result.stderr);
      assert.ok(result.stderr.includes(expected), result.stderr);
      if (status === 2) {
        assert.equal(result.stdout, '');
        assert.equal(readFileSync(summary, 'utf8'), '');
      } else {
        const decision = JSON.parse(result.stdout);
        assert.equal(decision.reason, expected);
        assert.equal(decision.sha, expected === 'no-new-admitted-commit' ? pinned : live);
        assert.equal(decision.runId, rows[0].id);
      }
    }
    for (const [scenario, reason] of [
      ['baseline', 'no-new-admitted-commit'],
      ['shadow', 'no-admitted-sha-on-main-first-parent-chain'],
      ['missing', 'entry-run-missing-or-ambiguous'],
      ['malformed', 'github-api-response-invalid'],
      ['rate-limit', 'github-api-status-429'],
    ]) {
      const current = run(live, 'success');
      const rows = scenario === 'missing' ? [] : [current];
      const jobs = scenario === 'shadow' ? [{ ...current.jobs[0], name: 'legacy' }] : current.jobs;
      writeFileSync(
        join(cwd, 'api.mjs'),
        `globalThis.fetch=async url=>{
        if('${scenario}'==='rate-limit')return {status:429};
        if('${scenario}'==='malformed')return {};
        const body=url.endsWith('ci.yml')?${JSON.stringify(WORKFLOW)}:url.includes('/runs?')?${JSON.stringify({ total_count: rows.length, workflow_runs: rows })}:url.includes('/jobs?')?${JSON.stringify({ total_count: jobs.length, jobs })}:{object:{sha:'${live}'}};
        return {status:200,json:async()=>body};}`
      );
      const summary = join(cwd, 'entry-summary');
      writeFileSync(summary, '');
      const result = spawnSync(
        process.execPath,
        ['--import', './api.mjs', script, '--entry', 'latest', '--baseline', live],
        { cwd, encoding: 'utf8', env: { ...env, GITHUB_SHA: live, GITHUB_STEP_SUMMARY: summary } }
      );
      const held = scenario === 'baseline' || scenario === 'shadow';
      assert.equal(result.status, held ? 1 : 2, result.stderr);
      assert.match(result.stderr, new RegExp(reason));
      if (held) {
        assert.equal(JSON.parse(result.stdout).reason, reason);
        assert.match(readFileSync(summary, 'utf8'), new RegExp('actions/runs/' + current.id));
      } else {
        assert.equal(result.stdout, '');
        assert.equal(readFileSync(summary, 'utf8'), '');
      }
    }
    for (const [scenario, expected] of [
      ['move', 0],
      ['limit', 2],
      ['detached', 2],
    ]) {
      if (scenario === 'detached') git('commit', '-qm', 'off main', '--allow-empty');
      writeFileSync(
        join(cwd, 'api.mjs'),
        `
        let checks = 0;
        globalThis.fetch = async url => {
          const body = url.endsWith('ci.yml') ? ${JSON.stringify(WORKFLOW)}
            : url.includes('/runs?') ? ${JSON.stringify({ total_count: 1, workflow_runs: [green] })}
            : url.includes('/jobs?') ? ${scenario === 'limit' ? '{ total_count: 4000, jobs: Array(30).fill({}) }' : JSON.stringify({ total_count: 2, jobs: green.jobs })}
            : {object: {sha: ++checks === 1 ? '${pinned}' : '${live}'}};
          if (checks === 1) process.stderr.write('moved\\n');
          if (checks === 2) process.stderr.write('refreshed\\n');
          if (checks === 2 && url.includes('/runs?')) process.stderr.write('snapshot-after-tip\\n');
          return {status: 200, json: async () => body};
        };`
      );
      const result = spawnSync(process.execPath, ['--import', './api.mjs', script, 'latest'], {
        cwd,
        env,
        encoding: 'utf8',
      });
      assert.equal(result.status, expected, result.stderr);
      if (scenario === 'move') assert.match(result.stderr, /refreshed[\s\S]*snapshot-after-tip/);
      if (scenario === 'limit') assert.match(result.stderr, /error: github-api-request-limit/);
      if (scenario === 'detached') {
        assert.match(result.stderr, /trusted-head-not-on-main/);
        git('checkout', '-q', '--detach', pinned);
      }
    }
    assert.equal(git('rev-parse', 'HEAD'), pinned);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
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
