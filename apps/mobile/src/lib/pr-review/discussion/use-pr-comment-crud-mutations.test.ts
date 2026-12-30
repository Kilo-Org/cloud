/* eslint-disable max-lines -- the edit and delete suites share one mutation harness */
// Wiring suite for the own-comment update / delete mutations, in the style of
// `use-review-discussion-mutations.test.ts`: mock `@/lib/trpc`, capture the
// `useMutation` options, and drive each callback directly. The hooks are
// unledgered, so there is no operation-key assertion here; the tests pin the
// optimistic reducer wiring, the rollback + classified toast, and the
// first-page reconcile on the failure path only.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ProviderPrRefModule from '@/lib/pr-review/provider-pr-ref';
import {
  commentCrudFailure,
  useDeletePrCommentMutation,
  useUpdatePrCommentMutation,
} from './use-pr-comment-crud-mutations';
import { useResolveThreadMutation } from './use-review-discussion-mutations';

function threadsKey(input: { owner: string; repo: string; number: number }) {
  return [
    'githubPrReview',
    'listReviewThreads',
    { owner: input.owner, repo: input.repo, number: input.number },
  ];
}

const hoistedToast = vi.hoisted(() => ({ error: vi.fn() }));
const hoistedAnnounce = vi.hoisted(() => ({ announceForA11y: vi.fn() }));
const hoistedAlert = vi.hoisted(() => ({ alert: vi.fn() }));

vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: hoistedToast }));
vi.mock('@/lib/a11y/announce', () => ({ announceForA11y: hoistedAnnounce.announceForA11y }));
// The pure project cannot load react-native; the hook's retryable delete
// failure reaches for `Alert.alert`, so capture the call here.
vi.mock('react-native', () => ({ Alert: hoistedAlert }));
vi.mock('@/lib/operation-key', () => ({
  useHoistedOperationKey: () => ({ getKey: () => 'hoisted-op-key', rotateKey: vi.fn() }),
}));
vi.mock('@/lib/pr-review/provider-pr-ref', async importOriginal => {
  const actual = await importOriginal<typeof ProviderPrRefModule>();
  return {
    ...actual,
    useProviderPrScope: (fallback: { owner: string; repo: string; number: number }) => ({
      ref: { platform: 'github', ...fallback },
      organizationId: null,
    }),
  };
});

type MutationOptions = {
  mutationFn?: (vars: unknown) => Promise<unknown>;
  onMutate?: (vars: unknown) => Promise<unknown> | unknown;
  onSuccess?: (data?: unknown, vars?: unknown) => Promise<void> | void;
  onError?: (error: unknown, vars?: unknown, context?: unknown) => void;
};

let lastCapturedOptions: MutationOptions | null = null;
// The mock hands back one result object per `useMutation` call so the test can
// invoke the same `mutate` the hook's Retry action calls.
let lastMutationResult: {
  mutate: ReturnType<typeof vi.fn>;
  mutateAsync: ReturnType<typeof vi.fn>;
} | null = null;
const updateCommentMutateMock = vi.fn();
const deleteCommentMutateMock = vi.fn();
const invalidateQueriesMock = vi.fn();
const cancelQueriesMock = vi.fn();
const getQueriesDataMock = vi.fn();
const setQueriesDataMock = vi.fn();
const setQueryDataMock = vi.fn();

vi.mock('@tanstack/react-query', () => ({
  useMutation: (opts: MutationOptions) => {
    lastCapturedOptions = opts;
    lastMutationResult = { mutateAsync: vi.fn(), mutate: vi.fn() };
    return lastMutationResult;
  },
  useQueryClient: () => ({
    invalidateQueries: (...args: unknown[]) => invalidateQueriesMock(...args),
    cancelQueries: (...args: unknown[]) => cancelQueriesMock(...args),
    getQueriesData: (...args: unknown[]) => getQueriesDataMock(...args),
    setQueriesData: (...args: unknown[]) => setQueriesDataMock(...args),
    setQueryData: (...args: unknown[]) => setQueryDataMock(...args),
    getQueryCache: () => ({ findAll: () => [] }),
  }),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    githubPrReview: {
      listReviewThreads: {
        pathFilter: () => ({ queryKey: ['githubPrReview', 'listReviewThreads'] }),
        infiniteQueryKey: (input: unknown) => ['githubPrReview', 'listReviewThreads', input],
      },
    },
  }),
  trpcClient: {
    githubPrReview: {
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      updateComment: { mutate: (vars: unknown) => updateCommentMutateMock(vars) },
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      deleteComment: { mutate: (vars: unknown) => deleteCommentMutateMock(vars) },
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      resolveThread: { mutate: vi.fn() },
    },
  },
}));

