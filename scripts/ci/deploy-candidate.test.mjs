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
  GRAPHQL_PAGE_SIZE,
  MAX_POSITIONS,
  MAX_REST_REQUESTS,
  VERDICT_JOB_NAME,
  collectEvidence,
  decideAdmission,
  decideLatestAdmitted,
  deployGateMode,
  parseCliArgs,
  readerGraphqlQueries,
} from './deploy-candidate.mjs';
import { probeGraphqlQueries } from './deploy-reader-probe.mjs';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const D = 'd'.repeat(40);
const CHAIN = [D, C, B, A];
const WORKFLOW = { id: 4242, node_id: 'W4242', path: CANONICAL_WORKFLOW_PATH };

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
  row.node_id ??= `R${row.id}`;
  row.check_suite_node_id ??= `S${row.id}`;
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

function suiteForRow(row) {
  return {
    id: row.check_suite_node_id,
    branch: row.head_branch ? { name: row.head_branch } : null,
    status: String(row.status).toUpperCase(),
    conclusion: row.conclusion ? String(row.conclusion).toUpperCase() : null,
    workflowRun: {
      id: row.node_id,
      event: row.event,
      runAttempt: row.run_attempt,
      workflow: {
        id:
          row.path === CANONICAL_WORKFLOW_PATH && row.workflow_id === WORKFLOW.id
            ? WORKFLOW.node_id
            : 'Wother',
      },
    },
  };
}

function noiseSuite(oid, index) {
  return {
    id: `N${oid.slice(0, 6)}x${index}`,
    branch: { name: 'main' },
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
    workflowRun: {
      id: `NR${oid.slice(0, 6)}x${index}`,
      event: 'workflow_run',
      runAttempt: 1,
      workflow: { id: 'Wother' },
    },
  };
}

function adapter(rows, respond, options = {}) {
  const calls = [];
  const state = { tip: CHAIN[0], graphqlActive: 0, graphqlPeak: 0 };
  const graphqlFetch = async init => {
    state.graphqlActive++;
    state.graphqlPeak = Math.max(state.graphqlPeak, state.graphqlActive);
    await Promise.resolve();
    try {
      const body = JSON.parse(init.body);
      if (body.query.includes('checkSuites')) {
        assert.match(body.query, /pageInfo\{hasNextPage endCursor\}/);
        assert.ok(body.query.includes('totalCount'));
        assert.match(body.query, /workflowRun\{id event runAttempt workflow\{id\}\}/);
      }
      options.beforeGraphql?.(body);
      if (options.graphqlStatus)
        return fakeResponse({ message: 'bad gateway' }, options.graphqlStatus);
      if (options.graphqlErrors)
        return fakeResponse({ data: null, errors: [{ type: 'INTERNAL', message: 'boom' }] });
      if (body.query.includes('checkRuns')) {
        const successful = body.query.includes('checkName:');
        if (successful) {
          assert.match(body.query, /checkType:ALL,checkName:"full-tests",conclusions:\[SUCCESS\]/);
        }
        const nodes = body.variables.ids.map(id => {
          const row = rows.find(candidate => candidate.check_suite_node_id === id);
          if (!row) return null;
          return {
            id,
            commit: { oid: row.head_sha },
            workflowRun: { id: row.node_id, runAttempt: row.run_attempt },
            checkRuns: {
              totalCount: successful
                ? (options.successCount?.(row) ??
                  row.jobs.filter(
                    job => job.name === VERDICT_JOB_NAME && job.conclusion === 'success'
                  ).length)
                : (options.checkCount?.(row) ?? row.jobs?.length ?? 0),
            },
          };
        });
        const data = { rateLimit: { cost: options.graphqlCost ?? 1 }, nodes };
        options.onGraphql?.(data, body.query);
        return fakeResponse({ data });
      }
      if (body.query.includes('on WorkflowRun')) {
        for (const field of [
          'runAttempt',
          'event',
          'workflow{id}',
          'checkSuite',
          'status',
          'conclusion',
          'commit',
        ])
          assert.ok(body.query.includes(field), field);
        const nodes = body.variables.ids.map(id => {
          const row = rows.find(candidate => candidate.node_id === id);
          if (!row) return null;
          return {
            id: row.node_id,
            runAttempt: row.run_attempt,
            event: row.event,
            workflow: {
              id:
                row.path === CANONICAL_WORKFLOW_PATH && row.workflow_id === WORKFLOW.id
                  ? WORKFLOW.node_id
                  : 'Wother',
            },
            checkSuite: {
              id: row.check_suite_node_id,
              status: String(row.status).toUpperCase(),
              conclusion: row.conclusion ? String(row.conclusion).toUpperCase() : null,
              commit: { oid: row.head_sha },
            },
          };
        });
        const data = {
          rateLimit: { cost: options.graphqlCost ?? 1 },
          repository: { ref: { target: { oid: options.tip ?? state.tip } } },
          nodes,
        };
        options.onGraphql?.(data, body.query);
        return fakeResponse({ data });
      }
      const oids = [...body.query.matchAll(/object\(oid:"([0-9a-f]{40})"\)/g)].map(m => m[1]);
      const cursor = body.variables?.cursor;
      const offset = typeof cursor === 'string' ? Number(cursor.split(':')[1]) : 0;
      const repository = { ref: { target: { oid: options.tip ?? state.tip } } };
      for (const [index, oid] of oids.entries()) {
        const all = rows
          .filter(
            row =>
              row.head_sha === oid &&
              typeof row.node_id === 'string' &&
              typeof row.check_suite_node_id === 'string'
          )
          .map(suiteForRow);
        const noise = options.noiseSuites?.[oid] ?? options.noiseAll ?? 0;
        for (let k = 0; k < noise; k++) all.push(noiseSuite(oid, k));
        const pageNodes = all.slice(offset, offset + 100);
        repository['c' + index] = {
          oid,
          checkSuites: {
            nodes: pageNodes,
            totalCount: all.length,
            pageInfo: {
              hasNextPage: offset + 100 < all.length,
              endCursor: offset + 100 < all.length ? `cursor:${offset + 100}` : null,
            },
          },
        };
      }
      const data = { rateLimit: { cost: options.graphqlCost ?? 1 }, repository };
      options.onGraphql?.(data, body.query);
      if (options.graphqlErrorsWithData)
        return fakeResponse({ data, errors: [{ type: 'INTERNAL', message: 'partial' }] });
      return fakeResponse({ data });
    } finally {
      state.graphqlActive--;
    }
  };
  const fetchFn = async (url, init) => {
    const { origin, pathname, searchParams } = new URL(url);
    calls.push(url);
    assert.equal(origin, 'https://api.github.com');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.headers.authorization, 'Bearer test-token');
    if (pathname === '/graphql') return graphqlFetch(init);
    if (pathname.endsWith('/actions/workflows/ci.yml')) return fakeResponse(WORKFLOW);
    if (pathname.endsWith(`/actions/workflows/${WORKFLOW.id}/runs`)) {
      assert.equal(searchParams.get('branch'), 'main');
      assert.equal(searchParams.get('event'), 'push');
      if (!searchParams.has('head_sha')) {
        const perPage = Number(searchParams.get('per_page') ?? 100);
        const page = Number(searchParams.get('page') ?? 1);
        return fakeResponse({
          total_count: options.total ?? rows.length,
          workflow_runs: structuredClone(rows.slice((page - 1) * perPage, page * perPage)),
        });
      }
    }
    return fakeResponse(structuredClone(await respond(pathname, searchParams, init.signal)));
  };
  return {
    calls,
    state,
    collect: args => {
      state.tip = args?.firstParentChain?.[0] ?? options.tip ?? CHAIN[0];
      return collectEvidence({
        fetchFn,
        repository: 'Kilo-Org/cloud',
        token: 'test-token',
        firstParentChain: CHAIN,
        ...args,
      });
    },
  };
}

test('newest discovery page settles at the tip without jobs from unrelated or older runs', async () => {
  const tip = run(D, 'success');
  const { jobs, ...listed } = tip;
  const rows = [listed, run(C, 'success'), run(B, 'cancelled'), run(A, 'failure')];
  while (rows.length < 99) rows.push({ event: 'pull_request', head_repository: null });
  const api = adapter(rows, path => {
    assert.ok(path.endsWith(`/runs/${tip.id}/attempts/1/jobs`));
    return { total_count: jobs.length, jobs };
  });
  const collected = await api.collect();
  assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence: collected }).sha, D);
  assert.ok(api.calls.length <= 6);
});

