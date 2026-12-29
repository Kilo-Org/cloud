import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  assess,
  cancellations,
  checkCounts,
  client,
  closingQuery,
  closure,
  compare,
  discoverMain,
  integrated,
  projectRequests,
  readerFailureReason,
  walkExtent,
} from './deploy-reader-probe.mjs';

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
  assert.deepEqual(compareWindow(), { matches: 1, gaps: 1, cancelled: 1, activeChanges: 0 });
  f.repository.c0.oid = gap;
  assert.throws(compareWindow, /inaccessible-commit/);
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

const positions = Array.from({ length: 301 }, (_, i) => i.toString(16).padStart(40, '0'));

test('a red at 27 cannot be reported as a measured 60 or 140 commit walk', () => {
  for (const back of [60, 140]) {
    const result = walkExtent(back, positions, positions[back], {
      kind: 'held',
      sha: positions[27],
    });
    assert.equal(result.stoppedAt, 27);
    assert.equal(result.reachedBaseline, false);
    assert.equal(result.measurement, `NOT MEASURED at ${back}`);
    assert.equal(result.projectedWithOneActiveAndRestSuperseded, back === 60 ? 194 : 434);
  }
  const full = walkExtent(20, positions, positions[20], {
    kind: 'held',
    reason: 'no-admitted-sha-on-main-first-parent-chain',
  });
  assert.equal(full.stoppedAt, 20);
  assert.equal(full.reachedBaseline, true);
  assert.equal(full.measurement, 'MEASURED at 20 (requested 20)');
  assert.equal(full.projectedWithOneActiveAndRestSuperseded, undefined);
});

test('a moved baseline contributes its actual measured distance to later projections', () => {
  const moved = walkExtent(20, [tip, ...positions], positions[20], {
    kind: 'held',
    reason: 'no-admitted-sha-on-main-first-parent-chain',
  });
  assert.equal(moved.measurement, 'MEASURED at 21 (requested 20)');
  assert.equal(moved.projectedWithOneActiveAndRestSuperseded, undefined);
  const rows = [
    { ...moved, rest: 64 },
    { reachedBaseline: false, rest: 80 },
  ];
  assert.equal(projectRequests(rows, 60), 178);
});

test('single-query timeouts do not hide other failures or invalidate complete paged data', () => {
  const timeout = { complete: false, error: 'http-502' };
  const paged = { form: 'paged', size: 301, seconds: 31, complete: true, gaps: 1 };
  const report = {
    rates: { core: {}, graphql: {} },
    access: { checks: { complete: true }, suites: { complete: true } },
    closures: [{ form: 'single', size: 301, complete: false, calls: [timeout] }, paged],
    cancellations: { complete: false, error: 'cancelled-job-count-mismatch' },
    exact: [{ back: 140, result: 'held' }],
    latest: [{ back: 140, result: 'error', reason: 'probe-deadline' }],
  };
  const result = assess(report);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.diagnostics, [
    'single 301: http-502',
    'cancellations: cancelled-job-count-mismatch',
    'reader 140: probe-deadline',
  ]);
  assert.match(result.pagedTiming, /301: 31 s \(14\.00 s remaining\)/);
  report.closures.push({ ...paged, seconds: 47, size: 141 });
  assert.match(assess(report).pagedTiming, /141: 47 s \(2\.00 s over\)/);
  report.closures.push({ ...paged, complete: false, calls: [timeout] });
  report.access.suites = { complete: false, error: 'graphql-FORBIDDEN' };
  delete report.rates.core;
  const failed = assess(report);
  assert.match(failed.error, /missing-core-limits/);
  assert.match(failed.error, /suites: graphql-FORBIDDEN/);
  assert.match(failed.error, /paged 301: http-502/);
  assert.deepEqual(failed.diagnostics, result.diagnostics);
});

