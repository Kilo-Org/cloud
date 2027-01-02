/* eslint-disable max-lines -- the merge and auto-merge suites share one mock harness for the merge seam */
// P0-B-08 + s6 wiring tests for `useMergePullRequestMutation` and the
// auto-merge hooks.
//
// The pure gate / store / error class are covered by their own unit
// tests. These tests assert the WIRING: the hook's `mutationFn`
// delegates to `trpcClient.githubPrReview.mergePullRequest.mutate`
// and then routes the result through `assertMergeResult`, so a
// `merged: false` reply throws `MergeNotCompletedError` and lands in
// React Query's `onError` (NOT `onSuccess`).
//
// P1-A-08c wiring: the operation key is merged into the mutate input and the
// retirement policy (real `isPrMutationRetryable`) runs inside `mutationFn`.
// The merge arm reads the merge domain's retained store, so this suite mocks
// that store's key pair; the store's persistence across a remount is pinned in
// `use-pr-merge-mutations.mounted.test.tsx`. The auto-merge arms still hoist a
// per-mount key, so `useHoistedOperationKey` is mocked for them.
//
// s6: the provider arms route the same intents through
// `providerReview.*` with the s1 provider identity, normalize the
// `{done, replayed}` answer onto the gate's result shape (a `done:
// false` never celebrates, with provider wording), and fence every
// merge/auto-merge write on `expectedHeadSha`. Auto-merge is
// GitLab-only: the server answers Bitbucket with `{supported: false,
// reason}` and the hook must NOT announce a success for it.
//
// The update-branch arm is GitHub's alone: its procedure and caches live in
// the `githubPrReview` namespace, so the hook takes a GitHub pull request ref
// and a provider ref does not type-check into it.

import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type * as OperationKeyModule from '@/lib/operation-key';
import type * as AnnounceModule from '@/lib/a11y/announce';
import { classifyPrReviewMutationError } from '@/lib/pr-review/classify-pr-review-query-state';
import { PR_OPERATION_AMBIGUOUS_MESSAGE } from '@/lib/pr-review/merge/pr-operation-ledger';
import { prIntentFingerprint } from '@kilocode/app-shared/pr-review';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import {
  type BitbucketPrRef,
  type GitHubPrRef,
  type GitLabMrRef,
} from '@kilocode/app-shared/provider-review';
import type * as ProviderPrRefModule from '@/lib/pr-review/provider-pr-ref';
import { type ProviderPrRef, type ProviderPrTriple } from '@/lib/pr-review/provider-pr-ref';
import {
  useDisableAutoMergeMutation,
  useEnableAutoMergeMutation,
  useMergePullRequestMutation,
  useUpdateBranchMutation,
} from './use-pr-merge-mutations';
import { MergeNotCompletedError } from './merge-result-error';

const hoistedKeys = vi.hoisted(() => ({
  getKey: vi.fn(() => 'hoisted-op-key'),
  rotateKey: vi.fn(),
}));

// The merge hook keys its intent through the merge domain's retained store, so
// the fingerprint bytes and the retirement policy are asserted here; the store's
// own persistence is pinned in `use-pr-merge-mutations.mounted.test.tsx`. The
// hoisted mock above still serves the auto-merge arms.
const mergeKeys = vi.hoisted(() => ({
  mergeOperationKey: vi.fn<() => string | null>(() => 'retained-merge-key'),
  retireMergeOperationKey: vi.fn(),
}));

const announceMock = vi.hoisted(() => ({ announceForA11y: vi.fn() }));

vi.mock('expo-crypto', () => ({
  randomUUID: () => 'not-used',
}));

vi.mock('@/lib/pr-review/merge/pr-merge-operation-key', () => mergeKeys);

vi.mock('@/lib/operation-key', async importOriginal => {
  const actual = await importOriginal<typeof OperationKeyModule>();
  return { ...actual, useHoistedOperationKey: () => hoistedKeys };
});

vi.mock('@/lib/a11y/announce', async importOriginal => {
  const actual = await importOriginal<typeof AnnounceModule>();
  return { ...actual, announceForA11y: (message: string) => announceMock.announceForA11y(message) };
});

// See the review-mutations test: the scope context hook is replaced by a
// settable override so the hooks run without a renderer.
let scopeOverride: { ref: ProviderPrRef; organizationId: string | null } | null = null;

vi.mock('@/lib/pr-review/provider-pr-ref', async importOriginal => {
  const actual = await importOriginal<typeof ProviderPrRefModule>();
  return {
    ...actual,
    useProviderPrScope: (fallback: ProviderPrTriple) =>
      scopeOverride ?? { ref: { platform: 'github', ...fallback }, organizationId: null },
  };
});

type MutationOptions = {
  mutationFn?: (vars: unknown) => Promise<unknown>;
  onSuccess?: (data?: unknown, vars?: unknown) => Promise<void> | void;
  onError?: (error: unknown, vars?: unknown) => void;
};