test('same-SHA siblings split across discovery pages settle on the last sibling red', async () => {
  const chain = deepChain(150);
  const rows = [
    ...chain.slice(0, 60).map(sha => run(sha, null, { status: 'queued' })),
    ...Array.from({ length: 80 }, () => run(chain[60], null, { status: 'queued' })),
    run(chain[60], 'failure'),
    ...chain.slice(61).map(sha => run(sha, 'success')),
  ];
  const api = adapter(rows, () => assert.fail('red settles without job fetches'), { total: 2500 });
  const evidence = await api.collect({ firstParentChain: chain, sha: chain[61] });
  const decision = admit(chain[61], [], { evidence });
  assert.equal(decision.kind, 'held');
  assert.equal(decision.reason, 'newer-or-equal-main-run-is-red');
  assert.equal(evidence.counts.graphqlRequests, 0);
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
  assert.equal(api.calls.filter(url => !url.includes('/graphql')).length, 2);
  assert.equal(collected.counts.restRequests, 2);
  assert.equal(collected.counts.graphqlRequests, 0);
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

test('request budgets and total deadline stop unbounded evidence collection', async () => {
  const pendingApi = adapter([run(D, null, { status: 'queued' })], () => ({
    total_count: 0,
    workflow_runs: [],
  }));
  const chain = Array.from({ length: 110 }, (_, i) => i.toString(16).padStart(40, '0'));
  chain.push(D);
  await assert.rejects(pendingApi.collect({ firstParentChain: chain, deadline: 0 }), /deadline/);
  assert.equal(pendingApi.calls.length, 0);
  const green = run(D, 'success');
  const api = adapter([green], (_path, params) => {
    const page = Number(params.get('page'));
    const jobs = Array.from({ length: 30 }, (_, i) => ({
      id: (page - 1) * 30 + i + 100,
      name: `other-${page}-${i}`,
      status: 'completed',
      conclusion: 'success',
      run_id: green.id,
      run_attempt: 1,
      head_sha: D,
      steps: [],
    }));
    return { total_count: 1_000_000, jobs };
  });
  await assert.rejects(api.collect({ firstParentChain: chain }), /request-limit/);
  assert.equal(api.calls.length, MAX_REST_REQUESTS);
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
    const api = adapter([red, green], () => assert.fail('unneeded jobs'));
    await assert.rejects(api.collect({ sha: C }), /incomplete-run-identity/);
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
    for (const sha of [null, C]) {
      const newer =
        change === 'conclusion' ? run(D, 'skipped') : run(D, null, { status: 'queued' });
      const green = run(C, 'success');
      const rows = [newer, green];
      const api = adapter(rows, (path, params) => {
        if (path.endsWith('/jobs')) {
          if (change === 'membership') rows.push(run(D, 'failure'));
          else if (change === 'retry') newer.run_attempt = 2;
          else Object.assign(newer, { status: 'completed', conclusion: 'failure' });
          return { total_count: 2, jobs: green.jobs };
        }
        if (path.endsWith('/attempts/1')) return run(D, 'failure', { id: newer.id });
        const matches = rows.filter(row => row.head_sha === params.get('head_sha'));
        return { total_count: matches.length, workflow_runs: matches };
      });
      const collected = await api.collect({ sha });
      const decision = sha
        ? admit(C, [], { evidence: collected })
        : decideLatestAdmitted({ mode: 'enforce', evidence: collected });
      assert.equal(decision.kind, 'held', `${change}/${sha}`);
    }
  }
});

test('a tip failure after the cut blocks both commands after one restart', async () => {
  const chain = ['e'.repeat(40), ...CHAIN];
  for (const sha of [null, A]) {
    const rows = chain.map(head =>
      run(head, head === A ? 'success' : null, head === A ? {} : { status: 'queued' })
    );
    let mutated = false;
    const api = adapter(
      rows,
      path => {
        if (path.endsWith('/jobs')) return { total_count: 2, jobs: rows.at(-1).jobs };
        assert.fail(`unexpected rest path ${path}`);
      },
      {
        beforeGraphql(body) {
          if (!mutated && body.query.includes('checkSuites')) {
            mutated = true;
            Object.assign(rows[0], { status: 'completed', conclusion: 'failure' });
          }
        },
      }
    );
    const collected = await api.collect({ sha, firstParentChain: chain });
    assert.equal(mutated, true);
    assert.ok(collected.counts.restarts >= 1);
    const decision = sha
      ? admit(A, [], { evidence: collected })
      : decideLatestAdmitted({ mode: 'enforce', evidence: collected });
    assert.equal(decision.kind, 'held');
  }
});

test('persistent post-cut membership disagreement is an evidence error, never admission', async () => {
  const green = run(C, 'success');
  const rows = [green];
  const api = adapter(
    rows,
    path => {
      if (path.endsWith('/jobs')) return { total_count: 2, jobs: green.jobs };
      assert.fail(`unexpected rest path ${path}`);
    },
    {
      beforeGraphql(body) {
        if (body.query.includes('checkSuites')) rows.push(run(D, null, { status: 'queued' }));
      },
    }
  );
  await assert.rejects(api.collect({ sha: C }), /run-window-changed/);
});

test('three queued runs starting during a read admit an older green within one window', async () => {
  const green = run(A, 'success');
  const rows = [D, C, B].map(head => run(head, null, { status: 'queued' }));
  rows.push(green);
  let jobReads = 0;
  const api = adapter(rows, path => {
    if (path.endsWith('/jobs')) {
      jobReads++;
      for (const row of rows.slice(0, 3)) row.status = 'in_progress';
      return { total_count: 2, jobs: green.jobs };
    }
    assert.fail(`unexpected rest path ${path}`);
  });
  const collected = await api.collect({ sha: A });
  assert.equal(admit(A, [], { evidence: collected }).kind, 'admitted');
  assert.equal(jobReads, 1);
  assert.equal(collected.counts.restarts, 0);
  const last = new URL(api.calls.at(-1));
  assert.equal(last.pathname, '/graphql');
});

test('inconsistent post-cut row restarts the window; persistent drift never admits', async () => {
  const green = run(D, 'success');
  for (const persistent of [false, true]) {
    let closings = 0;
    const api = adapter(
      [green],
      path => {
        if (path.endsWith('/jobs')) return { total_count: 2, jobs: green.jobs };
        assert.fail(`unexpected rest path ${path}`);
      },
      {
        onGraphql(data, query) {
          if (!query.includes('checkSuites')) return;
          closings++;
          if (persistent || closings === 1) {
            const suite = data.repository.c0.checkSuites.nodes[0];
            suite.workflowRun.id = 'R9999';
          }
        },
      }
    );
    if (persistent) await assert.rejects(api.collect(), /run-window-changed/);
    else {
      const evidence = await api.collect();
      assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence }).sha, D);
      assert.equal(evidence.counts.restarts, 1);
    }
    assert.ok(closings > 1);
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

function successWindow(size, marked = []) {
  const chain = deepChain(size);
  const rows = chain.map((sha, position) => {
    const skipped = { conclusion: 'skipped', steps: [] };
    const gates = marked.includes(position)
      ? gateJobs()
      : gateJobs({ verdict: skipped, gate: skipped });
    const jobs = Array.from({ length: 35 }, (_, i) => ({ ...gates[0], name: `other-${i}` }));
    return run(sha, 'success', { jobs: [...jobs, ...gates] });
  });
  const page = (path, params) => {
    const id = Number(path.split('/runs/')[1].split('/')[0]);
    const jobs = rows.find(row => row.id === id).jobs;
    const offset = (Number(params.get('page')) - 1) * 30;
    return { total_count: jobs.length, jobs: jobs.slice(offset, offset + 30) };
  };
  return { chain, rows, page };
}

test('latest skips only a proven unmarked suffix and still closes the full window', async () => {
  for (const [back, rest, graphql] of [
    [20, 4, 4],
    [60, 4, 5],
    [140, 5, 8],
  ]) {
    const { chain, rows, page } = successWindow(back + 1);
    const api = adapter(rows, page);
    const baselineSha = chain.at(-1);
    const evidence = await api.collect({ firstParentChain: chain, baselineSha });
    const decision = decideLatestAdmitted({ mode: 'enforce', evidence, baselineSha });
    assert.equal(decision.reason, 'no-admitted-sha-on-main-first-parent-chain');
    assert.equal(evidence.counts.coveredPositions, back + 1);
    assert.deepEqual(evidence.budgets, {
      restRequests: rest,
      graphqlRequests: graphql,
      graphqlPoints: graphql,
    });
    assert.equal(api.calls.filter(url => url.includes('/jobs?')).length, 2);
  }
});

test('latest rehydrates earlier zeros in order, even if a faster older green finishes first', async () => {
  const { chain, rows, page } = successWindow(10, [1, 4, 8]);
  const finished = [];
  const started = new Set();
  const api = adapter(
    rows,
    async (path, params) => {
      const result = page(path, params);
      const id = result.jobs[0].run_id;
      started.add(id);
      if (params.get('page') === '2' && [rows[1].id, rows[2].id, rows[3].id].includes(id))
        await new Promise(resolve => setImmediate(resolve));
      if (params.get('page') === '2') finished.push(id);
      return result;
    },
    {
      successCount: row => (row === rows[1] || row === rows[4] ? 0 : undefined),
    }
  );
  const evidence = await api.collect({ firstParentChain: chain });
  assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence }).sha, chain[1]);
  assert.equal(evidence.counts.coveredPositions, 2);
  assert.equal(evidence.counts.peakConcurrency, 4);
  assert.equal(evidence.counts.restRequests, 12);
  assert.ok(finished.includes(rows[4].id));
  assert.ok(finished.indexOf(rows[4].id) < finished.indexOf(rows[1].id));
  assert.deepEqual(started, new Set(rows.slice(0, 5).map(row => row.id)));
});

test('latest never grants from a zero count, including a false zero on the last candidate', async () => {
  const { chain, rows, page } = successWindow(4, [1]);
  const api = adapter(rows, page, { successCount: () => 0 });
  const evidence = await api.collect({ firstParentChain: chain });
  assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence }).kind, 'held');
  assert.equal(api.calls.filter(url => url.includes('/jobs?')).length, 2);
});

test('latest falls back to REST on uncertain successful-check evidence; exact never probes it', async () => {
  const { chain, rows, page } = successWindow(4, [2]);
  for (const change of [
    node => {
      node.id = 'wrong-suite';
    },
    node => {
      node.commit.oid = A;
    },
    node => {
      node.workflowRun.id = 'wrong-run';
    },
    node => {
      node.workflowRun.runAttempt++;
    },
    node => {
      node.checkRuns.totalCount = -1;
    },
    () => {
      throw new Error('count unavailable');
    },
  ]) {
    let calls = 0;
    const api = adapter(rows, page, {
      successCount: () => 0,
      onGraphql(data, query) {
        if (query.includes('checkName:')) {
          calls++;
          change(data.nodes[1]);
        }
      },
    });
    const evidence = await api.collect({ firstParentChain: chain });
    assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence }).sha, chain[2]);
    assert.equal(evidence.counts.restRequests, 8);
    const exact = await api.collect({ firstParentChain: chain, sha: chain[2] });
    assert.equal(admit(chain[2], [], { evidence: exact }).kind, 'admitted');
    assert.equal(calls, 1);
  }
});

test('latest never filters grouped or repeated successes, or trusts zeros ahead of them', async () => {
  for (const repeated of [false, true]) {
    const { chain, rows, page } = successWindow(4, [2, 3]);
    const last = run(chain[3], 'success', { run_attempt: repeated ? 2 : 1 });
    rows[3] = last;
    if (!repeated) rows.push(run(chain[3], null, { status: 'queued' }));
    const probed = [];
    const api = adapter(rows, page, {
      successCount(row) {
        probed.push(row.id);
        return 0;
      },
    });
    const evidence = await api.collect({ firstParentChain: chain });
    assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence }).sha, chain[2]);
    assert.deepEqual(probed, [rows[1].id, rows[2].id]);
  }
});

