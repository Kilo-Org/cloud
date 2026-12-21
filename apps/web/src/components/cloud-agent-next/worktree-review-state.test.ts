import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import type { GetWorktreeChangesOutput } from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import { worktreeReviewSavedReadOptions } from './worktree-review-state';
import { getWorktreeChangesQueryKey } from './worktree-changes';

jest.mock('../../../node_modules/@pierre/diffs/dist/utils/iterateOverDiff.js', () => ({
  iterateOverDiff: () => [],
}));

const sharedScope = {
  userId: 'user-a',
  organizationId: 'org-a',
  worktreeId: 'worktree-a',
  cloudAgentSessionId: 'workspace_a',
};
const sharedQueryKey = getWorktreeChangesQueryKey(sharedScope);

function savedSnapshot(revision: number): GetWorktreeChangesOutput {
  return {
    snapshot: {
      schemaVersion: 2,
      revision,
      capturedAt: '2026-09-01T10:00:00.000Z',
      comparison: {
        baseRef: 'refs/remotes/origin/main',
        mergeBase: 'a'.repeat(40),
        head: 'b'.repeat(40),
      },
      files: [],
      truncated: false,
    },
  };
}

it('accepts an empty saved capture on the shared worktree query without poisoning observers', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const reviewObserver = new QueryObserver<GetWorktreeChangesOutput>(client, {
    queryKey: sharedQueryKey,
    enabled: false,
    ...worktreeReviewSavedReadOptions(async () => ({ snapshot: null }), {
      requireCapture: false,
    }),
  });
  const sharedObserver = new QueryObserver<GetWorktreeChangesOutput>(client, {
    queryKey: sharedQueryKey,
    enabled: false,
    queryFn: async () => ({ snapshot: null }),
  });
  const unsubscribe = sharedObserver.subscribe(() => {});
  const result = await reviewObserver.refetch();
  expect(result.isSuccess).toBe(true);
  expect(result.isError).toBe(false);
  expect(result.data).toEqual({ snapshot: null });
  expect(client.getQueryState(sharedQueryKey)?.status).toBe('success');
  expect(sharedObserver.getCurrentResult().isSuccess).toBe(true);
  expect(sharedObserver.getCurrentResult().isError).toBe(false);
  unsubscribe();
  reviewObserver.destroy();
  sharedObserver.destroy();
  client.clear();
});

it('keeps a newer cached revision when the shared review read returns an empty capture', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const reviewObserver = new QueryObserver<GetWorktreeChangesOutput>(client, {
    queryKey: sharedQueryKey,
    enabled: false,
    ...worktreeReviewSavedReadOptions(async () => ({ snapshot: null }), { requireCapture: false }),
  });
  client.setQueryData(sharedQueryKey, savedSnapshot(2));
  const result = await reviewObserver.refetch();
  expect(result.isSuccess).toBe(true);
  expect(result.isError).toBe(false);
  expect(result.data?.snapshot?.revision).toBe(2);
  expect(client.getQueryData<GetWorktreeChangesOutput>(sharedQueryKey)?.snapshot?.revision).toBe(2);
  reviewObserver.destroy();
  client.clear();
});

it('passes page-owned review state and submission regressions', () => {
  const result = spawnSync(
    process.execPath,
    [
      '--conditions=import',
      '--import',
      'tsx',
      '--test',
      join(__dirname, 'worktree-review-state.test.mts'),
    ],
    { timeout: 25_000, stdio: 'pipe', encoding: 'utf8' }
  );
  expect(result.error).toBeUndefined();
  expect({ status: result.status, output: result.stdout, error: result.stderr }).toEqual({
    status: 0,
    output: expect.any(String),
    error: '',
  });
}, 30_000);