const UPDATE_INPUT = {
  owner: 'octocat',
  repo: 'hello',
  number: 1,
  commentId: 2,
  kind: 'review' as const,
  body: 'edited body',
};

const DELETE_INPUT = {
  owner: 'octocat',
  repo: 'hello',
  number: 1,
  commentId: 2,
  kind: 'review' as const,
};

type Cache = {
  pages: {
    threads: {
      threadId: string;
      comments: { commentId: number; nodeId: string; bodyMarkdown: string }[];
    }[];
    conversation: { commentId: number; nodeId: string; bodyMarkdown: string }[];
    nextCursor: string | null;
  }[];
  pageParams: (string | null)[];
};

function makeCache(): Cache {
  return {
    pages: [
      {
        threads: [
          {
            threadId: 'T1',
            comments: [
              { commentId: 1, nodeId: 'C1', bodyMarkdown: 'hello' },
              { commentId: 2, nodeId: 'C2', bodyMarkdown: 'reply' },
            ],
          },
        ],
        conversation: [{ commentId: 900, nodeId: 'IC900', bodyMarkdown: 'issue' }],
        nextCursor: null,
      },
    ],
    pageParams: [null],
  };
}

function resetMocks() {
  lastCapturedOptions = null;
  lastMutationResult = null;
  updateCommentMutateMock.mockReset();
  deleteCommentMutateMock.mockReset();
  invalidateQueriesMock.mockReset();
  cancelQueriesMock.mockReset();
  getQueriesDataMock.mockReset();
  setQueriesDataMock.mockReset();
  setQueryDataMock.mockReset();
  hoistedToast.error.mockReset();
  hoistedAnnounce.announceForA11y.mockReset();
  hoistedAlert.alert.mockReset();
}