test('a positive check count is not evidence that the marker step passed', async () => {
  const { chain, rows, page } = successWindow(3, [1]);
  rows[1].jobs.at(-2).steps = [];
  const api = adapter(rows, page);
  const evidence = await api.collect({ firstParentChain: chain });
  assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence }).kind, 'held');
  assert.equal(evidence.counts.restRequests, 6);
});

test('latest stops at a hint points limit before a red hold or another request', async () => {
  for (const red of [true, false]) {
    const { chain, rows, page } = successWindow(3);
    if (red) rows[2] = run(chain[2], 'failure');
    const api = adapter(rows, page, {
      onGraphql(data, query) {
        if (query.includes('checkName:')) data.rateLimit.cost = 121;
      },
    });
    await assert.rejects(api.collect({ firstParentChain: chain }), /github-graphql-points-limit/);
    assert.equal(api.calls.length, 5);
    assert.ok(api.calls.at(-1).endsWith('/graphql'));
  }
});

test('latest protects the current green’s remaining job pages near the REST cap', async () => {
  for (const position of [57, 58]) {
    const { chain, rows, page } = successWindow(62, [position, 61]);
    const green = rows[position];
    if (position === 57) {
      for (let id = 38; id <= 120; id++) green.jobs.push({ ...green.jobs[0], id });
    }
    const api = adapter(rows, page, {
      successCount: row => (row === green ? 0 : undefined),
    });
    const evidence = await api.collect({ firstParentChain: chain });
    assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence }).sha, chain[position]);
    assert.equal(evidence.counts.restRequests, MAX_REST_REQUESTS);
  }
});

test('latest does not wait for a slower older candidate after the current green', async t => {
  const { chain, rows, page } = successWindow(5, [1, 4]);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  let slow;
  const api = adapter(
    rows,
    async (path, params, signal) => {
      if (path.includes(`/runs/${rows[2].id}/`)) {
        slow = signal;
        await new Promise(resolve => setImmediate(resolve));
        now = 1001;
      }
      return page(path, params);
    },
    { successCount: row => (row === rows[1] ? 0 : undefined) }
  );
  const evidence = await api.collect({ firstParentChain: chain, deadline: 1000 });
  assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence }).sha, chain[1]);
  assert.equal(slow?.aborted, true);
});

test('latest counts read-ahead against the same REST cap and cannot grant beyond it', async () => {
  for (const back of [58, 59]) {
    const { chain, rows, page } = successWindow(back + 1, [back]);
    const api = adapter(rows, page);
    const read = api.collect({ firstParentChain: chain });
    if (back === 58) {
      const evidence = await read;
      assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence }).sha, chain[back]);
      assert.equal(evidence.counts.restRequests, MAX_REST_REQUESTS);
      assert.ok(evidence.counts.peakConcurrency >= 2 && evidence.counts.peakConcurrency <= 4);
    } else {
      await assert.rejects(read, /github-api-request-limit/);
    }
    assert.equal(api.calls.filter(url => !url.endsWith('/graphql')).length, MAX_REST_REQUESTS);
  }
});

