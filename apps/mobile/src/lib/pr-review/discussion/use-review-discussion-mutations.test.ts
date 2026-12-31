// P1-A-08c + s6 wiring tests for the discussion mutations, including the
// regular PR conversation comment (`useAddPrCommentMutation`).
//
// Replies are NOT optimistic (per the S7b contract): the comment is
// appended only after the server confirms. These tests assert the HOOK
// WIRING — `mutationFn` delegates to the matching
// `trpcClient.<router>.<procedure>.mutate`, the hoisted operation key is
// merged into the input, and the key rotation policy (real
// `isPrMutationRetryable` + `mapPrOperationError`) runs inside
// `mutationFn`. Only `useHoistedOperationKey` is mocked (it holds React
// ref state that needs a mounted renderer, covered by
// `operation-key.mounted.test.tsx`).
//
// s6: the GitHub arms stay byte-identical. The provider arms route the
// same intents through `providerReview.*` with the s1 provider identity
// (GitLab keys fold `instanceHint`, Bitbucket folds `workspace`), reply
// and resolve carry the ledger key, and the optimistic resolve flips the
// provider-shaped cache (`resolved`, not `isResolved`). Reactions stay
// GitHub-only: no provider exposes them through the seam.
//
// The regular PR conversation comment (`useAddPrCommentMutation`) posts an
// issue comment on GitHub and a plain top-level note on GitLab/Bitbucket; its
// GitHub wiring is covered below and its s6 provider arms in their own suite.
/* eslint-disable max-lines -- one file for the reply/add-comment wiring, the resolve/unresolve/reaction generation guard + chainSave/scope serialization, the real-MutationCache scope.id serialization suite, and the s6 provider arms */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as OperationKeyModule from '@/lib/operation-key';
import { OPERATION_IN_PROGRESS_MESSAGE } from '@/lib/operation-markers';
import type * as ReactQuery from '@tanstack/react-query';
import { prIntentFingerprint } from '@kilocode/app-shared/pr-review';
import type * as ProviderPrRefModule from '@/lib/pr-review/provider-pr-ref';
import { type ProviderPrRef, type ProviderPrTriple } from '@/lib/pr-review/provider-pr-ref';
import { announceForA11y } from '@/lib/a11y/announce';
import { AccountChangedError } from '@/lib/hooks/account-save-chain';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import {
  applyProviderResolveToggle,
  useAddPrCommentMutation,
  useAddReactionMutation,
  useRemoveReactionMutation,
  useReplyToCommentMutation,
  useResolveThreadMutation,
  useUnresolveThreadMutation,
} from './use-review-discussion-mutations';

const hoistedKeys = vi.hoisted(() => ({
  getKey: vi.fn(() => 'hoisted-op-key'),
  rotateKey: vi.fn(),
}));

const hoistedAnnounce = vi.hoisted(() => ({
  announceForA11y: vi.fn(),
}));

vi.mock('expo-crypto', () => ({
  randomUUID: () => 'not-used',
}));

vi.mock('@/lib/operation-key', async importOriginal => {
  const actual = await importOriginal<typeof OperationKeyModule>();
  return { ...actual, useHoistedOperationKey: () => hoistedKeys };
});

// See the review-mutations test: the scope context hook is replaced by a
// settable override so the hooks run without a renderer. No-arg calls
// keep the pre-s6 GitHub fallback.
let scopeOverride: { ref: ProviderPrRef; organizationId: string | null } | null = null;

vi.mock('@/lib/pr-review/provider-pr-ref', async importOriginal => {
  const actual = await importOriginal<typeof ProviderPrRefModule>();
  return {
    ...actual,
    useProviderPrScope: (fallback: ProviderPrTriple) =>
      scopeOverride ?? { ref: { platform: 'github', ...fallback }, organizationId: null },
  };
});

// `useAddPrCommentMutation` announces success through `announceForA11y`,
// whose real module imports react-native (which does not parse under the
// pure project). Mock the single import surface instead.
vi.mock('@/lib/a11y/announce', () => ({ announceForA11y: hoistedAnnounce.announceForA11y }));

type MutationOptions = {
  mutationFn?: (vars: unknown) => Promise<unknown>;
  onMutate?: (vars: unknown) => Promise<unknown> | unknown;
  onSuccess?: (data?: unknown, vars?: unknown, context?: unknown) => Promise<void> | void;
  onError?: (error: unknown, vars?: unknown, context?: unknown) => void;
  onSettled?: (...args: unknown[]) => Promise<void> | void;
  scope?: { id: string };
};

function captureOptions(run: () => unknown): MutationOptions {
  lastCapturedOptions = null;
  run();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (!lastCapturedOptions) {
    throw new Error('mutation options not captured');
  }
  return lastCapturedOptions;
}

let lastCapturedOptions: MutationOptions | null = null;
const replyMutateMock = vi.fn();
const addCommentMutateMock = vi.fn();
const resolveMutateMock = vi.fn();
const unresolveMutateMock = vi.fn();
const providerReplyMutateMock = vi.fn();
const providerAddCommentMutateMock = vi.fn();
const providerResolveMutateMock = vi.fn();
const providerUnresolveMutateMock = vi.fn();
const invalidateQueriesMock = vi.fn();
const cancelQueriesMock = vi.fn();
const getQueriesDataMock = vi.fn();
const setQueriesDataMock = vi.fn();
const setQueryDataMock = vi.fn();
const toastErrorMock = vi.fn();
let queryClientOverride: unknown = null;

const mockQueryClient = {
  invalidateQueries: (...args: unknown[]) => invalidateQueriesMock(...args),
  cancelQueries: (...args: unknown[]) => {
    cancelQueriesMock(...args);
  },
  getQueriesData: (...args: unknown[]) => getQueriesDataMock(...args),
  setQueriesData: (...args: unknown[]) => setQueriesDataMock(...args),
  setQueryData: (...args: unknown[]) => setQueryDataMock(...args),
  getQueryCache: () => ({ findAll: () => [] }),
};

vi.mock('@tanstack/react-query', () => ({
  useMutation: (opts: MutationOptions) => {
    lastCapturedOptions = opts;
    return { mutateAsync: vi.fn(), mutate: vi.fn() };
  },
  useQueryClient: () => queryClientOverride ?? mockQueryClient,
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    githubPrReview: {
      listReviewThreads: {
        pathFilter: () => ({ queryKey: ['githubPrReview', 'listReviewThreads'] }),
        infiniteQueryKey: (input: unknown) => ['githubPrReview', 'listReviewThreads', input],
      },
      addReaction: { mutationOptions: (opts: MutationOptions) => opts },
      removeReaction: { mutationOptions: (opts: MutationOptions) => opts },
    },
    providerReview: {
      listDiscussions: {
        pathFilter: () => ({ queryKey: ['providerReview', 'listDiscussions'] }),
        infiniteQueryKey: (input: unknown) => ['providerReview', 'listDiscussions', input],
      },
    },
  }),
  trpcClient: {
    githubPrReview: {
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      replyToComment: { mutate: (vars: unknown) => replyMutateMock(vars) },
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      addIssueComment: { mutate: (vars: unknown) => addCommentMutateMock(vars) },
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      resolveThread: { mutate: (vars: unknown) => resolveMutateMock(vars) },
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      unresolveThread: { mutate: (vars: unknown) => unresolveMutateMock(vars) },
    },
    providerReview: {
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      replyToComment: { mutate: (vars: unknown) => providerReplyMutateMock(vars) },
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      addComment: { mutate: (vars: unknown) => providerAddCommentMutateMock(vars) },
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      resolveThread: { mutate: (vars: unknown) => providerResolveMutateMock(vars) },
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      unresolveThread: { mutate: (vars: unknown) => providerUnresolveMutateMock(vars) },
    },
  },
}));

vi.mock('sonner-native', () => ({
  toast: { error: (msg: string) => toastErrorMock(msg) },
}));

const REPLY_INPUT = {
  owner: 'octocat',
  repo: 'hello',
  number: 1,
  commentId: 42,
  body: 'good point',
};

const GITLAB_REF: ProviderPrRef = {
  platform: 'gitlab',
  projectPath: 'group/sub/app',
  mrIid: 12,
  instanceHint: 'https://gl.example.com',
};

const BITBUCKET_REF: ProviderPrRef = {
  platform: 'bitbucket',
  workspace: 'acme',
  repoSlug: 'widgets',
  prId: 77,
};

const GITLAB_IDENTITY = {
  platform: 'gitlab',
  projectPath: 'group/sub/app',
  mrIid: 12,
  instanceHint: 'https://gl.example.com',
  organizationId: 'org-9',
};

const BITBUCKET_IDENTITY = {
  platform: 'bitbucket',
  workspace: 'acme',
  repoSlug: 'widgets',
  prId: 77,
  organizationId: 'org-9',
};

const ADD_COMMENT_INPUT = {
  owner: 'octocat',
  repo: 'hello',
  number: 1,
  body: 'a regular comment',
};

function resetMocks() {
  lastCapturedOptions = null;
  scopeOverride = null;
  queryClientOverride = null;
  replyMutateMock.mockReset();
  resolveMutateMock.mockReset();
  unresolveMutateMock.mockReset();
  providerReplyMutateMock.mockReset();
  providerResolveMutateMock.mockReset();
  providerUnresolveMutateMock.mockReset();
  invalidateQueriesMock.mockReset();
  cancelQueriesMock.mockReset();
  getQueriesDataMock.mockReset();
  setQueriesDataMock.mockReset();
  setQueryDataMock.mockReset();
  toastErrorMock.mockReset();
  hoistedAnnounce.announceForA11y.mockReset();
  hoistedKeys.getKey.mockClear();
  hoistedKeys.rotateKey.mockClear();
}