let lastCapturedOptions: MutationOptions | null = null;
let updateBranchOptions: MutationOptions | null = null;
const mutateMock = vi.fn();
const providerMergeMutateMock = vi.fn();
const providerEnableAutoMergeMutateMock = vi.fn();
const providerDisableAutoMergeMutateMock = vi.fn();
const invalidateQueriesMock = vi.fn();
const removeQueriesMock = vi.fn();
const toastErrorMock = vi.fn();

vi.mock('@tanstack/react-query', () => ({
  useMutation: (opts: MutationOptions) => {
    lastCapturedOptions = opts;
    return { mutateAsync: vi.fn(), mutate: vi.fn() };
  },
  useQueryClient: () => ({
    invalidateQueries: (...args: unknown[]) => invalidateQueriesMock(...args),
    removeQueries: (...args: unknown[]) => removeQueriesMock(...args),
    getQueryCache: () => ({ findAll: () => [] }),
  }),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    githubPrReview: {
      getPullRequest: {
        queryOptions: (input: unknown) => ({
          queryKey: ['githubPrReview', 'getPullRequest', input],
        }),
      },
      listChecks: {
        queryOptions: (input: unknown) => ({ queryKey: ['githubPrReview', 'listChecks', input] }),
      },
      listFiles: {
        infiniteQueryOptions: (input: unknown) => ({
          queryKey: ['githubPrReview', 'listFiles', input],
        }),
      },
      updateBranch: {
        mutationOptions: (opts: MutationOptions) => {
          updateBranchOptions = opts;
          return opts;
        },
      },
    },
    providerReview: {
      getPullRequest: {
        queryOptions: (input: unknown) => ({
          queryKey: ['providerReview', 'getPullRequest', input],
        }),
      },
      listChecks: {
        queryOptions: (input: unknown) => ({ queryKey: ['providerReview', 'listChecks', input] }),
      },
      listFiles: {
        infiniteQueryOptions: (input: unknown) => ({
          queryKey: ['providerReview', 'listFiles', input],
        }),
      },
    },
  }),
  trpcClient: {
    githubPrReview: {
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      mergePullRequest: { mutate: (vars: unknown) => mutateMock(vars) },
    },
    providerReview: {
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      mergePullRequest: { mutate: (vars: unknown) => providerMergeMutateMock(vars) },
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      enableAutoMerge: { mutate: (vars: unknown) => providerEnableAutoMergeMutateMock(vars) },
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      disableAutoMerge: { mutate: (vars: unknown) => providerDisableAutoMergeMutateMock(vars) },
    },
  },
}));

vi.mock('sonner-native', () => ({
  toast: { error: (msg: string) => toastErrorMock(msg) },
}));

// Rolldown (Vitest's bundler) cannot parse React Native's Flow source.
// `use-pr-merge-mutations` imports `announcingToast`, which imports
// `announce.ts`, which imports `react-native`. Mock only the symbols
// `announce.ts` imports so the module graph loads under Node.
vi.mock('react-native', () => ({
  AccessibilityInfo: {
    announceForAccessibility: vi.fn(),
    setAccessibilityFocus: vi.fn(),
  },
  findNodeHandle: vi.fn(() => null),
}));