test('sixty newer queued commits fit the budget with bounded concurrent closing pages', async () => {
  const chain = Array.from({ length: 60 }, (_, i) => i.toString(16).padStart(40, '0'));
  const rows = chain.map(sha => run(sha, null, { status: 'queued' }));
  chain.push(C);
  const green = run(C, 'success');
  rows.push(green);
  const api = adapter(rows, path => {
    if (path.endsWith('/jobs')) return { total_count: 2, jobs: green.jobs };
    assert.fail(`unexpected rest path ${path}`);
  });
  const collected = await api.collect({ firstParentChain: chain, sha: C });
  assert.equal(admit(C, [], { evidence: collected }).kind, 'admitted');
  assert.equal(api.state.graphqlPeak, 2);
  assert.ok(collected.counts.peakConcurrency <= 4);
  assert.ok(collected.counts.restRequests <= MAX_REST_REQUESTS);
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

const GRAPHQL_MOCK = `
function gql(rows, tip, init) {
  const body = JSON.parse(init.body);
  if (body.query.includes('checkRuns')) {
    return { status: 200, json: async () => ({ data: { rateLimit: { cost: 1 }, nodes: body.variables.ids.map(id => {
      const r = rows.find(x => x.check_suite_node_id === id);
      return r ? { id, commit: { oid: r.head_sha }, workflowRun: { id: r.node_id, runAttempt: r.run_attempt }, checkRuns: { totalCount: r.jobs ? r.jobs.length : 0 } } : null;
    }) } }) };
  }
  if (body.query.includes('on WorkflowRun')) {
    return { status: 200, json: async () => ({ data: { rateLimit: { cost: 1 }, repository: { ref: { target: { oid: tip } } }, nodes: body.variables.ids.map(id => {
      const r = rows.find(x => x.node_id === id);
      return r ? { id: r.node_id, runAttempt: r.run_attempt, event: r.event, workflow: { id: r.path === '.github/workflows/ci.yml' && r.workflow_id === 4242 ? 'W4242' : 'Wother' }, checkSuite: { id: r.check_suite_node_id, status: String(r.status).toUpperCase(), conclusion: r.conclusion ? String(r.conclusion).toUpperCase() : null, commit: { oid: r.head_sha } } } : null;
    }) } }) };
  }
  const oids = [...body.query.matchAll(/object\\(oid:"([0-9a-f]{40})"\\)/g)].map(m => m[1]);
  const repository = { ref: { target: { oid: tip } } };
  oids.forEach((oid, i) => {
    const nodes = rows.filter(r => r.head_sha === oid && r.workflow_id === 4242 && r.path === '.github/workflows/ci.yml' && r.event === 'push' && r.head_branch === 'main' && r.repository && r.repository.full_name === 'Kilo-Org/cloud' && r.head_repository && r.head_repository.full_name === 'Kilo-Org/cloud' && typeof r.node_id === 'string').map(r => ({
      id: r.check_suite_node_id,
      branch: { name: 'main' },
      status: String(r.status).toUpperCase(),
      conclusion: r.conclusion ? String(r.conclusion).toUpperCase() : null,
      workflowRun: { id: r.node_id, event: 'push', runAttempt: r.run_attempt, workflow: { id: 'W4242' } },
    }));
    repository['c' + i] = { oid, checkSuites: { nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false } } };
  });
  return { status: 200, json: async () => ({ data: { rateLimit: { cost: 1 }, repository } }) };
}
`;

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
        ${GRAPHQL_MOCK}
        globalThis.fetch = async (url, init) => {
          if (url.endsWith('/graphql')) return gql([${JSON.stringify(newer)},${JSON.stringify(green)}], '${tip}', init);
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
        `${GRAPHQL_MOCK}
        globalThis.fetch=async (url,init)=>{
        if(url.endsWith('/graphql'))return gql(${JSON.stringify(rows)},'${live}',init);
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
        `${GRAPHQL_MOCK}
        globalThis.fetch=async (url,init)=>{
        if('${scenario}'==='rate-limit')return {status:429};
        if('${scenario}'==='malformed')return {};
        if(url.endsWith('/graphql'))return gql(${JSON.stringify(rows)},'${live}',init);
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
        ${GRAPHQL_MOCK}
        let checks = 0;
        globalThis.fetch = async (url, init) => {
          if (url.endsWith('/graphql')) {
            const gqlTip = ++checks === 1 ? '${pinned}' : '${live}';
            if (checks === 1) process.stderr.write('moved\\n');
            if (checks === 2) process.stderr.write('refreshed\\n');
            if (checks === 2) process.stderr.write('snapshot-after-tip\\n');
            return gql([${JSON.stringify(green)}], gqlTip, init);
          }
          const body = url.endsWith('ci.yml') ? ${JSON.stringify(WORKFLOW)}
            : url.includes('/runs?') ? ${JSON.stringify({ total_count: 1, workflow_runs: [green] })}
            : url.includes('/jobs?') ? ${scenario === 'limit' ? '{ total_count: 4000, jobs: Array(30).fill({}) }' : JSON.stringify({ total_count: 2, jobs: green.jobs })}
            : {object: {sha: '${live}'}};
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

function deepChain(size) {
  return Array.from({ length: size }, (_, i) => i.toString(16).padStart(40, '0'));
}

for (const depth of [31, 61, 141, 301]) {
  test(`deep window of ${depth} positions admits the tip green within budgets`, async () => {
    const chain = deepChain(depth);
    const green = run(chain[0], 'success');
    const rows = [green, ...chain.slice(1).map(sha => run(sha, 'success'))];
    const api = adapter(rows, path => {
      assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
      return { total_count: 2, jobs: green.jobs };
    });
    const evidence = await api.collect({ firstParentChain: chain, sha: chain[0] });
    assert.equal(admit(chain[0], [], { evidence }).kind, 'admitted');
    assert.equal(evidence.counts.restRequests, 3);
    assert.equal(evidence.counts.graphqlRequests, 3);
    assert.equal(evidence.counts.graphqlPoints, 3);
    assert.ok(evidence.counts.peakConcurrency <= 4);
    assert.equal(evidence.counts.restarts, 0);
  });
}

test('a deep latest window with gaps and active runs covers every position', async () => {
  const chain = deepChain(141);
  const rows = [];
  for (const [index, sha] of chain.entries()) {
    if (index % 2 === 1 && index !== chain.length - 1) continue;
    rows.push(
      index === chain.length - 1 ? run(sha, 'success') : run(sha, null, { status: 'queued' })
    );
  }
  const green = rows.at(-1);
  const api = adapter(rows, path => {
    assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
    return { total_count: 2, jobs: green.jobs };
  });
  const evidence = await api.collect({ firstParentChain: chain });
  assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence }).sha, chain.at(-1));
  assert.equal(evidence.counts.coveredPositions, 141);
  assert.equal(evidence.counts.graphqlRequests, Math.ceil(141 / GRAPHQL_PAGE_SIZE) + 2);
  assert.ok(evidence.counts.restRequests <= 5);
  assert.equal(api.state.graphqlPeak, 2);
});

test('grouped pushes at one SHA admit the green sibling and ignore the active sibling', async () => {
  const green = run(D, 'success');
  const rows = [run(D, null, { status: 'queued' }), green, run(C, 'success')];
  const api = adapter(rows, path => {
    assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
    return { total_count: 2, jobs: green.jobs };
  });
  const evidence = await api.collect({ sha: D });
  assert.equal(admit(D, [], { evidence }).kind, 'admitted');
  assert.equal(evidence.counts.coveredPositions, 1);
});

test('a change on the first or last closing page restarts and then converges', async () => {
  for (const pageIndex of [0, 1]) {
    const chain = deepChain(61);
    const rows = chain.map((sha, i) =>
      i === 60 ? run(sha, 'success') : run(sha, null, { status: 'queued' })
    );
    const green = rows.at(-1);
    let fraudUsed = false;
    const api = adapter(
      rows,
      path => {
        assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
        return { total_count: 2, jobs: green.jobs };
      },
      {
        onGraphql(data, query) {
          if (fraudUsed || !query.includes('checkSuites')) return;
          const firstSha = pageIndex === 0 ? chain[0] : chain[50];
          if (!query.includes(firstSha)) return;
          const alias = 'c0';
          const suite = data.repository[alias].checkSuites.nodes[0];
          if (suite) {
            fraudUsed = true;
            suite.workflowRun.id = 'R9999';
          }
        },
      }
    );
    const evidence = await api.collect({ firstParentChain: chain, sha: chain.at(-1) });
    assert.equal(evidence.counts.restarts, 1, `page ${pageIndex}`);
    assert.equal(admit(chain.at(-1), [], { evidence }).kind, 'admitted');
  }
});

test('an active run completing red after the cut restarts to a hold, never an admission', async () => {
  const active = run(D, null, { status: 'queued' });
  const green = run(C, 'success');
  const rows = [active, green];
  const api = adapter(rows, path => {
    if (path.endsWith('/jobs')) {
      Object.assign(active, { status: 'completed', conclusion: 'failure' });
      return { total_count: 2, jobs: green.jobs };
    }
    assert.fail(`unexpected rest path ${path}`);
  });
  const evidence = await api.collect({ sha: C });
  assert.equal(evidence.counts.restarts, 1);
  assert.equal(admit(C, [], { evidence }).kind, 'held');
});

test('an attempt change after the cut restarts and retains the prior red', async () => {
  const active = run(D, null, { status: 'queued' });
  const green = run(C, 'success');
  const rows = [active, green];
  const api = adapter(rows, path => {
    if (path.endsWith(`/runs/${green.id}/attempts/1/jobs`)) {
      active.run_attempt = 2;
      return { total_count: 2, jobs: green.jobs };
    }
    if (path.endsWith(`/runs/${active.id}/attempts/1`)) return run(D, 'failure', { id: active.id });
    assert.fail(`unexpected rest path ${path}`);
  });
  const evidence = await api.collect({ sha: C });
  assert.equal(admit(C, [], { evidence }).kind, 'held');
});

test('missing run node identity in the window is an evidence error', async () => {
  const active = run(D, null, { status: 'queued' });
  delete active.node_id;
  const green = run(C, 'success');
  const api = adapter([active, green], path => {
    if (path.endsWith('/jobs')) return { total_count: 2, jobs: green.jobs };
    assert.fail(`unexpected rest path ${path}`);
  });
  await assert.rejects(api.collect({ sha: C }), /missing-run-node-identity/);
});

test('incomplete GraphQL connections and transport failures are evidence errors', async () => {
  const green = run(D, 'success');
  const jobs = path => {
    assert.ok(path.endsWith('/jobs'));
    return { total_count: 2, jobs: green.jobs };
  };
  const incomplete = adapter([green], jobs, {
    onGraphql(data, query) {
      if (query.includes('checkSuites')) data.repository.c0.checkSuites.pageInfo.hasNextPage = true;
    },
  });
  await assert.rejects(incomplete.collect({ sha: D }), /suites-incomplete/);
  const withErrors = adapter([green], jobs, { graphqlErrors: true });
  await assert.rejects(withErrors.collect({ sha: D }), /graphql-errors/);
  const badGateway = adapter([green], jobs, { graphqlStatus: 502 });
  await assert.rejects(badGateway.collect({ sha: D }), /status-502/);
});

test('a cancelled first attempt with zero checks needs no job fetch; nonzero checks take the job path', async () => {
  const startedJob = {
    name: 'test',
    status: 'completed',
    conclusion: 'cancelled',
    runner_id: 3,
    started_at: null,
    steps: [],
  };
  const cancelled = run(D, 'cancelled', { jobs: [startedJob] });
  const green = run(C, 'success');
  const zero = adapter(
    [cancelled, green],
    path => {
      assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
      return { total_count: 2, jobs: green.jobs };
    },
    { checkCount: () => 0 }
  );
  const zeroEvidence = await zero.collect({ sha: C });
  assert.equal(admit(C, [], { evidence: zeroEvidence }).kind, 'admitted');
  const nonzero = adapter([cancelled, green], path => {
    if (path.endsWith(`/runs/${cancelled.id}/attempts/1/jobs`))
      return { total_count: cancelled.jobs.length, jobs: cancelled.jobs };
    assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
    return { total_count: 2, jobs: green.jobs };
  });
  const nonzeroEvidence = await nonzero.collect({ sha: C });
  assert.equal(admit(C, [], { evidence: nonzeroEvidence }).kind, 'held');
});

test('zero-check counts must bind suite, commit, run and attempt', async () => {
  const cancelled = run(D, 'cancelled', { jobs: [] });
  const green = run(C, 'success');
  const api = adapter(
    [cancelled, green],
    path => {
      if (path.endsWith('/jobs')) return { total_count: 2, jobs: green.jobs };
      assert.fail(`unexpected rest path ${path}`);
    },
    {
      checkCount: () => 0,
      onGraphql(data, query) {
        if (query.includes('checkRuns')) data.nodes[0].id = 'wrong-suite';
      },
    }
  );
  await assert.rejects(api.collect({ sha: C }), /check-counts-mismatch/);
});

test('a failed final ref query is an evidence error after bounded restarts', async () => {
  const green = run(D, 'success');
  const api = adapter(
    [green],
    path => {
      assert.ok(path.endsWith('/jobs'));
      return { total_count: 2, jobs: green.jobs };
    },
    {
      onGraphql(data, query) {
        if (query.includes('ref(qualifiedName') && !query.includes('object(oid'))
          data.repository.ref.target.oid = A;
      },
    }
  );
  await assert.rejects(api.collect({ sha: D }), /main-tip-changed/);
});

test('beyond the maximum window without a definitive result is an evidence error', async () => {
  const chain = deepChain(MAX_POSITIONS + 49);
  const rows = [run(chain.at(-1), 'success')];
  const green = rows[0];
  const api = adapter(rows, path => {
    assert.ok(path.endsWith('/jobs'));
    return { total_count: 2, jobs: green.jobs };
  });
  await assert.rejects(api.collect({ firstParentChain: chain }), /window-exhausted/);
});

test('a commit with 101 suites is paged through and compared in full', async () => {
  const green = run(C, 'success');
  const rows = [run(D, null, { status: 'queued' }), green];
  const api = adapter(
    rows,
    path => {
      assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
      return { total_count: 2, jobs: green.jobs };
    },
    { noiseSuites: { [D]: 100 } }
  );
  const evidence = await api.collect({ sha: C });
  assert.equal(admit(C, [], { evidence }).kind, 'admitted');
  assert.equal(evidence.counts.graphqlRequests, 4);
});

test('a commit with 290 suites is paged through and compared in full', async () => {
  const green = run(D, 'success');
  const api = adapter(
    [green],
    path => {
      assert.ok(path.endsWith('/jobs'));
      return { total_count: 2, jobs: green.jobs };
    },
    { noiseSuites: { [D]: 289 } }
  );
  const evidence = await api.collect({ sha: D });
  assert.equal(admit(D, [], { evidence }).kind, 'admitted');
  assert.equal(evidence.counts.graphqlRequests, 5);
});

test('a suite total that changes between pages restarts and converges', async () => {
  const green = run(C, 'success');
  const rows = [run(D, null, { status: 'queued' }), green];
  let drifted = false;
  const api = adapter(
    rows,
    path => {
      assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
      return { total_count: 2, jobs: green.jobs };
    },
    {
      noiseSuites: { [D]: 100 },
      onGraphql(data, query) {
        if (!drifted && query.includes('after:$cursor')) {
          drifted = true;
          data.repository.c0.checkSuites.totalCount += 1;
        }
      },
    }
  );
  const evidence = await api.collect({ sha: C });
  assert.equal(admit(C, [], { evidence }).kind, 'admitted');
  assert.equal(evidence.counts.restarts, 1);
});

test('an invalid suite total on a follow-up page is a hard evidence error', async () => {
  const green = run(C, 'success');
  const rows = [run(D, null, { status: 'queued' }), green];
  const api = adapter(
    rows,
    path => {
      if (path.endsWith('/jobs')) return { total_count: 2, jobs: green.jobs };
      assert.fail(`unexpected rest path ${path}`);
    },
    {
      noiseSuites: { [D]: 100 },
      onGraphql(data, query) {
        if (query.includes('after:$cursor')) data.repository.c0.checkSuites.totalCount = 'many';
      },
    }
  );
  await assert.rejects(api.collect({ sha: C }), /suites-incomplete/);
});

test('a definitive red settles as a hold without closing comparison when the tip moved', async () => {
  const rows = [run(D, 'failure'), run(C, 'success')];
  const api = adapter(rows, () => assert.fail('red settles without jobs'), {
    tip: 'e'.repeat(40),
  });
  const evidence = await api.collect();
  const decision = decideLatestAdmitted({ mode: 'enforce', evidence });
  assert.equal(decision.kind, 'held');
  assert.equal(decision.reason, 'newer-or-equal-main-run-is-red');
  assert.equal(evidence.counts.graphqlRequests, 0);
  assert.equal(evidence.counts.restRequests, 2);
});

const closingMangles = [
  [
    'omission of a pre-cut run',
    data => {
      data.repository.c0.checkSuites.nodes = [];
      data.repository.c0.checkSuites.totalCount = 0;
    },
    /run-window-changed/,
  ],
  [
    'a suite with a null workflowRun',
    data => {
      data.repository.c0.checkSuites.nodes.push({
        id: 'SX1',
        branch: { name: 'main' },
        status: 'COMPLETED',
        conclusion: 'FAILURE',
        workflowRun: null,
      });
      data.repository.c0.checkSuites.totalCount++;
    },
    /suite-invalid/,
  ],
  [
    'null branch on a matching workflow push',
    data => {
      data.repository.c0.checkSuites.nodes.push({
        id: 'SX2',
        branch: null,
        status: 'COMPLETED',
        conclusion: 'FAILURE',
        workflowRun: { id: 'R9999', event: 'push', runAttempt: 1, workflow: { id: 'W4242' } },
      });
      data.repository.c0.checkSuites.totalCount++;
    },
    /suite-invalid/,
  ],
  ['graphql errors beside partial data', null, /graphql-errors/],
  [
    'wrong commit alias',
    data => {
      delete data.repository.c0;
    },
    /commit-invalid/,
  ],
];

for (const [name, mangle, pattern] of closingMangles) {
  test(`closing response mangling fails closed: ${name}`, async () => {
    const green = run(D, 'success');
    const api = adapter(
      [green],
      path => {
        assert.ok(path.endsWith('/jobs'));
        return { total_count: 2, jobs: green.jobs };
      },
      mangle
        ? {
            onGraphql(data, query) {
              if (query.includes('checkSuites') && !query.includes('after:$cursor')) mangle(data);
            },
          }
        : { graphqlErrorsWithData: true }
    );
    await assert.rejects(api.collect({ sha: D }), pattern);
  });
}

test('persistent post-cut omission is an evidence error, never admission', async () => {
  const green = run(C, 'success');
  const rows = [green, run(D, 'success')];
  const api = adapter(
    rows,
    path => {
      if (path.endsWith('/jobs')) return { total_count: 2, jobs: rows[1].jobs };
      assert.fail(`unexpected rest path ${path}`);
    },
    {
      onGraphql(data, query) {
        if (!query.includes('checkSuites')) return;
        for (const key of Object.keys(data.repository)) {
          if (!/^c\d+$/.test(key)) continue;
          data.repository[key].checkSuites.nodes = data.repository[key].checkSuites.nodes.filter(
            suite => suite.workflowRun?.id !== rows[1].node_id
          );
          data.repository[key].checkSuites.totalCount =
            data.repository[key].checkSuites.nodes.length;
        }
      },
    }
  );
  await assert.rejects(api.collect(), /run-window-changed/);
});

test('the GraphQL request budget stops suite pagination overflow', async () => {
  const chain = deepChain(51);
  const rows = chain.map((sha, i) =>
    i === 50 ? run(sha, 'success') : run(sha, null, { status: 'queued' })
  );
  const green = rows.at(-1);
  const api = adapter(
    rows,
    path => {
      assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
      return { total_count: 2, jobs: green.jobs };
    },
    { noiseAll: 100 }
  );
  await assert.rejects(
    api.collect({ firstParentChain: chain, sha: chain.at(-1) }),
    /request-limit/
  );
});

test('the GraphQL points budget stops expensive closing pages', async () => {
  const chain = deepChain(141);
  const rows = chain.map((sha, i) =>
    i === 140 ? run(sha, 'success') : run(sha, null, { status: 'queued' })
  );
  const green = rows.at(-1);
  const api = adapter(
    rows,
    path => {
      assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
      return { total_count: 2, jobs: green.jobs };
    },
    { graphqlCost: 50 }
  );
  await assert.rejects(api.collect({ firstParentChain: chain, sha: chain.at(-1) }), /points-limit/);
});

for (const [position, expected] of [
  [299, 'held:main-run-pending'],
  [300, 'held:main-run-pending'],
  [301, 'reject:deploy-window-exhausted'],
]) {
  test(`pending candidate at position ${position} ${expected.startsWith('reject') ? 'exhausts' : 'is covered'}`, async () => {
    const chain = deepChain(400);
    const rows = [
      ...chain.slice(0, 301).map(sha => run(sha, null, { status: 'queued' })),
      ...chain.slice(301).map(sha => run(sha, 'success')),
    ];
    const api = adapter(rows, () => assert.fail('no jobs are needed'), { total: 2500 });
    if (expected.startsWith('reject')) {
      await assert.rejects(
        api.collect({ firstParentChain: chain, sha: chain[position] }),
        /window-exhausted/
      );
    } else {
      const evidence = await api.collect({ firstParentChain: chain, sha: chain[position] });
      const decision = admit(chain[position], [], { evidence });
      assert.equal(`${decision.kind}:${decision.reason}`, expected);
    }
  });
}

test('full discovery pages cross the bound on a later page (candidate at 250)', async () => {
  const chain = deepChain(900);
  const rows = [
    ...chain.slice(0, 250).map(sha => run(sha, null, { status: 'queued' })),
    run(chain[250], 'success'),
    ...chain.slice(251).map(sha => run(sha, 'success')),
  ];
  const green = rows[250];
  const api = adapter(
    rows,
    path => {
      assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
      return { total_count: 2, jobs: green.jobs };
    },
    { total: 40000 }
  );
  const evidence = await api.collect({ firstParentChain: chain, sha: chain[250] });
  assert.equal(admit(chain[250], [], { evidence }).kind, 'admitted');
  assert.equal(evidence.counts.restRequests, 5);
  assert.equal(evidence.counts.graphqlRequests, 10);
});

test('full discovery pages stop at a baseline at 250 with nothing green before it', async () => {
  const chain = deepChain(900);
  const rows = [
    ...chain.slice(0, 251).map(sha => run(sha, null, { status: 'queued' })),
    ...chain.slice(251).map(sha => run(sha, 'success')),
  ];
  const api = adapter(rows, () => assert.fail('no jobs are needed'), { total: 40000 });
  const evidence = await api.collect({ firstParentChain: chain, baselineSha: chain[250] });
  const decision = decideLatestAdmitted({ mode: 'enforce', baselineSha: chain[250], evidence });
  assert.equal(decision.kind, 'held');
  assert.equal(decision.reason, 'no-admitted-sha-on-main-first-parent-chain');
  assert.equal(evidence.counts.restRequests, 4);
});

test('a repeated suite id across pages fails closed even when the count matches', async () => {
  const green = run(C, 'success');
  const rows = [run(D, null, { status: 'queued' }), green];
  const api = adapter(
    rows,
    path => {
      assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
      return { total_count: 2, jobs: green.jobs };
    },
    {
      noiseSuites: { [D]: 100 },
      onGraphql(data, query) {
        if (query.includes('after:$cursor')) {
          const nodes = data.repository.c0.checkSuites.nodes;
          nodes[0] = { ...nodes[0], id: `N${D.slice(0, 6)}x0` };
        }
      },
    }
  );
  await assert.rejects(api.collect({ sha: C }), /suites-incomplete/);
});

test('a canonical red suite on the second suite page restarts and never admits', async () => {
  const green = run(C, 'success');
  const rows = [run(D, null, { status: 'queued' }), green];
  const api = adapter(
    rows,
    path => {
      assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
      return { total_count: 2, jobs: green.jobs };
    },
    {
      noiseSuites: { [D]: 100 },
      onGraphql(data, query) {
        if (query.includes('after:$cursor')) {
          data.repository.c0.checkSuites.nodes = [
            {
              id: 'SZ9',
              branch: { name: 'main' },
              status: 'COMPLETED',
              conclusion: 'FAILURE',
              workflowRun: {
                id: 'RZ9',
                event: 'push',
                runAttempt: 1,
                workflow: { id: 'W4242' },
              },
            },
          ];
        }
      },
    }
  );
  await assert.rejects(api.collect({ sha: C }), /run-window-changed/);
});

test('a short suite node list with hasNextPage false is an evidence error', async () => {
  const green = run(D, 'success');
  const api = adapter(
    [green],
    path => {
      assert.ok(path.endsWith('/jobs'));
      return { total_count: 2, jobs: green.jobs };
    },
    {
      onGraphql(data, query) {
        if (query.includes('checkSuites')) data.repository.c0.checkSuites.totalCount = 5;
      },
    }
  );
  await assert.rejects(api.collect({ sha: D }), /suites-incomplete/);
});

test('a pending hold with post-cut drift runs the closure and restarts', async () => {
  const rows = [run(D, null, { status: 'queued' }), run(C, null, { status: 'queued' })];
  let closings = 0;
  const api = adapter(rows, () => assert.fail('no jobs are needed'), {
    onGraphql(data, query) {
      if (!query.includes('checkSuites') || query.includes('after:$cursor')) return;
      closings++;
      if (closings === 1) {
        const suite = data.repository.c0.checkSuites.nodes[0];
        suite.status = 'COMPLETED';
        suite.conclusion = 'FAILURE';
      }
    },
  });
  const evidence = await api.collect({ sha: C });
  const decision = admit(C, [], { evidence });
  assert.equal(decision.kind, 'held');
  assert.equal(decision.reason, 'main-run-pending');
  assert.equal(evidence.counts.restarts, 1);
});

test('a red tip settles without a GraphQL zero-check query for older cancelled runs', async () => {
  const cancelled = run(C, 'cancelled', { jobs: [] });
  const rows = [run(D, 'failure'), cancelled, run(B, 'success')];
  const api = adapter(rows, () => assert.fail('no jobs are needed'), {
    beforeGraphql(body) {
      if (body.query.includes('checkRuns')) throw new Error('graphql down');
    },
  });
  const evidence = await api.collect();
  const decision = decideLatestAdmitted({ mode: 'enforce', evidence });
  assert.equal(decision.kind, 'held');
  assert.equal(decision.reason, 'newer-or-equal-main-run-is-red');
  assert.equal(evidence.counts.graphqlRequests, 0);
  assert.equal(evidence.counts.restRequests, 2);
});

test('a chain of exactly 301 commits without a target is covered, not exhausted', async () => {
  const chain = deepChain(301);
  const rows = chain.map(sha => run(sha, null, { status: 'queued' }));
  const api = adapter(rows, () => assert.fail('no jobs are needed'), { total: 2500 });
  const evidence = await api.collect({ firstParentChain: chain });
  const decision = decideLatestAdmitted({ mode: 'enforce', evidence });
  assert.equal(decision.kind, 'held');
  assert.equal(decision.reason, 'no-admitted-sha-on-main-first-parent-chain');
  assert.equal(evidence.counts.coveredPositions, 301);
});

test('the reader still rejects a moved tip during suite follow-up', async () => {
  const green = run(C, 'success');
  const rows = [run(D, null, { status: 'queued' }), green];
  const api = adapter(
    rows,
    path => {
      assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
      return { total_count: 2, jobs: green.jobs };
    },
    {
      noiseSuites: { [D]: 100 },
      onGraphql(data, query) {
        if (query.includes('after:$cursor')) data.repository.ref.target.oid = 'e'.repeat(40);
      },
    }
  );
  await assert.rejects(api.collect({ sha: C }), /main-tip-changed/);
});

test('zero-check queries only cover positions the hydration loop inspects', async () => {
  const green = run(D, 'success');
  const staleCancelled = run(C, 'cancelled', { jobs: [] });
  delete staleCancelled.node_id;
  const api = adapter([green, staleCancelled], path => {
    assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
    return { total_count: 2, jobs: green.jobs };
  });
  const evidence = await api.collect();
  assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence }).sha, D);
  assert.equal(evidence.counts.graphqlRequests, 3);
});

