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
  onSuccess?: () => void;
  onError?: (error: unknown, vars?: unknown, context?: unknown) => void;
  onSettled?: (data?: unknown, error?: unknown, vars?: unknown) => Promise<void> | void;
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

let queryClientOverride: ReactQuery.QueryClient | null = null;

vi.mock('@tanstack/react-query', () => ({
  useMutation: (opts: MutationOptions) => {
    lastCapturedOptions = opts;
    return { mutateAsync: vi.fn(), mutate: vi.fn() };
  },
  useQueryClient: () =>
    queryClientOverride ?? {
      invalidateQueries: (...args: unknown[]) => invalidateQueriesMock(...args),
      cancelQueries: (...args: unknown[]) => {
        cancelQueriesMock(...args);
      },
      getQueriesData: (...args: unknown[]) => getQueriesDataMock(...args),
      setQueriesData: (...args: unknown[]) => setQueriesDataMock(...args),
      setQueryData: (...args: unknown[]) => setQueryDataMock(...args),
    },
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    githubPrReview: {
      listReviewThreads: {
        pathFilter: () => ['githubPrReview', 'listReviewThreads'],
        infiniteQueryKey: (input: unknown) => ['githubPrReview', 'listReviewThreads', input],
      },
      addReaction: { mutationOptions: (opts: MutationOptions) => opts },
      removeReaction: { mutationOptions: (opts: MutationOptions) => opts },
    },
    providerReview: {
      listDiscussions: {
        pathFilter: () => ['providerReview', 'listDiscussions'],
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

const GITHUB_REF: ProviderPrRef = {
  platform: 'github',
  owner: 'octocat',
  repo: 'hello',
  number: 1,
};

const GITHUB_REF_B: ProviderPrRef = {
  platform: 'github',
  owner: 'octocat',
  repo: 'hello',
  number: 2,
};

const GITLAB_REF: ProviderPrRef = {
  platform: 'gitlab',
  projectPath: 'group/sub/app',
  mrIid: 12,
  instanceHint: 'https://gl.example.com',
};

const GITLAB_REF_B: ProviderPrRef = {
  platform: 'gitlab',
  projectPath: 'group/sub/app',
  mrIid: 13,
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
  });

  it('toasts the retryable reply copy for a generic failure, never the raw provider message', () => {
    // The raw GitHub access/install text is actionable to nobody; the toast
    // mirrors the inline retryable copy (uxs3 spot check, e6-offline-banner).
    useReplyToCommentMutation();
    lastCapturedOptions?.onError?.(new Error('boom'));
    expect(toastErrorMock).toHaveBeenCalledWith('Could not reply.');
  });

  it('onSettled invalidates the listReviewThreads cache', async () => {
    useReplyToCommentMutation();

    await lastCapturedOptions?.onSettled?.();

    expect(invalidateQueriesMock).toHaveBeenCalledWith(['githubPrReview', 'listReviewThreads']);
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

  it('onSettled invalidates the provider discussions cache', async () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    useReplyToCommentMutation(GITLAB_REF);

    await lastCapturedOptions?.onSettled?.();

    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['providerReview', 'listDiscussions', GITLAB_IDENTITY],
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

    lastCapturedOptions?.onError?.(thrown);
    expect(toastErrorMock).toHaveBeenCalledWith('Could not post comment.');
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

  it('onSettled never gates the mutation settle on the invalidation (offline-hang root)', () => {
    // Root cause of e6-offline-hang beyond the UI deadline: v5 dispatches a
    // mutation's terminal state only AFTER `onSettled` resolves, and a
    // blocked/offline network hangs the refetch `invalidateQueries` triggers.
    // The settle invalidation must therefore be fire-and-forget, or the
    // composer sits on an endless spinner with no inline error even after the
    // deadline rejects the write.
    invalidateQueriesMock.mockReturnValue(new Promise(() => undefined));
    useAddPrCommentMutation();

    const settled = lastCapturedOptions?.onSettled?.();

    // Returns synchronously — nothing for the mutation to await — while the
    // invalidation still fires in the background.
    expect(settled).toBeUndefined();
    expect(invalidateQueriesMock).toHaveBeenCalledWith(['githubPrReview', 'listReviewThreads']);
  });

  it('success announces the posted-comment copy for a11y', async () => {
    addCommentMutateMock.mockResolvedValueOnce({ id: 99 });
    useAddPrCommentMutation();

    await lastCapturedOptions?.mutationFn?.(ADD_COMMENT_INPUT);
    lastCapturedOptions?.onSuccess?.();

    expect(announceForA11y).toHaveBeenCalledWith('Comment posted');
  });

  it('toasts the retryable comment copy for a generic failure, never the raw provider message', () => {
    useAddPrCommentMutation();
    lastCapturedOptions?.onError?.(
      new Error('You do not have access to this repository. Install the Kilo GitHub App.')
    );
    expect(toastErrorMock).toHaveBeenCalledWith('Could not post comment.');
  });

  it('onSettled invalidates the listReviewThreads cache (the conversation comments query)', async () => {
    useAddPrCommentMutation();

    await lastCapturedOptions?.onSettled?.();

    expect(invalidateQueriesMock).toHaveBeenCalledWith(['githubPrReview', 'listReviewThreads']);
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

  it('onSettled invalidates the provider discussions cache', async () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    useAddPrCommentMutation(GITLAB_REF);

    await lastCapturedOptions?.onSettled?.();

    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['providerReview', 'listDiscussions', GITLAB_IDENTITY],
    });
  });

  it('success announces the posted-comment copy for a11y', async () => {
    scopeOverride = { ref: BITBUCKET_REF, organizationId: 'org-9' };
    providerAddCommentMutateMock.mockResolvedValueOnce({ done: true, replayed: false });
    useAddPrCommentMutation(BITBUCKET_REF);

    await lastCapturedOptions?.mutationFn?.(ADD_COMMENT_INPUT);
    lastCapturedOptions?.onSuccess?.();

    expect(announceForA11y).toHaveBeenCalledWith('Comment posted');
  });

  it('toasts the retryable comment copy for a generic provider failure', () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    useAddPrCommentMutation(GITLAB_REF);
    lastCapturedOptions?.onError?.(new Error('boom'));
    expect(toastErrorMock).toHaveBeenCalledWith('Could not post comment.');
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

    reactionOpts.onError?.(new Error('boom'), { commentNodeId: 'c1', content: 'THUMBS_UP' }, newer);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith('boom');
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
  });

  it('onSettled invalidates the provider discussions cache', async () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    useResolveThreadMutation(GITLAB_REF);

    await lastCapturedOptions?.onSettled?.();

    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['providerReview', 'listDiscussions', GITLAB_IDENTITY],
    });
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
  });
});