const REF = { owner: 'octocat', repo: 'hello', number: 1 };
const INPUT = {
  owner: 'octocat',
  repo: 'hello',
  number: 1,
  method: 'squash' as const,
  deleteBranch: true,
  expectedHeadSha: 'a'.repeat(40),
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

const PROVIDER_MERGE_VARS = {
  expectedHeadSha: 'a'.repeat(40),
  squash: true,
  deleteBranch: true,
  commitTitle: 'My title',
  commitMessage: 'My message',
};

function resetMocks() {
  lastCapturedOptions = null;
  updateBranchOptions = null;
  scopeOverride = null;
  mutateMock.mockReset();
  providerMergeMutateMock.mockReset();
  providerEnableAutoMergeMutateMock.mockReset();
  providerDisableAutoMergeMutateMock.mockReset();
  invalidateQueriesMock.mockReset();
  removeQueriesMock.mockReset();
  toastErrorMock.mockReset();
  announceMock.announceForA11y.mockReset();
  hoistedKeys.getKey.mockClear();
  hoistedKeys.rotateKey.mockClear();
  mergeKeys.mergeOperationKey.mockClear();
  mergeKeys.retireMergeOperationKey.mockClear();
}

describe('useMergePullRequestMutation (P0-B-08 wiring)', () => {
  beforeEach(() => {
    resetMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('mounts a useMutation with a custom mutationFn (so the gate can throw on merged:false)', () => {
    useMergePullRequestMutation(REF);
    expect(lastCapturedOptions?.mutationFn).toBeDefined();
  });

  it('throws MergeNotCompletedError on a merged:false result, classifying as RETRYABLE (not bad-request)', async () => {
    // The whole point of the slice: when GitHub returns `merged: false`
    // (e.g. 405 "not mergeable"), the hook must reject so React Query
    // routes it to `onError` (toast) and the sheet's effect treats it
    // as RETRYABLE — the submit button stays enabled. If the mutation
    // resolved instead, the sheet would fire a success haptic and
    // dismiss even though GitHub did not perform the merge.
    mutateMock.mockResolvedValueOnce({ merged: false, sha: 's1', branchDeleted: false });
    useMergePullRequestMutation(REF);

    let thrown: unknown = null;
    try {
      await lastCapturedOptions?.mutationFn?.(INPUT);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(MergeNotCompletedError);
    expect((thrown as MergeNotCompletedError).sha).toBe('s1');
    // Default message is the user-visible "GitHub did not complete the merge."
    expect((thrown as Error).message).toBe('GitHub did not complete the merge.');
    // classifyPrReviewMutationError is what the sheet uses; the typed
    // error must fall through to RETRYABLE so the submit button stays
    // enabled. Routing it through BAD_REQUEST would lock the user out.
    expect(classifyPrReviewMutationError(thrown)).toEqual({ kind: 'retryable' });
  });

  it('RESOLVES on a clean merged:true (does not celebrate nothing, does not throw)', async () => {
    mutateMock.mockResolvedValueOnce({ merged: true, sha: 's1', branchDeleted: true });
    useMergePullRequestMutation(REF);

    await expect(lastCapturedOptions?.mutationFn?.(INPUT)).resolves.toEqual({
      merged: true,
      sha: 's1',
      branchDeleted: true,
    });
  });

  it('RESOLVES on a partial merged:true + branchDeleteError (so performSubmit can write the banner)', async () => {
    // The partial case MUST resolve (not throw) so the sheet can read
    // the result, run `gateMergeResult`, and write the banner store
    // before dismissing.
    mutateMock.mockResolvedValueOnce({
      merged: true,
      sha: 's1',
      branchDeleted: false,
      branchDeleteError: 'Reference does not exist',
    });
    useMergePullRequestMutation(REF);

    await expect(lastCapturedOptions?.mutationFn?.(INPUT)).resolves.toEqual({
      merged: true,
      sha: 's1',
      branchDeleted: false,
      branchDeleteError: 'Reference does not exist',
    });
  });

  it('onError still toasts the message and refreshes the PR caches', () => {
    useMergePullRequestMutation(REF);
    lastCapturedOptions?.onError?.(new Error('boom'), INPUT);
    expect(toastErrorMock).toHaveBeenCalledWith('boom');
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'getPullRequest', REF],
    });
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'listFiles', REF],
      refetchType: 'none',
    });
  });

  it('stamps the pinned merge fingerprint on the retained key and sends it (P1-A-08c)', async () => {
    mutateMock.mockResolvedValueOnce({ merged: true, sha: 's1', branchDeleted: true });
    useMergePullRequestMutation(REF);

    await lastCapturedOptions?.mutationFn?.(INPUT);

    // The fingerprint is the dedupe identity the server hashes into
    // `resource_key` for 30 days. Pin the exact bytes: a drift in the shared
    // field list must fail here instead of silently rotating in-flight keys.
    expect(mergeKeys.mergeOperationKey).toHaveBeenCalledWith(
      '{"resource":["octocat","hello",1],"method":"squash","deleteBranch":true,"expectedHeadSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'
    );
    expect(mutateMock).toHaveBeenCalledWith(
      expect.objectContaining({ operationKey: 'retained-merge-key' })
    );
    expect(mutateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: 'octocat',
        repo: 'hello',
        number: 1,
        method: 'squash',
        expectedHeadSha: 'a'.repeat(40),
      })
    );
  });

  it('retires the intent after a successful merge (a fresh one next)', async () => {
    mutateMock.mockResolvedValueOnce({ merged: true, sha: 's1', branchDeleted: true });
    useMergePullRequestMutation(REF);

    await lastCapturedOptions?.mutationFn?.(INPUT);

    expect(mergeKeys.retireMergeOperationKey).toHaveBeenCalledWith(
      '{"resource":["octocat","hello",1],"method":"squash","deleteBranch":true,"expectedHeadSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}',
      'retained-merge-key'
    );
  });

  it('sends nothing when the retained store refuses a new intent (its bound is full)', async () => {
    mergeKeys.mergeOperationKey.mockReturnValueOnce(null);
    useMergePullRequestMutation(REF);

    await expect(lastCapturedOptions?.mutationFn?.(INPUT)).rejects.toThrow(
      i18n.t('prReview.merge.couldNotMerge')
    );

    // Without a key there is no ledger identity to dedupe the write against, so
    // the merge must not be sent at all.
    expect(mutateMock).not.toHaveBeenCalled();
    expect(mergeKeys.retireMergeOperationKey).not.toHaveBeenCalled();
  });

  it('keeps the intent when GitHub declines the merge (merged:false is retryable)', async () => {
    mutateMock.mockResolvedValueOnce({ merged: false, sha: 's1', branchDeleted: false });
    useMergePullRequestMutation(REF);

    await expect(lastCapturedOptions?.mutationFn?.(INPUT)).rejects.toBeInstanceOf(
      MergeNotCompletedError
    );

    // The key stays, so the next same-intent retry reconciles on the server
    // instead of admitting a brand-new operation.
    expect(mergeKeys.retireMergeOperationKey).not.toHaveBeenCalled();
  });

  it('retires the intent on a non-retryable failure (bad-request ends it)', async () => {
    const badRequest = new Error('Cannot approve your own pull request');
    Object.assign(badRequest, { data: { code: 'BAD_REQUEST' } });
    mutateMock.mockRejectedValueOnce(badRequest);
    useMergePullRequestMutation(REF);

    await expect(lastCapturedOptions?.mutationFn?.(INPUT)).rejects.toMatchObject({
      message: 'Cannot approve your own pull request',
    });
    expect(mergeKeys.retireMergeOperationKey).toHaveBeenCalledTimes(1);
  });

  it('keeps the intent on an in-progress CONFLICT and maps it onto the merge retryable copy', async () => {
    mutateMock.mockRejectedValueOnce(new Error('operation_in_progress'));
    useMergePullRequestMutation(REF);

    await expect(lastCapturedOptions?.mutationFn?.(INPUT)).rejects.toMatchObject({
      message: 'Could not merge pull request.',
    });
    expect(mergeKeys.retireMergeOperationKey).not.toHaveBeenCalled();
  });

  it('maps the ambiguous ledger marker onto the verify-before-retrying copy in onError', async () => {
    // The raw marker is the English constant, so a toast in the active
    // catalog's copy can only come from the ambiguous branch mapping it.
    await i18n.changeLanguage('fi');
    try {
      useMergePullRequestMutation(REF);
      lastCapturedOptions?.onError?.(new Error(PR_OPERATION_AMBIGUOUS_MESSAGE), INPUT);
      expect(toastErrorMock).toHaveBeenCalledWith(
        'Toiminnon onnistumista ei voitu vahvistaa. Tarkista PR ennen kuin yrität uudelleen.'
      );
      // The ambiguous outcome may already have merged the PR.
      expect(invalidateQueriesMock).toHaveBeenCalledWith({
        queryKey: ['githubPrReview', 'getPullRequest', REF],
      });
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('onSuccess refreshes the overview and page one of files, retiring the stale-head checks', async () => {
    useMergePullRequestMutation(REF);

    await lastCapturedOptions?.onSuccess?.(
      { merged: true, sha: INPUT.expectedHeadSha, branchDeleted: false },
      INPUT
    );

    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'getPullRequest', REF],
    });
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'listFiles', REF],
      refetchType: 'none',
    });
    expect(removeQueriesMock).toHaveBeenCalledWith({
      queryKey: [
        'githubPrReview',
        'listChecks',
        { owner: 'octocat', repo: 'hello', ref: INPUT.expectedHeadSha },
      ],
      exact: true,
      type: 'inactive',
    });
    expect(invalidateQueriesMock).not.toHaveBeenCalledWith({
      queryKey: [
        'githubPrReview',
        'listChecks',
        { owner: 'octocat', repo: 'hello', ref: INPUT.expectedHeadSha },
      ],
    });
  });

  it('onSuccess fires the cache refresh without pinning the mutation settle on a paused refetch', () => {
    invalidateQueriesMock.mockReturnValue(new Promise<never>(() => undefined));
    useMergePullRequestMutation(REF);

    const result = lastCapturedOptions?.onSuccess?.(
      { merged: true, sha: INPUT.expectedHeadSha, branchDeleted: false },
      INPUT
    );

    expect(result).toBeUndefined();
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'getPullRequest', REF],
    });
  });

  it('fire-and-forget refreshes the overview and files when the merge fails', () => {
    useMergePullRequestMutation(REF);
    lastCapturedOptions?.onError?.(new Error('boom'), INPUT);
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'getPullRequest', REF],
    });
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'listFiles', REF],
      refetchType: 'none',
    });
    expect(removeQueriesMock).toHaveBeenCalledWith({
      queryKey: [
        'githubPrReview',
        'listChecks',
        { owner: 'octocat', repo: 'hello', ref: INPUT.expectedHeadSha },
      ],
      exact: true,
      type: 'inactive',
    });
  });

  it('refreshes the overview on a stale-head CONFLICT rejection', () => {
    const moved = new Error('The pull request changed since it was loaded');
    Object.assign(moved, { data: { code: 'CONFLICT' } });
    useMergePullRequestMutation(REF);
    lastCapturedOptions?.onError?.(moved, INPUT);
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'getPullRequest', REF],
    });
  });
});