test('a rejected closing page waits for its sibling before the window restarts', async () => {
  const chain = deepChain(61);
  const rows = chain.map((sha, i) =>
    i === 60 ? run(sha, 'success') : run(sha, null, { status: 'queued' })
  );
  const green = rows.at(-1);
  let pageBPending = 0;
  let restartedWhilePending = false;
  const pendingReleases = [];
  const fetchFn = async url => {
    const u = new URL(url);
    if (u.pathname === '/graphql') throw new Error('graphql handled below');
    if (u.pathname.endsWith('/actions/workflows/ci.yml')) return fakeResponse(WORKFLOW);
    if (u.pathname.endsWith(`/actions/workflows/${WORKFLOW.id}/runs`)) {
      if (pageBPending > 0) restartedWhilePending = true;
      return fakeResponse({ total_count: rows.length, workflow_runs: structuredClone(rows) });
    }
    if (u.pathname.endsWith(`/runs/${green.id}/attempts/1/jobs`))
      return fakeResponse({ total_count: 2, jobs: structuredClone(green.jobs) });
    throw new Error('unexpected url ' + url);
  };
  const realFetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname !== '/graphql') return fetchFn(url, init);
    const body = JSON.parse(init.body);
    const query = body.query;
    if (query.includes('checkSuites')) assert.match(query, /pageInfo\{hasNextPage endCursor\}/);
    const repository = { ref: { target: { oid: chain[0] } } };
    if (query.includes('$cursor')) {
      repository.c0 = {
        oid: chain[55],
        checkSuites: {
          nodes: [noiseSuite(chain[55], 100)],
          totalCount: 101,
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      };
      return fakeResponse({ data: { repository, rateLimit: { cost: 1 } } });
    }
    const oids = [...query.matchAll(/object\(oid:"([0-9a-f]{40})"\)/g)].map(m => m[1]);
    if (oids.includes(chain[50])) {
      pageBPending++;
      await new Promise(resolve => pendingReleases.push(resolve));
      pageBPending--;
    }
    for (const [index, oid] of oids.entries()) {
      let nodes = rows.filter(row => row.head_sha === oid).map(suiteForRow);
      if (oid === chain[0])
        nodes = nodes.map(node => ({ ...node, status: 'COMPLETED', conclusion: 'FAILURE' }));
      let totalCount = nodes.length;
      let pageInfo = { hasNextPage: false, endCursor: null };
      if (oid === chain[55]) {
        nodes = [...nodes, ...Array.from({ length: 99 }, (_, k) => noiseSuite(oid, k))];
        totalCount = 101;
        pageInfo = { hasNextPage: true, endCursor: 'cursor:100' };
      }
      repository['c' + index] = { oid, checkSuites: { nodes, totalCount, pageInfo } };
    }
    return fakeResponse({ data: { repository, rateLimit: { cost: 1 } } });
  };
  let settled = false;
  let outcome;
  const promise = collectEvidence({
    fetchFn: realFetch,
    token: 't',
    repository: 'Kilo-Org/cloud',
    firstParentChain: chain,
    sha: chain[60],
  }).then(
    () => {
      settled = true;
    },
    error => {
      settled = true;
      outcome = error;
    }
  );
  for (let i = 0; i < 200 && !settled; i++) {
    await Promise.resolve();
    await Promise.resolve();
    for (const release of pendingReleases.splice(0)) release();
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  await promise;
  assert.equal(settled, true);
  assert.equal(restartedWhilePending, false);
  assert.match(outcome.message, /run-window-changed/);
});