describe('useReplyToCommentMutation (P1-A-08c wiring)', () => {
  beforeEach(() => {
    resetMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('delegates the input to replyToComment.mutate and resolves the reply', async () => {
    const reply = { id: 43, htmlUrl: 'https://example.com' };
    replyMutateMock.mockResolvedValueOnce(reply);
    useReplyToCommentMutation();

    await expect(lastCapturedOptions?.mutationFn?.(REPLY_INPUT)).resolves.toEqual(reply);
    expect(replyMutateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: 'octocat',
        repo: 'hello',
        number: 1,
        commentId: 42,
        body: 'good point',
      })
    );
  });

  it('merges the hoisted operation key into the reply input (P1-A-08c)', async () => {
    replyMutateMock.mockResolvedValueOnce({ id: 43 });
    useReplyToCommentMutation();

    await lastCapturedOptions?.mutationFn?.(REPLY_INPUT);

    // The fingerprint is the dedupe identity the server hashes into
    // `resource_key` for 30 days. Pin the exact bytes: a drift in the shared
    // field list must fail here instead of silently rotating in-flight keys.
    expect(hoistedKeys.getKey).toHaveBeenCalledWith(
      '{"resource":["octocat","hello",1],"commentId":42,"body":"good point"}'
    );
    expect(replyMutateMock).toHaveBeenCalledWith(
      expect.objectContaining({ operationKey: 'hoisted-op-key' })
    );
  });

  it('regenerates the key after a successful reply (fresh intent next)', async () => {
    replyMutateMock.mockResolvedValueOnce({ id: 43 });
    useReplyToCommentMutation();

    await lastCapturedOptions?.mutationFn?.(REPLY_INPUT);

    expect(hoistedKeys.rotateKey).toHaveBeenCalledTimes(1);
  });

  it('keeps the key on an in-progress CONFLICT and maps it onto the reply retryable copy', async () => {
    replyMutateMock.mockRejectedValueOnce(new Error('operation_in_progress'));
    useReplyToCommentMutation();

    await expect(lastCapturedOptions?.mutationFn?.(REPLY_INPUT)).rejects.toMatchObject({
      message: 'Could not reply.',
    });
    expect(hoistedKeys.rotateKey).not.toHaveBeenCalled();
  });

  it('regenerates the key on a non-retryable failure (bad-request ends the intent)', async () => {
    const badRequest = new Error('Comment is too long');
    Object.assign(badRequest, { data: { code: 'BAD_REQUEST' } });
    replyMutateMock.mockRejectedValueOnce(badRequest);
    useReplyToCommentMutation();

    await expect(lastCapturedOptions?.mutationFn?.(REPLY_INPUT)).rejects.toMatchObject({
      message: 'Comment is too long',
    });
    expect(hoistedKeys.rotateKey).toHaveBeenCalledTimes(1);
  });

  it('maps the ambiguous ledger marker onto the verify-before-retrying copy in onError', () => {
    useReplyToCommentMutation();
    lastCapturedOptions?.onError?.(new Error("Couldn't confirm — check the PR before retrying."));
    expect(toastErrorMock).toHaveBeenCalledWith("Couldn't confirm — check the PR before retrying.");
    expect(announceForA11y).toHaveBeenCalledWith(
      "Couldn't confirm — check the PR before retrying."
    );
  });

  it('toasts the retryable reply copy for a generic failure, never the raw provider message', () => {
    // The raw GitHub access/install text is actionable to nobody; the toast
    // mirrors the inline retryable copy (uxs3 spot check, e6-offline-banner).
    useReplyToCommentMutation();
    lastCapturedOptions?.onError?.(new Error('boom'));
    expect(toastErrorMock).toHaveBeenCalledWith('Could not reply.');
    expect(announceForA11y).toHaveBeenCalledWith('Could not reply.');
  });

  it('onSuccess reconciles the listReviewThreads cache', async () => {
    useReplyToCommentMutation();

    await lastCapturedOptions?.onSuccess?.();

    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'listReviewThreads'],
      refetchType: 'none',
    });
  });
});

describe('useReplyToCommentMutation (s6 provider arms)', () => {
  beforeEach(() => {
    resetMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('gitlab: replies inside the discussion through providerReview.replyToComment', async () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    providerReplyMutateMock.mockResolvedValueOnce({ done: true, replayed: false });
    useReplyToCommentMutation(GITLAB_REF);

    await expect(
      lastCapturedOptions?.mutationFn?.({ threadId: 'd-1', commentNodeId: 'c-1', body: 'ok' })
    ).resolves.toEqual({ done: true, replayed: false });
    expect(replyMutateMock).not.toHaveBeenCalled();
    expect(providerReplyMutateMock).toHaveBeenCalledWith({
      ...GITLAB_IDENTITY,
      discussionId: 'd-1',
      body: 'ok',
      operationKey: 'hoisted-op-key',
    });
    // GitLab keys fold the instance hint and use the DISCUSSION id as the
    // fingerprint commentId (mirrors the server's reply fingerprint input).
    expect(hoistedKeys.getKey).toHaveBeenCalledWith(
      '{"resource":["gitlab","https://gl.example.com","group/sub/app",12],"commentId":"d-1","body":"ok"}'
    );
  });

  it('bitbucket: replies attach to the parent comment id, keyed by workspace', async () => {
    scopeOverride = { ref: BITBUCKET_REF, organizationId: 'org-9' };
    providerReplyMutateMock.mockResolvedValueOnce({ done: true, replayed: false });
    useReplyToCommentMutation(BITBUCKET_REF);

    await lastCapturedOptions?.mutationFn?.({ threadId: '9', commentNodeId: 'c-1', body: 'ok' });
    expect(providerReplyMutateMock).toHaveBeenCalledWith({
      ...BITBUCKET_IDENTITY,
      commentId: 'c-1',
      body: 'ok',
      operationKey: 'hoisted-op-key',
    });
    expect(hoistedKeys.getKey).toHaveBeenCalledWith(
      '{"resource":["bitbucket","acme","widgets",77],"commentId":"c-1","body":"ok"}'
    );
  });

  it('onSuccess reconciles the provider discussions cache', async () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    useReplyToCommentMutation(GITLAB_REF);

    await lastCapturedOptions?.onSuccess?.();

    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['providerReview', 'listDiscussions', GITLAB_IDENTITY],
      refetchType: 'none',
    });
  });
});

describe('reply_comment fingerprint (P1-A-08c changed-input)', () => {
  it('stays stable for a retry of the same reply and rotates when the body or target changes', () => {
    const original = prIntentFingerprint('reply_comment', REPLY_INPUT);
    expect(prIntentFingerprint('reply_comment', REPLY_INPUT)).toBe(original);

    const editedBody = prIntentFingerprint('reply_comment', {
      ...REPLY_INPUT,
      body: 'good point, edited',
    });
    expect(editedBody).not.toBe(original);

    const otherComment = prIntentFingerprint('reply_comment', {
      ...REPLY_INPUT,
      commentId: 43,
    });
    expect(otherComment).not.toBe(original);
  });
});