test('assess fails the job when every integrated read failed', () => {
  const report = {
    rates: { core: {}, graphql: {} },
    access: { checks: { complete: true }, suites: { complete: true } },
    closures: [],
    cancellations: { complete: true },
    exact: [{ back: 20, result: 'error', reason: 'main-tip-changed' }],
    latest: [{ back: 20, result: 'error', reason: 'decision-deadline-exceeded' }],
  };
  const result = assess(report);
  assert.match(result.error, /all-integrated-reads-failed/);
  assert.deepEqual(result.diagnostics, [
    'exact 20: main-tip-changed',
    'reader 20: decision-deadline-exceeded',
  ]);
});

test('integrated failure reasons pass through token messages', () => {
  assert.equal(readerFailureReason(new Error('main-tip-changed')), 'main-tip-changed');
  assert.equal(
    readerFailureReason(new Error('run-outside-main-history')),
    'run-outside-main-history'
  );
  assert.equal(readerFailureReason(new Error('graphql-FORBIDDEN')), 'graphql-FORBIDDEN');
  assert.equal(readerFailureReason(new Error('graphql-RATE_LIMITED')), 'graphql-RATE_LIMITED');
  assert.equal(readerFailureReason(new Error('boom {detail}')), 'reader-failed');
  assert.equal(readerFailureReason(new Error('main-tip-changed'), 'http-502'), 'http-502');
});

