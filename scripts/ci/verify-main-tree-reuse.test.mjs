import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  findCloudAgentWatermark,
  readLocalCommitTreeSha,
  verifyMainTreeReuse,
} from './verify-main-tree-reuse.mjs';

const TREE = '1'.repeat(40);
const OTHER_TREE = '2'.repeat(40);
const HEAD_SHA = 'a'.repeat(40);
const FORK_SHA = 'b'.repeat(40);

const baseEnv = {
  eventName: 'push',
  ref: 'refs/heads/main',
  repository: 'Kilo-Org/cloud',
  token: 'test-token',
  apiBase: 'https://api.github.test',
};

function shaFor(index) {
  return index.toString(16).padStart(40, '0');
}

function makeRun(overrides = {}) {
  return {
    id: 12345,
    run_attempt: 1,
    event: 'merge_group',
    status: 'completed',
    conclusion: 'success',
    path: '.github/workflows/ci.yml',
    head_branch: 'gh-readonly-queue/main/pr-14850-abcdef',
    head_sha: HEAD_SHA,
    repository: { full_name: 'Kilo-Org/cloud' },
    head_repository: { full_name: 'Kilo-Org/cloud' },
    ...overrides,
  };
}

function jsonResponse(body, { status = 200, headers } = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
}

function runsResponse(runs) {
  return jsonResponse({ workflow_runs: runs });
}

function commitResponse(sha, treeSha) {
  return jsonResponse({ sha, tree: { sha: treeSha } });
}

test('reuses verified canonical merge_group CI pass with identical tree SHA', async () => {
  const result = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    localCommitTreeSha: () => '',
    fetchImpl: async url => {
      if (url.includes('/runs?')) return runsResponse([makeRun()]);
      if (url.endsWith(`/git/commits/${HEAD_SHA}`)) return commitResponse(HEAD_SHA, TREE);
      return new Response(null, { status: 404 });
    },
  });
  assert.equal(result.reused, true);
  assert.equal(result.reason, 'verified-merge-group-tree');
  assert.equal(result.event, 'merge_group');
  assert.equal(result.workflow, 'ci.yml');
  assert.equal(result.runId, '12345');
  assert.equal(result.runAttempt, '1');
  assert.equal(result.headSha, HEAD_SHA);
  assert.equal(result.treeSha, TREE);
});

test('reuses a verified canonical merge_group run for a configured workflow file', async () => {
  const urls = [];
  const result = await verifyMainTreeReuse(
    { ...baseEnv, workflowFile: 'kilo-app-ci.yml' },
    {
      localTreeSha: () => TREE,
      localCommitTreeSha: () => '',
      fetchImpl: async url => {
        urls.push(url);
        if (url.includes('/runs?')) {
          return runsResponse([makeRun({ id: 54321, path: '.github/workflows/kilo-app-ci.yml' })]);
        }
        if (url.endsWith(`/git/commits/${HEAD_SHA}`)) return commitResponse(HEAD_SHA, TREE);
        return new Response(null, { status: 404 });
      },
    }
  );
  assert.equal(result.reused, true);
  assert.equal(result.event, 'merge_group');
  assert.equal(result.workflow, 'kilo-app-ci.yml');
  assert.equal(result.runId, '54321');
  assert.equal(result.treeSha, TREE);
  assert.match(
    urls[0],
    /\/actions\/workflows\/kilo-app-ci\.yml\/runs\?event=merge_group&per_page=100$/
  );
  assert.ok(!urls[0].includes('status=success'), 'status filter must not be sent to the API');
});

test('finds a matching completed-success run hidden by a stale status=success index', async () => {
  const urls = [];
  const result = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    localCommitTreeSha: () => '',
    fetchImpl: async url => {
      urls.push(url);
      if (url.includes('/runs?')) {
        if (url.includes('status=success')) return runsResponse([]);
        return runsResponse([makeRun({ head_commit: { id: HEAD_SHA, tree_id: TREE } })]);
      }
      throw new Error(`unexpected lookup: ${url}`);
    },
  });
  assert.equal(result.reused, true);
  assert.equal(result.runId, '12345');
  assert.equal(result.treeSha, TREE);
  assert.ok(urls[0].includes('per_page=100'));
  assert.ok(!urls[0].includes('status=success'));
});