describe('useAddPrCommentMutation (regular PR conversation comment wiring)', () => {
  beforeEach(() => {
    lastCapturedOptions = null;
    // The hook resolves its provider from the live scope now; clear any
    // override a previous describe left set so this suite stays on GitHub.
    scopeOverride = null;
    addCommentMutateMock.mockReset();
    providerAddCommentMutateMock.mockReset();
    invalidateQueriesMock.mockReset();
    toastErrorMock.mockReset();
    hoistedAnnounce.announceForA11y.mockClear();
    hoistedKeys.getKey.mockClear();
    hoistedKeys.rotateKey.mockClear();
  });

  it('delegates the input to addIssueComment.mutate and resolves the comment', async () => {
    const comment = { id: 99, htmlUrl: 'https://example.com' };
    addCommentMutateMock.mockResolvedValueOnce(comment);
    useAddPrCommentMutation();

    await expect(lastCapturedOptions?.mutationFn?.(ADD_COMMENT_INPUT)).resolves.toEqual(comment);
    expect(addCommentMutateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: 'octocat',
        repo: 'hello',
        number: 1,
        body: 'a regular comment',
      })
    );
  });

  it('sends the hoisted operation key derived from the add_pr_comment fingerprint', async () => {
    addCommentMutateMock.mockResolvedValueOnce({ id: 99 });
    useAddPrCommentMutation();

    await lastCapturedOptions?.mutationFn?.(ADD_COMMENT_INPUT);

    // The fingerprint is the dedupe identity the server hashes into
    // `resource_key` for 30 days. Pin the exact bytes: a drift in the shared
    // field list must fail here instead of silently rotating in-flight keys.
    expect(hoistedKeys.getKey).toHaveBeenCalledWith(
      '{"resource":["octocat","hello",1],"body":"a regular comment"}'
    );
    expect(addCommentMutateMock).toHaveBeenCalledWith(
      expect.objectContaining({ operationKey: 'hoisted-op-key' })
    );
  });

  it('regenerates the key after a successful post (fresh intent next)', async () => {
    addCommentMutateMock.mockResolvedValueOnce({ id: 99 });
    useAddPrCommentMutation();

    await lastCapturedOptions?.mutationFn?.(ADD_COMMENT_INPUT);

    expect(hoistedKeys.rotateKey).toHaveBeenCalledTimes(1);
  });

  it('keeps the key on an in-progress CONFLICT and toasts the pr-comment surface copy', async () => {
    addCommentMutateMock.mockRejectedValueOnce(new Error('operation_in_progress'));
    useAddPrCommentMutation();

    let thrown: unknown = null;
    try {
      await lastCapturedOptions?.mutationFn?.(ADD_COMMENT_INPUT);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ message: 'Could not post comment.' });
    // The key stays stable so the ledger dedupes the same-key retry.
    expect(hoistedKeys.rotateKey).not.toHaveBeenCalled();

    lastCapturedOptions?.onError?.(thrown, ADD_COMMENT_INPUT);
    expect(toastErrorMock).toHaveBeenCalledWith('Could not post comment.');
    expect(announceForA11y).toHaveBeenCalledWith('Could not post comment.');
  });

  it('regenerates the key on a non-retryable failure (bad-request ends the intent)', async () => {
    const badRequest = new Error('Comment body is too long');
    Object.assign(badRequest, { data: { code: 'BAD_REQUEST' } });
    addCommentMutateMock.mockRejectedValueOnce(badRequest);
    useAddPrCommentMutation();

    await expect(lastCapturedOptions?.mutationFn?.(ADD_COMMENT_INPUT)).rejects.toMatchObject({
      message: 'Comment body is too long',
    });
    expect(hoistedKeys.rotateKey).toHaveBeenCalledTimes(1);
  });

  it('settles a hung post on the UI deadline with the retryable taking-longer copy', async () => {
    // e6-offline-hang: a blocked/offline request must not leave the composer
    // on an endless spinner — the mutation itself has to settle.
    vi.useFakeTimers();
    try {
      addCommentMutateMock.mockReturnValue(new Promise(() => undefined));
      useAddPrCommentMutation();

      const settled = lastCapturedOptions?.mutationFn?.(ADD_COMMENT_INPUT);
      let thrown: unknown = null;
      const recordRejection = async (): Promise<void> => {
        try {
          await settled;
        } catch (error) {
          thrown = error;
        }
      };
      // The rejection handler must be attached before the deadline timer
      // fires, so record and advance concurrently.
      await Promise.all([recordRejection(), vi.advanceTimersByTimeAsync(15_000)]);

      expect(thrown).toMatchObject({
        message: 'This is taking longer than expected. You can close this and check again.',
      });
      // The timeout is retryable: the key stays so a same-key retry is
      // ledger-deduped if the original write eventually lands.
      expect(hoistedKeys.rotateKey).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('onSuccess never gates the mutation settle on the invalidation (offline-hang root)', () => {
    // Root cause of e6-offline-hang beyond the UI deadline: v5 dispatches a
    // mutation's terminal state only AFTER `onSuccess` resolves, and a
    // blocked/offline network hangs the refetch `invalidateQueries` triggers.
    // The settle invalidation must therefore be fire-and-forget, or the
    // composer sits on an endless spinner with no inline error even after the
    // deadline rejects the write.
    invalidateQueriesMock.mockReturnValue(new Promise(() => undefined));
    useAddPrCommentMutation();

    const settled = lastCapturedOptions?.onSuccess?.(undefined, ADD_COMMENT_INPUT);

    // Returns synchronously — nothing for the mutation to await — while the
    // invalidation still fires in the background.
    expect(settled).toBeUndefined();
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: [
        'githubPrReview',
        'listReviewThreads',
        { owner: 'octocat', repo: 'hello', number: 1 },
      ],
      refetchType: 'none',
    });
  });

  it('success announces the posted-comment copy for a11y', async () => {
    addCommentMutateMock.mockResolvedValueOnce({ id: 99 });
    useAddPrCommentMutation();

    await lastCapturedOptions?.mutationFn?.(ADD_COMMENT_INPUT);
    await lastCapturedOptions?.onSuccess?.(undefined, ADD_COMMENT_INPUT);

    expect(announceForA11y).toHaveBeenCalledWith('Comment posted');
  });

  it('toasts the retryable comment copy for a generic failure, never the raw provider message', () => {
    useAddPrCommentMutation();
    lastCapturedOptions?.onError?.(
      new Error('You do not have access to this repository. Install the Kilo GitHub App.'),
      ADD_COMMENT_INPUT
    );
    expect(toastErrorMock).toHaveBeenCalledWith('Could not post comment.');
    expect(announceForA11y).toHaveBeenCalledWith('Could not post comment.');
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: [
        'githubPrReview',
        'listReviewThreads',
        { owner: 'octocat', repo: 'hello', number: 1 },
      ],
      refetchType: 'none',
    });
  });

  it('onSuccess reconciles the commented PR listReviewThreads cache', async () => {
    useAddPrCommentMutation();

    await lastCapturedOptions?.onSuccess?.(undefined, ADD_COMMENT_INPUT);

    const scopedKey = {
      queryKey: [
        'githubPrReview',
        'listReviewThreads',
        { owner: 'octocat', repo: 'hello', number: 1 },
      ],
      refetchType: 'none',
    };
    expect(invalidateQueriesMock).toHaveBeenCalledWith(scopedKey);
    // Never the procedure-wide prefix: reconcileFirstPage drops every
    // unmounted thread cache under that prefix (other PRs included).
    expect(invalidateQueriesMock).not.toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'listReviewThreads'],
      refetchType: 'none',
    });
  });
});

describe('useAddPrCommentMutation (s6 provider arms)', () => {
  beforeEach(() => {
    resetMocks();
    providerAddCommentMutateMock.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('gitlab: posts a plain no-anchor note through providerReview.addComment', async () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    providerAddCommentMutateMock.mockResolvedValueOnce({ done: true, replayed: false });
    useAddPrCommentMutation(GITLAB_REF);

    await expect(lastCapturedOptions?.mutationFn?.(ADD_COMMENT_INPUT)).resolves.toEqual({
      done: true,
      replayed: false,
    });
    expect(addCommentMutateMock).not.toHaveBeenCalled();
    // No `anchor` field: the server posts a top-level MR note.
    expect(providerAddCommentMutateMock).toHaveBeenCalledWith({
      ...GITLAB_IDENTITY,
      body: 'a regular comment',
      operationKey: 'hoisted-op-key',
    });
    expect(providerAddCommentMutateMock.mock.calls[0]?.[0]).not.toHaveProperty('anchor');
    // The server ledgers the note under its own `create_review_comment`
    // intent (the no-anchor body folds into the same provider-split
    // fingerprint the inline comment uses), so the mobile key must match.
    expect(hoistedKeys.getKey).toHaveBeenCalledWith(
      '{"resource":["gitlab","https://gl.example.com","group/sub/app",12],"body":"a regular comment"}'
    );
  });

  it('bitbucket: posts a plain no-anchor pull request comment keyed by workspace', async () => {
    scopeOverride = { ref: BITBUCKET_REF, organizationId: 'org-9' };
    providerAddCommentMutateMock.mockResolvedValueOnce({ done: true, replayed: false });
    useAddPrCommentMutation(BITBUCKET_REF);

    await lastCapturedOptions?.mutationFn?.(ADD_COMMENT_INPUT);
    expect(providerAddCommentMutateMock).toHaveBeenCalledWith({
      ...BITBUCKET_IDENTITY,
      body: 'a regular comment',
      operationKey: 'hoisted-op-key',
    });
    expect(hoistedKeys.getKey).toHaveBeenCalledWith(
      '{"resource":["bitbucket","acme","widgets",77],"body":"a regular comment"}'
    );
  });

  it('reads the live provider scope when no ref is passed (in-sheet context)', async () => {
    // The composer passes its ref explicitly, but the hook still resolves the
    // provider from the live scope so a caller that omits it posts to the
    // right provider instead of GitHub.
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    providerAddCommentMutateMock.mockResolvedValueOnce({ done: true, replayed: false });
    useAddPrCommentMutation();

    await lastCapturedOptions?.mutationFn?.(ADD_COMMENT_INPUT);
    expect(addCommentMutateMock).not.toHaveBeenCalled();
    expect(providerAddCommentMutateMock).toHaveBeenCalledWith(
      expect.objectContaining({ platform: 'gitlab', mrIid: 12 })
    );
  });

  it('regenerates the key after a successful provider post', async () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    providerAddCommentMutateMock.mockResolvedValueOnce({ done: true, replayed: false });
    useAddPrCommentMutation(GITLAB_REF);

    await lastCapturedOptions?.mutationFn?.(ADD_COMMENT_INPUT);

    expect(hoistedKeys.rotateKey).toHaveBeenCalledTimes(1);
  });

  it('onSuccess reconciles the provider discussions cache', async () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    useAddPrCommentMutation(GITLAB_REF);

    await lastCapturedOptions?.onSuccess?.(undefined, ADD_COMMENT_INPUT);

    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['providerReview', 'listDiscussions', GITLAB_IDENTITY],
      refetchType: 'none',
    });
  });

  it('onError reconciles the provider discussions cache too', () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    useAddPrCommentMutation(GITLAB_REF);

    lastCapturedOptions?.onError?.(new Error('boom'), ADD_COMMENT_INPUT);

    expect(toastErrorMock).toHaveBeenCalledWith('Could not post comment.');
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['providerReview', 'listDiscussions', GITLAB_IDENTITY],
      refetchType: 'none',
    });
  });

  it('success announces the posted-comment copy for a11y', async () => {
    scopeOverride = { ref: BITBUCKET_REF, organizationId: 'org-9' };
    providerAddCommentMutateMock.mockResolvedValueOnce({ done: true, replayed: false });
    useAddPrCommentMutation(BITBUCKET_REF);

    await lastCapturedOptions?.mutationFn?.(ADD_COMMENT_INPUT);
    await lastCapturedOptions?.onSuccess?.(undefined, ADD_COMMENT_INPUT);

    expect(announceForA11y).toHaveBeenCalledWith('Comment posted');
  });

  it('toasts the retryable comment copy for a generic provider failure', () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    useAddPrCommentMutation(GITLAB_REF);
    lastCapturedOptions?.onError?.(new Error('boom'), ADD_COMMENT_INPUT);
    expect(toastErrorMock).toHaveBeenCalledWith('Could not post comment.');
    expect(announceForA11y).toHaveBeenCalledWith('Could not post comment.');
  });
});

describe('add_pr_comment fingerprint (changed-input)', () => {
  it('stays stable for a retry of the same comment and rotates when the body changes', () => {
    const original = prIntentFingerprint('add_pr_comment', ADD_COMMENT_INPUT);
    expect(prIntentFingerprint('add_pr_comment', ADD_COMMENT_INPUT)).toBe(original);

    const editedBody = prIntentFingerprint('add_pr_comment', {
      ...ADD_COMMENT_INPUT,
      body: 'a regular comment, edited',
    });
    expect(editedBody).not.toBe(original);
  });
});