describe('PR-scoped discussion cache isolation', () => {
  const GITHUB_KEY = [
    'githubPrReview',
    'listReviewThreads',
    { owner: 'octocat', repo: 'hello', number: 1 },
  ];
  const GITHUB_KEY_B = [
    'githubPrReview',
    'listReviewThreads',
    { owner: 'octocat', repo: 'hello', number: 2 },
  ];

  beforeEach(() => {
    resetMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const GITHUB_FILTER = { queryKey: GITHUB_KEY };

  it('scopes GitHub resolve cache operations and invalidation to the active PR', async () => {
    useResolveThreadMutation(GITHUB_REF);
    const opts = lastCapturedOptions;
    if (!opts) {
      throw new Error('resolve options not captured');
    }

    await opts.onMutate?.({ threadId: 't1' });

    expect(cancelQueriesMock).toHaveBeenCalledWith(GITHUB_FILTER);
    expect(getQueriesDataMock).toHaveBeenCalledWith(GITHUB_FILTER);
    expect(setQueriesDataMock).toHaveBeenCalledWith(GITHUB_FILTER, expect.any(Function));

    await opts.onSettled?.();
    expect(invalidateQueriesMock).toHaveBeenCalledWith(GITHUB_FILTER);
  });

  it('updates and rolls back only the active PR entries, leaving another cached PR untouched', async () => {
    const { QueryClient } = await vi.importActual<typeof ReactQuery>('@tanstack/react-query');
    const client = new QueryClient();
    queryClientOverride = client;
    const dataA = {
      pages: [{ threads: [{ threadId: 't1', isResolved: false }], nextCursor: null }],
    };
    const dataB = {
      pages: [{ threads: [{ threadId: 't1', isResolved: false }], nextCursor: null }],
    };
    client.setQueryData(GITHUB_KEY, dataA);
    client.setQueryData(GITHUB_KEY_B, dataB);
    const cancelSpy = vi.spyOn(client, 'cancelQueries');
    const setQueryDataSpy = vi.spyOn(client, 'setQueryData');
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    useResolveThreadMutation(GITHUB_REF);
    const opts = lastCapturedOptions;
    if (!opts) {
      throw new Error('resolve options not captured');
    }

    const context = await opts.onMutate?.({ threadId: 't1' });

    expect(cancelSpy).toHaveBeenCalledWith(GITHUB_FILTER);
    expect(client.getQueryData<typeof dataA>(GITHUB_KEY)?.pages[0]?.threads[0]?.isResolved).toBe(
      true
    );
    expect(client.getQueryData<typeof dataB>(GITHUB_KEY_B)?.pages[0]?.threads[0]?.isResolved).toBe(
      false
    );

    setQueryDataSpy.mockClear();
    opts.onError?.(new Error('boom'), { threadId: 't1' }, context);
    expect(setQueryDataSpy).toHaveBeenCalledTimes(1);
    expect(setQueryDataSpy.mock.calls[0]?.[0]).toEqual(GITHUB_KEY);
    expect(client.getQueryData<typeof dataA>(GITHUB_KEY)?.pages[0]?.threads[0]?.isResolved).toBe(
      false
    );
    expect(client.getQueryData<typeof dataB>(GITHUB_KEY_B)?.pages[0]?.threads[0]?.isResolved).toBe(
      false
    );

    await opts.onSettled?.();
    expect(invalidateSpy).toHaveBeenCalledWith(GITHUB_FILTER);
  });

  it('scopes GitHub reaction cache operations and invalidation to the active PR', async () => {
    useAddReactionMutation('t1', GITHUB_REF);
    const opts = lastCapturedOptions;
    if (!opts) {
      throw new Error('reaction options not captured');
    }

    await opts.onMutate?.({ commentNodeId: 'c1', content: 'THUMBS_UP' });

    expect(cancelQueriesMock).toHaveBeenCalledWith(GITHUB_FILTER);
    expect(getQueriesDataMock).toHaveBeenCalledWith(GITHUB_FILTER);
    expect(setQueriesDataMock).toHaveBeenCalledWith(GITHUB_FILTER, expect.any(Function));

    await opts.onSettled?.();
    expect(invalidateQueriesMock).toHaveBeenCalledWith(GITHUB_FILTER);
  });

  it('shares one rollback generation for resolve and reaction mutations on the same PR', async () => {
    const resolveOpts = captureOptions(() => useResolveThreadMutation(GITHUB_REF));
    const reactionOpts = captureOptions(() => useAddReactionMutation('t2', GITHUB_REF));

    getQueriesDataMock
      .mockReturnValueOnce([['k1', { pages: [] }]])
      .mockReturnValueOnce([['k2', { pages: [] }]]);

    const older = await resolveOpts.onMutate?.({ threadId: 't1' });
    await reactionOpts.onMutate?.({ commentNodeId: 'c1', content: 'THUMBS_UP' });

    setQueryDataMock.mockClear();
    resolveOpts.onError?.(new Error('boom'), { threadId: 't1' }, older);
    expect(setQueryDataMock).not.toHaveBeenCalled();
  });

  it('does not let a mutation on another PR block the active PR rollback', async () => {
    const resolveOptsA = captureOptions(() => useResolveThreadMutation(GITHUB_REF));
    const resolveOptsB = captureOptions(() => useResolveThreadMutation(GITHUB_REF_B));
    const dataA = { pages: [] };
    const dataB = { pages: [] };

    getQueriesDataMock.mockReturnValueOnce([['kA', dataA]]).mockReturnValueOnce([['kB', dataB]]);

    const contextA = await resolveOptsA.onMutate?.({ threadId: 't1' });
    await resolveOptsB.onMutate?.({ threadId: 't1' });

    setQueryDataMock.mockClear();
    resolveOptsA.onError?.(new Error('boom'), { threadId: 't1' }, contextA);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    expect(setQueryDataMock).toHaveBeenCalledWith('kA', dataA);
  });

  it('scopes provider discussion cache operations and invalidation to the active MR', async () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    useResolveThreadMutation(GITLAB_REF);
    const opts = lastCapturedOptions;
    if (!opts) {
      throw new Error('resolve options not captured');
    }
    const scopedFilter = {
      queryKey: ['providerReview', 'listDiscussions', GITLAB_IDENTITY],
    };

    await opts.onMutate?.({ threadId: 'd-1' });
    expect(cancelQueriesMock).toHaveBeenCalledWith(scopedFilter);
    expect(getQueriesDataMock).toHaveBeenCalledWith(scopedFilter);
    expect(setQueriesDataMock).toHaveBeenCalledWith(scopedFilter, expect.any(Function));

    await opts.onSettled?.();
    expect(invalidateQueriesMock).toHaveBeenCalledWith(scopedFilter);
  });

  it('does not let a mutation on another MR block the active MR rollback', async () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    const optsA = captureOptions(() => useResolveThreadMutation(GITLAB_REF));
    scopeOverride = { ref: GITLAB_REF_B, organizationId: 'org-9' };
    const optsB = captureOptions(() => useResolveThreadMutation(GITLAB_REF_B));
    const dataA = { pages: [] };
    const dataB = { pages: [] };

    getQueriesDataMock.mockReturnValueOnce([['kA', dataA]]).mockReturnValueOnce([['kB', dataB]]);

    const contextA = await optsA.onMutate?.({ threadId: 'd-1' });
    await optsB.onMutate?.({ threadId: 'd-1' });

    setQueryDataMock.mockClear();
    optsA.onError?.(new Error('boom'), { threadId: 'd-1' }, contextA);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    expect(setQueryDataMock).toHaveBeenCalledWith('kA', dataA);
  });

  it('scopes reply and conversation-comment invalidation to an explicit GitHub PR ref', async () => {
    useReplyToCommentMutation(GITHUB_REF);
    await lastCapturedOptions?.onSettled?.();
    expect(invalidateQueriesMock).toHaveBeenCalledWith(GITHUB_FILTER);

    invalidateQueriesMock.mockClear();
    useAddPrCommentMutation(GITHUB_REF);
    await lastCapturedOptions?.onSettled?.();
    expect(invalidateQueriesMock).toHaveBeenCalledWith(GITHUB_FILTER);
  });

  it('derives the GitHub PR key from mutation variables when no ref is passed', async () => {
    useReplyToCommentMutation();
    await lastCapturedOptions?.onSettled?.(undefined, undefined, REPLY_INPUT);
    expect(invalidateQueriesMock).toHaveBeenCalledWith(GITHUB_FILTER);

    invalidateQueriesMock.mockClear();
    useAddPrCommentMutation();
    await lastCapturedOptions?.onSettled?.(undefined, undefined, ADD_COMMENT_INPUT);
    expect(invalidateQueriesMock).toHaveBeenCalledWith(GITHUB_FILTER);
  });

  it('falls back to the procedure filter when neither a ref nor PR variables are available', async () => {
    useReplyToCommentMutation();
    await lastCapturedOptions?.onSettled?.();
    expect(invalidateQueriesMock).toHaveBeenCalledWith(['githubPrReview', 'listReviewThreads']);

    invalidateQueriesMock.mockClear();
    useAddPrCommentMutation();
    await lastCapturedOptions?.onSettled?.();
    expect(invalidateQueriesMock).toHaveBeenCalledWith(['githubPrReview', 'listReviewThreads']);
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