test('finds a matching candidate at position 16 through 100', async () => {
  for (const position of [16, 100]) {
    const runs = Array.from({ length: 100 }, (_, index) => {
      const ordinal = index + 1;
      const headSha = shaFor(ordinal);
      return makeRun({
        id: 1000 + ordinal,
        head_sha: headSha,
        head_branch: `gh-readonly-queue/main/pr-${ordinal}-abcdef`,
        head_commit: { id: headSha, tree_id: ordinal === position ? TREE : OTHER_TREE },
      });
    });
    const treesBySha = new Map(runs.map(run => [run.head_sha, run.head_commit.tree_id]));
    let fetchCount = 0;
    const result = await verifyMainTreeReuse(baseEnv, {
      localTreeSha: () => TREE,
      localCommitTreeSha: () => '',
      fetchImpl: async url => {
        fetchCount += 1;
        if (url.includes('/runs?')) return runsResponse(runs);
        const match = url.match(/\/git\/commits\/([0-9a-f]{40})$/);
        if (match) return commitResponse(match[1], treesBySha.get(match[1]));
        return new Response(null, { status: 404 });
      },
    });
    assert.equal(result.reused, true, `position ${position}`);
    assert.equal(result.runId, String(1000 + position), `position ${position}`);
    assert.equal(result.treeSha, TREE, `position ${position}`);
    assert.equal(fetchCount, 1, `position ${position} uses the embedded tree`);
  }
});

test('prefers an embedded commit tree bound to head_sha over local or API lookup', async () => {
  let localCalls = 0;
  let fetchCount = 0;
  const result = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    localCommitTreeSha: () => {
      localCalls += 1;
      return OTHER_TREE;
    },
    fetchImpl: async url => {
      fetchCount += 1;
      if (url.includes('/runs?')) {
        return runsResponse([makeRun({ head_commit: { id: HEAD_SHA, tree_id: TREE } })]);
      }
      throw new Error(`unexpected lookup: ${url}`);
    },
  });
  assert.equal(result.reused, true);
  assert.equal(result.treeSha, TREE);
  assert.equal(localCalls, 0);
  assert.equal(fetchCount, 1);
});

test('ignores an embedded tree not bound to head_sha and falls back to local lookup', async () => {
  let localCalls = 0;
  const result = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    localCommitTreeSha: sha => {
      localCalls += 1;
      return sha === HEAD_SHA ? TREE : '';
    },
    fetchImpl: async url => {
      if (url.includes('/runs?')) {
        return runsResponse([makeRun({ head_commit: { id: FORK_SHA, tree_id: OTHER_TREE } })]);
      }
      throw new Error(`unexpected lookup: ${url}`);
    },
  });
  assert.equal(result.reused, true);
  assert.equal(result.treeSha, TREE);
  assert.equal(localCalls, 1);
});

test('rejects every non-proof candidate with a specific reason', async () => {
  const cases = [
    {
      label: 'wrong workflow',
      run: makeRun({ path: '.github/workflows/other.yml' }),
      reason: 'no_candidates',
    },
    {
      label: 'missing workflow path',
      run: makeRun({ path: undefined }),
      reason: 'no_candidates',
    },
    {
      label: 'wrong repository',
      run: makeRun({ repository: { full_name: 'Other/cloud' } }),
      reason: 'no_candidates',
    },
    {
      label: 'fork head repository',
      run: makeRun({ head_repository: { full_name: 'Fork/cloud' } }),
      reason: 'no_candidates',
    },
    {
      label: 'wrong event',
      run: makeRun({ event: 'push' }),
      reason: 'no_candidates',
    },
    {
      label: 'wrong branch prefix',
      run: makeRun({ head_branch: 'main' }),
      reason: 'no_candidates',
    },
    {
      label: 'in-progress run',
      run: makeRun({ status: 'in_progress', conclusion: null }),
      reason: 'no_candidates',
    },
    {
      label: 'failed run',
      run: makeRun({ conclusion: 'failure' }),
      reason: 'no_candidates',
    },
    {
      label: 'wrong tree',
      run: makeRun({ head_commit: { id: HEAD_SHA, tree_id: OTHER_TREE } }),
      reason: 'no_matching_tree',
    },
  ];
  for (const { label, run, reason } of cases) {
    let fetchCount = 0;
    const result = await verifyMainTreeReuse(baseEnv, {
      localTreeSha: () => TREE,
      localCommitTreeSha: () => '',
      fetchImpl: async url => {
        fetchCount += 1;
        if (url.includes('/runs?')) return runsResponse([run]);
        throw new Error(`unexpected lookup for ${label}: ${url}`);
      },
    });
    assert.equal(result.reused, false, label);
    assert.equal(result.reason, reason, label);
    assert.equal(result.candidateCount, reason === 'no_candidates' ? 0 : 1, label);
    assert.equal(result.inspectedCount, reason === 'no_candidates' ? 0 : 1, label);
    assert.equal(fetchCount, 1, label);
  }
});