describe('useResolveThreadMutation (generation guard + chainSave)', () => {
  beforeEach(() => {
    resetMocks();
  });

  it('wraps the tRPC call in chainSave keyed by threadId (rule 3) and adds no scope.id', async () => {
    resolveMutateMock.mockResolvedValue({ threadId: 't1', isResolved: true });
    useResolveThreadMutation();
    const opts = lastCapturedOptions;
    if (!opts) {
      throw new Error('resolve options not captured');
    }

    await opts.mutationFn?.({ threadId: 't1' });
    expect(resolveMutateMock).toHaveBeenCalledWith({ threadId: 't1' });
    expect(opts.scope).toBeUndefined();
  });

  it('tracks each resolve mutation through the optional pending tracker until it settles', async () => {
    const releases: ReturnType<typeof vi.fn>[] = [];
    const track = vi.fn((_threadId: string) => {
      const release = vi.fn();
      releases.push(release);
      return release;
    });
    useResolveThreadMutation(undefined, { track });
    const opts = lastCapturedOptions;
    if (!opts) {
      throw new Error('resolve options not captured');
    }

    const first = await opts.onMutate?.({ threadId: 't1' });
    const second = await opts.onMutate?.({ threadId: 't2' });
    expect(track).toHaveBeenNthCalledWith(1, 't1');
    expect(track).toHaveBeenNthCalledWith(2, 't2');
    expect(releases[0]).not.toHaveBeenCalled();
    expect(releases[1]).not.toHaveBeenCalled();

    await opts.onSettled?.(undefined, undefined, { threadId: 't1' }, first);
    expect(releases[0]).toHaveBeenCalledTimes(1);
    expect(releases[1]).not.toHaveBeenCalled();

    await opts.onSettled?.(undefined, undefined, { threadId: 't2' }, second);
    expect(releases[1]).toHaveBeenCalledTimes(1);
  });

  it('serializes two resolves for the same thread (second mutationFn starts after the first settles)', async () => {
    useResolveThreadMutation();
    const opts = lastCapturedOptions;
    if (!opts) {
      throw new Error('resolve options not captured');
    }

    const gate = Promise.withResolvers<{ threadId: string; isResolved: boolean }>();
    resolveMutateMock
      .mockReturnValueOnce(gate.promise)
      .mockResolvedValueOnce({ threadId: 't1', isResolved: true });

    const first = opts.mutationFn?.({ threadId: 't1' });
    const second = opts.mutationFn?.({ threadId: 't1' });

    await Promise.resolve();
    await Promise.resolve();
    expect(resolveMutateMock).toHaveBeenCalledTimes(1);

    gate.resolve({ threadId: 't1', isResolved: true });
    await Promise.all([first, second]);
    expect(resolveMutateMock).toHaveBeenCalledTimes(2);
  });

  it('a failing older resolve does not roll back while a newer reaction owns the threads cache', async () => {
    const resolveOpts = captureOptions(() => useResolveThreadMutation());
    const reactionOpts = captureOptions(() => useAddReactionMutation('t2'));

    getQueriesDataMock
      .mockReturnValueOnce([['k1', { pages: [] }]])
      .mockReturnValueOnce([['k2', { pages: [] }]]);

    const older = await resolveOpts.onMutate?.({ threadId: 't1' });
    const newer = await reactionOpts.onMutate?.({ commentNodeId: 'c1', content: 'THUMBS_UP' });

    setQueryDataMock.mockClear();
    resolveOpts.onError?.(new Error('boom'), { threadId: 't1' }, older);
    // The older resolve's rollback must not restore its snapshot over the
    // newer reaction's optimistic write to the same procedure-wide cache.
    expect(setQueryDataMock).not.toHaveBeenCalled();
    expect(toastErrorMock).toHaveBeenCalledWith('boom');
    expect(announceForA11y).toHaveBeenCalledWith('boom');

    reactionOpts.onError?.(new Error('boom'), { commentNodeId: 'c1', content: 'THUMBS_UP' }, newer);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith('boom');
    expect(announceForA11y).toHaveBeenCalledTimes(2);
  });

  it('a failing latest resolve rolls back its snapshot and toasts', async () => {
    useResolveThreadMutation();
    const opts = lastCapturedOptions;
    if (!opts) {
      throw new Error('resolve options not captured');
    }

    getQueriesDataMock.mockReturnValueOnce([['k1', { pages: [] }]]);
    const context = await opts.onMutate?.({ threadId: 't1' });

    setQueryDataMock.mockClear();
    opts.onError?.(new Error('boom'), { threadId: 't1' }, context);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith('boom');
    expect(announceForA11y).toHaveBeenCalledWith('boom');
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'listReviewThreads'],
      refetchType: 'none',
    });
  });

  it('does not toast or announce an AccountChangedError failure', async () => {
    useResolveThreadMutation();
    const opts = lastCapturedOptions;
    if (!opts) {
      throw new Error('resolve options not captured');
    }

    getQueriesDataMock.mockReturnValueOnce([['k1', { pages: [] }]]);
    const context = await opts.onMutate?.({ threadId: 't1' });

    opts.onError?.(new AccountChangedError(), { threadId: 't1' }, context);
    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(announceForA11y).not.toHaveBeenCalled();
  });

  it('does not reconcile page one after a successful resolve', async () => {
    useResolveThreadMutation();
    const opts = lastCapturedOptions;
    if (!opts) {
      throw new Error('resolve options not captured');
    }

    getQueriesDataMock.mockReturnValueOnce([['k1', { pages: [] }]]);
    const context = await opts.onMutate?.({ threadId: 't1' });
    await opts.onSuccess?.(undefined, { threadId: 't1' }, context);
    expect(setQueriesDataMock).toHaveBeenCalledTimes(2);
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
  });
});

describe('useResolveThreadMutation / useUnresolveThreadMutation (s6 provider arms)', () => {
  beforeEach(() => {
    resetMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('gitlab: resolves by discussion id with the ledger key and instance-scoped fingerprint', async () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    providerResolveMutateMock.mockResolvedValueOnce({ done: true, replayed: false });
    useResolveThreadMutation(GITLAB_REF);

    await expect(lastCapturedOptions?.mutationFn?.({ threadId: 'd-1' })).resolves.toEqual({
      done: true,
      replayed: false,
    });
    expect(resolveMutateMock).not.toHaveBeenCalled();
    expect(providerResolveMutateMock).toHaveBeenCalledWith({
      ...GITLAB_IDENTITY,
      discussionId: 'd-1',
      operationKey: 'hoisted-op-key',
    });
    expect(hoistedKeys.getKey).toHaveBeenCalledWith(
      '{"resource":["gitlab","https://gl.example.com","group/sub/app",12],"threadId":"d-1"}'
    );
  });

  it('bitbucket: unresolves by thread id with the workspace-scoped fingerprint', async () => {
    scopeOverride = { ref: BITBUCKET_REF, organizationId: 'org-9' };
    providerUnresolveMutateMock.mockResolvedValueOnce({ done: true, replayed: false });
    useUnresolveThreadMutation(BITBUCKET_REF);

    await lastCapturedOptions?.mutationFn?.({ threadId: 'c-9' });
    expect(providerUnresolveMutateMock).toHaveBeenCalledWith({
      ...BITBUCKET_IDENTITY,
      threadId: 'c-9',
      operationKey: 'hoisted-op-key',
    });
    expect(hoistedKeys.getKey).toHaveBeenCalledWith(
      '{"resource":["bitbucket","acme","widgets",77],"threadId":"c-9"}'
    );
  });

  it('optimistically flips the provider-shaped cache (resolved, not isResolved) and rolls back on failure', async () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    providerResolveMutateMock.mockRejectedValueOnce(new Error('boom'));
    useResolveThreadMutation(GITLAB_REF);
    const opts = lastCapturedOptions;
    if (!opts) {
      throw new Error('resolve options not captured');
    }

    const cached = {
      pages: [
        {
          threads: [
            { threadId: 'd-1', resolved: false },
            { threadId: 'd-2', resolved: false },
          ],
          nextCursor: null,
        },
      ],
    };
    getQueriesDataMock.mockReturnValueOnce([['k1', cached]]);
    const context = await opts.onMutate?.({ threadId: 'd-1' });

    const updater = setQueriesDataMock.mock.calls[0]?.[1] as (old: unknown) => typeof cached;
    expect(updater(cached).pages[0]?.threads).toEqual([
      { threadId: 'd-1', resolved: true },
      { threadId: 'd-2', resolved: false },
    ]);

    setQueryDataMock.mockClear();
    await expect(opts.mutationFn?.({ threadId: 'd-1' })).rejects.toBeInstanceOf(Error);
    opts.onError?.(new Error('boom'), { threadId: 'd-1' }, context);
    expect(setQueryDataMock).toHaveBeenCalledWith('k1', cached);
    expect(toastErrorMock).toHaveBeenCalledWith('boom');
    expect(announceForA11y).toHaveBeenCalledWith('boom');
  });

  it('successful provider resolve keeps the optimistic cache without reconciling page one', async () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    useResolveThreadMutation(GITLAB_REF);
    const opts = lastCapturedOptions;
    if (!opts) {
      throw new Error('resolve options not captured');
    }

    getQueriesDataMock.mockReturnValueOnce([['k1', { pages: [] }]]);
    const context = await opts.onMutate?.({ threadId: 'd-1' });
    await opts.onSuccess?.(undefined, { threadId: 'd-1' }, context);

    expect(setQueriesDataMock).toHaveBeenCalledTimes(2);
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
  });

  it('maps a duplicate resolve onto the resolution copy, never the reply copy', async () => {
    // `operation_in_progress` means the user repeated the resolve/unresolve;
    // the toast must name that thread action rather than "Could not reply".
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    providerResolveMutateMock.mockRejectedValueOnce(new Error(OPERATION_IN_PROGRESS_MESSAGE));
    useResolveThreadMutation(GITLAB_REF);

    await expect(lastCapturedOptions?.mutationFn?.({ threadId: 'd-1' })).rejects.toMatchObject({
      message: 'Could not complete this action.',
    });
  });
});

