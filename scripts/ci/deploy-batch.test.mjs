import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decideBatch,
  fetchWorkflowRuns,
  firstParentChain,
  firstParentRange,
  isAncestor,
  parseCommitGraph,
  readCommitGraph,
  summarizeActionsHistory,
} from './deploy-batch.mjs';
import { expectedScriptCommands, selectScriptPartition } from './run-test-scripts.mjs';

const sha = n => String(n).padStart(40, '0');
function linearGraph(count) {
  return Array.from({ length: count }, (_, i) => ({
    sha: sha(i + 1),
    parents: i === 0 ? [] : [sha(i)],
  }));
}
function input(overrides = {}) {
  return {
    candidateSha: sha(4),
    commits: linearGraph(4),
    verifiedBaselineSha: sha(1),
    baselineState: 'known',
    historyState: 'ok',
    ...overrides,
  };
}

test('first-parent range returns superseded commits oldest first', () => {
  const commits = linearGraph(4);
  const result = firstParentRange({ commits, baselineSha: sha(1), candidateSha: sha(4) });
  assert.equal(result.kind, 'ok');
  assert.deepEqual(result.range, [sha(2), sha(3), sha(4)]);
  const decision = decideBatch(input({ observedPushRunShas: [sha(4), sha(4), sha(2)] }));
  assert.equal(decision.state, 'admitted');
  assert.deepEqual(decision.range, [sha(2), sha(3), sha(4)]);
  assert.equal(decision.commitCount, 3);
  assert.equal(decision.observedPushCount, 2);
  assert.equal(decision.pushCountUnknown, false);
});

test('no newer candidate and identical sampled tree stay idle', () => {
  assert.equal(decideBatch(input({ candidateSha: sha(1), commits: linearGraph(1) })).state, 'idle');
  const sameTree = decideBatch(
    input({
      candidateTree: sha(99),
      inventoryVersion: 'v1',
      sampled: { sha: sha(3), tree: sha(99), inventoryVersion: 'v1' },
    })
  );
  assert.equal(sameTree.state, 'idle');
  assert.equal(sameTree.reason, 'already-sampled');
  const newTree = decideBatch(
    input({
      candidateTree: sha(98),
      inventoryVersion: 'v1',
      sampled: { sha: sha(3), tree: sha(99), inventoryVersion: 'v1' },
    })
  );
  assert.equal(newTree.state, 'admitted');
});

test('late older rerun never regresses a newer baseline', () => {
  const decision = decideBatch(
    input({ candidateSha: sha(2), verifiedBaselineSha: sha(4), commits: linearGraph(4) })
  );
  assert.equal(decision.state, 'blocked');
  assert.equal(decision.reason, 'stale-candidate');
});

test('missed intermediate push still enters the range from ancestry', () => {
  const decision = decideBatch(input({ observedPushRunShas: [sha(4)] }));
  assert.equal(decision.state, 'admitted');
  assert.deepEqual(decision.range, [sha(2), sha(3), sha(4)]);
  assert.equal(decision.observedPushCount, 1);
  const unknown = decideBatch(input({ observedPushRunShas: null }));
  assert.equal(unknown.pushCountUnknown, true);
  assert.equal(unknown.observedPushCount, null);
});

test('a 65-commit range is flagged and never truncated', () => {
  const commits = linearGraph(66);
  const decision = decideBatch(
    input({ candidateSha: sha(66), verifiedBaselineSha: sha(1), commits })
  );
  assert.equal(decision.state, 'admitted');
  assert.equal(decision.commitCount, 65);
  assert.equal(decision.range.length, 65);
  assert.equal(decision.range[0], sha(2));
  assert.equal(decision.range.at(-1), sha(66));
  assert.equal(decision.oversize, true);
  assert.equal(decision.alarm, true);
  const sixtyFour = decideBatch(
    input({ candidateSha: sha(65), verifiedBaselineSha: sha(1), commits: linearGraph(65) })
  );
  assert.equal(sixtyFour.commitCount, 64);
  assert.equal(sixtyFour.oversize, false);
  assert.equal(sixtyFour.alarm, true);
});

test('missing or expired baseline bootstraps without manufacturing a previous green', () => {
  for (const baselineState of ['missing', 'expired']) {
    const decision = decideBatch(input({ verifiedBaselineSha: null, baselineState }));
    assert.equal(decision.state, 'admitted');
    assert.equal(decision.bootstrap, true);
    assert.equal(decision.baselineSha, null);
    assert.equal(decision.range, null);
    assert.equal(decision.commitCount, null);
  }
});