test('returns no_candidates for an empty workflow run list', async () => {
  const result = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    fetchImpl: async () => runsResponse([]),
  });
  assert.equal(result.reused, false);
  assert.equal(result.reason, 'no_candidates');
  assert.equal(result.candidateCount, 0);
  assert.equal(result.inspectedCount, 0);
});

test('returns invalid_response for malformed workflow run or commit responses', async () => {
  for (const [label, response] of [
    ['invalid JSON', new Response('not-json', { status: 200 })],
    ['missing runs array', jsonResponse({})],
    ['non-array runs', jsonResponse({ workflow_runs: 'nope' })],
    ['non-object run entry', jsonResponse({ workflow_runs: [null] })],
  ]) {
    const result = await verifyMainTreeReuse(baseEnv, {
      localTreeSha: () => TREE,
      localCommitTreeSha: () => '',
      fetchImpl: async () => response,
    });
    assert.equal(result.reused, false, label);
    assert.equal(result.reason, 'invalid_response', label);
    assert.equal(result.candidateCount, 0, label);
    assert.equal(result.inspectedCount, 0, label);
  }

  let commitCalls = 0;
  const malformedCommit = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    localCommitTreeSha: () => '',
    fetchImpl: async url => {
      if (url.includes('/runs?')) return runsResponse([makeRun()]);
      commitCalls += 1;
      return new Response('{', { status: 200 });
    },
  });
  assert.equal(malformedCommit.reason, 'invalid_response');
  assert.equal(malformedCommit.candidateCount, 1);
  assert.equal(malformedCommit.inspectedCount, 1);
  assert.equal(commitCalls, 1);

  const mismatchedCommit = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    localCommitTreeSha: () => '',
    fetchImpl: async url => {
      if (url.includes('/runs?')) return runsResponse([makeRun()]);
      return commitResponse(FORK_SHA, TREE);
    },
  });
  assert.equal(mismatchedCommit.reason, 'invalid_response');
});

test('returns tree_unavailable when the candidate commit has no usable tree', async () => {
  const result = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    localCommitTreeSha: () => '',
    fetchImpl: async url => {
      if (url.includes('/runs?')) return runsResponse([makeRun()]);
      return jsonResponse({ sha: HEAD_SHA });
    },
  });
  assert.equal(result.reused, false);
  assert.equal(result.reason, 'tree_unavailable');
  assert.equal(result.candidateCount, 1);
  assert.equal(result.inspectedCount, 1);
});

test('retries an HTTP 500 once and returns api_error when the retry also fails', async () => {
  let calls = 0;
  let clock = 0;
  const result = await verifyMainTreeReuse(
    { ...baseEnv, deadlineMs: 2000 },
    {
      localTreeSha: () => TREE,
      now: () => clock,
      wait: async ms => {
        clock += ms;
      },
      fetchImpl: async () => {
        calls += 1;
        return new Response('boom', { status: 500 });
      },
    }
  );
  assert.equal(result.reused, false);
  assert.equal(result.reason, 'api_error');
  assert.equal(calls, 2);
  assert.equal(result.candidateCount, 0);
  assert.equal(result.inspectedCount, 0);
  assert.ok(clock > 0 && clock < 2000, `one pause inside the deadline, waited ${clock}ms`);
});