describe('useUpdatePrCommentMutation', () => {
  beforeEach(() => {
    resetMocks();
  });

  it('delegates the exact input to updateComment.mutate', async () => {
    const result = { commentId: 2, nodeId: 'C2', body: 'edited body' };
    updateCommentMutateMock.mockResolvedValueOnce(result);
    useUpdatePrCommentMutation();

    await expect(lastCapturedOptions?.mutationFn?.(UPDATE_INPUT)).resolves.toEqual(result);
    expect(updateCommentMutateMock).toHaveBeenCalledWith(UPDATE_INPUT);
  });

  it('writes the new body into the cached comment optimistically', async () => {
    useUpdatePrCommentMutation();
    const cache = makeCache();
    getQueriesDataMock.mockReturnValueOnce([['k1', cache]]);

    await lastCapturedOptions?.onMutate?.(UPDATE_INPUT);

    expect(cancelQueriesMock).toHaveBeenCalledWith({ queryKey: threadsKey(UPDATE_INPUT) });
    expect(setQueriesDataMock.mock.calls[0]?.[0]).toEqual({ queryKey: threadsKey(UPDATE_INPUT) });
    const updater = setQueriesDataMock.mock.calls[0]?.[1] as (old: Cache) => Cache;
    const next = updater(cache);
    expect(next.pages[0]?.threads[0]?.comments[1]?.bodyMarkdown).toBe('edited body');
    expect(next.pages[0]?.threads[0]?.comments[0]?.bodyMarkdown).toBe('hello');
    expect(cache.pages[0]?.threads[0]?.comments[1]?.bodyMarkdown).toBe('reply');
  });

  it('rolls back the snapshot and toasts the retryable edit copy on failure', async () => {
    useUpdatePrCommentMutation();
    const cache = makeCache();
    getQueriesDataMock.mockReturnValueOnce([['k1', cache]]);
    const context = await lastCapturedOptions?.onMutate?.(UPDATE_INPUT);

    lastCapturedOptions?.onError?.(new Error('boom'), UPDATE_INPUT, context);

    expect(setQueryDataMock).toHaveBeenCalledWith('k1', cache);
    expect(hoistedToast.error).toHaveBeenCalledWith(
      "Couldn't save your comment. Check your connection and try again."
    );
  });

  it('does not restore a stale snapshot when a newer edit owns the PR cache', async () => {
    useUpdatePrCommentMutation();
    const olderCache = makeCache();
    const newerCache = makeCache();
    const newerComment = newerCache.pages[0]?.threads[0]?.comments[1];
    if (!newerComment) {
      throw new Error('fixture is missing the edited comment');
    }
    newerComment.bodyMarkdown = 'newer body';
    getQueriesDataMock
      .mockReturnValueOnce([['k1', olderCache]])
      .mockReturnValueOnce([['k1', newerCache]]);

    const olderContext = await lastCapturedOptions?.onMutate?.(UPDATE_INPUT);
    const newerInput = { ...UPDATE_INPUT, body: 'newer body' };
    const newerContext = await lastCapturedOptions?.onMutate?.(newerInput);

    lastCapturedOptions?.onError?.(new Error('boom'), UPDATE_INPUT, olderContext);

    expect(setQueryDataMock).not.toHaveBeenCalled();
    expect(hoistedToast.error).toHaveBeenCalledWith(
      "Couldn't save your comment. Check your connection and try again."
    );
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: threadsKey(UPDATE_INPUT),
      refetchType: 'none',
    });

    lastCapturedOptions?.onError?.(new Error('boom'), newerInput, newerContext);
    expect(setQueryDataMock).toHaveBeenCalledWith('k1', newerCache);
  });

  it('does not restore a stale snapshot when a newer resolve on the same PR owns the cache', async () => {
    useUpdatePrCommentMutation();
    const updateOptions = lastCapturedOptions;
    if (!updateOptions) {
      throw new Error('update options not captured');
    }
    useResolveThreadMutation({
      platform: 'github',
      owner: UPDATE_INPUT.owner,
      repo: UPDATE_INPUT.repo,
      number: UPDATE_INPUT.number,
    });
    const resolveOptions = lastCapturedOptions;
    if (!resolveOptions) {
      throw new Error('resolve options not captured');
    }
    getQueriesDataMock
      .mockReturnValueOnce([['k1', makeCache()]])
      .mockReturnValueOnce([['k1', makeCache()]]);

    const olderContext = await updateOptions.onMutate?.(UPDATE_INPUT);
    await resolveOptions.onMutate?.({ threadId: 'T1' });
    setQueryDataMock.mockClear();

    updateOptions.onError?.(new Error('boom'), UPDATE_INPUT, olderContext);

    expect(setQueryDataMock).not.toHaveBeenCalled();
  });

  it('toasts the terminal edit copy for a bad-request failure', () => {
    useUpdatePrCommentMutation();
    const badRequest = new Error('Comment is too long');
    Object.assign(badRequest, { data: { code: 'BAD_REQUEST' } });

    lastCapturedOptions?.onError?.(badRequest, UPDATE_INPUT, undefined);

    expect(hoistedToast.error).toHaveBeenCalledWith(
      "This comment can't be edited. It may have been deleted."
    );
    expect(setQueryDataMock).not.toHaveBeenCalled();
  });

  it('onSuccess announces the updated copy for a11y', async () => {
    useUpdatePrCommentMutation();
    await lastCapturedOptions?.onSuccess?.(undefined, UPDATE_INPUT);
    expect(hoistedAnnounce.announceForA11y).toHaveBeenCalledWith('Comment updated');
  });

  it('onSuccess does not reconcile or refetch the mutated PR listReviewThreads cache', async () => {
    useUpdatePrCommentMutation();
    await lastCapturedOptions?.onSuccess?.(undefined, UPDATE_INPUT);
    expect(invalidateQueriesMock).not.toHaveBeenCalledWith({
      queryKey: threadsKey(UPDATE_INPUT),
      refetchType: 'none',
    });
  });

  it('reconciles page one after rollback when the edit fails', () => {
    useUpdatePrCommentMutation();
    lastCapturedOptions?.onError?.(new Error('boom'), UPDATE_INPUT, undefined);
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: threadsKey(UPDATE_INPUT),
      refetchType: 'none',
    });
  });
});