describe('useMergePullRequestMutation (s6 gitlab arm)', () => {
  beforeEach(() => {
    resetMocks();
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('routes the fenced merge through providerReview.mergePullRequest and normalizes the result', async () => {
    providerMergeMutateMock.mockResolvedValueOnce({ done: true, replayed: false });
    useMergePullRequestMutation(GITLAB_REF);

    await expect(lastCapturedOptions?.mutationFn?.(PROVIDER_MERGE_VARS)).resolves.toEqual({
      merged: true,
      sha: 'a'.repeat(40),
      branchDeleted: false,
    });
    expect(mutateMock).not.toHaveBeenCalled();
    expect(providerMergeMutateMock).toHaveBeenCalledWith({
      ...GITLAB_IDENTITY,
      expectedHeadSha: 'a'.repeat(40),
      squash: true,
      deleteBranch: true,
      commitTitle: 'My title',
      commitMessage: 'My message',
      operationKey: 'retained-merge-key',
    });
    // Pinned bytes mirroring the server's gitlab merge fingerprint input:
    // method folds the squash toggle, and the fence rides the identity.
    expect(mergeKeys.mergeOperationKey).toHaveBeenCalledWith(
      '{"resource":["gitlab","https://gl.example.com","group/sub/app",12],"method":"squash","commitTitle":"My title","commitMessage":"My message","deleteBranch":true,"expectedHeadSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'
    );
    expect(mergeKeys.retireMergeOperationKey).toHaveBeenCalledTimes(1);
  });

  it('never celebrates done:false: throws MergeNotCompletedError with merge-request wording, key kept', async () => {
    providerMergeMutateMock.mockResolvedValueOnce({ done: false, replayed: false });
    useMergePullRequestMutation(GITLAB_REF);

    let thrown: unknown = null;
    try {
      await lastCapturedOptions?.mutationFn?.(PROVIDER_MERGE_VARS);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(MergeNotCompletedError);
    expect((thrown as Error).message).toBe(
      'The merge request was not merged. Check its state and try again.'
    );
    expect(classifyPrReviewMutationError(thrown)).toEqual({ kind: 'retryable' });
    expect(mergeKeys.retireMergeOperationKey).not.toHaveBeenCalled();
  });

  it('surfaces the server stale-head CONFLICT message unchanged (the sheet keeps it inline)', async () => {
    const staleHead = new Error(
      'The merge request changed since it was loaded. Reload the merge request and try again.'
    );
    Object.assign(staleHead, { data: { code: 'CONFLICT' } });
    providerMergeMutateMock.mockRejectedValueOnce(staleHead);
    useMergePullRequestMutation(GITLAB_REF);

    await expect(lastCapturedOptions?.mutationFn?.(PROVIDER_MERGE_VARS)).rejects.toMatchObject({
      message:
        'The merge request changed since it was loaded. Reload the merge request and try again.',
    });
  });

  it('onSuccess refreshes the mutated MR overview, checks and page one of files', async () => {
    useMergePullRequestMutation(GITLAB_REF);

    await lastCapturedOptions?.onSuccess?.(
      { merged: true, sha: PROVIDER_MERGE_VARS.expectedHeadSha, branchDeleted: false },
      PROVIDER_MERGE_VARS
    );

    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['providerReview', 'getPullRequest', GITLAB_IDENTITY],
    });
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['providerReview', 'listChecks', GITLAB_IDENTITY],
    });
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['providerReview', 'listFiles', GITLAB_IDENTITY],
      refetchType: 'none',
    });
    expect(removeQueriesMock).not.toHaveBeenCalled();
  });
});

