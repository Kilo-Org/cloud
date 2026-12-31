/* eslint-disable max-lines -- the debounced delta sender and mutation payload suites share one mock harness */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as TanStackQuery from '@tanstack/react-query';

import { i18n } from '@/i18n';
import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { PERSONAL_SCOPE } from '@/lib/code-reviewer-config';
import { chainAccountSave } from '@/lib/hooks/account-save-chain';
import { hasInFlightSave } from '@/lib/hooks/save-chain';
import type * as InfiniteRetentionModule from '@/lib/query/infinite-retention';
import { ORGANIZATION_TRIAL_EXPIRED_MESSAGE } from '@/lib/server-error-copy';

import {
  clearRepoSelectionSenders,
  getRepoSelectionSender,
  REPO_SELECTION_DEBOUNCE_MS,
  type RepoSelectionSaveVars,
} from './repo-selection-senders';
import { clearReviewConfigSaveSenders } from './review-config-save-senders';
import { useRepoSelectionToggle } from './use-code-reviewer-repo-selection';

type MutationOptions = {
  networkMode?: string;
  mutationFn?: (vars: unknown) => Promise<unknown>;
  onError?: (error: unknown, vars?: unknown) => void;
  onSettled?: (data?: unknown, error?: unknown, vars?: unknown) => Promise<void> | void;
  onSuccess?: (data: unknown, vars?: unknown) => void;
};

const personalPatchMutateMock = vi.fn();
const orgPatchMutateMock = vi.fn();
const invalidateQueriesMock = vi.fn();
const toastErrorMock = vi.fn();
const mutateMock = vi.fn();
const reconcileFirstPageMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));

let lastCapturedOptions: MutationOptions | null = null;
let reviewConfigCache: { selectedRepositoryIds: (number | string)[] } | undefined = undefined;
let skippedRepositoriesCache: unknown = undefined;

const setQueryDataMock = vi.fn((_key: unknown, updater: unknown) => {
  if (typeof updater === 'function') {
    reviewConfigCache = (updater as (old: typeof reviewConfigCache) => typeof reviewConfigCache)(
      reviewConfigCache
    );
  }
});

// The refetch-sync subscription callback captured by the mocked query cache,
// so a test can simulate a refetch response landing.
const subscriptionState = vi.hoisted(() => ({
  capturedSubscribe: null as ((event: unknown) => void) | null,
}));

vi.mock('react', () => ({
  // Real useEffect needs a rendering context; run the effect synchronously so
  // the refetch-sync subscription is set up when the hook is called as a plain
  // function (same convention as chat-composer.test.ts).
  useEffect: vi.fn((fn: () => void) => {
    fn();
  }),
}));

// One object for every `useQueryClient` call, so an assertion can name the
// client the hook handed the reconcile.
const queryClientMock = {
  getQueryData: (key: readonly unknown[]) =>
    key[0] === 'codeReviewerGitLabSkippedRepositories'
      ? skippedRepositoriesCache
      : reviewConfigCache,
  setQueryData: setQueryDataMock,
  invalidateQueries: invalidateQueriesMock,
  getQueryCache: () => ({
    // eslint-disable-next-line promise/prefer-await-to-callbacks -- a cache subscription is callback-based by design
    subscribe: (cb: (event: unknown) => void) => {
      subscriptionState.capturedSubscribe = cb;
      return () => {
        subscriptionState.capturedSubscribe = null;
      };
    },
  }),
};

vi.mock('@tanstack/react-query', async () => {
  const actual = await vi.importActual<typeof TanStackQuery>('@tanstack/react-query');
  return {
    ...actual,
    useMutation: (opts: MutationOptions) => {
      lastCapturedOptions = opts;
      return { mutate: mutateMock };
    },
    useQueryClient: () => queryClientMock,
  };
});

// `useSaveReviewConfigDelta` settles through `settleReviewerWrite`, which
// reconciles the organization audit log for an organization scope. Only that
// one export is replaced, so the rest of the module stays real and the call is
// recorded without touching the delta suite's own cache fixtures.
vi.mock('@/lib/query/infinite-retention', async importOriginal => {
  const actual = await importOriginal<typeof InfiniteRetentionModule>();
  return { ...actual, reconcileFirstPage: reconcileFirstPageMock };
});

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    personalReviewAgent: {
      getReviewConfig: {
        queryKey: () => ['personalReviewAgent', 'getReviewConfig'],
        queryOptions: () => ({ queryKey: ['personalReviewAgent', 'getReviewConfig'] }),
      },
    },
    organizations: {
      reviewAgent: {
        getReviewConfig: {
          queryKey: () => ['organizations', 'reviewAgent', 'getReviewConfig'],
          queryOptions: () => ({ queryKey: ['organizations', 'reviewAgent', 'getReviewConfig'] }),
        },
      },
    },
  }),
  trpcClient: {
    personalReviewAgent: {
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      patchReviewConfig: { mutate: (vars: unknown) => personalPatchMutateMock(vars) },
    },
    organizations: {
      reviewAgent: {
        // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
        patchReviewConfig: { mutate: (vars: unknown) => orgPatchMutateMock(vars) },
      },
    },
  },
}));