test('seeded static worlds agree with the pure decision oracle', async () => {
  let seed = 12345;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const pick = values => values[Math.floor(rnd() * values.length)];
  const chainOf = n => Array.from({ length: n }, (_, i) => (i + 1).toString(16).padStart(40, '0'));
  const DONE = ['red', 'green', 'plain', 'czero', 'cun', 'cstart', 'skip'];
  const ALL = [...DONE, 'queued', 'running'];
  let rid = 1;
  let jid = 1;
  const wf42 = { id: 42, node_id: 'WF', path: CANONICAL_WORKFLOW_PATH };
  const attempt = (id, sha, n, kind) => {
    const [status, conclusion] = {
      queued: ['queued', null],
      running: ['in_progress', null],
      red: ['completed', 'failure'],
      green: ['completed', 'success'],
      plain: ['completed', 'success'],
      czero: ['completed', 'cancelled'],
      cun: ['completed', 'cancelled'],
      cstart: ['completed', 'cancelled'],
      skip: ['completed', 'skipped'],
    }[kind];
    const job = (name, concl, marker, runner) => ({
      id: jid++,
      run_id: id,
      run_attempt: n,
      head_sha: sha,
      name,
      status: 'completed',
      conclusion: concl,
      runner_id: runner,
      steps: marker
        ? [
            {
              name: ENFORCING_MARKER_STEP,
              status: 'completed',
              conclusion: 'success',
              started_at: null,
            },
          ]
        : [],
    });
    const jobs =
      kind === 'green'
        ? [job('full-tests', 'success', 1, 1), job('deploy-gate', 'success', 1, 1)]
        : kind === 'plain'
          ? [job('full-tests', 'success', 0, 1)]
          : kind === 'cun'
            ? [job('x', 'cancelled', 0, 0)]
            : kind === 'cstart'
              ? [job('x', 'cancelled', 0, 7)]
              : [];
    return {
      id,
      node_id: 'RN' + id,
      check_suite_node_id: 'CS' + id,
      workflow_id: 42,
      path: CANONICAL_WORKFLOW_PATH,
      event: 'push',
      head_branch: 'main',
      repository: { full_name: 'Kilo-Org/cloud' },
      head_repository: { full_name: 'Kilo-Org/cloud' },
      head_sha: sha,
      run_attempt: n,
      status,
      conclusion,
      jobs,
    };
  };
  const mk = (sha, kinds) => {
    const id = rid++;
    let prev;
    for (const [index, kind] of kinds.entries()) {
      const row = attempt(id, sha, index + 1, kind);
      row.previous = prev;
      prev = row;
    }
    return prev;
  };
  const withPrevious = row => {
    const { previous, ...rest } = structuredClone(row);
    if (previous) rest.previous = withPrevious(previous);
    return rest;
  };
  const transport = (runs, chain) => {
    const ok = body => ({ status: 200, json: async () => structuredClone(body) });
    const publish = ({ previous: _previous, jobs: _jobs, ...row }) => row;
    return async (url, init) => {
      const u = new URL(url);
      if (u.pathname === '/graphql') {
        const { query, variables } = JSON.parse(init.body);
        if (query.includes('checkRuns'))
          return ok({
            data: {
              rateLimit: { cost: 1 },
              nodes: variables.ids.map(id => {
                const found = runs.find(row => row.check_suite_node_id === id);
                return {
                  id,
                  commit: { oid: found.head_sha },
                  workflowRun: { id: found.node_id, runAttempt: found.run_attempt },
                  checkRuns: { totalCount: found.jobs.length },
                };
              }),
            },
          });
        const repository = { ref: { target: { oid: chain[0] } } };
        if (query.includes('on WorkflowRun')) {
          return ok({
            data: {
              rateLimit: { cost: 1 },
              repository,
              nodes: variables.ids.map(id => {
                const found = runs.find(row => row.node_id === id);
                return found
                  ? {
                      id: found.node_id,
                      runAttempt: found.run_attempt,
                      event: 'push',
                      workflow: { id: 'WF' },
                      checkSuite: {
                        id: found.check_suite_node_id,
                        status: found.status.toUpperCase(),
                        conclusion: found.conclusion?.toUpperCase() ?? null,
                        commit: { oid: found.head_sha },
                      },
                    }
                  : null;
              }),
            },
          });
        }
        for (const match of query.matchAll(/object\(oid:"(\w+)"/g)) {
          const oid = match[1];
          const nodes = runs
            .filter(row => row.head_sha === oid)
            .map(row => ({
              id: row.check_suite_node_id,
              branch: { name: 'main' },
              status: row.status.toUpperCase(),
              conclusion: row.conclusion?.toUpperCase() ?? null,
              workflowRun: {
                id: row.node_id,
                event: 'push',
                runAttempt: row.run_attempt,
                workflow: { id: 'WF' },
              },
            }));
          repository['c' + (Object.keys(repository).length - 1)] = {
            oid,
            checkSuites: {
              nodes,
              totalCount: nodes.length,
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          };
        }
        return ok({ data: { rateLimit: { cost: 1 }, repository } });
      }
      if (u.pathname.endsWith('/ci.yml')) return ok(wf42);
      const page = Number(u.searchParams.get('page') ?? 1);
      const perPage = Number(u.searchParams.get('per_page') ?? 100);
      if (u.pathname.endsWith('/42/runs')) {
        const head = u.searchParams.get('head_sha');
        const rows = head ? runs.filter(row => row.head_sha === head) : runs;
        return ok({
          total_count: rows.length,
          workflow_runs: rows.slice((page - 1) * perPage, page * perPage).map(publish),
        });
      }
      const match = u.pathname.match(/runs\/(\d+)\/attempts\/(\d+)(\/jobs)?$/);
      let row = runs.find(candidate => candidate.id === Number(match[1]));
      while (row && row.run_attempt !== Number(match[2])) row = row.previous;
      if (match[3])
        return ok({
          total_count: row.jobs.length,
          jobs: row.jobs.slice((page - 1) * perPage, page * perPage).map(job => ({
            ...job,
            run_attempt: row.run_attempt,
          })),
        });
      return ok(publish(row));
    };
  };
  const key = decision =>
    decision.kind +
    ':' +
    (decision.sha ?? '') +
    (decision.kind === 'held' ? decision.reason : '') +
    (decision.kind === 'admitted' ? decision.runId + '/' + decision.runAttempt : '');
  for (let i = 0; i < 300; i++) {
    const chain = chainOf(1 + Math.floor(rnd() * 8));
    const runs = [];
    for (const sha of chain) {
      const count = pick([0, 1, 1, 1, 1, 2]);
      for (let k = 0; k < count; k++) {
        const kinds = [];
        if (rnd() < 0.25) kinds.push(pick(DONE));
        kinds.push(rnd() < 0.35 ? pick(['queued', 'running', 'plain', 'czero']) : pick(ALL));
        runs.push(mk(sha, kinds));
      }
    }
    const sha = rnd() < 0.5 ? pick(chain) : null;
    const evidence = {
      workflow: wf42,
      firstParentChain: chain,
      runsComplete: true,
      runs: runs.map(withPrevious),
    };
    const oracle = sha
      ? decideAdmission({ mode: 'enforce', sha, evidence })
      : decideLatestAdmitted({ mode: 'enforce', evidence });
    const collected = await collectEvidence({
      fetchFn: transport(runs, chain),
      token: 't',
      repository: 'Kilo-Org/cloud',
      firstParentChain: chain,
      sha,
    });
    const decision = sha
      ? decideAdmission({ mode: 'enforce', sha, evidence: collected })
      : decideLatestAdmitted({ mode: 'enforce', evidence: collected });
    assert.equal(key(decision), key(oracle), `case ${i} sha=${sha}`);
  }
});

test('an attempt-only zero-check mismatch restarts and converges', async () => {
  const green = run(B, 'success');
  const rows = [run(D, null, { status: 'queued' }), run(C, 'cancelled', { jobs: [] }), green];
  let checkCalls = 0;
  const api = adapter(
    rows,
    path => {
      assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
      return { total_count: 2, jobs: green.jobs };
    },
    {
      checkCount: () => 0,
      onGraphql(data, query) {
        if (query.includes('checkRuns') && ++checkCalls === 1)
          data.nodes[0].workflowRun.runAttempt = 99;
      },
    }
  );
  const evidence = await api.collect();
  assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence }).sha, B);
  assert.equal(evidence.counts.restarts, 1);
});