describe('useMergePullRequestMutation (s6 bitbucket arm)', () => {
  beforeEach(() => {
    resetMocks();
    scopeOverride = { ref: BITBUCKET_REF, organizationId: 'org-9' };
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('sends no squash/commitTitle (Bitbucket has only the merge commit) and pins the merge method', async () => {
    providerMergeMutateMock.mockResolvedValueOnce({ done: true, replayed: false });
    useMergePullRequestMutation(BITBUCKET_REF);

    await lastCapturedOptions?.mutationFn?.(PROVIDER_MERGE_VARS);
    const sent = providerMergeMutateMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sent).toEqual({
      ...BITBUCKET_IDENTITY,
      expectedHeadSha: 'a'.repeat(40),
      deleteBranch: true,
      commitMessage: 'My message',
      operationKey: 'retained-merge-key',
    });
    expect(mergeKeys.mergeOperationKey).toHaveBeenCalledWith(
      '{"resource":["bitbucket","acme","widgets",77],"method":"merge","commitMessage":"My message","deleteBranch":true,"expectedHeadSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'
    );
  });

  it('uses pull-request wording when the provider declines the merge', async () => {
    providerMergeMutateMock.mockResolvedValueOnce({ done: false, replayed: false });
    useMergePullRequestMutation(BITBUCKET_REF);

    await expect(lastCapturedOptions?.mutationFn?.(PROVIDER_MERGE_VARS)).rejects.toMatchObject({
      message: 'The pull request was not merged. Check its state and try again.',
    });
  });

  it('onSuccess refreshes the mutated Bitbucket PR overview, checks and page one of files', async () => {
    useMergePullRequestMutation(BITBUCKET_REF);

    await lastCapturedOptions?.onSuccess?.(
      { merged: true, sha: PROVIDER_MERGE_VARS.expectedHeadSha, branchDeleted: false },
      PROVIDER_MERGE_VARS
    );

    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['providerReview', 'getPullRequest', BITBUCKET_IDENTITY],
    });
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['providerReview', 'listChecks', BITBUCKET_IDENTITY],
    });
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['providerReview', 'listFiles', BITBUCKET_IDENTITY],
      refetchType: 'none',
    });
    expect(removeQueriesMock).not.toHaveBeenCalled();
  });
});