vi.mock('@/lib/a11y/announcing-toast', () => ({
  // Mirrors the adapter: the options argument reaches the toast only when the
  // caller passed one, so a bare-copy call stays a one-argument call.
  announcingToast: {
    error: (msg: string, options?: unknown) =>
      options === undefined ? toastErrorMock(msg) : toastErrorMock(msg, options),
  },
}));

// The reader's role lives behind `@/lib/trial-refusal`, whose hooks reach
// expo-router and the organization query chain; the pure project has no Expo
// build, so the two hooks are stubbed and driven per test.
const billing = vi.hoisted(() => ({
  canManage: false,
  action: undefined as { label: string; onPress: () => void } | undefined,
}));
vi.mock('@/lib/trial-refusal', () => ({
  useCanManageBilling: () => billing.canManage,
  useBillingAction: () => billing.action,
  useTrialRefusalAction: (isRefusal: boolean) => (isRefusal ? billing.action : undefined),
}));

// use-code-reviewer.ts re-exports from use-reviewer-permission, which imports
// useRouter from expo-router. Loading the real module in node blows up on the
// expo-router source map, so stub the surface the re-export reaches.
// The reviewer permission hook now observes the shared memberships read, whose
// owner gates it on the auth token; this suite exercises repo selection, not
// the role read.
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ hasSession: true, token: 'token' }),
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

function getToggleRepo(
  scope: string,
  platform: 'github' | 'gitlab' | 'bitbucket'
): { toggleRepo: (id: number | string) => void; deltaOptions: MutationOptions } {
  lastCapturedOptions = null;
  // eslint-disable-next-line react-hooks/rules-of-hooks
  const toggleRepo = useRepoSelectionToggle(scope, platform);
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (!lastCapturedOptions) {
    throw new Error('mutation options for useSaveReviewConfigDelta were not captured');
  }
  return { toggleRepo, deltaOptions: lastCapturedOptions };
}

function seedReviewConfigCache(ids: (number | string)[]) {
  reviewConfigCache = { selectedRepositoryIds: ids };
}

function countArrayIncludes(run: () => void): number {
  const nativeIncludes = Array.prototype.includes;
  let calls = 0;
  const includesSpy = vi.spyOn(Array.prototype, 'includes');
  includesSpy.mockImplementation(function countIncludes(
    this: readonly unknown[],
    searchElement: unknown,
    fromIndex?: number
  ): boolean {
    // Only the large selection arrays: a per-element scan shows up here.
    if (this.length >= 100) {
      calls += 1;
    }
    return nativeIncludes.call(this, searchElement, fromIndex);
  } as never);
  try {
    run();
  } finally {
    includesSpy.mockRestore();
  }
  return calls;
}

// Simulates a refetch response landing: the response first overwrites the
// cache, then the query cache notifies subscribers (the refetch-sync hook).
function fireRefetch(scope: string, selectedRepositoryIds: (number | string)[]) {
  reviewConfigCache = { selectedRepositoryIds };
  const queryKey =
    scope === PERSONAL_SCOPE
      ? ['personalReviewAgent', 'getReviewConfig']
      : ['organizations', 'reviewAgent', 'getReviewConfig'];
  if (!subscriptionState.capturedSubscribe) {
    throw new Error('refetch subscription was not captured');
  }
  subscriptionState.capturedSubscribe({
    type: 'updated',
    action: { type: 'success', data: { selectedRepositoryIds } },
    query: { queryHash: TanStackQuery.hashKey(queryKey) },
  });
}

beforeEach(() => {
  lastCapturedOptions = null;
  reviewConfigCache = undefined;
  skippedRepositoriesCache = undefined;
  subscriptionState.capturedSubscribe = null;
  personalPatchMutateMock.mockReset();
  orgPatchMutateMock.mockReset();
  invalidateQueriesMock.mockReset();
  reconcileFirstPageMock.mockClear();
  toastErrorMock.mockReset();
  mutateMock.mockReset();
  billing.canManage = false;
  billing.action = undefined;
  setQueryDataMock.mockClear();
  personalPatchMutateMock.mockResolvedValue({ success: true, webhookSync: null });
  orgPatchMutateMock.mockResolvedValue({ success: true, webhookSync: null });
});