describe('useDeletePrCommentMutation', () => {
  beforeEach(() => {
    resetMocks();
  });

  it('delegates the exact input to deleteComment.mutate', async () => {
    const result = { commentId: 2, deleted: true };
    deleteCommentMutateMock.mockResolvedValueOnce(result);
    useDeletePrCommentMutation();

    await expect(lastCapturedOptions?.mutationFn?.(DELETE_INPUT)).resolves.toEqual(result);
    expect(deleteCommentMutateMock).toHaveBeenCalledWith(DELETE_INPUT);
  });

  it('removes the comment from the cache optimistically', async () => {
    useDeletePrCommentMutation();
    const cache = makeCache();
    getQueriesDataMock.mockReturnValueOnce([['k1', cache]]);

    await lastCapturedOptions?.onMutate?.(DELETE_INPUT);

    expect(cancelQueriesMock).toHaveBeenCalledWith({ queryKey: threadsKey(DELETE_INPUT) });
    expect(setQueriesDataMock.mock.calls[0]?.[0]).toEqual({ queryKey: threadsKey(DELETE_INPUT) });
    const updater = setQueriesDataMock.mock.calls[0]?.[1] as (old: Cache) => Cache;
    const next = updater(cache);
    expect(next.pages[0]?.threads[0]?.comments.map(comment => comment.commentId)).toEqual([1]);
    expect(cache.pages[0]?.threads[0]?.comments).toHaveLength(2);
  });

  it('rolls back the snapshot and shows a Retry dialog that re-runs the delete on a retryable failure', async () => {
    const deleteMutation = useDeletePrCommentMutation();
    const cache = makeCache();
    getQueriesDataMock.mockReturnValueOnce([['k1', cache]]);
    const context = await lastCapturedOptions?.onMutate?.(DELETE_INPUT);

    lastCapturedOptions?.onError?.(new Error('boom'), DELETE_INPUT, context);

    // The row returns for both failure kinds, before either surface.
    expect(setQueryDataMock).toHaveBeenCalledWith('k1', cache);
    // A retryable failure offers the CTA instead of the terminal toast.
    expect(hoistedToast.error).not.toHaveBeenCalled();
    expect(hoistedAlert.alert).toHaveBeenCalledWith(
      'Something went wrong',
      "Couldn't delete your comment. Check your connection and try again.",
      expect.any(Array),
      { cancelable: true }
    );

    const buttons = hoistedAlert.alert.mock.calls[0]?.[2] as {
      text: string;
      onPress?: () => void;
    }[];
    const retry = buttons.find(button => button.text === 'Retry');
    expect(retry).toBeDefined();
    retry?.onPress?.();
    expect(deleteMutation.mutate).toHaveBeenCalledWith(DELETE_INPUT);
  });

  it('does not restore a stale snapshot when a newer mutation owns the PR cache', async () => {
    useDeletePrCommentMutation();
    const olderCache = makeCache();
    const newerCache = makeCache();
    const newerThread = newerCache.pages[0]?.threads[0];
    const firstComment = newerThread?.comments[0];
    if (!newerThread || !firstComment) {
      throw new Error('fixture is missing the thread');
    }
    newerThread.comments = [firstComment];
    getQueriesDataMock
      .mockReturnValueOnce([['k1', olderCache]])
      .mockReturnValueOnce([['k1', newerCache]]);

    const olderContext = await lastCapturedOptions?.onMutate?.(DELETE_INPUT);
    const newerInput = { ...DELETE_INPUT, commentId: 1 };
    const newerContext = await lastCapturedOptions?.onMutate?.(newerInput);

    lastCapturedOptions?.onError?.(new Error('boom'), DELETE_INPUT, olderContext);

    expect(setQueryDataMock).not.toHaveBeenCalled();
    expect(hoistedAlert.alert).toHaveBeenCalled();
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: threadsKey(DELETE_INPUT),
      refetchType: 'none',
    });

    lastCapturedOptions?.onError?.(new Error('boom'), newerInput, newerContext);
    expect(setQueryDataMock).toHaveBeenCalledWith('k1', newerCache);
  });

  it('does not restore a stale delete snapshot when a newer edit owns the PR cache', async () => {
    useDeletePrCommentMutation();
    const deleteOptions = lastCapturedOptions;
    if (!deleteOptions) {
      throw new Error('delete options not captured');
    }
    useUpdatePrCommentMutation();
    const updateOptions = lastCapturedOptions;
    if (!updateOptions) {
      throw new Error('update options not captured');
    }
    getQueriesDataMock
      .mockReturnValueOnce([['k1', makeCache()]])
      .mockReturnValueOnce([['k1', makeCache()]]);

    const olderContext = await deleteOptions.onMutate?.(DELETE_INPUT);
    await updateOptions.onMutate?.({ ...UPDATE_INPUT, body: 'newer body' });
    setQueryDataMock.mockClear();

    deleteOptions.onError?.(new Error('boom'), DELETE_INPUT, olderContext);

    expect(setQueryDataMock).not.toHaveBeenCalled();
  });

  it('toasts the terminal delete copy for a forbidden failure', () => {
    useDeletePrCommentMutation();
    const forbidden = new Error('nope');
    Object.assign(forbidden, { data: { code: 'FORBIDDEN' } });

    lastCapturedOptions?.onError?.(forbidden, DELETE_INPUT, undefined);

    expect(hoistedToast.error).toHaveBeenCalledWith("This comment can't be deleted.");
    // A terminal failure offers no Retry CTA.
    expect(hoistedAlert.alert).not.toHaveBeenCalled();
  });

  it('onSuccess announces the deleted copy for a11y', async () => {
    useDeletePrCommentMutation();
    await lastCapturedOptions?.onSuccess?.(undefined, DELETE_INPUT);
    expect(hoistedAnnounce.announceForA11y).toHaveBeenCalledWith('Comment deleted');
  });

  it('onSuccess does not reconcile or refetch the mutated PR listReviewThreads cache', async () => {
    useDeletePrCommentMutation();
    await lastCapturedOptions?.onSuccess?.(undefined, DELETE_INPUT);
    expect(invalidateQueriesMock).not.toHaveBeenCalledWith({
      queryKey: threadsKey(DELETE_INPUT),
      refetchType: 'none',
    });
  });

  it('reconciles page one after rollback when the delete fails', () => {
    useDeletePrCommentMutation();
    lastCapturedOptions?.onError?.(new Error('boom'), DELETE_INPUT, undefined);
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: threadsKey(DELETE_INPUT),
      refetchType: 'none',
    });
  });
});