describe('merge failure wording (localized provider noun)', () => {
  beforeEach(() => {
    resetMocks();
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
  });

  afterEach(async () => {
    await i18n.changeLanguage('en');
    vi.clearAllMocks();
  });

  it('renders the Finnish sentence from the catalog with its own merge-request noun', async () => {
    await i18n.changeLanguage('fi');
    providerMergeMutateMock.mockResolvedValueOnce({ done: false, replayed: false });
    useMergePullRequestMutation(GITLAB_REF);

    await expect(lastCapturedOptions?.mutationFn?.(PROVIDER_MERGE_VARS)).rejects.toMatchObject({
      message:
        'Yhdistäminen ei onnistunut: yhdistämispyyntö jäi yhdistämättä. Tarkista sen tila ja yritä uudelleen.',
    });
  });

  it('capitalizes the noun when the catalog opens the sentence with it', async () => {
    await i18n.changeLanguage('ru');
    providerMergeMutateMock.mockResolvedValueOnce({ done: false, replayed: false });
    useMergePullRequestMutation(GITLAB_REF);

    await expect(lastCapturedOptions?.mutationFn?.(PROVIDER_MERGE_VARS)).rejects.toMatchObject({
      message: 'Запрос на слияние не был слит. Проверьте его состояние и повторите попытку.',
    });
  });
});

describe('useEnableAutoMergeMutation (s6 provider arms)', () => {
  beforeEach(() => {
    resetMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('gitlab: arms merge-when-pipeline-succeeds fenced on the head and announces success', async () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    providerEnableAutoMergeMutateMock.mockResolvedValueOnce({
      supported: true,
      reason: '',
      done: true,
      replayed: false,
    });
    useEnableAutoMergeMutation(GITLAB_REF);

    await expect(
      lastCapturedOptions?.mutationFn?.({ expectedHeadSha: 'a'.repeat(40) })
    ).resolves.toMatchObject({ supported: true });
    expect(providerEnableAutoMergeMutateMock).toHaveBeenCalledWith({
      ...GITLAB_IDENTITY,
      expectedHeadSha: 'a'.repeat(40),
      operationKey: 'hoisted-op-key',
    });
    expect(hoistedKeys.getKey).toHaveBeenCalledWith(
      '{"resource":["gitlab","https://gl.example.com","group/sub/app",12],"expectedHeadSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'
    );
    await lastCapturedOptions?.onSuccess?.({
      supported: true,
      reason: '',
      done: true,
      replayed: false,
    });
    expect(announceMock.announceForA11y).toHaveBeenCalledWith('Auto-merge enabled');
  });

  it('bitbucket: the supported:false answer resolves as a reason, not a success — no announcement', async () => {
    scopeOverride = { ref: BITBUCKET_REF, organizationId: 'org-9' };
    const refusal = {
      supported: false,
      reason: 'Bitbucket Cloud does not expose auto-merge in its API',
      done: false,
      replayed: false,
    };
    providerEnableAutoMergeMutateMock.mockResolvedValueOnce(refusal);
    useEnableAutoMergeMutation(BITBUCKET_REF);

    await expect(
      lastCapturedOptions?.mutationFn?.({ expectedHeadSha: 'a'.repeat(40) })
    ).resolves.toEqual(refusal);
    await lastCapturedOptions?.onSuccess?.(refusal);
    expect(announceMock.announceForA11y).not.toHaveBeenCalled();
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
  });

  it('github: enable onSuccess invalidates only the PR overview cache', async () => {
    useEnableAutoMergeMutation(REF);

    await lastCapturedOptions?.onSuccess?.({ enabled: true }, undefined);

    expect(invalidateQueriesMock).toHaveBeenCalledTimes(1);
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'getPullRequest', REF],
    });
  });

  it('enable onSuccess does not return the overview refetch promise', () => {
    invalidateQueriesMock.mockReturnValue(new Promise<never>(() => undefined));
    useEnableAutoMergeMutation(REF);

    const result = lastCapturedOptions?.onSuccess?.({ enabled: true }, undefined);

    expect(result).toBeUndefined();
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'getPullRequest', REF],
    });
  });

  it('gitlab: enable onSuccess invalidates only the MR overview cache', async () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    useEnableAutoMergeMutation(GITLAB_REF);

    await lastCapturedOptions?.onSuccess?.({ supported: true }, undefined);

    expect(invalidateQueriesMock).toHaveBeenCalledTimes(1);
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['providerReview', 'getPullRequest', GITLAB_IDENTITY],
    });
  });

  it('github: enable onError fire-and-forget refreshes the overview cache', () => {
    useEnableAutoMergeMutation(REF);

    lastCapturedOptions?.onError?.(new Error('boom'));

    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'getPullRequest', REF],
    });
  });
});