test('releases the body of every discarded error response', async () => {
  let cancelled = 0;
  const discarded = (status, headers = new Headers()) => ({
    status,
    ok: false,
    headers,
    body: {
      cancel: async () => {
        cancelled += 1;
      },
    },
  });
  for (const [label, responses, expected] of [
    ['500 then 404', [discarded(500), discarded(404)], 2],
    ['429 then 500', [discarded(429), discarded(500)], 2],
    ['403', [discarded(403)], 1],
  ]) {
    cancelled = 0;
    let calls = 0;
    const result = await verifyMainTreeReuse(baseEnv, {
      localTreeSha: () => TREE,
      wait: async () => {},
      fetchImpl: async () => responses[calls++],
    });
    assert.equal(result.reused, false, label);
    assert.equal(result.reason, 'api_error', label);
    assert.equal(cancelled, expected, label);
  }
});

test('a 429 without a usable Retry-After still pauses before its single retry', async () => {
  const pauses = [];
  let calls = 0;
  const result = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    localCommitTreeSha: () => '',
    wait: async ms => {
      pauses.push(ms);
    },
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return new Response('slow down', { status: 429 });
      return runsResponse([makeRun({ head_commit: { id: HEAD_SHA, tree_id: TREE } })]);
    },
  });
  assert.equal(result.reused, true);
  assert.equal(calls, 2);
  assert.equal(pauses.length, 1);
  assert.ok(pauses[0] > 0 && pauses[0] <= 1000);
});

test('retries an HTTP 500 once and succeeds on the second attempt', async () => {
  let calls = 0;
  const result = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    localCommitTreeSha: () => '',
    fetchImpl: async url => {
      calls += 1;
      if (calls === 1) return new Response('boom', { status: 500 });
      assert.ok(url.includes('/runs?'));
      return runsResponse([makeRun({ head_commit: { id: HEAD_SHA, tree_id: TREE } })]);
    },
  });
  assert.equal(result.reused, true);
  assert.equal(result.runId, '12345');
  assert.equal(calls, 2);
});

test('retries a network failure once and returns api_error when it repeats', async () => {
  let calls = 0;
  const failed = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    fetchImpl: async () => {
      calls += 1;
      throw new Error('network reset');
    },
  });
  assert.equal(failed.reused, false);
  assert.equal(failed.reason, 'api_error');
  assert.equal(calls, 2);

  let recoveredCalls = 0;
  const recovered = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    localCommitTreeSha: () => '',
    fetchImpl: async () => {
      recoveredCalls += 1;
      if (recoveredCalls === 1) throw new Error('network reset');
      return runsResponse([makeRun({ head_commit: { id: HEAD_SHA, tree_id: TREE } })]);
    },
  });
  assert.equal(recovered.reused, true);
  assert.equal(recoveredCalls, 2);
});

test('retries a response body that fails in transit once, but not malformed JSON', async () => {
  const brokenBody = () => ({
    status: 200,
    ok: true,
    headers: new Headers(),
    json: async () => {
      throw new TypeError('terminated');
    },
  });

  let recoveredCalls = 0;
  const pauses = [];
  const recovered = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    localCommitTreeSha: () => '',
    wait: async ms => {
      pauses.push({ ms, afterCalls: recoveredCalls });
    },
    fetchImpl: async () => {
      recoveredCalls += 1;
      if (recoveredCalls === 1) return brokenBody();
      return runsResponse([makeRun({ head_commit: { id: HEAD_SHA, tree_id: TREE } })]);
    },
  });
  assert.equal(recovered.reused, true);
  assert.equal(recoveredCalls, 2);
  // One short pause between the failed read and the retry.
  assert.equal(pauses.length, 1);
  assert.equal(pauses[0].afterCalls, 1);
  assert.ok(pauses[0].ms > 0 && pauses[0].ms <= 1000);

  let failedCalls = 0;
  const failed = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    fetchImpl: async () => {
      failedCalls += 1;
      return brokenBody();
    },
  });
  assert.equal(failed.reused, false);
  assert.equal(failed.reason, 'api_error');
  assert.equal(failedCalls, 2);

  let malformedCalls = 0;
  const malformed = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    fetchImpl: async () => {
      malformedCalls += 1;
      return new Response('not-json', { status: 200 });
    },
  });
  assert.equal(malformed.reason, 'invalid_response');
  assert.equal(malformedCalls, 1);
});