afterEach(() => {
  clearReviewConfigSaveSenders();
  setSignOutActive(false);
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('useRepoSelectionToggle debounced delta sender', () => {
  it('collapses five rapid toggles into one mutation with the correct net delta', () => {
    vi.useFakeTimers();
    seedReviewConfigCache([1, 2]);
    const { toggleRepo } = getToggleRepo(PERSONAL_SCOPE, 'github');

    toggleRepo(3);
    toggleRepo(4);
    toggleRepo(5);
    toggleRepo(6);
    toggleRepo(7);

    expect(mutateMock).not.toHaveBeenCalled();

    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);

    expect(mutateMock).toHaveBeenCalledTimes(1);
    expect(mutateMock.mock.calls[0]?.[0]).toEqual({
      add: [3, 4, 5, 6, 7],
      remove: [],
      optimisticSelection: [1, 2, 3, 4, 5, 6, 7],
      authEpoch: currentAuthEpoch(),
    });
  });

  it('rolls back the optimistic cache to the server state when the save fails', () => {
    vi.useFakeTimers();
    seedReviewConfigCache([1, 2]);
    const { toggleRepo, deltaOptions } = getToggleRepo(PERSONAL_SCOPE, 'github');

    toggleRepo(3);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);

    expect(mutateMock).toHaveBeenCalledTimes(1);
    const vars = mutateMock.mock.calls[0]?.[0] as { optimisticSelection: unknown };
    deltaOptions.onError?.(new Error('Network unreachable'), vars);

    expect(reviewConfigCache?.selectedRepositoryIds).toEqual([1, 2]);
    // A transport failure has no explanation of its own: the save line, never
    // the transport's own sentence.
    expect(toastErrorMock).toHaveBeenCalledWith(i18n.t('codeReviewer.configSaveFailed'));
  });

  it('explains a trial refusal on the repository delta instead of quoting the server', () => {
    vi.useFakeTimers();
    seedReviewConfigCache([1, 2]);
    const { toggleRepo, deltaOptions } = getToggleRepo('org-1', 'github');

    toggleRepo(3);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);

    expect(mutateMock).toHaveBeenCalledTimes(1);
    const vars = mutateMock.mock.calls[0]?.[0] as { optimisticSelection: unknown };
    deltaOptions.onError?.(
      Object.assign(new Error(ORGANIZATION_TRIAL_EXPIRED_MESSAGE), {
        data: { code: 'FORBIDDEN', message: ORGANIZATION_TRIAL_EXPIRED_MESSAGE },
      }),
      vars
    );

    expect(toastErrorMock).toHaveBeenCalledWith(i18n.t('common.organizationTrialEnded'));
    expect(toastErrorMock).not.toHaveBeenCalledWith(ORGANIZATION_TRIAL_EXPIRED_MESSAGE);
  });

  it('offers a billing role the plan step beside the copy that offers it', () => {
    billing.canManage = true;
    billing.action = {
      label: i18n.t('organization.hub.manageBilling'),
      onPress: vi.fn<() => void>(),
    };
    vi.useFakeTimers();
    seedReviewConfigCache([1, 2]);
    const { toggleRepo, deltaOptions } = getToggleRepo('org-1', 'github');

    toggleRepo(3);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);

    expect(mutateMock).toHaveBeenCalledTimes(1);
    const vars = mutateMock.mock.calls[0]?.[0] as { optimisticSelection: unknown };
    deltaOptions.onError?.(
      Object.assign(new Error(ORGANIZATION_TRIAL_EXPIRED_MESSAGE), {
        data: { code: 'FORBIDDEN', message: ORGANIZATION_TRIAL_EXPIRED_MESSAGE },
      }),
      vars
    );

    expect(toastErrorMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith(i18n.t('common.organizationTrialEndedBilling'), {
      action: { label: billing.action.label, onClick: billing.action.onPress },
    });
  });

  it('keeps the copy and no step for a member of the organization', () => {
    vi.useFakeTimers();
    seedReviewConfigCache([1, 2]);
    const { toggleRepo, deltaOptions } = getToggleRepo('org-1', 'github');

    toggleRepo(3);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);

    expect(mutateMock).toHaveBeenCalledTimes(1);
    const vars = mutateMock.mock.calls[0]?.[0] as { optimisticSelection: unknown };
    deltaOptions.onError?.(
      Object.assign(new Error(ORGANIZATION_TRIAL_EXPIRED_MESSAGE), {
        data: { code: 'FORBIDDEN', message: ORGANIZATION_TRIAL_EXPIRED_MESSAGE },
      }),
      vars
    );

    // One argument: no step rides a refusal this reader cannot take.
    expect(toastErrorMock).toHaveBeenCalledWith(i18n.t('common.organizationTrialEnded'));
    expect(toastErrorMock.mock.calls[0]).toHaveLength(1);
  });

  it('sends nothing when the net delta is empty', () => {
    vi.useFakeTimers();
    seedReviewConfigCache([1, 2]);
    const { toggleRepo } = getToggleRepo(PERSONAL_SCOPE, 'github');

    toggleRepo(3);
    toggleRepo(3);

    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);

    expect(mutateMock).not.toHaveBeenCalled();
  });

  it('clears the pending intent after a net-zero toggle so a later refetch does not resurrect it', () => {
    vi.useFakeTimers();
    seedReviewConfigCache([1, 2]);
    const { toggleRepo } = getToggleRepo(PERSONAL_SCOPE, 'github');

    // Toggle a repo on then off within the debounce window: the net delta is
    // empty, so the pending intent must clear to the server state.
    toggleRepo(3);
    toggleRepo(3);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    expect(mutateMock).not.toHaveBeenCalled();

    // A later refetch lands with a different server selection (e.g. a web
    // edit). The cleared intent must not re-apply the stale selection.
    fireRefetch(PERSONAL_SCOPE, [1, 4]);

    expect(reviewConfigCache?.selectedRepositoryIds).toEqual([1, 4]);

    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    expect(mutateMock).not.toHaveBeenCalled();
  });

  it('diffs the next toggle against the last confirmed selection after a successful save', () => {
    vi.useFakeTimers();
    seedReviewConfigCache([1, 2]);
    const { toggleRepo, deltaOptions } = getToggleRepo(PERSONAL_SCOPE, 'github');

    toggleRepo(3);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    const firstVars = mutateMock.mock.calls[0]?.[0];
    deltaOptions.onSuccess?.({ success: true, webhookSync: null }, firstVars);

    toggleRepo(3);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);

    expect(mutateMock).toHaveBeenCalledTimes(2);
    expect(mutateMock.mock.calls[1]?.[0]).toEqual({
      add: [],
      remove: [3],
      optimisticSelection: [1, 2],
      authEpoch: currentAuthEpoch(),
    });
  });

  it('re-sends a toggle made during the settle-to-refetch window so it stays visible', () => {
    vi.useFakeTimers();
    seedReviewConfigCache([1, 2]);
    const { toggleRepo, deltaOptions } = getToggleRepo(PERSONAL_SCOPE, 'github');

    toggleRepo(3);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    expect(mutateMock).toHaveBeenCalledTimes(1);
    const firstVars = mutateMock.mock.calls[0]?.[0];

    // A second toggle lands while the first save is still in flight.
    toggleRepo(4);

    // The first save settles, then the invalidation refetch lands with only
    // the first delta applied.
    deltaOptions.onSuccess?.({ success: true, webhookSync: null }, firstVars);
    fireRefetch(PERSONAL_SCOPE, [1, 2, 3]);

    // The refetch must not erase the pending toggle from the cache.
    expect(reviewConfigCache?.selectedRepositoryIds).toEqual([1, 2, 3, 4]);

    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    expect(mutateMock).toHaveBeenCalledTimes(2);
    expect(mutateMock.mock.calls[1]?.[0]).toEqual({
      add: [4],
      remove: [],
      optimisticSelection: [1, 2, 3, 4],
      authEpoch: currentAuthEpoch(),
    });
  });

  it('diffs a large selection without per-element includes scans and keeps delta order', () => {
    vi.useFakeTimers();
    const server = Array.from({ length: 300 }, (_, index) => index + 1);
    seedReviewConfigCache(server);
    const { toggleRepo, deltaOptions } = getToggleRepo(PERSONAL_SCOPE, 'github');

    toggleRepo(2);
    toggleRepo(6);
    toggleRepo(4);
    toggleRepo(301);
    toggleRepo(303);
    toggleRepo(302);

    const fireIncludes = countArrayIncludes(() => {
      vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    });

    expect(fireIncludes).toBe(0);
    expect(mutateMock).toHaveBeenCalledTimes(1);
    const payload = mutateMock.mock.calls[0]?.[0] as {
      add: (number | string)[];
      remove: (number | string)[];
      optimisticSelection: (number | string)[];
    };
    expect(payload.add).toEqual([301, 303, 302]);
    expect(payload.remove).toEqual([2, 4, 6]);

    const successIncludes = countArrayIncludes(() => {
      deltaOptions.onSuccess?.({ success: true, webhookSync: null }, payload);
    });
    expect(successIncludes).toBe(0);
  });

  it('keeps the fetched selection and schedules nothing when a refetch reorders the pending selection', () => {
    vi.useFakeTimers();
    const server = Array.from({ length: 300 }, (_, index) => index + 1);
    seedReviewConfigCache(server);
    const { toggleRepo } = getToggleRepo(PERSONAL_SCOPE, 'github');

    toggleRepo(301);
    setQueryDataMock.mockClear();

    const reordered = [301, ...server.toReversed()];
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      const resyncIncludes = countArrayIncludes(() => {
        fireRefetch(PERSONAL_SCOPE, reordered);
      });
      expect(resyncIncludes).toBe(0);
      // Rescheduling the debounced send would call setTimeout here.
      expect(setTimeoutSpy).not.toHaveBeenCalled();
    } finally {
      setTimeoutSpy.mockRestore();
    }

    expect(setQueryDataMock).not.toHaveBeenCalled();
    expect(reviewConfigCache?.selectedRepositoryIds).toEqual(reordered);

    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    expect(mutateMock).not.toHaveBeenCalled();
  });

  it('resyncs the baseline with a refetched server selection so an external edit toggles correctly', () => {
    vi.useFakeTimers();
    seedReviewConfigCache([1]);
    const { toggleRepo, deltaOptions } = getToggleRepo(PERSONAL_SCOPE, 'github');

    // First toggle establishes a stale baseline of [1, 3].
    toggleRepo(3);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    const firstVars = mutateMock.mock.calls[0]?.[0];
    deltaOptions.onSuccess?.({ success: true, webhookSync: null }, firstVars);

    // External edit: the web app removes 3 and adds 2. A refetch lands.
    fireRefetch(PERSONAL_SCOPE, [1, 2]);

    // Toggling the externally-added repo must send remove:[2], not diff
    // against the stale [1, 3] baseline.
    toggleRepo(2);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);

    expect(mutateMock).toHaveBeenCalledTimes(2);
    expect(mutateMock.mock.calls[1]?.[0]).toEqual({
      add: [],
      remove: [2],
      optimisticSelection: [1],
      authEpoch: currentAuthEpoch(),
    });
  });

  it('sets networkMode to always so an offline flush does not pause the delta mutation', () => {
    const { deltaOptions } = getToggleRepo(PERSONAL_SCOPE, 'github');
    expect(deltaOptions.networkMode).toBe('always');
  });

  it('reserves the save-chain slot synchronously from mutate and reuses it in mutationFn', async () => {
    const key = `${PERSONAL_SCOPE}:github`;
    const gate = Promise.withResolvers<{ success: true; webhookSync: null }>();
    personalPatchMutateMock.mockReturnValueOnce(gate.promise);
    const { deltaOptions } = getToggleRepo(PERSONAL_SCOPE, 'github');
    const sender = getRepoSelectionSender(key, currentAuthEpoch());
    const vars: RepoSelectionSaveVars = {
      add: [3],
      remove: [],
      optimisticSelection: [1, 2, 3],
      authEpoch: currentAuthEpoch(),
    };

    sender.mutate?.(vars);

    // Registered before any mutationFn microtask: a reviewer toggle queued
    // next cannot end up waiting behind the save it must let finish first.
    expect(hasInFlightSave(key)).toBe(true);
    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);

    const mutationPromise = deltaOptions.mutationFn?.(vars);
    if (mutationPromise === undefined) {
      throw new Error('expected mutationFn to return the reserved promise');
    }
    let toggleRan = false;
    const togglePromise = chainAccountSave(key, async () => {
      await mutationPromise;
      toggleRan = true;
    });

    gate.resolve({ success: true, webhookSync: null });
    await Promise.all([mutationPromise, togglePromise]);

    expect(toggleRan).toBe(true);
    // Reusing the reservation avoids sending the same delta twice.
    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(hasInFlightSave(key)).toBe(false);
  });

  it('reschedules a failed earlier delta when a newer save is in flight without rolling back newer intent', () => {
    vi.useFakeTimers();
    seedReviewConfigCache([1, 2]);
    const key = `${PERSONAL_SCOPE}:github`;
    const epoch = currentAuthEpoch();
    const { toggleRepo, deltaOptions } = getToggleRepo(PERSONAL_SCOPE, 'github');

    toggleRepo(3);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    const first = mutateMock.mock.calls[0]?.[0] as RepoSelectionSaveVars;

    toggleRepo(4);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    expect(mutateMock).toHaveBeenCalledTimes(2);
    const second = mutateMock.mock.calls[1]?.[0] as RepoSelectionSaveVars;
    expect(second.add).toEqual([4]);

    deltaOptions.onError?.(new Error('save failed'), first);

    const sender = getRepoSelectionSender(key, epoch);
    expect(reviewConfigCache?.selectedRepositoryIds).toEqual([1, 2, 3, 4]);
    expect(sender.pendingSelection).toEqual([1, 2, 3, 4]);
    expect(sender.serverSelection).toEqual([1, 2]);

    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    expect(mutateMock).toHaveBeenCalledTimes(3);
    const repair = mutateMock.mock.calls[2]?.[0] as RepoSelectionSaveVars;
    expect(repair).toMatchObject({
      add: [3],
      remove: [],
      optimisticSelection: [1, 2, 3, 4],
    });

    // The newer save confirming its own delta must not confirm the failed one
    // or clear the still-missing intent.
    deltaOptions.onSuccess?.({ success: true, webhookSync: null }, second);
    expect(sender.serverSelection).toEqual([1, 2, 4]);
    expect(sender.pendingSelection).toEqual([1, 2, 3, 4]);
    expect(reviewConfigCache?.selectedRepositoryIds).toEqual([1, 2, 3, 4]);

    deltaOptions.onSuccess?.({ success: true, webhookSync: null }, repair);
    expect(sender.serverSelection).toHaveLength(4);
    expect(sender.serverSelection).toEqual(expect.arrayContaining([1, 2, 3, 4]));
    expect(sender.pendingSelection).toBeNull();
  });

  it('releases the exact dispatched entry when a repair shares the optimistic selection', () => {
    vi.useFakeTimers();
    seedReviewConfigCache([1, 2]);
    const key = `${PERSONAL_SCOPE}:github`;
    const { toggleRepo, deltaOptions } = getToggleRepo(PERSONAL_SCOPE, 'github');

    toggleRepo(3);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    const first = mutateMock.mock.calls[0]?.[0] as RepoSelectionSaveVars;

    toggleRepo(4);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    const second = mutateMock.mock.calls[1]?.[0] as RepoSelectionSaveVars;

    deltaOptions.onError?.(new Error('save failed'), first);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    const repair = mutateMock.mock.calls[2]?.[0] as RepoSelectionSaveVars;
    expect(repair.optimisticSelection).toBe(second.optimisticSelection);

    // Settle the repair before the newer save: matching by optimisticSelection
    // reference would release `second` instead and fold the wrong patch.
    deltaOptions.onSuccess?.({ success: true, webhookSync: null }, repair);
    const sender = getRepoSelectionSender(key, currentAuthEpoch());
    expect(sender.inFlight).toHaveLength(1);
    expect(sender.serverSelection).toEqual([1, 2, 3]);

    deltaOptions.onSuccess?.({ success: true, webhookSync: null }, second);
    expect(sender.inFlight).toEqual([]);
    expect(sender.serverSelection).toEqual([1, 2, 3, 4]);
    expect(sender.pendingSelection).toBeNull();
  });
});