describe('commentCrudFailure', () => {
  it('classifies a generic failure as retryable on the edit surface', () => {
    expect(commentCrudFailure(new Error('boom'), 'edit')).toEqual({
      kind: 'retryable',
      message: "Couldn't save your comment. Check your connection and try again.",
    });
  });

  it('classifies a bad request as terminal on the edit surface', () => {
    const badRequest = new Error('bad');
    Object.assign(badRequest, { data: { code: 'BAD_REQUEST' } });
    expect(commentCrudFailure(badRequest, 'edit')).toEqual({
      kind: 'terminal',
      message: "This comment can't be edited. It may have been deleted.",
    });
  });

  it('classifies a reconnect failure as retryable on the delete surface', () => {
    const expired = new Error('expired');
    Object.assign(expired, { data: { code: 'UNAUTHORIZED' } });
    expect(commentCrudFailure(expired, 'delete')).toEqual({
      kind: 'retryable',
      message: "Couldn't delete your comment. Check your connection and try again.",
    });
  });

  it('classifies a terms-required failure as retryable on the delete surface', () => {
    const terms = new Error('terms');
    Object.assign(terms, { data: { code: 'PRECONDITION_FAILED', message: 'terms_required' } });
    expect(commentCrudFailure(terms, 'delete')).toEqual({
      kind: 'retryable',
      message: "Couldn't delete your comment. Check your connection and try again.",
    });
  });

  it('classifies a forbidden failure as terminal on the delete surface', () => {
    const forbidden = new Error('forbidden');
    Object.assign(forbidden, { data: { code: 'FORBIDDEN' } });
    expect(commentCrudFailure(forbidden, 'delete')).toEqual({
      kind: 'terminal',
      message: "This comment can't be deleted.",
    });
  });

  it.each([
    ['edit', "This comment can't be edited. It may have been deleted."],
    ['delete', "This comment can't be deleted."],
  ] as const)('classifies a provider 404 as terminal on the %s surface', (surface, message) => {
    // GitHub 404s a comment that no longer exists; nothing to retry.
    const gone = new Error('PR not found, you do not have access');
    Object.assign(gone, { data: { code: 'NOT_FOUND' } });
    expect(commentCrudFailure(gone, surface)).toEqual({ kind: 'terminal', message });
  });
});