describe('useDisableAutoMergeMutation (auto-merge overview invalidation)', () => {
  beforeEach(() => {
    resetMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('gitlab: disable sends the fenced payload with its hoisted key and rotates on success', async () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    providerDisableAutoMergeMutateMock.mockResolvedValueOnce({
      supported: true,
      reason: '',
      done: true,
      replayed: false,
    });
    useDisableAutoMergeMutation(GITLAB_REF);

    await expect(
      lastCapturedOptions?.mutationFn?.({ expectedHeadSha: 'a'.repeat(40) })
    ).resolves.toMatchObject({ supported: true });
    expect(providerDisableAutoMergeMutateMock).toHaveBeenCalledWith({
      ...GITLAB_IDENTITY,
      expectedHeadSha: 'a'.repeat(40),
      operationKey: 'hoisted-op-key',
    });
    expect(hoistedKeys.getKey).toHaveBeenCalledWith(
      '{"resource":["gitlab","https://gl.example.com","group/sub/app",12],"expectedHeadSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'
    );
    expect(hoistedKeys.rotateKey).toHaveBeenCalledTimes(1);
  });

  it('gitlab: disable keeps the hoisted key on a retryable failure and rotates it on a terminal failure', async () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    providerDisableAutoMergeMutateMock.mockRejectedValueOnce(new Error('operation_in_progress'));
    useDisableAutoMergeMutation(GITLAB_REF);

    await expect(
      lastCapturedOptions?.mutationFn?.({ expectedHeadSha: 'a'.repeat(40) })
    ).rejects.toMatchObject({ message: 'Could not merge pull request.' });
    expect(hoistedKeys.rotateKey).not.toHaveBeenCalled();

    const badRequest = new Error('Auto-merge is unavailable');
    Object.assign(badRequest, { data: { code: 'BAD_REQUEST' } });
    providerDisableAutoMergeMutateMock.mockRejectedValueOnce(badRequest);
    useDisableAutoMergeMutation(GITLAB_REF);

    await expect(
      lastCapturedOptions?.mutationFn?.({ expectedHeadSha: 'a'.repeat(40) })
    ).rejects.toMatchObject({ message: 'Auto-merge is unavailable' });
    expect(hoistedKeys.rotateKey).toHaveBeenCalledTimes(1);
  });

  it('github: disable onSuccess invalidates only the PR overview cache', async () => {
    useDisableAutoMergeMutation(REF);

    await lastCapturedOptions?.onSuccess?.({}, undefined);

    expect(invalidateQueriesMock).toHaveBeenCalledTimes(1);
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'getPullRequest', REF],
    });
  });

  it('disable onSuccess does not return the overview refetch promise', () => {
    invalidateQueriesMock.mockReturnValue(new Promise<never>(() => undefined));
    useDisableAutoMergeMutation(REF);

    const result = lastCapturedOptions?.onSuccess?.({}, undefined);

    expect(result).toBeUndefined();
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'getPullRequest', REF],
    });
  });

  it('gitlab: disable onSuccess invalidates only the MR overview cache', async () => {
    scopeOverride = { ref: GITLAB_REF, organizationId: 'org-9' };
    useDisableAutoMergeMutation(GITLAB_REF);

    await lastCapturedOptions?.onSuccess?.({}, undefined);

    expect(invalidateQueriesMock).toHaveBeenCalledTimes(1);
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['providerReview', 'getPullRequest', GITLAB_IDENTITY],
    });
  });

  it('github: disable onError fire-and-forget refreshes the overview cache', () => {
    useDisableAutoMergeMutation(REF);

    lastCapturedOptions?.onError?.(new Error('boom'));

    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'getPullRequest', REF],
    });
  });
});