describe('account boundary', () => {
  it('drops a pending toggle when the auth epoch advances', () => {
    vi.useFakeTimers();
    seedReviewConfigCache([1, 2]);
    const { toggleRepo } = getToggleRepo(PERSONAL_SCOPE, 'github');

    toggleRepo(3);
    bumpAuthEpoch();

    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);

    expect(mutateMock).not.toHaveBeenCalled();
  });

  it('drops the armed timer when the session-scoped state is cleared', () => {
    vi.useFakeTimers();
    seedReviewConfigCache([1, 2]);
    const { toggleRepo } = getToggleRepo(PERSONAL_SCOPE, 'github');

    toggleRepo(3);
    clearRepoSelectionSenders();

    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);

    expect(mutateMock).not.toHaveBeenCalled();
  });

  it('holds the send while sign-out is active', () => {
    vi.useFakeTimers();
    seedReviewConfigCache([1, 2]);
    const { toggleRepo } = getToggleRepo(PERSONAL_SCOPE, 'github');

    toggleRepo(3);
    setSignOutActive(true);

    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);

    expect(mutateMock).not.toHaveBeenCalled();
  });

  it('releases an in-flight delta save that succeeds while sign-out is active', () => {
    vi.useFakeTimers();
    seedReviewConfigCache([1, 2]);
    const key = `${PERSONAL_SCOPE}:github`;
    const { toggleRepo, deltaOptions } = getToggleRepo(PERSONAL_SCOPE, 'github');

    toggleRepo(3);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    const vars = mutateMock.mock.calls[0]?.[0] as RepoSelectionSaveVars;

    setSignOutActive(true);
    deltaOptions.onSuccess?.({ success: true, webhookSync: null }, vars);

    const sender = getRepoSelectionSender(key, currentAuthEpoch());
    expect(sender.inFlight).toEqual([]);
    expect(sender.pendingSelection).toBeNull();
    expect(sender.hasPending()).toBe(false);
  });

  it('reschedules a failed delta save after sign-out aborts', () => {
    vi.useFakeTimers();
    seedReviewConfigCache([1, 2]);
    const key = `${PERSONAL_SCOPE}:github`;
    const { toggleRepo, deltaOptions } = getToggleRepo(PERSONAL_SCOPE, 'github');

    toggleRepo(3);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    const vars = mutateMock.mock.calls[0]?.[0] as RepoSelectionSaveVars;

    setSignOutActive(true);
    deltaOptions.onError?.(new Error('Network unreachable'), vars);

    const sender = getRepoSelectionSender(key, currentAuthEpoch());
    expect(sender.inFlight).toEqual([]);
    expect(toastErrorMock).not.toHaveBeenCalled();

    setSignOutActive(false);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    expect(mutateMock).toHaveBeenCalledTimes(2);
    expect(mutateMock.mock.calls[1]?.[0]).toMatchObject({
      add: [3],
      remove: [],
      optimisticSelection: [1, 2, 3],
    });
  });

  it('keeps a failed delta save pending when sign-out outlasts the debounce', () => {
    vi.useFakeTimers();
    seedReviewConfigCache([1, 2]);
    const key = `${PERSONAL_SCOPE}:github`;
    const { toggleRepo, deltaOptions } = getToggleRepo(PERSONAL_SCOPE, 'github');

    toggleRepo(3);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    const vars = mutateMock.mock.calls[0]?.[0] as RepoSelectionSaveVars;

    setSignOutActive(true);
    deltaOptions.onError?.(new Error('Network unreachable'), vars);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS * 2);

    const sender = getRepoSelectionSender(key, currentAuthEpoch());
    expect(sender.pendingSelection).toEqual([1, 2, 3]);
    expect(mutateMock).toHaveBeenCalledTimes(1);

    setSignOutActive(false);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    expect(mutateMock).toHaveBeenCalledTimes(2);
    expect(mutateMock.mock.calls[1]?.[0]).toMatchObject({
      add: [3],
      remove: [],
      optimisticSelection: [1, 2, 3],
    });
    expect(reviewConfigCache?.selectedRepositoryIds).toEqual([1, 2, 3]);
  });

  it('keeps the fetched selection when a refetch arrives under a later epoch', () => {
    vi.useFakeTimers();
    seedReviewConfigCache([1, 2]);
    const { toggleRepo } = getToggleRepo(PERSONAL_SCOPE, 'github');

    toggleRepo(3);
    bumpAuthEpoch();

    fireRefetch(PERSONAL_SCOPE, [1, 2]);

    expect(reviewConfigCache?.selectedRepositoryIds).toEqual([1, 2]);

    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    expect(mutateMock).not.toHaveBeenCalled();
  });

  it('diffs the next toggle against the refetched selection after an epoch change', () => {
    vi.useFakeTimers();
    seedReviewConfigCache([1, 2]);
    const first = getToggleRepo(PERSONAL_SCOPE, 'github');

    first.toggleRepo(3);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    const staleVars = mutateMock.mock.calls[0]?.[0];

    // A later mount under a new epoch refetches its own selection.
    bumpAuthEpoch();
    const second = getToggleRepo(PERSONAL_SCOPE, 'github');
    seedReviewConfigCache([1, 2]);
    fireRefetch(PERSONAL_SCOPE, [1, 2]);
    mutateMock.mockClear();

    first.deltaOptions.onSuccess?.({ success: true, webhookSync: null }, staleVars);

    // The next account's first toggle diffs against its own server selection.
    second.toggleRepo(4);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);

    expect(mutateMock).toHaveBeenCalledTimes(1);
    expect(mutateMock.mock.calls[0]?.[0]).toEqual({
      add: [4],
      remove: [],
      optimisticSelection: [1, 2, 4],
      authEpoch: currentAuthEpoch(),
    });
  });

  it('leaves the cache and toast untouched for a failed save under a later epoch', () => {
    vi.useFakeTimers();
    seedReviewConfigCache([1, 2]);
    const { toggleRepo, deltaOptions } = getToggleRepo(PERSONAL_SCOPE, 'github');

    toggleRepo(3);
    vi.advanceTimersByTime(REPO_SELECTION_DEBOUNCE_MS);
    const staleVars = mutateMock.mock.calls[0]?.[0];

    bumpAuthEpoch();
    seedReviewConfigCache([9, 10]);
    deltaOptions.onError?.(new Error('Network unreachable'), staleVars);

    expect(reviewConfigCache?.selectedRepositoryIds).toEqual([9, 10]);
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it('does not send a queued delta save after the auth epoch advances', async () => {
    const { deltaOptions } = getToggleRepo(PERSONAL_SCOPE, 'github');
    const staleEpoch = currentAuthEpoch();
    bumpAuthEpoch();

    await expect(
      deltaOptions.mutationFn?.({
        add: [3],
        remove: [],
        optimisticSelection: [1, 2, 3],
        authEpoch: staleEpoch,
      })
    ).rejects.toThrow();
    expect(personalPatchMutateMock).not.toHaveBeenCalled();
  });

  it('does not send a queued delta save while sign-out is active', async () => {
    const { deltaOptions } = getToggleRepo(PERSONAL_SCOPE, 'github');
    setSignOutActive(true);

    await expect(
      deltaOptions.mutationFn?.({
        add: [3],
        remove: [],
        optimisticSelection: [1, 2, 3],
        authEpoch: currentAuthEpoch(),
      })
    ).rejects.toThrow();
    expect(personalPatchMutateMock).not.toHaveBeenCalled();
  });

  it('does not write the GitLab warning when the epoch advances during the delta save', async () => {
    const gate = Promise.withResolvers<unknown>();
    orgPatchMutateMock.mockReturnValueOnce(gate.promise);
    const { deltaOptions } = getToggleRepo('org_42', 'gitlab');
    const epoch = currentAuthEpoch();

    const pending = deltaOptions.mutationFn?.({
      add: [3],
      remove: [],
      optimisticSelection: [3],
      authEpoch: epoch,
    });
    expect(orgPatchMutateMock).toHaveBeenCalledTimes(1);

    bumpAuthEpoch();
    gate.resolve({ success: true, webhookSync: { errors: ['repo 3 webhook sync failed'] } });

    await expect(pending).rejects.toThrow();
    expect(setQueryDataMock).not.toHaveBeenCalledWith(
      ['codeReviewerGitLabWebhookWarning', 'org_42', 'gitlab'],
      true
    );
  });
});