test('the local tree lookup never fetches a commit that a partial clone lacks', () => {
  const root = mkdtempSync(join(tmpdir(), 'reuse-proof-'));
  const git = (cwd, ...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
      },
    }).trim();
  try {
    const remote = join(root, 'remote');
    const clone = join(root, 'clone');
    git(root, 'init', '-q', '-b', 'main', remote);
    git(remote, 'config', 'uploadpack.allowFilter', 'true');
    git(remote, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    git(remote, 'commit', '-q', '--allow-empty', '-m', 'first');
    git(remote, 'commit', '-q', '--allow-empty', '-m', 'second');
    const missing = git(remote, 'rev-parse', 'HEAD~1');
    const present = git(remote, 'rev-parse', 'HEAD');
    const presentTree = git(remote, 'rev-parse', 'HEAD^{tree}');
    git(
      root,
      'clone',
      '-q',
      '--depth=1',
      '--filter=blob:none',
      '--no-local',
      `file://${remote}`,
      clone
    );

    // Without the guard, Git answers this from the promisor remote.
    assert.match(git(clone, 'rev-parse', `${missing}^{tree}`), /^[0-9a-f]{40}$/);

    const second = join(root, 'clone-2');
    git(
      root,
      'clone',
      '-q',
      '--depth=1',
      '--filter=blob:none',
      '--no-local',
      `file://${remote}`,
      second
    );
    assert.equal(readLocalCommitTreeSha(missing, second), '');
    assert.equal(readLocalCommitTreeSha(present, second), presentTree);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('never retries 4xx responses', async () => {
  for (const status of [403, 404]) {
    let calls = 0;
    const result = await verifyMainTreeReuse(baseEnv, {
      localTreeSha: () => TREE,
      fetchImpl: async () => {
        calls += 1;
        return new Response('no', { status });
      },
    });
    assert.equal(result.reused, false, `HTTP ${status}`);
    assert.equal(result.reason, 'api_error', `HTTP ${status}`);
    assert.equal(calls, 1, `HTTP ${status}`);
  }

  let commitCalls = 0;
  const commitNotFound = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    localCommitTreeSha: () => '',
    fetchImpl: async url => {
      if (url.includes('/runs?')) return runsResponse([makeRun()]);
      commitCalls += 1;
      return new Response('missing', { status: 404 });
    },
  });
  assert.equal(commitNotFound.reason, 'api_error');
  assert.equal(commitCalls, 1);
});

test('retries a short Retry-After 429 once but not a long one', async () => {
  const waits = [];
  let calls = 0;
  const short = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    localCommitTreeSha: () => '',
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return new Response('slow down', { status: 429, headers: { 'Retry-After': '1' } });
      }
      return runsResponse([makeRun({ head_commit: { id: HEAD_SHA, tree_id: TREE } })]);
    },
    wait: async ms => {
      waits.push(ms);
    },
  });
  assert.equal(short.reused, true);
  assert.equal(calls, 2);
  assert.deepEqual(waits, [1000]);

  let longCalls = 0;
  const long = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    fetchImpl: async () => {
      longCalls += 1;
      return new Response('later', { status: 429, headers: { 'Retry-After': '60' } });
    },
    wait: async () => {
      throw new Error('must not wait on a long Retry-After');
    },
  });
  assert.equal(long.reused, false);
  assert.equal(long.reason, 'api_error');
  assert.equal(longCalls, 1);
});

test('returns deadline when the total deadline expires before candidate lookups finish', async () => {
  let clock = 0;
  let fetchCount = 0;
  const result = await verifyMainTreeReuse(
    { ...baseEnv, deadlineMs: 1000 },
    {
      localTreeSha: () => TREE,
      localCommitTreeSha: () => '',
      now: () => clock,
      fetchImpl: async url => {
        fetchCount += 1;
        if (url.includes('/runs?')) {
          clock = 5000;
          return runsResponse([makeRun()]);
        }
        throw new Error(`must not look up tree after deadline: ${url}`);
      },
    }
  );
  assert.equal(result.reused, false);
  assert.equal(result.reason, 'deadline');
  assert.equal(result.candidateCount, 1);
  assert.equal(result.inspectedCount, 0);
  assert.equal(fetchCount, 1);
});