describe('useUpdateBranchMutation (github-only arm)', () => {
  beforeEach(() => {
    resetMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('refreshes only the GitHub PR overview and page one of files, retiring stale-head checks', async () => {
    useUpdateBranchMutation({ platform: 'github', ...REF });

    // Captured only by the GitHub options mock: the provider mock exposes no
    // update hook, so an arm that read that namespace could not have reached
    // here.
    expect(updateBranchOptions).not.toBeNull();

    await updateBranchOptions?.onSuccess?.(undefined, {
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      expectedHeadSha: INPUT.expectedHeadSha,
    });

    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'getPullRequest', REF],
    });
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'listFiles', REF],
      refetchType: 'none',
    });
    expect(removeQueriesMock).toHaveBeenCalledWith({
      queryKey: [
        'githubPrReview',
        'listChecks',
        { owner: 'octocat', repo: 'hello', ref: INPUT.expectedHeadSha },
      ],
      exact: true,
      type: 'inactive',
    });
    expect(invalidateQueriesMock).not.toHaveBeenCalledWith({
      queryKey: [
        'githubPrReview',
        'listChecks',
        { owner: 'octocat', repo: 'hello', ref: INPUT.expectedHeadSha },
      ],
    });
  });

  it('update-branch onSuccess fires the refresh without returning the refetch promise', () => {
    invalidateQueriesMock.mockReturnValue(new Promise<never>(() => undefined));
    useUpdateBranchMutation({ platform: 'github', ...REF });

    const result = updateBranchOptions?.onSuccess?.(undefined, {
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      expectedHeadSha: INPUT.expectedHeadSha,
    });

    expect(result).toBeUndefined();
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'getPullRequest', REF],
    });
  });

  it('fire-and-forget refreshes on a stale-head update-branch failure', () => {
    useUpdateBranchMutation({ platform: 'github', ...REF });

    updateBranchOptions?.onError?.(new Error('boom'), {
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      expectedHeadSha: INPUT.expectedHeadSha,
    });

    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'getPullRequest', REF],
    });
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['githubPrReview', 'listFiles', REF],
      refetchType: 'none',
    });
    expect(removeQueriesMock).toHaveBeenCalledWith({
      queryKey: [
        'githubPrReview',
        'listChecks',
        { owner: 'octocat', repo: 'hello', ref: INPUT.expectedHeadSha },
      ],
      exact: true,
      type: 'inactive',
    });
  });

  it('types the ref as a GitHub pull request, so no other provider ref fits', () => {
    type UpdateBranchRef = Parameters<typeof useUpdateBranchMutation>[0];
    expectTypeOf<UpdateBranchRef>().toEqualTypeOf<GitHubPrRef>();
    expectTypeOf<GitLabMrRef>().not.toExtend<UpdateBranchRef>();
    expectTypeOf<BitbucketPrRef>().not.toExtend<UpdateBranchRef>();
    expectTypeOf<ProviderPrTriple>().not.toExtend<UpdateBranchRef>();
  });
});

describe('provider merge and auto-merge client contract (derived from router)', () => {
  type RouterOutputs = inferRouterOutputs<MobileRouter>;
  type ExpectedAutoMergeOutcome =
    | RouterOutputs['githubPrReview']['enableAutoMerge']
    | RouterOutputs['githubPrReview']['disableAutoMerge']
    | RouterOutputs['providerReview']['enableAutoMerge']
    | RouterOutputs['providerReview']['disableAutoMerge'];

  it('keeps the disable fence optional on providers while enable requires it', () => {
    type EnableVars = Parameters<ReturnType<typeof useEnableAutoMergeMutation>['mutateAsync']>[0];
    type DisableVars = Parameters<ReturnType<typeof useDisableAutoMergeMutation>['mutateAsync']>[0];
    expectTypeOf<{ expectedHeadSha?: string }>().toExtend<DisableVars>();
    expectTypeOf<{ expectedHeadSha: string }>().toExtend<EnableVars>();
    expectTypeOf<{ expectedHeadSha?: string }>().not.toExtend<EnableVars>();
  });

  it('keeps the auto-merge outcome as the concrete union of router outputs', () => {
    type EnableResult = Awaited<
      ReturnType<ReturnType<typeof useEnableAutoMergeMutation>['mutateAsync']>
    >;
    type DisableResult = Awaited<
      ReturnType<ReturnType<typeof useDisableAutoMergeMutation>['mutateAsync']>
    >;
    expectTypeOf<EnableResult>().toEqualTypeOf<ExpectedAutoMergeOutcome>();
    expectTypeOf<DisableResult>().toEqualTypeOf<ExpectedAutoMergeOutcome>();
  });
});

describe('merge fingerprint (P1-A-08c changed-input)', () => {
  it('stays stable for a retry of the same merge and rotates when the method or message changes', () => {
    const original = prIntentFingerprint('merge', INPUT);
    expect(prIntentFingerprint('merge', INPUT)).toBe(original);

    const changedMethod = prIntentFingerprint('merge', { ...INPUT, method: 'rebase' });
    expect(changedMethod).not.toBe(original);

    const changedMessage = prIntentFingerprint('merge', {
      ...INPUT,
      commitMessage: 'merge it now',
    });
    expect(changedMessage).not.toBe(original);

    const changedFence = prIntentFingerprint('merge', {
      ...INPUT,
      expectedHeadSha: 'b'.repeat(40),
    });
    expect(changedFence).not.toBe(original);

    const changedDeleteBranch = prIntentFingerprint('merge', {
      ...INPUT,
      deleteBranch: false,
    });
    expect(changedDeleteBranch).not.toBe(original);
  });
});
