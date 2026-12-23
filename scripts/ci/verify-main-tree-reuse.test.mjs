import assert from 'node:assert/strict';
import test from 'node:test';

import { verifyMainTreeReuse } from './verify-main-tree-reuse.mjs';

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

function makeRun(overrides = {}) {
  return {
    id: 12345,
    event: 'merge_group',
    status: 'completed',
    conclusion: 'success',
    head_branch: 'gh-readonly-queue/main/pr-14850-abcdef',
    head_sha: HEAD_SHA,
    repository: { full_name: 'Kilo-Org/cloud' },
    head_repository: { full_name: 'Kilo-Org/cloud' },
    ...overrides,
  };
}

test('reuses verified canonical merge_group CI pass with identical tree SHA', async () => {
  const result = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    localCommitTreeSha: () => '',
    fetchImpl: async url => {
      if (url.includes('/runs?')) {
        return new Response(JSON.stringify({ workflow_runs: [makeRun()] }), { status: 200 });
      }
      if (url.endsWith(`/git/commits/${HEAD_SHA}`)) {
        return new Response(JSON.stringify({ tree: { sha: TREE } }), { status: 200 });
      }
      return new Response(null, { status: 404 });
    },
  });
  assert.equal(result.reused, true);
  assert.equal(result.runId, '12345');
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
          return new Response(JSON.stringify({ workflow_runs: [makeRun({ id: 54321 })] }), {
            status: 200,
          });
        }
        if (url.endsWith(`/git/commits/${HEAD_SHA}`)) {
          return new Response(JSON.stringify({ tree: { sha: TREE } }), { status: 200 });
        }
        return new Response(null, { status: 404 });
      },
    }
  );
  assert.equal(result.reused, true);
  assert.equal(result.event, 'merge_group');
  assert.equal(result.runId, '54321');
  assert.equal(result.treeSha, TREE);
  assert.ok(
    urls[0].includes('/actions/workflows/kilo-app-ci.yml/runs?event=merge_group'),
    'the query names the configured workflow and merge_group event'
  );
});

test('fails closed on non-main push, pull_request, fork repo, or missing token', async () => {
  for (const overrides of [
    { eventName: 'pull_request' },
    { eventName: 'merge_group' },
    { ref: 'refs/heads/feature' },
    { repository: 'Other/cloud' },
    { token: '' },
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
    assert.equal(result.reused, false);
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

test('rejects non-queue branches, non-success conclusions, fork head_repository, and mismatched trees', async () => {
  const runs = [
    makeRun({ head_branch: 'main', head_sha: FORK_SHA }),
    makeRun({ conclusion: 'failure', head_sha: FORK_SHA }),
    makeRun({ head_repository: { full_name: 'Fork/cloud' }, head_sha: FORK_SHA }),
    makeRun({ head_sha: HEAD_SHA }),
  ];
  const result = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    localCommitTreeSha: () => '',
    fetchImpl: async url => {
      if (url.includes('/runs?')) {
        return new Response(JSON.stringify({ workflow_runs: runs }), { status: 200 });
      }
      if (url.endsWith(`/git/commits/${HEAD_SHA}`)) {
        return new Response(JSON.stringify({ tree: { sha: OTHER_TREE } }), { status: 200 });
      }
      throw new Error(`unexpected commit lookup: ${url}`);
    },
  });
  assert.equal(result.reused, false);
  assert.equal(result.reason, 'no-matching-merge-group-tree');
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
          return new Response(JSON.stringify({ workflow_runs: [makeRun()] }), { status: 200 });
        }
        if (url.endsWith(`/git/commits/${HEAD_SHA}`)) {
          return new Response(JSON.stringify({ tree: { sha: TREE } }), { status: 200 });
        }
        return new Response(null, { status: 404 });
      },
    }
  );
  assert.equal(result.reused, true);
  assert.match(requested[0], /actions\/workflows\/kilo-app-ci\.yml\/runs\?/);
});

test('fails closed on API errors', async () => {
  const result = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    fetchImpl: async () => new Response('boom', { status: 500 }),
  });
  assert.equal(result.reused, false);
  assert.equal(result.reason, 'no-matching-merge-group-tree');

  const thrown = await verifyMainTreeReuse(baseEnv, {
    localTreeSha: () => TREE,
    fetchImpl: async () => {
      throw new Error('network reset');
    },
  });
  assert.equal(thrown.reused, false);
  assert.equal(thrown.reason, 'api-error');

  const invalidWorkflow = await verifyMainTreeReuse(
    { ...baseEnv, workflowFile: '../ci.yml' },
    { localTreeSha: () => TREE }
  );
  assert.equal(invalidWorkflow.reused, false);
  assert.equal(invalidWorkflow.reason, 'invalid-workflow');
});