describe('useSaveReviewConfigDelta mutationFn payload shape', () => {
  it('sends a numeric delta for a personal github patch and drops string ids', async () => {
    const { deltaOptions } = getToggleRepo(PERSONAL_SCOPE, 'github');

    await deltaOptions.mutationFn?.({
      add: [3, 4, 'bitbucket-uuid'],
      remove: [1, 'bitbucket-uuid-2'],
      optimisticSelection: [2, 3, 4],
      authEpoch: currentAuthEpoch(),
    });

    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(personalPatchMutateMock.mock.calls[0]?.[0]).toEqual({
      platform: 'github',
      selectedRepositoryDelta: { add: [3, 4], remove: [1] },
    });
    expect(orgPatchMutateMock).not.toHaveBeenCalled();
  });

  it('sends a mixed delta and autoConfigureWebhooks for an org gitlab patch', async () => {
    const { deltaOptions } = getToggleRepo('org_42', 'gitlab');

    await deltaOptions.mutationFn?.({
      add: [3, 'bitbucket-uuid'],
      remove: [1],
      optimisticSelection: [3, 'bitbucket-uuid'],
      authEpoch: currentAuthEpoch(),
    });

    expect(orgPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(orgPatchMutateMock.mock.calls[0]?.[0]).toEqual({
      organizationId: 'org_42',
      platform: 'gitlab',
      selectedRepositoryDelta: { add: [3, 'bitbucket-uuid'], remove: [1] },
      autoConfigureWebhooks: true,
    });
    expect(personalPatchMutateMock).not.toHaveBeenCalled();
  });

  it('sends a numeric delta and autoConfigureWebhooks for a personal gitlab patch', async () => {
    const { deltaOptions } = getToggleRepo(PERSONAL_SCOPE, 'gitlab');

    await deltaOptions.mutationFn?.({
      add: [3],
      remove: [1],
      optimisticSelection: [3],
      authEpoch: currentAuthEpoch(),
    });

    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(personalPatchMutateMock.mock.calls[0]?.[0]).toEqual({
      platform: 'gitlab',
      selectedRepositoryDelta: { add: [3], remove: [1] },
      autoConfigureWebhooks: true,
    });
    expect(orgPatchMutateMock).not.toHaveBeenCalled();
  });

  it('writes the GitLab webhook warning flag when a delta save reports sync errors', async () => {
    orgPatchMutateMock.mockResolvedValue({
      success: true,
      webhookSync: { errors: ['repo 3 webhook sync failed'] },
    });
    const { deltaOptions } = getToggleRepo('org_42', 'gitlab');

    await deltaOptions.mutationFn?.({
      add: [3],
      remove: [],
      optimisticSelection: [3],
      authEpoch: currentAuthEpoch(),
    });

    expect(setQueryDataMock).toHaveBeenCalledWith(
      ['codeReviewerGitLabWebhookWarning', 'org_42', 'gitlab'],
      true
    );
  });

  it('leaves the GitLab webhook warning flag alone when a delta save reports no sync', async () => {
    orgPatchMutateMock.mockResolvedValue({ success: true, webhookSync: null });
    const { deltaOptions } = getToggleRepo('org_42', 'gitlab');

    await deltaOptions.mutationFn?.({
      add: [3],
      remove: [],
      optimisticSelection: [3],
      authEpoch: currentAuthEpoch(),
    });

    expect(setQueryDataMock).not.toHaveBeenCalled();
  });

  it('drops a re-added repository from the cached GitLab skipped list', async () => {
    skippedRepositoriesCache = [
      { projectId: 3, repoFullName: 'acme/payments', reason: 'Project access token failed.' },
      { projectId: 5, repoFullName: 'acme/billing', reason: 'Project access token failed.' },
    ];
    const { deltaOptions } = getToggleRepo('org_42', 'gitlab');

    await deltaOptions.mutationFn?.({
      add: [3],
      remove: [],
      optimisticSelection: [3],
      authEpoch: currentAuthEpoch(),
    });

    expect(setQueryDataMock).toHaveBeenCalledWith(
      ['codeReviewerGitLabSkippedRepositories', 'org_42', 'gitlab'],
      [expect.objectContaining({ projectId: 5 })]
    );
  });
});

// The delta save settles through the same refresh as the other reviewer
// writes: the config read it changed, then the organization audit log's page
// one. The personal scope writes no organization audit row, so it has none to
// refresh, and a save superseded by a later sign-in refreshes nothing.
describe('delta save refresh of the organization audit log', () => {
  const ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  it('reconciles the audit log page one for an organization scope', async () => {
    const { deltaOptions } = getToggleRepo(ORG_ID, 'github');

    await deltaOptions.onSettled?.(undefined, undefined, { authEpoch: currentAuthEpoch() });

    expect(reconcileFirstPageMock).toHaveBeenCalledExactlyOnceWith(queryClientMock, [
      'organizations.auditLogs.list',
      ORG_ID,
    ]);
    // The config invalidation this save already made stays exactly as it was.
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['organizations', 'reviewAgent', 'getReviewConfig'],
    });
  });

  it('reconciles nothing on the audit log for the personal scope', async () => {
    const { deltaOptions } = getToggleRepo(PERSONAL_SCOPE, 'github');

    await deltaOptions.onSettled?.(undefined, undefined, { authEpoch: currentAuthEpoch() });

    expect(reconcileFirstPageMock).not.toHaveBeenCalled();
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['personalReviewAgent', 'getReviewConfig'],
    });
  });

  it('refreshes nothing for a save whose epoch a later sign-in superseded', async () => {
    const { deltaOptions } = getToggleRepo(ORG_ID, 'github');
    const staleEpoch = currentAuthEpoch();
    bumpAuthEpoch();

    await deltaOptions.onSettled?.(undefined, undefined, { authEpoch: staleEpoch });

    expect(reconcileFirstPageMock).not.toHaveBeenCalled();
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
  });
});
