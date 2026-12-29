import assert from 'node:assert/strict';
import test from 'node:test';
import { checkCounts, client, closingQuery, compare } from './deploy-reader-probe.mjs';

const tip = 'a'.repeat(40);
const gap = 'b'.repeat(40);
const workflow = { node_id: 'workflow' };
const run = {
  node_id: 'run',
  check_suite_node_id: 'suite',
  head_sha: tip,
  run_attempt: 1,
  status: 'completed',
  conclusion: 'cancelled',
};
function fixture() {
  const suite = {
    id: 'suite',
    branch: { name: 'main' },
    status: 'COMPLETED',
    conclusion: 'CANCELLED',
    commit: { oid: tip },
    workflowRun: { id: 'run', event: 'push', workflow: { id: 'workflow' }, runAttempt: 1 },
    checkRuns: { totalCount: 0 },
  };
  const suites = nodes => ({ nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false } });
  return {
    suite,
    repository: {
      ref: { target: { oid: tip } },
      c0: { oid: tip, checkSuites: suites([suite]) },
      c1: { oid: gap, checkSuites: suites([]) },
    },
  };
}

test('single closing query covers each exact position including the gap', () => {
  const f = fixture();
  const compareWindow = () => compare(f, [tip, gap], workflow, [run]);
  assert.deepEqual(compareWindow(), { matches: 1, gaps: 1, cancelled: 1 });
  const positions = Array.from({ length: 301 }, (_, i) => i.toString(16).padStart(40, '0'));
  const query = closingQuery(positions);
  for (const sha of positions) assert.ok(query.includes(sha));
  assert.throws(() => closingQuery([...positions, gap]), /invalid-commit/);
  assert.throws(() => closingQuery([tip, tip]), /invalid-commit/);
  assert.throws(() => closingQuery(['bad']));
  for (const breakWindow of [
    g => {
      g.repository.c1 = null;
    },
    g => {
      g.repository.c0.checkSuites.totalCount = 2;
    },
    g => {
      g.repository.c0.checkSuites.pageInfo.hasNextPage = true;
    },
    g => {
      g.repository.ref.target.oid = gap;
    },
    g => {
      g.suite.workflowRun.id = 'another-run';
    },
    g => {
      g.suite.id = 'wrong-suite';
    },
    g => {
      g.suite.workflowRun.runAttempt = 2;
    },
    g => {
      g.suite.workflowRun = null;
    },
    g => {
      g.suite.branch = null;
    },
    g => {
      g.suite.conclusion = 'SUCCESS';
    },
    g => {
      g.repository.c0.checkSuites = g.repository.c1.checkSuites;
    },
  ]) {
    const broken = fixture();
    breakWindow(broken);
    assert.throws(
      () => compare(broken, [tip, gap], workflow, [run]),
      undefined,
      String(breakWindow)
    );
  }
});

test('a zero check count requires the exact linked attempt, not a missing suite or field', () => {
  const { suite } = fixture();
  const count = entry => checkCounts({ nodes: [entry] }, [run]);
  assert.deepEqual(count(suite), [0]);
  assert.deepEqual(count({ ...suite, checkRuns: { totalCount: 260 } }), [260]);
  for (const invalid of [
    null,
    { ...suite, commit: { oid: gap } },
    { ...suite, workflowRun: { id: 'run', runAttempt: 2 } },
    { ...suite, checkRuns: null },
    { ...suite, checkRuns: { totalCount: -1 } },
  ])
    assert.throws(() => count(invalid));
});

function response(resource, body, status = 200) {
  return {
    status,
    headers: new Headers({
      'x-ratelimit-resource': resource,
      'x-ratelimit-limit': '15000',
      'x-ratelimit-remaining': '12000',
      'x-ratelimit-reset': '2000000000',
      'x-unrelated': 'do-not-report',
    }),
    json: async () => body,
  };
}

test('HTTP 200 GraphQL errors invalidate partial data without storing messages or unrelated headers', async () => {
  const report = {},
    row = {};
  const http = client('do-not-report', report, false, async () =>
    response('graphql', {
      data: { repository: {}, rateLimit: { cost: 12 } },
      errors: [{ type: 'FORBIDDEN', message: 'do-not-report' }, { type: 'do-not-report' }],
    })
  );
  await assert.rejects(http.graph('query', {}, row), /graphql-FORBIDDEN/);
  assert.deepEqual(row.errors, ['FORBIDDEN', 'OTHER']);
  assert.equal(row.http, 200);
  assert.equal(row.cost, 12);
  assert.doesNotMatch(JSON.stringify({ report, row }), /do-not-report/);
  assert.deepEqual(report.rates.graphql.first, {
    limit: 15000,
    remaining: 12000,
    reset: 2000000000,
  });
});

test('missing rate headers, inaccessible fields, errors and non-200 responses fail closed', async () => {
  for (const [fixture, error] of [
    [response('graphql', {}, 403), /http-403/],
    [response('graphql', { data: {} }), /missing-query-cost/],
    [{ headers: new Headers(), status: 200 }, /missing-rate-limit/],
    [response('graphql', { errors: {} }), /invalid-graphql-errors/],
  ]) {
    const http = client('fixture', {}, false, async () => fixture);
    await assert.rejects(http.graph('query', {}, {}), error);
  }
});

test('the two jobs cannot exceed 400 REST, 60 GraphQL or five minutes of active measurement', async () => {
  for (const control of [false, true]) {
    let now = 0,
      calls = 0;
    const report = {};
    const http = client(
      'fixture',
      report,
      control,
      async (url, options) => {
        calls++;
        assert.equal(options.redirect, 'error');
        assert.ok(options.signal);
        return response(url.endsWith('/graphql') ? 'graphql' : 'core', {
          data: { rateLimit: { cost: 1 } },
        });
      },
      () => now
    );
    const graph = () => http.graph('query', {}, {});
    now = control ? 40000 : 260000;
    await assert.rejects(graph(), /probe-deadline/);
    now = 0;
    for (let i = 0; i < (control ? 2 : 58); i++) await graph();
    await assert.rejects(graph(), /graphql-request-limit/);
    const rest = () => http.rest('/actions/workflows/ci.yml', 'workflow');
    for (let i = 0; i < (control ? 0 : 400); i++) await rest();
    await assert.rejects(rest(), /core-request-limit/);
    assert.equal(calls, control ? 2 : 458);
  }
});