test('divergent and second-parent-only baselines block', () => {
  const mergeGraph = [
    { sha: sha(1), parents: [] },
    { sha: sha(2), parents: [sha(1)] },
    { sha: sha(3), parents: [sha(1)] },
    { sha: sha(4), parents: [sha(2), sha(3)] },
  ];
  assert.equal(isAncestor(mergeGraph, sha(3), sha(4)), true);
  assert.deepEqual(firstParentChain(mergeGraph, sha(4)), [sha(4), sha(2), sha(1)]);
  const secondParent = decideBatch(
    input({ candidateSha: sha(4), verifiedBaselineSha: sha(3), commits: mergeGraph })
  );
  assert.equal(secondParent.state, 'blocked');
  assert.equal(secondParent.reason, 'second-parent-baseline');
  const divergentGraph = [
    { sha: sha(1), parents: [] },
    { sha: sha(2), parents: [sha(1)] },
    { sha: sha(5), parents: [] },
    { sha: sha(6), parents: [sha(5)] },
  ];
  const divergent = decideBatch(
    input({ candidateSha: sha(6), verifiedBaselineSha: sha(2), commits: divergentGraph })
  );
  assert.equal(divergent.state, 'blocked');
  assert.equal(divergent.reason, 'divergent-baseline');
});

test('a candidate behind the baseline or the sampled sha is blocked in every baseline state', () => {
  for (const baselineState of ['known', 'missing', 'expired']) {
    const decision = decideBatch(
      input({ candidateSha: sha(2), verifiedBaselineSha: sha(4), baselineState })
    );
    assert.equal(decision.state, 'blocked', baselineState);
    assert.equal(decision.reason, 'stale-candidate', baselineState);
  }
  const behindSampled = decideBatch(
    input({
      candidateSha: sha(2),
      verifiedBaselineSha: null,
      baselineState: 'missing',
      sampled: { sha: sha(4) },
    })
  );
  assert.equal(behindSampled.state, 'blocked');
  assert.equal(behindSampled.reason, 'stale-candidate');
  const behindSampledKnown = decideBatch(
    input({ candidateSha: sha(2), sampled: { sha: sha(4) } })
  );
  assert.equal(behindSampledKnown.state, 'blocked');
  assert.equal(behindSampledKnown.reason, 'stale-candidate');
});

test('history and baseline states are required and known needs a sha', () => {
  const noHistory = input();
  delete noHistory.historyState;
  assert.equal(decideBatch(noHistory).state, 'blocked');
  assert.equal(decideBatch(noHistory).reason, 'invalid-input');
  const noBaselineState = input();
  delete noBaselineState.baselineState;
  assert.equal(decideBatch(noBaselineState).reason, 'invalid-input');
  const knownNull = decideBatch(input({ verifiedBaselineSha: null, baselineState: 'known' }));
  assert.equal(knownNull.state, 'blocked');
  assert.equal(knownNull.reason, 'baseline-known-without-sha');
});

test('history gaps retry instead of admitting', () => {
  for (const historyState of ['unavailable', 'recent-gap', 'ambiguous']) {
    const decision = decideBatch(input({ historyState }));
    assert.equal(decision.state, 'retryable');
  }
});

test('invalid input blocks with bounded problems', () => {
  const decision = decideBatch({ candidateSha: 'not-a-sha' });
  assert.equal(decision.state, 'blocked');
  assert.equal(decision.reason, 'invalid-input');
  assert.ok(decision.problems.length > 0);
  const unknown = decideBatch(input({ candidateSha: sha(77) }));
  assert.equal(unknown.state, 'blocked');
  assert.equal(unknown.reason, 'candidate-unknown');
});

test('git graph parsing and adapter use argv only and validate shas', () => {
  const commits = parseCommitGraph(`${sha(2)} ${sha(1)}\n${sha(1)} \n`);
  assert.deepEqual(commits, [
    { sha: sha(2), parents: [sha(1)] },
    { sha: sha(1), parents: [] },
  ]);
  assert.throws(() => parseCommitGraph('garbage line'), /unexpected git log/);
  let seenArgs = null;
  const graph = readCommitGraph({
    candidateSha: sha(2),
    baselineSha: sha(1),
    execFileImpl: (file, args) => {
      seenArgs = [file, args];
      return `${sha(2)} ${sha(1)}\n${sha(1)} \n`;
    },
  });
  assert.equal(graph.length, 2);
  assert.deepEqual(seenArgs, ['git', ['log', '--format=%H %P', sha(2), sha(1)]]);
  assert.throws(
    () => readCommitGraph({ candidateSha: 'x; rm -rf /', execFileImpl: () => '' }),
    /full commit SHA/
  );
});