test('fails closed on non-main push, pull_request, fork repo, or missing token', async () => {
  for (const [overrides, reason] of [
    [{ eventName: 'pull_request' }, 'not-canonical-main-push'],
    [{ eventName: 'merge_group' }, 'not-canonical-main-push'],
    [{ ref: 'refs/heads/feature' }, 'not-canonical-main-push'],
    [{ repository: 'Other/cloud' }, 'not-canonical-main-push'],
    [{ token: '' }, 'missing-token'],
  ]) {
    const result = await verifyMainTreeReuse(
      { ...baseEnv, ...overrides },
      {
        localTreeSha: () => TREE,
        fetchImpl: async () => {
          throw new Error('must not fetch');
        },
      }
    );
    assert.equal(result.reused, false, JSON.stringify(overrides));
    assert.equal(result.reason, reason, JSON.stringify(overrides));
    assert.equal(result.candidateCount, 0);
    assert.equal(result.inspectedCount, 0);
  }
});

test('fails closed on unsupported reuse events including pull_request and push', async () => {
  for (const events of [['push'], ['pull_request']]) {
    const result = await verifyMainTreeReuse(
      { ...baseEnv, events },
      {
        localTreeSha: () => TREE,
        fetchImpl: async () => {
          throw new Error('must not fetch');
        },
      }
    );
    assert.equal(result.reused, false);
    assert.equal(result.reason, 'unsupported-reuse-event');
  }
});

test('fails closed on unreadable local tree and invalid workflow file', async () => {
  const invalidWorkflow = await verifyMainTreeReuse(
    { ...baseEnv, workflowFile: '../ci.yml' },
    { localTreeSha: () => TREE }
  );
  assert.equal(invalidWorkflow.reused, false);
  assert.equal(invalidWorkflow.reason, 'invalid-workflow');

  const unreadableTree = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => '',
    fetchImpl: async () => {
      throw new Error('must not fetch');
    },
  });
  assert.equal(unreadableTree.reused, false);
  assert.equal(unreadableTree.reason, 'unreadable-local-tree');
});

function makePushRun(overrides = {}) {
  return {
    id: 9001,
    run_attempt: 1,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    path: '.github/workflows/ci.yml',
    head_branch: 'main',
    head_sha: HEAD_SHA,
    repository: { full_name: 'Kilo-Org/cloud' },
    head_repository: { full_name: 'Kilo-Org/cloud' },
    ...overrides,
  };
}

function jobsResponse(jobs) {
  return jsonResponse({ total_count: jobs.length, jobs });
}

function makeJob(name, conclusion = 'success', status = 'completed') {
  return { name, status, conclusion };
}