test('request counts stay exact across depths and window shapes', async () => {
  const depths = [20, 60, 140, 300];
  const deepRest = [3, 3, 4, 5];
  const deepGraphql = [4, 5, 8, 13];
  const redRest = [2, 2, 3, 4];
  for (const [index, depth] of depths.entries()) {
    const chain = deepChain(depth);
    {
      const green = run(chain[0], 'success');
      const api = adapter([green], path => {
        assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
        return { total_count: 2, jobs: green.jobs };
      });
      const evidence = await api.collect({ firstParentChain: chain, sha: chain[0] });
      assert.equal(admit(chain[0], [], { evidence }).kind, 'admitted', `tip ${depth}`);
      assert.equal(evidence.counts.restRequests, 3, `tip rest ${depth}`);
      assert.equal(evidence.counts.graphqlRequests, 3, `tip gql ${depth}`);
    }
    for (const sha of [chain.at(-1), null]) {
      const green = run(chain.at(-1), 'success');
      const rows = [...chain.slice(0, -1).map(head => run(head, 'cancelled', { jobs: [] })), green];
      const api = adapter(rows, path => {
        assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
        return { total_count: 2, jobs: green.jobs };
      });
      const evidence = await api.collect({ firstParentChain: chain, sha });
      const decision = sha
        ? admit(sha, [], { evidence })
        : decideLatestAdmitted({ mode: 'enforce', evidence });
      assert.equal(decision.kind, 'admitted', `deep ${depth} sha=${sha !== null}`);
      assert.equal(evidence.counts.restRequests, deepRest[index], `deep rest ${depth}`);
      assert.equal(evidence.counts.graphqlRequests, deepGraphql[index], `deep gql ${depth}`);
    }
    {
      const rows = [
        ...chain.slice(0, -1).map(head => run(head, null, { status: 'queued' })),
        run(chain.at(-1), 'failure'),
      ];
      const api = adapter(rows, () => assert.fail('red settles without jobs'));
      const evidence = await api.collect({ firstParentChain: chain });
      const decision = decideLatestAdmitted({ mode: 'enforce', evidence });
      assert.equal(decision.reason, 'newer-or-equal-main-run-is-red', `red ${depth}`);
      assert.equal(evidence.counts.restRequests, redRest[index], `red rest ${depth}`);
      assert.equal(evidence.counts.graphqlRequests, 0, `red gql ${depth}`);
    }
  }
});

test('superseded cancelled runs above a green stay in budget after one restart', async () => {
  const chain = deepChain(20);
  const green = run(chain.at(-1), 'success');
  const rows = [...chain.slice(0, -1).map(head => run(head, 'cancelled', { jobs: [] })), green];
  let closings = 0;
  const api = adapter(
    rows,
    path => {
      assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
      return { total_count: 2, jobs: green.jobs };
    },
    {
      onGraphql(data, query) {
        if (!query.includes('checkSuites') || query.includes('after:$cursor')) return;
        if (++closings === 1) {
          const suite = data.repository.c0.checkSuites.nodes[0];
          suite.status = 'COMPLETED';
          suite.conclusion = 'FAILURE';
        }
      },
    }
  );
  const evidence = await api.collect({ firstParentChain: chain, sha: chain.at(-1) });
  assert.equal(admit(chain.at(-1), [], { evidence }).kind, 'admitted');
  assert.equal(evidence.counts.restarts, 1);
  assert.equal(evidence.counts.graphqlRequests, 6);
});

test('an active run completing red before the final recheck restarts to a hold', async () => {
  const active = run(D, null, { status: 'queued' });
  const green = run(C, 'success');
  const rows = [active, green];
  let mutated = false;
  const api = adapter(
    rows,
    path => {
      assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
      return { total_count: 2, jobs: green.jobs };
    },
    {
      onGraphql(data, query) {
        if (!mutated && query.includes('on WorkflowRun')) {
          mutated = true;
          const node = data.nodes.find(candidate => candidate?.id === active.node_id);
          node.checkSuite.status = 'COMPLETED';
          node.checkSuite.conclusion = 'FAILURE';
          Object.assign(active, { status: 'completed', conclusion: 'failure' });
        }
      },
    }
  );
  const evidence = await api.collect({ sha: C });
  assert.equal(mutated, true);
  assert.ok(evidence.counts.restarts >= 1);
  assert.equal(admit(C, [], { evidence }).kind, 'held');
});

test('active-to-active movement at the final recheck stays admitted without restart', async () => {
  const active = run(D, null, { status: 'queued' });
  const green = run(C, 'success');
  const api = adapter(
    [active, green],
    path => {
      assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
      return { total_count: 2, jobs: green.jobs };
    },
    {
      onGraphql(data, query) {
        if (query.includes('on WorkflowRun')) {
          for (const node of data.nodes)
            if (node?.id === active.node_id) node.checkSuite.status = 'IN_PROGRESS';
        }
      },
    }
  );
  const evidence = await api.collect({ sha: C });
  assert.equal(admit(C, [], { evidence }).kind, 'admitted');
  assert.equal(evidence.counts.restarts, 0);
});

test('an attempt change at the final recheck restarts and never admits', async () => {
  const active = run(D, null, { status: 'queued' });
  const green = run(C, 'success');
  const api = adapter(
    [active, green],
    path => {
      assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
      return { total_count: 2, jobs: green.jobs };
    },
    {
      onGraphql(data, query) {
        if (!query.includes('on WorkflowRun')) return;
        for (const node of data.nodes) if (node?.id === active.node_id) node.runAttempt += 1;
      },
    }
  );
  await assert.rejects(api.collect({ sha: C }), /run-window-changed/);
});

test('a null node at the final recheck is an evidence error', async () => {
  const green = run(C, 'success');
  const api = adapter(
    [green],
    path => {
      assert.ok(path.endsWith('/jobs'));
      return { total_count: 2, jobs: green.jobs };
    },
    {
      onGraphql(data, query) {
        if (query.includes('on WorkflowRun')) data.nodes[0] = null;
      },
    }
  );
  await assert.rejects(api.collect({ sha: C }), /recheck-invalid/);
});

test('a candidate that changed before the final recheck restarts to a hold', async () => {
  const candidate = run(C, 'success');
  const rows = [run(D, null, { status: 'queued' }), candidate];
  let mutated = false;
  const api = adapter(
    rows,
    path => {
      assert.ok(path.endsWith(`/runs/${candidate.id}/attempts/1/jobs`));
      return { total_count: 2, jobs: candidate.jobs };
    },
    {
      onGraphql(data, query) {
        if (!mutated && query.includes('on WorkflowRun')) {
          mutated = true;
          const node = data.nodes.find(item => item?.id === candidate.node_id);
          if (node) node.checkSuite.conclusion = 'FAILURE';
          Object.assign(candidate, { conclusion: 'failure' });
        }
      },
    }
  );
  const evidence = await api.collect();
  assert.equal(mutated, true);
  assert.ok(evidence.counts.restarts >= 1);
  assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence }).kind, 'held');
});

test('zero-check batch stops at a blocking run', async () => {
  const bad = run(B, 'cancelled', { jobs: [] });
  delete bad.node_id;
  const rows = [run(D, 'cancelled', { jobs: [] }), run(C, 'failure'), bad, run(A, 'success')];
  const api = adapter(rows, () => assert.fail('no jobs are needed'));
  const evidence = await api.collect();
  const decision = decideLatestAdmitted({ mode: 'enforce', evidence });
  assert.equal(decision.kind, 'held');
  assert.equal(decision.reason, 'newer-or-equal-main-run-is-red');
});

test('zero-check batch stops at a success for latest', async () => {
  const bad = run(B, 'cancelled', { jobs: [] });
  delete bad.node_id;
  const green = run(C, 'success');
  const rows = [run(D, 'cancelled', { jobs: [] }), green, bad, run(A, 'success')];
  const api = adapter(rows, path => {
    assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
    return { total_count: 2, jobs: green.jobs };
  });
  const evidence = await api.collect();
  assert.equal(decideLatestAdmitted({ mode: 'enforce', evidence }).sha, C);
});