test('paged closure follows suite pagination past 100 suites on one commit', async () => {
  const noise = i => ({
    id: `N${i}`,
    branch: { name: 'main' },
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
    workflowRun: { id: `NR${i}`, event: 'workflow_run', runAttempt: 1, workflow: { id: 'other' } },
  });
  const http = client('fixture', {}, false, async (_, options) => {
    const { query, variables } = JSON.parse(options.body);
    if (query.includes('checkSuites')) {
      assert.match(query, /pageInfo\{hasNextPage endCursor\}/);
      assert.ok(query.includes('totalCount'));
      assert.match(query, /workflowRun\{id event runAttempt workflow\{id\}\}/);
    }
    const repository = { ref: { target: { oid: tip } } };
    if (query.includes('$cursor')) {
      assert.equal(variables.cursor, 'cursor:100');
      repository.c0 = {
        oid: tip,
        checkSuites: {
          nodes: [noise(100)],
          totalCount: 101,
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      };
    } else if (query.includes('checkSuites')) {
      repository.c0 = {
        oid: tip,
        checkSuites: {
          nodes: Array.from({ length: 100 }, (_, i) => noise(i)),
          totalCount: 101,
          pageInfo: { hasNextPage: true, endCursor: 'cursor:100' },
        },
      };
    }
    return response('graphql', { data: { repository, rateLimit: { cost: 1 } } });
  });
  const result = await closure(http, [tip], { workflow, runs: [] }, true);
  assert.equal(result.complete, true);
  assert.equal(result.matches, 0);
  assert.equal(result.gaps, 1);
  assert.equal(result.cost, 3);
  assert.equal(result.requests, 3);
});

test('paged closure completes past 100 suites when the tip moved during follow-up', async () => {
  const noise = i => ({
    id: `N${i}`,
    branch: { name: 'main' },
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
    workflowRun: { id: `NR${i}`, event: 'workflow_run', runAttempt: 1, workflow: { id: 'other' } },
  });
  const http = client('fixture', {}, false, async (_, options) => {
    const { query } = JSON.parse(options.body);
    if (query.includes('checkSuites')) {
      assert.match(query, /pageInfo\{hasNextPage endCursor\}/);
      assert.ok(query.includes('totalCount'));
      assert.match(query, /workflowRun\{id event runAttempt workflow\{id\}\}/);
    }
    const moved = query.includes('$cursor');
    const repository = { ref: { target: { oid: moved ? gap : tip } } };
    if (moved) {
      repository.c0 = {
        oid: tip,
        checkSuites: {
          nodes: [noise(100)],
          totalCount: 101,
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      };
    } else if (query.includes('checkSuites')) {
      repository.c0 = {
        oid: tip,
        checkSuites: {
          nodes: Array.from({ length: 100 }, (_, i) => noise(i)),
          totalCount: 101,
          pageInfo: { hasNextPage: true, endCursor: 'cursor:100' },
        },
      };
    }
    return response('graphql', { data: { repository, rateLimit: { cost: 1 } } });
  });
  const result = await closure(http, [tip], { workflow, runs: [] }, true);
  assert.equal(result.complete, true);
  assert.equal(result.tipMoved, true);
  assert.equal(result.requests, 3);
});

test('client forwards the caller signal to GraphQL requests', async () => {
  const controller = new AbortController();
  let seenSignal;
  const http = client('fixture', {}, false, async (_url, options) => {
    seenSignal = options.signal;
    return response('graphql', { data: { rateLimit: { cost: 1 } } });
  });
  await http.graph('query', {}, {}, controller.signal);
  assert.ok(seenSignal instanceof AbortSignal);
  assert.equal(seenSignal.aborted, false);
  controller.abort();
  assert.equal(seenSignal.aborted, true);
});

test('failed suite follow-ups are counted in closure requests and cost', async () => {
  const noise = i => ({
    id: `N${i}`,
    branch: { name: 'main' },
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
    workflowRun: { id: `NR${i}`, event: 'workflow_run', runAttempt: 1, workflow: { id: 'other' } },
  });
  const http = client('fixture', {}, false, async (_, options) => {
    const { query } = JSON.parse(options.body);
    if (query.includes('checkSuites')) {
      assert.match(query, /pageInfo\{hasNextPage endCursor\}/);
      assert.ok(query.includes('totalCount'));
      assert.match(query, /workflowRun\{id event runAttempt workflow\{id\}\}/);
    }
    const repository = { ref: { target: { oid: tip } } };
    let body;
    if (query.includes('$cursor')) {
      repository.c0 = {
        oid: tip,
        checkSuites: {
          nodes: [noise(100)],
          totalCount: 101,
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      };
      body = { data: { repository, rateLimit: { cost: 1 } }, errors: [{ type: 'INTERNAL' }] };
    } else if (query.includes('checkSuites')) {
      repository.c0 = {
        oid: tip,
        checkSuites: {
          nodes: Array.from({ length: 100 }, (_, i) => noise(i)),
          totalCount: 101,
          pageInfo: { hasNextPage: true, endCursor: 'cursor:100' },
        },
      };
      body = { data: { repository, rateLimit: { cost: 1 } } };
    } else {
      body = { data: { repository, rateLimit: { cost: 1 } } };
    }
    return response('graphql', body);
  });
  const result = await closure(http, [tip], { workflow, runs: [] }, true);
  assert.equal(result.complete, false);
  assert.equal(result.calls[0].error, 'graphql-INTERNAL');
  assert.equal(result.requests, 3);
  assert.equal(result.cost, 3);
});

test('an exact pending read is reported as measured at its candidate', async () => {
  process.env.GITHUB_TOKEN = 'fixture';
  const chain = Array.from({ length: 10 }, (_, i) => i.toString(16).padStart(40, '0'));
  const mkRun = (sha, i) => ({
    id: 100 + i,
    workflow_id: 4242,
    path: '.github/workflows/ci.yml',
    event: 'push',
    head_branch: 'main',
    head_sha: sha,
    status: 'queued',
    conclusion: null,
    run_attempt: 1,
    repository: { full_name: 'Kilo-Org/cloud' },
    head_repository: { full_name: 'Kilo-Org/cloud' },
    node_id: `R${100 + i}`,
    check_suite_node_id: `S${100 + i}`,
  });
  const rows = chain.slice(0, 6).map(mkRun);
  const http = {
    rest: async path => {
      if (path.endsWith('/actions/workflows/ci.yml'))
        return { id: 4242, node_id: 'W4242', path: '.github/workflows/ci.yml' };
      if (path.includes('/runs?')) return { total_count: rows.length, workflow_runs: rows };
      throw new Error('unexpected rest ' + path);
    },
    graph: async (query, variables, record, signal) => {
      assert.ok(signal instanceof AbortSignal);
      const repository = { ref: { target: { oid: chain[0] } } };
      if (query.includes('on WorkflowRun')) {
        return {
          repository,
          rateLimit: { cost: 1 },
          nodes: variables.ids.map(id => {
            const found = rows.find(row => row.node_id === id);
            return found
              ? {
                  id: found.node_id,
                  runAttempt: found.run_attempt,
                  event: 'push',
                  workflow: { id: 'W4242' },
                  checkSuite: {
                    id: found.check_suite_node_id,
                    status: 'QUEUED',
                    conclusion: null,
                    commit: { oid: found.head_sha },
                  },
                }
              : null;
          }),
        };
      }
      const oids = [...query.matchAll(/object\(oid:"([0-9a-f]{40})"\)/g)].map(m => m[1]);
      for (const [index, oid] of oids.entries()) {
        const matching = rows.filter(row => row.head_sha === oid);
        repository['c' + index] = {
          oid,
          checkSuites: {
            totalCount: matching.length,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: matching.map(row => ({
              id: row.check_suite_node_id,
              branch: { name: 'main' },
              status: 'QUEUED',
              conclusion: null,
              workflowRun: {
                id: row.node_id,
                event: 'push',
                runAttempt: 1,
                workflow: { id: 'W4242' },
              },
            })),
          },
        };
      }
      return { repository, rateLimit: { cost: 1 } };
    },
  };
  const rowsOut = [];
  await integrated(http, rowsOut, 5, chain, new Set(), true, chain);
  assert.equal(rowsOut[0].result, 'held');
  assert.equal(rowsOut[0].reason, 'main-run-pending');
  assert.equal(rowsOut[0].measurement, 'MEASURED at 5 (requested 5)');
  assert.equal(rowsOut[0].reachedBaseline, true);
});

test('a throwing second page stays incomplete even when the final tip read succeeds', async () => {
  const shas = positions.slice(0, 51);
  shas[50] = 'invalid';
  const http = client('fixture', {}, false, async (_, options) => {
    const { query } = JSON.parse(options.body);
    const repository = { ref: { target: { oid: shas[0] } } };
    for (const [index, oid] of shas.slice(0, 50).entries()) {
      if (query.includes(oid))
        repository['c' + index] = { oid, checkSuites: fixture().repository.c1.checkSuites };
    }
    return response('graphql', { data: { repository, rateLimit: { cost: 1 } } });
  });
  const result = await closure(http, shas, { workflow, runs: [] }, true);
  assert.equal(result.complete, false);
  assert.equal(result.calls[0].complete, true);
  assert.equal(result.calls[1].error, 'invalid-commit-window');
  assert.equal(result.calls[1].complete, false);
  assert.equal(result.calls.at(-1).refetch, true);
  assert.equal(result.calls.at(-1).complete, true);
  assert.equal(result.requests, 2);
});

test('an empty window cannot claim complete coverage', async () => {
  const http = client('fixture', {}, false, async () =>
    response('graphql', { data: { repository: fixture().repository, rateLimit: { cost: 1 } } })
  );
  for (const paged of [true, false]) {
    const result = await closure(http, [], { workflow, runs: [] }, paged);
    assert.equal(result.complete, false);
    assert.equal(result.error, 'invalid-commit-window');
  }
});

test('invalid single windows and cross-page duplicates cannot produce evidence', async () => {
  const http = client('fixture', {}, false, async (_, options) => {
    const repository = { ref: { target: { oid: positions[0] } } };
    if (JSON.parse(options.body).query.includes('checkSuites')) {
      for (const [i, oid] of positions.slice(0, 50).entries()) {
        repository['c' + i] = { oid, checkSuites: fixture().repository.c1.checkSuites };
      }
    }
    return response('graphql', { data: { repository, rateLimit: { cost: 1 } } });
  });
  const found = { workflow, runs: [] };
  const invalid = await closure(http, ['invalid'], found, false);
  assert.equal(invalid.complete, false);
  assert.equal(invalid.requests, 0);
  assert.equal(invalid.calls[0].error, 'invalid-commit-window');
  const repeated = await closure(http, [...positions.slice(0, 50), positions[0]], found, true);
  assert.equal(repeated.complete, false);
  assert.equal(repeated.calls[1].error, 'invalid-commit-window');
  const excess = await closure(http, [positions[0]], found, false);
  assert.equal(excess.complete, false);
  assert.equal(excess.calls[0].error, 'incomplete-page');
  assert.throws(() => compare(fixture(), [], workflow, [], false), /invalid-commit-window/);
  assert.throws(() => checkCounts({ nodes: [] }, []), /incomplete-check-counts/);
});

test('a 54-suite commit includes the last CI receipt and tolerates in-flight movement', async () => {
  const data = fixture();
  delete data.repository.c1;
  const foreign = Array.from({ length: 53 }, (_, index) => ({
    id: 's' + index,
    workflowRun: { id: 'r' + index, event: 'push', workflow: { id: 'foreign' } },
  }));
  const suites = [...foreign, { ...data.suite, status: 'QUEUED', conclusion: null }];
  const http = client('fixture', {}, false, async (_, options) => {
    const query = JSON.parse(options.body).query;
    const limit = Number(query.match(/checkSuites\(first:(\d+)/)[1]);
    const nodes = suites.slice(0, limit);
    data.repository.c0.checkSuites = {
      nodes,
      totalCount: suites.length,
      pageInfo: { hasNextPage: nodes.length < suites.length },
    };
    data.repository.ref.target.oid = gap;
    return response('graphql', { data: { ...data, rateLimit: { cost: 1 } } });
  });
  const result = await closure(
    http,
    [tip],
    { workflow, runs: [{ ...run, status: 'waiting', conclusion: null }] },
    false
  );
  assert.equal(result.complete, true);
  assert.equal(result.tipMoved, true);
  assert.equal(result.activeChanges, 1);
  assert.equal(result.matches, 1);
});

test('paged coverage measures every position and a separate tip read, never accepts partial pages', async () => {
  for (const broken of ['none', 'page', 'tip']) {
    const observed = [];
    const http = client('fixture', {}, false, async (_, options) => {
      const query = JSON.parse(options.body).query;
      const shas = [...query.matchAll(/object\(oid:"([0-9a-f]+)"/g)].map(m => m[1]);
      if (!shas.length && broken === 'tip') return response('graphql', {}, 504);
      const repository = { ref: { target: { oid: shas.length ? positions[0] : gap } } };
      for (const [i, oid] of shas.entries()) {
        observed.push(oid);
        repository['c' + i] = {
          oid,
          checkSuites: {
            nodes: [],
            totalCount: 0,
            pageInfo: { hasNextPage: broken === 'page' && observed.length === 51 },
          },
        };
      }
      return response('graphql', { data: { repository, rateLimit: { cost: 2 } } });
    });
    const row = await closure(http, positions, { workflow, runs: [] }, true);
    assert.equal(row.complete, broken === 'none');
    assert.equal(row.calls.at(-1).refetch, true);
    if (broken === 'tip') {
      assert.equal(row.calls.at(-1).http, 504);
      assert.equal(row.cost, null);
    } else if (broken === 'none') {
      assert.deepEqual(observed, positions);
      assert.equal(row.tipMoved, true);
      assert.equal(row.requests, 8);
      assert.equal(row.cost, 16);
      assert.equal(row.gaps, 301);
      assert.deepEqual(
        row.calls.slice(0, -1).map(c => c.positions),
        [50, 50, 50, 50, 50, 50, 1]
      );
    }
  }
});

const ci = { ...workflow, id: 21, path: '.github/workflows/ci.yml' };
const repository = { full_name: 'Kilo-Org/cloud' };
const mainRun = {
  ...run,
  id: 1,
  workflow_id: ci.id,
  path: ci.path,
  repository,
  head_repository: repository,
  event: 'push',
  head_branch: 'main',
};

test('a new main push retries discovery once using a new Git chain', async () => {
  const http = {
    deadline: Infinity,
    rest: async path =>
      path.endsWith('ci.yml') ? ci : { total_count: 1, workflow_runs: [mainRun] },
  };
  let walks = 0;
  const report = {};
  const data = await discoverMain(http, report, () => (walks++ ? [tip, ...positions] : positions));
  assert.equal(report.discoveryRestarts, 1);
  assert.equal(data.chain[0], tip);
  walks = 0;
  await assert.rejects(
    discoverMain(http, {}, () => {
      walks++;
      return positions;
    }),
    /main-changed/
  );
  assert.equal(walks, 2);
});

test('the 100th cancelled suite can provide the only zero-job sample', async () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({
    ...mainRun,
    id: i + 1,
    node_id: 'r' + i,
    check_suite_node_id: 's' + i,
  }));
  const report = { cancellations: {} };
  const http = {
    rest: async path => {
      if (path.includes('status=cancelled')) return { total_count: 100, workflow_runs: rows };
      const jobs = path.includes('/100/')
        ? []
        : [{ id: 2, run_id: 1, run_attempt: 1, head_sha: tip, runner_id: 1, steps: [] }];
      return { total_count: jobs.length, jobs };
    },
    graph: async (_, params) => ({
      nodes: params.ids.map((id, i) => ({
        id,
        commit: { oid: tip },
        workflowRun: { id: rows[i].node_id, runAttempt: 1 },
        checkRuns: { totalCount: i === 99 ? 0 : 1 },
      })),
    }),
  };
  await cancellations(http, report, { path: 'runs?', workflow: ci });
  assert.deepEqual(report.cancellations.samples, [
    { jobs: 0, checks: 0, started: false },
    { jobs: 1, checks: 1, started: true },
  ]);
});

test('a failed attempt lookup preserves the cancellation sample without claiming zero jobs', async () => {
  const report = { cancellations: {} };
  const http = {
    rest: async path => {
      if (path.includes('status=cancelled')) return { total_count: 1, workflow_runs: [mainRun] };
      throw new Error('lookup failed');
    },
    graph: async () => ({ nodes: [fixture().suite] }),
  };
  await assert.rejects(
    cancellations(http, report, { path: 'runs?', workflow: ci }),
    /lookup failed/
  );
  assert.deepEqual(report.cancellations.samples, [{ jobs: null, checks: 0, started: null }]);
});

test('the 15-second per-request deadline aborts a hung fetch', async t => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  let requested;
  t.mock.method(AbortSignal, 'timeout', ms => {
    requested = ms;
    return timeout(1);
  });
  const http = client('fixture', {}, false, async (_, options) =>
    delay(1000, null, { signal: options.signal })
  );
  await assert.rejects(http.graph('query', {}, {}), /request-timeout/);
  assert.equal(requested, 15_000);
});

test('a timer capped by the remaining probe budget reports probe-deadline', async t => {
  let now = 0;
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 500);
    return timeout(1);
  });
  const http = client(
    'fixture',
    {},
    false,
    async (_, options) => {
      now = 260_000;
      await delay(1000, null, { signal: options.signal });
    },
    () => now
  );
  now = 259_500;
  await assert.rejects(http.graph('query', {}, {}), /probe-deadline/);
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