describe('applyProviderResolveToggle (s6 optimistic reducer)', () => {
  it('flips only the matching thread across every cached page', () => {
    const pages = {
      pages: [
        { threads: [{ threadId: 'a', resolved: false }], nextCursor: 'p2' },
        {
          threads: [
            { threadId: 'b', resolved: false },
            { threadId: 'c', resolved: true },
          ],
          nextCursor: null,
        },
      ],
    };
    const next = applyProviderResolveToggle(pages, 'b', true);
    expect(next?.pages[0]?.threads).toEqual([{ threadId: 'a', resolved: false }]);
    expect(next?.pages[1]?.threads).toEqual([
      { threadId: 'b', resolved: true },
      { threadId: 'c', resolved: true },
    ]);
  });

  it('passes an undefined cache through untouched', () => {
    expect(applyProviderResolveToggle(undefined, 'b', true)).toBeUndefined();
  });
});

describe('useUnresolveThreadMutation (generation guard + chainSave)', () => {
  beforeEach(() => {
    resetMocks();
  });

  it('wraps the tRPC call in chainSave keyed by threadId and adds no scope.id', async () => {
    unresolveMutateMock.mockResolvedValue({ threadId: 't1', isResolved: false });
    useUnresolveThreadMutation();
    const opts = lastCapturedOptions;
    if (!opts) {
      throw new Error('unresolve options not captured');
    }

    await opts.mutationFn?.({ threadId: 't1' });
    expect(unresolveMutateMock).toHaveBeenCalledWith({ threadId: 't1' });
    expect(opts.scope).toBeUndefined();
  });

  it('a failing latest unresolve rolls back its snapshot and toasts', async () => {
    useUnresolveThreadMutation();
    const opts = lastCapturedOptions;
    if (!opts) {
      throw new Error('unresolve options not captured');
    }

    getQueriesDataMock.mockReturnValueOnce([['k1', { pages: [] }]]);
    const context = await opts.onMutate?.({ threadId: 't1' });

    setQueryDataMock.mockClear();
    opts.onError?.(new Error('boom'), { threadId: 't1' }, context);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith('boom');
    expect(announceForA11y).toHaveBeenCalledWith('boom');
  });
});

describe('useAddReactionMutation (generation guard + scope.id)', () => {
  beforeEach(() => {
    resetMocks();
  });

  it('scopes the mutation per thread from the hook closure (rule 2)', () => {
    useAddReactionMutation('t1');
    expect(lastCapturedOptions?.scope).toEqual({ id: 'pr-thread:t1' });
  });

  it('does not reconcile page one after a successful reaction add', async () => {
    useAddReactionMutation('t1');
    const opts = lastCapturedOptions;
    if (!opts) {
      throw new Error('reaction options not captured');
    }

    getQueriesDataMock.mockReturnValueOnce([['k1', { pages: [] }]]);
    const context = await opts.onMutate?.({ commentNodeId: 'c1', content: 'THUMBS_UP' });
    await opts.onSuccess?.(undefined, { commentNodeId: 'c1', content: 'THUMBS_UP' }, context);
    expect(setQueriesDataMock).toHaveBeenCalledTimes(2);
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
  });

  it('a failing latest reaction rolls back its snapshot and toasts', async () => {
    useAddReactionMutation('t1');
    const opts = lastCapturedOptions;
    if (!opts) {
      throw new Error('reaction options not captured');
    }

    getQueriesDataMock.mockReturnValueOnce([['k1', { pages: [] }]]);
    const context = await opts.onMutate?.({ commentNodeId: 'c1', content: 'THUMBS_UP' });

    setQueryDataMock.mockClear();
    opts.onError?.(new Error('boom'), { commentNodeId: 'c1', content: 'THUMBS_UP' }, context);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith('boom');
    expect(announceForA11y).toHaveBeenCalledWith('boom');
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'listReviewThreads'],
      refetchType: 'none',
    });
  });
});

describe('useRemoveReactionMutation (generation guard + scope.id)', () => {
  beforeEach(() => {
    resetMocks();
  });

  it('scopes the mutation per thread from the hook closure (rule 2)', () => {
    useRemoveReactionMutation('t1');
    expect(lastCapturedOptions?.scope).toEqual({ id: 'pr-thread:t1' });
  });

  it('does not reconcile page one after a successful reaction removal', async () => {
    useRemoveReactionMutation('t1');
    const opts = lastCapturedOptions;
    if (!opts) {
      throw new Error('reaction options not captured');
    }

    getQueriesDataMock.mockReturnValueOnce([['k1', { pages: [] }]]);
    const context = await opts.onMutate?.({ commentNodeId: 'c1', content: 'THUMBS_UP' });
    await opts.onSuccess?.(undefined, { commentNodeId: 'c1', content: 'THUMBS_UP' }, context);
    expect(setQueriesDataMock).toHaveBeenCalledTimes(2);
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
  });

  it('a failing latest reaction removal rolls back its snapshot and toasts', async () => {
    useRemoveReactionMutation('t1');
    const opts = lastCapturedOptions;
    if (!opts) {
      throw new Error('reaction options not captured');
    }

    getQueriesDataMock.mockReturnValueOnce([['k1', { pages: [] }]]);
    const context = await opts.onMutate?.({ commentNodeId: 'c1', content: 'THUMBS_UP' });

    setQueryDataMock.mockClear();
    opts.onError?.(new Error('boom'), { commentNodeId: 'c1', content: 'THUMBS_UP' }, context);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith('boom');
    expect(announceForA11y).toHaveBeenCalledWith('boom');
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'listReviewThreads'],
      refetchType: 'none',
    });
  });
});

describe('scope.id network serialization (real MutationCache)', () => {
  it('starts the second same-scope mutationFn only after the first settles', async () => {
    const { MutationCache, QueryClient } =
      await vi.importActual<typeof ReactQuery>('@tanstack/react-query');
    const cache = new MutationCache();
    const client = new QueryClient({ mutationCache: cache });
    const order: string[] = [];
    const gate = Promise.withResolvers<null>();

    const first = cache.build(client, {
      mutationFn: async () => {
        order.push('first-start');
        await gate.promise;
        order.push('first-end');
        return 'first';
      },
      scope: { id: 'pr-thread:t1' },
    });
    const second = cache.build(client, {
      // eslint-disable-next-line require-await, typescript-eslint/require-await -- MutationFunction requires a Promise return
      mutationFn: async () => {
        order.push('second-start');
        return 'second';
      },
      scope: { id: 'pr-thread:t1' },
    });

    const p1 = first.execute({});
    const p2 = second.execute({});
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['first-start']);

    gate.resolve(null);
    await Promise.all([p1, p2]);
    expect(order).toEqual(['first-start', 'first-end', 'second-start']);
  });
});