test('zero-check batch stops at the bound below the candidate', async () => {
  const bad = run(B, 'cancelled', { jobs: [] });
  delete bad.node_id;
  const green = run(C, 'success');
  const rows = [run(D, 'cancelled', { jobs: [] }), green, bad];
  const api = adapter(rows, path => {
    assert.ok(path.endsWith(`/runs/${green.id}/attempts/1/jobs`));
    return { total_count: 2, jobs: green.jobs };
  });
  const evidence = await api.collect({ sha: C });
  assert.equal(admit(C, [], { evidence }).kind, 'admitted');
});

test('every GraphQL query uses selectable fields and known field arguments', () => {
  const fixture = JSON.parse(
    readFileSync(new URL('./fixtures/github-graphql-fields.json', import.meta.url), 'utf8')
  );
  const tokenize = text => {
    const tokens = [];
    let i = 0;
    while (i < text.length) {
      const ch = text[i];
      if (/\s|,/.test(ch)) {
        i++;
      } else if (ch === '#') {
        while (i < text.length && text[i] !== '\n') i++;
      } else if (text.startsWith('"""', i)) {
        const end = text.indexOf('"""', i + 3);
        i = end < 0 ? text.length : end + 3;
      } else if (ch === '"') {
        i++;
        while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
        i++;
      } else if (text.startsWith('...', i)) {
        tokens.push('...');
        i += 3;
      } else if (/[_A-Za-z]/.test(ch)) {
        let j = i;
        while (j < text.length && /[_0-9A-Za-z]/.test(text[j])) j++;
        tokens.push(text.slice(i, j));
        i = j;
      } else {
        tokens.push(ch);
        i++;
      }
    }
    return tokens;
  };
  const parseSelectionSet = (tokens, state) => {
    const items = [];
    assert.equal(tokens[state.pos], '{');
    state.pos++;
    while (tokens[state.pos] !== '}') {
      if (tokens[state.pos] === '...') {
        state.pos++;
        if (tokens[state.pos] === 'on') {
          state.pos++;
          const typeName = tokens[state.pos++];
          items.push({ fragmentOn: typeName, selection: parseSelectionSet(tokens, state) });
        } else {
          items.push({ spread: tokens[state.pos++] });
        }
        continue;
      }
      let name = tokens[state.pos++];
      let alias = null;
      if (tokens[state.pos] === ':') {
        alias = name;
        state.pos++;
        name = tokens[state.pos++];
      }
      const args = [];
      if (tokens[state.pos] === '(') {
        let depth = 0;
        while (state.pos < tokens.length) {
          const token = tokens[state.pos++];
          if ('([{'.includes(token)) depth++;
          else if (')]}'.includes(token)) {
            if (--depth === 0) break;
          } else if (depth === 1 && tokens[state.pos] === ':') {
            args.push(token);
          }
        }
      }
      const selection = tokens[state.pos] === '{' ? parseSelectionSet(tokens, state) : null;
      items.push({ alias, field: name, args, selection });
    }
    state.pos++;
    return items;
  };
  const parseDocument = text => {
    const tokens = tokenize(text);
    const state = { pos: 0 };
    const fragments = new Map();
    let selection = null;
    while (state.pos < tokens.length) {
      if (tokens[state.pos] === 'query') {
        state.pos++;
        if (tokens[state.pos] && tokens[state.pos] !== '(' && tokens[state.pos] !== '{')
          state.pos++;
        if (tokens[state.pos] === '(') {
          let depth = 0;
          while (state.pos < tokens.length) {
            if (tokens[state.pos] === '(') depth++;
            else if (tokens[state.pos] === ')' && --depth === 0) {
              state.pos++;
              break;
            }
            state.pos++;
          }
        }
        selection = parseSelectionSet(tokens, state);
      } else if (tokens[state.pos] === 'fragment') {
        state.pos++;
        const name = tokens[state.pos++];
        assert.equal(tokens[state.pos++], 'on');
        const typeName = tokens[state.pos++];
        fragments.set(name, { typeName, selection: parseSelectionSet(tokens, state) });
      } else if (tokens[state.pos] === '{') {
        selection = parseSelectionSet(tokens, state);
      } else {
        throw new Error('unexpected token ' + tokens[state.pos]);
      }
    }
    return { selection, fragments };
  };
  const validate = (selection, typeName, fragments, label, path, errors) => {
    const typeInfo = fixture.types[typeName];
    if (!typeInfo) {
      errors.push(`${label}: unknown type ${typeName} at ${path}`);
      return;
    }
    for (const item of selection) {
      if (item.spread) {
        const fragment = fragments.get(item.spread);
        if (!fragment) errors.push(`${label}: unknown fragment ${item.spread} at ${path}`);
        else validate(fragment.selection, fragment.typeName, fragments, label, path, errors);
      } else if (item.fragmentOn) {
        validate(item.selection, item.fragmentOn, fragments, label, path, errors);
      } else {
        const field = typeInfo.fields.find(candidate => candidate.name === item.field);
        if (!field) {
          errors.push(`${label}: ${typeName}.${item.field} does not exist at ${path}`);
          continue;
        }
        for (const arg of item.args) {
          if (!field.args?.includes(arg))
            errors.push(`${label}: unknown argument ${arg} on ${typeName}.${item.field}`);
        }
        if (fixture.types[field.type] && !item.selection?.length)
          errors.push(`${label}: missing selection on ${typeName}.${item.field}`);
        if (item.selection) {
          const child = field.type;
          if (!child || !fixture.types[child]) {
            errors.push(`${label}: ${typeName}.${item.field} has no selectable type at ${path}`);
          } else {
            validate(item.selection, child, fragments, label, `${path}.${item.field}`, errors);
          }
        }
      }
    }
  };
  const check = (label, query) => {
    const errors = [];
    const { selection, fragments } = parseDocument(query);
    validate(selection, 'Query', fragments, label, label, errors);
    return errors;
  };
  for (const [source, queries] of Object.entries({ readerGraphqlQueries, probeGraphqlQueries })) {
    for (const [key, value] of Object.entries(queries)) {
      const query = typeof value === 'function' ? value(key === 'closing' ? [A, B] : A) : value;
      assert.deepEqual(check(`${source}.${key}`, query), []);
    }
  }
  assert.match(check('negative', 'query { repository }').join(), /missing selection/);
  assert.match(
    check('negative', 'query { nodes(badIds:$ids) { id } }').join(),
    /unknown argument badIds/
  );
});

test('a changed commit, suite, event or workflow in the final recheck never admits', async () => {
  for (const [field, change] of Object.entries({
    commit: node => {
      node.checkSuite.commit.oid = B;
    },
    suite: node => {
      node.checkSuite.id = 'other-suite';
    },
    event: node => {
      node.event = 'pull_request';
    },
    workflow: node => {
      node.workflow.id = 'other-workflow';
    },
  })) {
    const green = run(C, 'success');
    const api = adapter([green], () => ({ total_count: 2, jobs: green.jobs }), {
      onGraphql(data, query) {
        if (query.includes('on WorkflowRun')) change(data.nodes[0]);
      },
    });
    await assert.rejects(api.collect({ sha: C }), /run-window-changed/, field);
  }
});

async function completedRunTurnsRed(head) {
  const sibling = run(head, 'success', {
    jobs: [
      {
        name: 'full-tests',
        status: 'completed',
        conclusion: 'success',
        started_at: '2026-12-28T00:00:00Z',
        steps: [],
      },
    ],
  });
  const candidate = run(C, 'success');
  const rows = [run(D, null, { status: 'queued' }), sibling, candidate];
  let mutated = false;
  const api = adapter(
    rows,
    path => {
      if (path.endsWith(`/runs/${candidate.id}/attempts/1/jobs`))
        return { total_count: 2, jobs: candidate.jobs };
      if (path.endsWith(`/runs/${sibling.id}/attempts/1/jobs`))
        return { total_count: sibling.jobs.length, jobs: sibling.jobs };
      throw new Error('unexpected rest ' + path);
    },
    {
      onGraphql(data, query) {
        if (!mutated && query.includes('on WorkflowRun')) {
          mutated = true;
          const node = data.nodes.find(item => item?.id === sibling.node_id);
          if (node) node.checkSuite.conclusion = 'FAILURE';
          Object.assign(sibling, { conclusion: 'failure' });
        }
      },
    }
  );
  const evidence = await api.collect();
  assert.equal(mutated, true);
  assert.equal(evidence.counts.restarts, 1);
  const decision = decideLatestAdmitted({ mode: 'enforce', evidence });
  assert.equal(decision.reason, 'newer-or-equal-main-run-is-red');
  assert.equal(decision.runId, sibling.id);
}

test('a completed sibling on the candidate commit re-run red before the recheck restarts then holds', () =>
  completedRunTurnsRed(C));

test('a completed run on a newer commit re-run red before the recheck restarts then holds', () =>
  completedRunTurnsRed(D));

test('a duplicate node at the final recheck is an evidence error', async () => {
  const green = run(C, 'success');
  const api = adapter(
    [green],
    path => {
      assert.ok(path.endsWith('/jobs'));
      return { total_count: 2, jobs: green.jobs };
    },
    {
      onGraphql(data, query) {
        if (query.includes('on WorkflowRun')) data.nodes.push(data.nodes[0]);
      },
    }
  );
  await assert.rejects(api.collect({ sha: C }), /recheck-invalid/);
});

test('a moved tip at the final recheck restarts and never admits', async () => {
  const green = run(C, 'success');
  const api = adapter(
    [green],
    path => {
      assert.ok(path.endsWith('/jobs'));
      return { total_count: 2, jobs: green.jobs };
    },
    {
      onGraphql(data, query) {
        if (query.includes('on WorkflowRun')) data.repository.ref.target.oid = 'e'.repeat(40);
      },
    }
  );
  await assert.rejects(api.collect({ sha: C }), /main-tip-changed/);
});

test('the adapter fails closed on incomplete pages, foreign hosts and non-200 responses', async () => {
  const incomplete = async url => {
    if (url.endsWith('/actions/workflows/ci.yml')) return fakeResponse(WORKFLOW);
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