test('finds the last covered main push run and skips failed or in-progress pushes', async () => {
  const coveredSha = shaFor(1);
  const failedSha = shaFor(2);
  const inProgressSha = shaFor(3);
  const result = await findCloudAgentWatermark(baseEnv, {
    fetchImpl: async url => {
      if (url.includes('/runs?')) {
        assert.ok(url.includes('event=push'));
        assert.ok(url.includes('branch=main'));
        return runsResponse([
          makePushRun({ id: 3, head_sha: inProgressSha, status: 'in_progress', conclusion: null }),
          makePushRun({ id: 2, head_sha: failedSha, conclusion: 'failure' }),
          makePushRun({ id: 1, head_sha: coveredSha, conclusion: 'success' }),
        ]);
      }
      if (url.includes('/runs/2/jobs?')) {
        return jobsResponse([makeJob('cloud-agent-next (unit-1)', 'failure')]);
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });
  assert.equal(result.found, true);
  assert.equal(result.reason, 'completed-successful-main-push');
  assert.equal(result.sha, coveredSha);
  assert.equal(result.runId, '1');
});

test('a failed run whose cloud-agent parts all succeeded still covers its commit', async () => {
  const sha = shaFor(4);
  const result = await findCloudAgentWatermark(baseEnv, {
    fetchImpl: async url => {
      if (url.includes('/runs?')) {
        return runsResponse([makePushRun({ id: 44, head_sha: sha, conclusion: 'failure' })]);
      }
      if (url.includes('/runs/44/jobs?')) {
        return jobsResponse([
          makeJob('web-test (1/36)'),
          makeJob('cloud-agent-next (unit-1)'),
          makeJob('cloud-agent-next (other)'),
        ]);
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });
  assert.equal(result.found, true);
  assert.equal(result.reason, 'completed-successful-cloud-agent-parts');
  assert.equal(result.sha, sha);
  assert.equal(result.cloudAgentJobs, 2);
});

test('a failed cloud-agent part remains pending and fails closed on lookup errors', async () => {
  const failedSha = shaFor(5);
  const olderSha = shaFor(6);
  const recovered = await findCloudAgentWatermark(baseEnv, {
    fetchImpl: async url => {
      if (url.includes('/runs?')) {
        return runsResponse([
          makePushRun({ id: 55, head_sha: failedSha, conclusion: 'failure' }),
          makePushRun({ id: 54, head_sha: olderSha, conclusion: 'success' }),
        ]);
      }
      if (url.includes('/runs/55/jobs?')) {
        return jobsResponse([
          makeJob('cloud-agent-next (unit-1)'),
          makeJob('cloud-agent-next (workers-1)', 'failure'),
        ]);
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });
  assert.equal(recovered.found, true);
  assert.equal(recovered.sha, olderSha);

  for (const [label, fetchImpl, reason] of [
    ['runs error', async () => new Response('boom', { status: 500 }), 'api_error'],
    ['malformed runs', async () => jsonResponse({ workflow_runs: 'nope' }), 'invalid_response'],
    [
      'jobs error',
      async url =>
        url.includes('/runs?')
          ? runsResponse([makePushRun({ id: 9, conclusion: 'failure' })])
          : new Response('missing', { status: 403 }),
      'api_error',
    ],
    [
      'malformed jobs',
      async url =>
        url.includes('/runs?')
          ? runsResponse([makePushRun({ id: 9, conclusion: 'failure' })])
          : jsonResponse({ jobs: 'nope' }),
      'invalid_response',
    ],
    [
      'no covered run',
      async url =>
        url.includes('/runs?')
          ? runsResponse([makePushRun({ id: 9, conclusion: 'failure' })])
          : jobsResponse([makeJob('web-test (1/36)')]),
      'no_covered_run',
    ],
  ]) {
    const result = await findCloudAgentWatermark(baseEnv, {
      deadlineMs: 2000,
      fetchImpl,
      wait: async () => {},
    });
    assert.equal(result.found, false, label);
    assert.equal(result.reason, reason, label);
  }
});

test('watermark lookup fails closed outside canonical main pushes or missing token', async () => {
  for (const [overrides, reason] of [
    [{ eventName: 'pull_request' }, 'not-canonical-main-push'],
    [{ ref: 'refs/heads/feature' }, 'not-canonical-main-push'],
    [{ repository: 'Other/cloud' }, 'not-canonical-main-push'],
    [{ token: '' }, 'missing-token'],
  ]) {
    const result = await findCloudAgentWatermark(
      { ...baseEnv, ...overrides },
      {
        fetchImpl: async () => {
          throw new Error('must not fetch');
        },
      }
    );
    assert.equal(result.found, false, JSON.stringify(overrides));
    assert.equal(result.reason, reason, JSON.stringify(overrides));
  }
});

test('queries the workflow named by workflowFile option', async () => {
  const requested = [];
  const result = await verifyMainTreeReuse(
    { ...baseEnv, workflowFile: 'kilo-app-ci.yml' },
    {
      localTreeSha: () => TREE,
      localCommitTreeSha: () => '',
      fetchImpl: async url => {
        requested.push(url);
        if (url.includes('/runs?')) {
          return runsResponse([makeRun({ path: '.github/workflows/kilo-app-ci.yml' })]);
        }
        if (url.endsWith(`/git/commits/${HEAD_SHA}`)) return commitResponse(HEAD_SHA, TREE);
        return new Response(null, { status: 404 });
      },
    }
  );
  assert.equal(result.reused, true);
  assert.match(requested[0], /actions\/workflows\/kilo-app-ci\.yml\/runs\?/);
});