test('history summary keeps a reservation from a later-failed workflow', () => {
  const summary = summarizeActionsHistory({
    runs: [
      { id: 7, run_attempt: 1, head_sha: sha(4), status: 'completed', conclusion: 'failure' },
      { id: 8, run_attempt: 1, head_sha: sha(4), status: 'completed', conclusion: 'success' },
    ],
    jobsByRunId: {
      7: [
        {
          id: 70,
          run_id: 7,
          name: 'reserve-batch',
          status: 'completed',
          conclusion: 'success',
          completed_at: '2026-12-28T11:45:00.000Z',
        },
      ],
      8: [
        {
          id: 80,
          run_id: 8,
          name: 'reserve-batch',
          status: 'completed',
          conclusion: 'skipped',
          completed_at: '2026-12-28T11:50:00.000Z',
        },
      ],
    },
  });
  assert.equal(summary.lastReservation.completedAt, '2026-12-28T11:45:00.000Z');
  assert.equal(summary.lastReservation.workflowConclusion, 'failure');
  assert.equal(summary.historyState, 'ok');
});

test('history summary fails closed on missing or incomplete history', () => {
  const run = { id: 7, run_attempt: 1, head_sha: sha(4), status: 'completed', conclusion: 'success' };
  const missingJobs = summarizeActionsHistory({ runs: [run], jobsByRunId: {} });
  assert.equal(missingJobs.historyState, 'ambiguous');
  assert.equal(missingJobs.lastReservation, null);
  const inProgress = summarizeActionsHistory({
    runs: [run],
    jobsByRunId: {
      7: [
        {
          id: 70,
          run_id: 7,
          name: 'reserve-batch',
          status: 'in_progress',
          conclusion: null,
          completed_at: null,
        },
      ],
    },
  });
  assert.equal(inProgress.historyState, 'ambiguous');
  const noCompletedAt = summarizeActionsHistory({
    runs: [run],
    jobsByRunId: {
      7: [
        {
          id: 70,
          run_id: 7,
          name: 'reserve-batch',
          status: 'completed',
          conclusion: 'success',
          completed_at: null,
        },
      ],
    },
  });
  assert.equal(noCompletedAt.historyState, 'ambiguous');
  assert.equal(noCompletedAt.lastReservation, null);
  const wrongRun = summarizeActionsHistory({
    runs: [run],
    jobsByRunId: {
      7: [
        {
          id: 70,
          run_id: 99,
          name: 'reserve-batch',
          status: 'completed',
          conclusion: 'success',
          completed_at: '2026-12-28T11:45:00.000Z',
        },
      ],
    },
  });
  assert.equal(wrongRun.historyState, 'ambiguous');
  assert.throws(
    () =>
      summarizeActionsHistory({
        runs: [run],
        jobsByRunId: {
          7: [
            {
              id: 70,
              run_id: 7,
              name: 'reserve-batch',
              status: 'completed',
              conclusion: 'success',
              completed_at: '1',
            },
          ],
        },
      }),
    /invalid/i
  );
});

test('workflow run listing paginates and reports a truncated gap', async () => {
  const page = (ids, total) => ({
    ok: true,
    json: async () => ({
      total_count: total,
      workflow_runs: ids.map(id => ({
        id,
        run_attempt: 1,
        head_sha: sha(4),
        status: 'completed',
        conclusion: 'success',
      })),
    }),
  });
  const pages = [page([1, 2], 3), page([3], 3)];
  const full = await fetchWorkflowRuns({
    repo: 'Kilo-Org/cloud',
    workflowId: 'ci.yml',
    token: 't',
    perPage: 2,
    fetchImpl: async () => pages.shift(),
  });
  assert.equal(full.runs.length, 3);
  assert.equal(full.totalCount, 3);
  assert.equal(full.historyState, 'ok');
  const truncated = await fetchWorkflowRuns({
    repo: 'Kilo-Org/cloud',
    workflowId: 'ci.yml',
    token: 't',
    perPage: 1,
    maxPages: 1,
    fetchImpl: async () => page([1], 500),
  });
  assert.equal(truncated.historyState, 'recent-gap');
  assert.equal(truncated.totalCount, 500);
});

test('script partition selector keeps sorted modulo behaviour', () => {
  const suites = [
    ['zeta', ['node', 'z']],
    ['alpha', ['node', 'a']],
    ['mid', ['node', 'm']],
    ['beta', ['node', 'b']],
  ];
  assert.deepEqual(
    selectScriptPartition(suites, { shard: 1, total: 2 }).map(([name]) => name),
    ['alpha', 'mid']
  );
  assert.deepEqual(
    selectScriptPartition(suites, { shard: 2, total: 2 }).map(([name]) => name),
    ['beta', 'zeta']
  );
  assert.deepEqual(selectScriptPartition(suites, null), suites);
  assert.deepEqual(expectedScriptCommands('2/2', suites), ['beta', 'zeta']);
});

test('real script partitions are disjoint and cover every suite once', () => {
  const first = expectedScriptCommands('1/2');
  const second = expectedScriptCommands('2/2');
  const all = expectedScriptCommands(null);
  assert.equal(new Set([...first, ...second]).size, first.length + second.length);
  assert.deepEqual([...first, ...second].sort(), [...all].sort());
  assert.ok(all.includes('full-verdict'));
  assert.ok(all.includes('deploy-batch'));
});