describe('discussion cache reconcile (real QueryClient)', () => {
  const GITHUB_REF: ProviderPrRef = {
    platform: 'github',
    owner: 'octocat',
    repo: 'hello',
    number: 1,
  };
  const THREADS_KEY = [
    'githubPrReview',
    'listReviewThreads',
    { owner: 'octocat', repo: 'hello', number: 1 },
  ] as const;

  beforeEach(() => {
    resetMocks();
  });

  async function mountRetainedThreads(calls: number[]) {
    const { QueryClient, InfiniteQueryObserver } =
      await vi.importActual<typeof ReactQuery>('@tanstack/react-query');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClientOverride = client;
    const observer = new InfiniteQueryObserver(client, {
      queryKey: THREADS_KEY,
      queryFn: ({ pageParam }: { pageParam: number }) => {
        calls.push(pageParam);
        return { items: [`p${pageParam}`] };
      },
      initialPageParam: 0,
      getNextPageParam: (_lastPage: unknown, _pages: unknown[], lastPageParam: number) =>
        lastPageParam + 1,
      maxPages: 5,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await observer.refetch();
    await observer.fetchNextPage();
    await observer.fetchNextPage();
    return { client, observer, unsubscribe };
  }

  it('refreshes only page one of retained thread pages on success', async () => {
    const calls: number[] = [];
    const { client, observer, unsubscribe } = await mountRetainedThreads(calls);
    expect(observer.getCurrentResult().data?.pages).toHaveLength(3);
    calls.length = 0;

    useReplyToCommentMutation(GITHUB_REF);
    await lastCapturedOptions?.onSuccess?.();

    await vi.waitFor(() => {
      expect(observer.getCurrentResult().data?.pages).toHaveLength(1);
    });
    expect(calls).toEqual([0]);

    unsubscribe();
    client.clear();
  });

  it('reconciles only page one of retained thread pages when the mutation fails', async () => {
    const calls: number[] = [];
    const { client, observer, unsubscribe } = await mountRetainedThreads(calls);
    calls.length = 0;

    const opts = captureOptions(() => useReplyToCommentMutation(GITHUB_REF));
    expect('onSettled' in opts).toBe(false);
    opts.onError?.(new Error('boom'));

    await vi.waitFor(() => {
      expect(observer.getCurrentResult().data?.pages).toHaveLength(1);
    });
    expect(calls).toEqual([0]);

    unsubscribe();
    client.clear();
  });

  it('keeps retained thread pages and fetches nothing on successful optimistic mutations', async () => {
    const { QueryClient, InfiniteQueryObserver } =
      await vi.importActual<typeof ReactQuery>('@tanstack/react-query');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClientOverride = client;
    const calls: number[] = [];
    const observer = new InfiniteQueryObserver(client, {
      queryKey: THREADS_KEY,
      queryFn: ({ pageParam }: { pageParam: number }) => {
        calls.push(pageParam);
        return {
          threads: [
            {
              threadId: 't1',
              isResolved: false,
              comments: [
                {
                  nodeId: 'c1',
                  reactions: [{ content: 'THUMBS_UP', count: 0, viewerHasReacted: false }],
                },
              ],
            },
          ],
        };
      },
      initialPageParam: 0,
      getNextPageParam: (_lastPage: unknown, _pages: unknown[], lastPageParam: number) =>
        lastPageParam + 1,
      maxPages: 5,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await observer.refetch();
    await observer.fetchNextPage();
    await observer.fetchNextPage();
    expect(observer.getCurrentResult().data?.pages).toHaveLength(3);
    calls.length = 0;

    const resolveOpts = captureOptions(() => useResolveThreadMutation(GITHUB_REF));
    const resolveContext = await resolveOpts.onMutate?.({ threadId: 't1' });
    await resolveOpts.onSuccess?.(undefined, { threadId: 't1' }, resolveContext);

    const reactionOpts = captureOptions(() => useAddReactionMutation('t1', GITHUB_REF));
    const reactionContext = await reactionOpts.onMutate?.({
      commentNodeId: 'c1',
      content: 'THUMBS_UP',
    });
    await reactionOpts.onSuccess?.(
      undefined,
      { commentNodeId: 'c1', content: 'THUMBS_UP' },
      reactionContext
    );

    await Promise.resolve();
    expect(calls).toEqual([]);
    expect(observer.getCurrentResult().data?.pages).toHaveLength(3);
    const firstPage = observer.getCurrentResult().data?.pages[0] as
      | {
          threads: { isResolved: boolean }[];
        }
      | undefined;
    expect(firstPage?.threads[0]?.isResolved).toBe(true);

    unsubscribe();
    client.clear();
  });

  it('re-asserts a successful resolve after a concurrent page-one refetch overwrote it', async () => {
    const { QueryClient, InfiniteQueryObserver } =
      await vi.importActual<typeof ReactQuery>('@tanstack/react-query');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClientOverride = client;
    const calls: number[] = [];
    const observer = new InfiniteQueryObserver(client, {
      queryKey: THREADS_KEY,
      queryFn: ({ pageParam }: { pageParam: number }) => {
        calls.push(pageParam);
        return { threads: [{ threadId: 't1', isResolved: false, comments: [] }] };
      },
      initialPageParam: 0,
      getNextPageParam: () => null,
      maxPages: 5,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await observer.refetch();
    calls.length = 0;

    const opts = captureOptions(() => useResolveThreadMutation(GITHUB_REF));
    const context = await opts.onMutate?.({ threadId: 't1' });
    const firstThread = () =>
      observer.getCurrentResult().data?.pages[0] as
        | { threads: { isResolved: boolean }[] }
        | undefined;
    expect(firstThread()?.threads[0]?.isResolved).toBe(true);

    // A reply reconcile / pull-to-refresh delivers the stale pre-mutation server page.
    await observer.refetch();
    await opts.onSuccess?.(undefined, { threadId: 't1' }, context);

    expect(firstThread()?.threads[0]?.isResolved).toBe(true);
    expect(calls).toEqual([0]);

    unsubscribe();
    client.clear();
  });

  it('re-asserts successful reaction add and remove over a concurrent page-one refetch', async () => {
    const { QueryClient, InfiniteQueryObserver } =
      await vi.importActual<typeof ReactQuery>('@tanstack/react-query');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClientOverride = client;
    let viewerHasReacted = false;
    let count = 0;
    const calls: number[] = [];
    const observer = new InfiniteQueryObserver(client, {
      queryKey: THREADS_KEY,
      queryFn: ({ pageParam }: { pageParam: number }) => {
        calls.push(pageParam);
        return {
          threads: [
            {
              threadId: 't1',
              isResolved: false,
              comments: [
                {
                  nodeId: 'c1',
                  reactions: [{ content: 'THUMBS_UP', count, viewerHasReacted }],
                },
              ],
            },
          ],
        };
      },
      initialPageParam: 0,
      getNextPageParam: () => null,
      maxPages: 5,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await observer.refetch();
    calls.length = 0;
    const reaction = () => {
      const firstPage = observer.getCurrentResult().data?.pages[0] as
        | {
            threads: {
              comments: { reactions: { count: number; viewerHasReacted: boolean }[] }[];
            }[];
          }
        | undefined;
      return firstPage?.threads[0]?.comments[0]?.reactions[0];
    };

    const addOpts = captureOptions(() => useAddReactionMutation('t1', GITHUB_REF));
    const addContext = await addOpts.onMutate?.({ commentNodeId: 'c1', content: 'THUMBS_UP' });
    await observer.refetch();
    expect(reaction()).toEqual({ content: 'THUMBS_UP', count: 0, viewerHasReacted: false });
    await addOpts.onSuccess?.(undefined, { commentNodeId: 'c1', content: 'THUMBS_UP' }, addContext);
    expect(reaction()).toEqual({ content: 'THUMBS_UP', count: 1, viewerHasReacted: true });

    viewerHasReacted = true;
    count = 1;
    await observer.refetch();
    const removeOpts = captureOptions(() => useRemoveReactionMutation('t1', GITHUB_REF));
    const removeContext = await removeOpts.onMutate?.({
      commentNodeId: 'c1',
      content: 'THUMBS_UP',
    });
    await observer.refetch();
    expect(reaction()).toEqual({ content: 'THUMBS_UP', count: 1, viewerHasReacted: true });
    await removeOpts.onSuccess?.(
      undefined,
      { commentNodeId: 'c1', content: 'THUMBS_UP' },
      removeContext
    );
    expect(reaction()).toEqual({ content: 'THUMBS_UP', count: 0, viewerHasReacted: false });

    // Only the two explicit stale refetches ran; no success-time page-one refetch.
    expect(calls).toEqual([0, 0, 0]);

    unsubscribe();
    client.clear();
  });

  it('a stale successful resolve does not overwrite a newer unresolve on the same thread', async () => {
    const { QueryClient, InfiniteQueryObserver } =
      await vi.importActual<typeof ReactQuery>('@tanstack/react-query');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClientOverride = client;
    const observer = new InfiniteQueryObserver(client, {
      queryKey: THREADS_KEY,
      queryFn: () => ({ threads: [{ threadId: 't1', isResolved: false, comments: [] }] }),
      initialPageParam: 0,
      getNextPageParam: () => null,
      maxPages: 5,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await observer.refetch();
    const resolved = () =>
      (
        observer.getCurrentResult().data?.pages[0] as
          | { threads: { isResolved: boolean }[] }
          | undefined
      )?.threads[0]?.isResolved;

    const resolveOpts = captureOptions(() => useResolveThreadMutation(GITHUB_REF));
    const resolveContext = await resolveOpts.onMutate?.({ threadId: 't1' });
    const unresolveOpts = captureOptions(() => useUnresolveThreadMutation(GITHUB_REF));
    const unresolveContext = await unresolveOpts.onMutate?.({ threadId: 't1' });
    expect(resolved()).toBe(false);

    await resolveOpts.onSuccess?.(undefined, { threadId: 't1' }, resolveContext);
    expect(resolved()).toBe(false);

    await unresolveOpts.onSuccess?.(undefined, { threadId: 't1' }, unresolveContext);
    expect(resolved()).toBe(false);

    unsubscribe();
    client.clear();
  });

  it('re-asserts a successful mutation after a newer mutation on another thread starts', async () => {
    const { QueryClient, InfiniteQueryObserver } =
      await vi.importActual<typeof ReactQuery>('@tanstack/react-query');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClientOverride = client;
    const observer = new InfiniteQueryObserver(client, {
      queryKey: THREADS_KEY,
      queryFn: () => ({
        threads: [
          { threadId: 't1', isResolved: false, comments: [] },
          { threadId: 't2', isResolved: false, comments: [] },
        ],
      }),
      initialPageParam: 0,
      getNextPageParam: () => null,
      maxPages: 5,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await observer.refetch();
    const resolved = (threadId: string) =>
      (
        observer.getCurrentResult().data?.pages[0] as
          | { threads: { threadId: string; isResolved: boolean }[] }
          | undefined
      )?.threads.find(thread => thread.threadId === threadId)?.isResolved;

    const firstOpts = captureOptions(() => useResolveThreadMutation(GITHUB_REF));
    const firstContext = await firstOpts.onMutate?.({ threadId: 't1' });
    const secondOpts = captureOptions(() => useResolveThreadMutation(GITHUB_REF));
    const secondContext = await secondOpts.onMutate?.({ threadId: 't2' });
    await observer.refetch();
    expect(resolved('t1')).toBe(false);
    expect(resolved('t2')).toBe(false);

    await firstOpts.onSuccess?.(undefined, { threadId: 't1' }, firstContext);
    expect(resolved('t1')).toBe(true);
    expect(resolved('t2')).toBe(false);

    await secondOpts.onSuccess?.(undefined, { threadId: 't2' }, secondContext);
    expect(resolved('t2')).toBe(true);

    unsubscribe();
    client.clear();
  });

  it('a stale successful reaction does not overwrite a newer reaction on the same comment', async () => {
    const { QueryClient, InfiniteQueryObserver } =
      await vi.importActual<typeof ReactQuery>('@tanstack/react-query');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClientOverride = client;
    const observer = new InfiniteQueryObserver(client, {
      queryKey: THREADS_KEY,
      queryFn: () => ({
        threads: [
          {
            threadId: 't1',
            isResolved: false,
            comments: [
              {
                nodeId: 'c1',
                reactions: [{ content: 'THUMBS_UP', count: 2, viewerHasReacted: false }],
              },
            ],
          },
        ],
      }),
      initialPageParam: 0,
      getNextPageParam: () => null,
      maxPages: 5,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await observer.refetch();
    const reaction = () =>
      (
        observer.getCurrentResult().data?.pages[0] as
          | {
              threads: {
                comments: { reactions: { count: number; viewerHasReacted: boolean }[] }[];
              }[];
            }
          | undefined
      )?.threads[0]?.comments[0]?.reactions[0];

    const addOpts = captureOptions(() => useAddReactionMutation('t1', GITHUB_REF));
    const addContext = await addOpts.onMutate?.({ commentNodeId: 'c1', content: 'THUMBS_UP' });
    const removeOpts = captureOptions(() => useRemoveReactionMutation('t1', GITHUB_REF));
    const removeContext = await removeOpts.onMutate?.({
      commentNodeId: 'c1',
      content: 'THUMBS_UP',
    });
    expect(reaction()).toEqual({ content: 'THUMBS_UP', count: 2, viewerHasReacted: false });

    await addOpts.onSuccess?.(undefined, { commentNodeId: 'c1', content: 'THUMBS_UP' }, addContext);
    expect(reaction()).toEqual({ content: 'THUMBS_UP', count: 2, viewerHasReacted: false });

    await removeOpts.onSuccess?.(
      undefined,
      { commentNodeId: 'c1', content: 'THUMBS_UP' },
      removeContext
    );
    expect(reaction()).toEqual({ content: 'THUMBS_UP', count: 2, viewerHasReacted: false });

    unsubscribe();
    client.clear();
  });

  it('a stale successful reaction removal does not overwrite a newer add on the same comment', async () => {
    const { QueryClient, InfiniteQueryObserver } =
      await vi.importActual<typeof ReactQuery>('@tanstack/react-query');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClientOverride = client;
    const observer = new InfiniteQueryObserver(client, {
      queryKey: THREADS_KEY,
      queryFn: () => ({
        threads: [
          {
            threadId: 't1',
            isResolved: false,
            comments: [
              {
                nodeId: 'c1',
                reactions: [{ content: 'THUMBS_UP', count: 3, viewerHasReacted: true }],
              },
            ],
          },
        ],
      }),
      initialPageParam: 0,
      getNextPageParam: () => null,
      maxPages: 5,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await observer.refetch();
    const reaction = () =>
      (
        observer.getCurrentResult().data?.pages[0] as
          | {
              threads: {
                comments: { reactions: { count: number; viewerHasReacted: boolean }[] }[];
              }[];
            }
          | undefined
      )?.threads[0]?.comments[0]?.reactions[0];

    const removeOpts = captureOptions(() => useRemoveReactionMutation('t1', GITHUB_REF));
    const removeContext = await removeOpts.onMutate?.({
      commentNodeId: 'c1',
      content: 'THUMBS_UP',
    });
    const addOpts = captureOptions(() => useAddReactionMutation('t1', GITHUB_REF));
    const addContext = await addOpts.onMutate?.({ commentNodeId: 'c1', content: 'THUMBS_UP' });
    expect(reaction()).toEqual({ content: 'THUMBS_UP', count: 3, viewerHasReacted: true });

    await removeOpts.onSuccess?.(
      undefined,
      { commentNodeId: 'c1', content: 'THUMBS_UP' },
      removeContext
    );
    expect(reaction()).toEqual({ content: 'THUMBS_UP', count: 3, viewerHasReacted: true });

    await addOpts.onSuccess?.(undefined, { commentNodeId: 'c1', content: 'THUMBS_UP' }, addContext);
    expect(reaction()).toEqual({ content: 'THUMBS_UP', count: 3, viewerHasReacted: true });

    unsubscribe();
    client.clear();
  });

  it('cancels an in-flight stale refetch on success and re-reconciles committed content', async () => {
    const { QueryClient, InfiniteQueryObserver } =
      await vi.importActual<typeof ReactQuery>('@tanstack/react-query');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClientOverride = client;
    type ThreadPage = {
      threads: { threadId: string; isResolved: boolean; comments: { nodeId: string }[] }[];
    };
    const calls: number[] = [];
    let serverResolved = false;
    let serverComments: { nodeId: string }[] = [];
    let deferNextFetch = false;
    const staleFetch: { resolve?: (page: ThreadPage) => void } = {};
    const observer = new InfiniteQueryObserver(client, {
      queryKey: THREADS_KEY,
      queryFn: ({ pageParam }: { pageParam: number }): ThreadPage | Promise<ThreadPage> => {
        calls.push(pageParam);
        if (deferNextFetch) {
          deferNextFetch = false;
          return new Promise<ThreadPage>(resolve => {
            staleFetch.resolve = resolve;
          });
        }
        return {
          threads: [{ threadId: 't1', isResolved: serverResolved, comments: serverComments }],
        };
      },
      initialPageParam: 0,
      getNextPageParam: () => null,
      maxPages: 5,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await observer.refetch();
    calls.length = 0;
    const firstThread = () =>
      (observer.getCurrentResult().data?.pages[0] as ThreadPage | undefined)?.threads[0];

    const opts = captureOptions(() => useResolveThreadMutation(GITHUB_REF));
    const context = await opts.onMutate?.({ threadId: 't1' });
    deferNextFetch = true;
    const staleRefetch = (async () => {
      try {
        await observer.refetch();
      } catch {
        // Cancellation may reject the stale refetch.
      }
    })();
    await vi.waitFor(() => {
      expect(staleFetch.resolve).toBeDefined();
    });

    serverResolved = true;
    serverComments = [{ nodeId: 'posted-comment' }];
    await opts.onSuccess?.(undefined, { threadId: 't1' }, context);

    await vi.waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    await vi.waitFor(() => {
      expect(firstThread()?.isResolved).toBe(true);
      expect(firstThread()?.comments).toEqual([{ nodeId: 'posted-comment' }]);
    });

    staleFetch.resolve?.({ threads: [{ threadId: 't1', isResolved: false, comments: [] }] });
    await staleRefetch;
    await Promise.resolve();
    expect(firstThread()?.isResolved).toBe(true);
    expect(firstThread()?.comments).toEqual([{ nodeId: 'posted-comment' }]);
    expect(calls).toEqual([0, 0]);

    unsubscribe();
    client.clear();
  });

  it('does not truncate retained pages when a load-more fetch is in flight on success', async () => {
    const { QueryClient, InfiniteQueryObserver } =
      await vi.importActual<typeof ReactQuery>('@tanstack/react-query');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClientOverride = client;
    type ThreadPage = {
      threads: { threadId: string; isResolved: boolean; comments: { nodeId: string }[] }[];
    };
    const calls: number[] = [];
    let deferNextFetch = false;
    const deferred: { resolve?: (page: ThreadPage) => void } = {};
    const observer = new InfiniteQueryObserver(client, {
      queryKey: THREADS_KEY,
      queryFn: ({ pageParam }: { pageParam: number }): ThreadPage | Promise<ThreadPage> => {
        calls.push(pageParam);
        if (deferNextFetch) {
          deferNextFetch = false;
          return new Promise<ThreadPage>(resolve => {
            deferred.resolve = resolve;
          });
        }
        return {
          threads: [
            {
              threadId: `t${pageParam + 1}`,
              isResolved: false,
              comments: [{ nodeId: `c${pageParam}` }],
            },
          ],
        };
      },
      initialPageParam: 0,
      getNextPageParam: (_lastPage: unknown, _pages: unknown[], lastPageParam: number) =>
        lastPageParam + 1,
      maxPages: 5,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await observer.refetch();
    await observer.fetchNextPage();
    expect(observer.getCurrentResult().data?.pages).toHaveLength(2);
    calls.length = 0;

    const opts = captureOptions(() => useResolveThreadMutation(GITHUB_REF));
    const context = await opts.onMutate?.({ threadId: 't1' });
    deferNextFetch = true;
    const loadMore = (async () => {
      try {
        await observer.fetchNextPage();
      } catch {
        // Cancellation may reject the stale load-more fetch.
      }
    })();
    await vi.waitFor(() => {
      expect(deferred.resolve).toBeDefined();
    });
    await opts.onSuccess?.(undefined, { threadId: 't1' }, context);
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });

    expect(observer.getCurrentResult().data?.pages).toHaveLength(2);
    expect(calls).toEqual([2]);
    const firstThread = () =>
      (observer.getCurrentResult().data?.pages[0] as ThreadPage | undefined)?.threads[0];
    expect(firstThread()?.isResolved).toBe(true);

    deferred.resolve?.({ threads: [{ threadId: 't3', isResolved: false, comments: [] }] });
    await loadMore;
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    expect(observer.getCurrentResult().data?.pages).toHaveLength(2);
    expect(calls).toEqual([2]);
    unsubscribe();
    client.clear();
  });

  it('does not truncate retained pages when a multi-page background refetch is in flight on success', async () => {
    const { QueryClient, InfiniteQueryObserver } =
      await vi.importActual<typeof ReactQuery>('@tanstack/react-query');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClientOverride = client;
    type ThreadPage = {
      threads: { threadId: string; isResolved: boolean; comments: { nodeId: string }[] }[];
    };
    const calls: number[] = [];
    let deferNextFetch = false;
    const deferred: { resolve?: (page: ThreadPage) => void } = {};
    const observer = new InfiniteQueryObserver(client, {
      queryKey: THREADS_KEY,
      queryFn: ({ pageParam }: { pageParam: number }): ThreadPage | Promise<ThreadPage> => {
        calls.push(pageParam);
        if (deferNextFetch) {
          deferNextFetch = false;
          return new Promise<ThreadPage>(resolve => {
            deferred.resolve = resolve;
          });
        }
        return {
          threads: [
            {
              threadId: `t${pageParam + 1}`,
              isResolved: false,
              comments: [{ nodeId: `c${pageParam}` }],
            },
          ],
        };
      },
      initialPageParam: 0,
      getNextPageParam: (_lastPage: unknown, _pages: unknown[], lastPageParam: number) =>
        lastPageParam + 1,
      maxPages: 5,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await observer.refetch();
    await observer.fetchNextPage();
    await observer.fetchNextPage();
    expect(observer.getCurrentResult().data?.pages).toHaveLength(3);
    calls.length = 0;

    const opts = captureOptions(() => useResolveThreadMutation(GITHUB_REF));
    const context = await opts.onMutate?.({ threadId: 't1' });
    deferNextFetch = true;
    const refetch = (async () => {
      try {
        await observer.refetch();
      } catch {
        // Cancellation may reject the stale refetch.
      }
    })();
    await vi.waitFor(() => {
      expect(deferred.resolve).toBeDefined();
    });
    await opts.onSuccess?.(undefined, { threadId: 't1' }, context);
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });

    expect(observer.getCurrentResult().data?.pages).toHaveLength(3);
    expect(calls).toEqual([0]);
    const firstThread = () =>
      (observer.getCurrentResult().data?.pages[0] as ThreadPage | undefined)?.threads[0];
    expect(firstThread()?.isResolved).toBe(true);

    deferred.resolve?.({
      threads: [{ threadId: 't1', isResolved: false, comments: [{ nodeId: 'stale' }] }],
    });
    await refetch;
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    expect(firstThread()?.isResolved).toBe(true);
    expect(observer.getCurrentResult().data?.pages).toHaveLength(3);
    unsubscribe();
    client.clear();
  });

  it('replays an in-flight page-one reconcile over retained pages so committed content is kept', async () => {
    const { QueryClient, InfiniteQueryObserver } =
      await vi.importActual<typeof ReactQuery>('@tanstack/react-query');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClientOverride = client;
    type ThreadPage = {
      threads: { threadId: string; isResolved: boolean; comments: { nodeId: string }[] }[];
    };
    const calls: number[] = [];
    let deferNextFetch = false;
    let serverResolved = false;
    let serverComments: { nodeId: string }[] = [];
    const staleReconcile: { resolve?: (page: ThreadPage) => void } = {};
    const observer = new InfiniteQueryObserver(client, {
      queryKey: THREADS_KEY,
      queryFn: ({ pageParam }: { pageParam: number }): ThreadPage | Promise<ThreadPage> => {
        calls.push(pageParam);
        if (deferNextFetch) {
          deferNextFetch = false;
          return new Promise<ThreadPage>(resolve => {
            staleReconcile.resolve = resolve;
          });
        }
        return {
          threads: [
            { threadId: `t${pageParam + 1}`, isResolved: serverResolved, comments: serverComments },
          ],
        };
      },
      initialPageParam: 0,
      getNextPageParam: (_lastPage: unknown, _pages: unknown[], lastPageParam: number) =>
        lastPageParam + 1,
      maxPages: 5,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await observer.refetch();
    await observer.fetchNextPage();
    expect(observer.getCurrentResult().data?.pages).toHaveLength(2);
    calls.length = 0;

    const opts = captureOptions(() => useResolveThreadMutation(GITHUB_REF));
    const context = await opts.onMutate?.({ threadId: 't1' });
    deferNextFetch = true;
    const reconcile = reconcileFirstPage(client, THREADS_KEY);
    await vi.waitFor(() => {
      expect(staleReconcile.resolve).toBeDefined();
    });

    serverResolved = true;
    serverComments = [{ nodeId: 'committed' }];
    await opts.onSuccess?.(undefined, { threadId: 't1' }, context);
    await vi.waitFor(() => {
      expect(calls).toEqual([0, 0]);
    });
    await vi.waitFor(() => {
      const firstThread = (observer.getCurrentResult().data?.pages[0] as ThreadPage | undefined)
        ?.threads[0];
      expect(firstThread?.isResolved).toBe(true);
      expect(firstThread?.comments).toEqual([{ nodeId: 'committed' }]);
    });

    staleReconcile.resolve?.({
      threads: [{ threadId: 't1', isResolved: false, comments: [] }],
    });
    await reconcile;
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    const firstThread = (observer.getCurrentResult().data?.pages[0] as ThreadPage | undefined)
      ?.threads[0];
    expect(firstThread?.isResolved).toBe(true);
    expect(firstThread?.comments).toEqual([{ nodeId: 'committed' }]);
    expect(calls).toEqual([0, 0]);

    unsubscribe();
    client.clear();
  });
});

describe('scoped discussion cache keys', () => {
  const GITHUB_REF: ProviderPrRef = {
    platform: 'github',
    owner: 'octocat',
    repo: 'hello',
    number: 1,
  };
  const GITHUB_OTHER_REF: ProviderPrRef = {
    platform: 'github',
    owner: 'octocat',
    repo: 'hello',
    number: 2,
  };
  const GITHUB_FILTER = {
    queryKey: [
      'githubPrReview',
      'listReviewThreads',
      { owner: 'octocat', repo: 'hello', number: 1 },
    ],
  };

  beforeEach(() => {
    resetMocks();
  });

  it('scopes GitHub resolve cache operations to the active PR without invalidating on success', async () => {
    const opts = captureOptions(() => useResolveThreadMutation(GITHUB_REF));
    getQueriesDataMock.mockReturnValueOnce([['k1', { pages: [] }]]);

    const context = await opts.onMutate?.({ threadId: 't1' });
    await opts.onSuccess?.(undefined, { threadId: 't1' }, context);

    expect(cancelQueriesMock).toHaveBeenCalledWith(GITHUB_FILTER);
    expect(getQueriesDataMock).toHaveBeenCalledWith(GITHUB_FILTER);
    expect(setQueriesDataMock.mock.calls[0]?.[0]).toEqual(GITHUB_FILTER);
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
  });

  it('scopes GitHub reaction cache operations from the live provider scope when no ref is passed', async () => {
    scopeOverride = { ref: GITHUB_REF, organizationId: null };
    const opts = captureOptions(() => useAddReactionMutation('t1'));
    getQueriesDataMock.mockReturnValueOnce([['k1', { pages: [] }]]);

    const context = await opts.onMutate?.({ commentNodeId: 'c1', content: 'THUMBS_UP' });
    await opts.onSuccess?.(undefined, { commentNodeId: 'c1', content: 'THUMBS_UP' }, context);

    expect(cancelQueriesMock).toHaveBeenCalledWith(GITHUB_FILTER);
    expect(getQueriesDataMock).toHaveBeenCalledWith(GITHUB_FILTER);
    expect(setQueriesDataMock.mock.calls[0]?.[0]).toEqual(GITHUB_FILTER);
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
  });

  it('scopes GitHub reaction cache operations to the active PR without invalidating on success', async () => {
    const addOpts = captureOptions(() => useAddReactionMutation('t1', GITHUB_REF));
    getQueriesDataMock.mockReturnValueOnce([['k1', { pages: [] }]]);

    const addContext = await addOpts.onMutate?.({ commentNodeId: 'c1', content: 'THUMBS_UP' });
    await addOpts.onSuccess?.(undefined, { commentNodeId: 'c1', content: 'THUMBS_UP' }, addContext);

    expect(cancelQueriesMock).toHaveBeenCalledWith(GITHUB_FILTER);
    expect(getQueriesDataMock).toHaveBeenCalledWith(GITHUB_FILTER);
    expect(setQueriesDataMock.mock.calls[0]?.[0]).toEqual(GITHUB_FILTER);
    expect(invalidateQueriesMock).not.toHaveBeenCalled();

    cancelQueriesMock.mockClear();
    getQueriesDataMock.mockClear();
    setQueriesDataMock.mockClear();
    invalidateQueriesMock.mockClear();

    const removeOpts = captureOptions(() => useRemoveReactionMutation('t1', GITHUB_REF));
    getQueriesDataMock.mockReturnValueOnce([['k1', { pages: [] }]]);

    const removeContext = await removeOpts.onMutate?.({
      commentNodeId: 'c1',
      content: 'THUMBS_UP',
    });
    await removeOpts.onSuccess?.(
      undefined,
      { commentNodeId: 'c1', content: 'THUMBS_UP' },
      removeContext
    );

    expect(cancelQueriesMock).toHaveBeenCalledWith(GITHUB_FILTER);
    expect(getQueriesDataMock).toHaveBeenCalledWith(GITHUB_FILTER);
    expect(setQueriesDataMock.mock.calls[0]?.[0]).toEqual(GITHUB_FILTER);
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
  });

  it('scopes GitLab cache operations to the active MR without invalidating on success', async () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    const filter = { queryKey: ['providerReview', 'listDiscussions', GITLAB_IDENTITY] };
    const opts = captureOptions(() => useResolveThreadMutation(GITLAB_REF));
    getQueriesDataMock.mockReturnValueOnce([['k1', { pages: [] }]]);

    const context = await opts.onMutate?.({ threadId: 'd-1' });
    await opts.onSuccess?.(undefined, { threadId: 'd-1' }, context);

    expect(cancelQueriesMock).toHaveBeenCalledWith(filter);
    expect(getQueriesDataMock).toHaveBeenCalledWith(filter);
    expect(setQueriesDataMock.mock.calls[0]?.[0]).toEqual(filter);
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
  });

  it('scopes Bitbucket invalidation to the active PR', async () => {
    scopeOverride = { ref: BITBUCKET_REF, organizationId: 'org-9' };
    useReplyToCommentMutation(BITBUCKET_REF);

    await lastCapturedOptions?.onSuccess?.();

    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['providerReview', 'listDiscussions', BITBUCKET_IDENTITY],
      refetchType: 'none',
    });
  });

  it('keeps one rollback generation for resolve and reaction on the same PR', async () => {
    const resolveOpts = captureOptions(() => useResolveThreadMutation(GITHUB_REF));
    const reactionOpts = captureOptions(() => useAddReactionMutation('t1', GITHUB_REF));
    getQueriesDataMock
      .mockReturnValueOnce([['k1', { pages: [] }]])
      .mockReturnValueOnce([['k2', { pages: [] }]]);

    const older = await resolveOpts.onMutate?.({ threadId: 't1' });
    const newer = await reactionOpts.onMutate?.({ commentNodeId: 'c1', content: 'THUMBS_UP' });

    setQueryDataMock.mockClear();
    resolveOpts.onError?.(new Error('boom'), { threadId: 't1' }, older);
    expect(setQueryDataMock).not.toHaveBeenCalled();

    reactionOpts.onError?.(new Error('boom'), { commentNodeId: 'c1', content: 'THUMBS_UP' }, newer);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
  });

  it('keeps rollback generations independent across unrelated PRs', async () => {
    const resolveOpts = captureOptions(() => useResolveThreadMutation(GITHUB_REF));
    const reactionOpts = captureOptions(() => useAddReactionMutation('t1', GITHUB_OTHER_REF));
    getQueriesDataMock
      .mockReturnValueOnce([['k1', { pages: [] }]])
      .mockReturnValueOnce([['k2', { pages: [] }]]);

    const older = await resolveOpts.onMutate?.({ threadId: 't1' });
    await reactionOpts.onMutate?.({ commentNodeId: 'c1', content: 'THUMBS_UP' });

    setQueryDataMock.mockClear();
    resolveOpts.onError?.(new Error('boom'), { threadId: 't1' }, older);
    expect(setQueryDataMock).toHaveBeenCalledWith('k1', { pages: [] });
  });
});
