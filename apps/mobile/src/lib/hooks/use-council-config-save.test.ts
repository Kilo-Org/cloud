/* eslint-disable max-lines -- the debounced council sender and rollback suites share one mock harness */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as TanStackQuery from '@tanstack/react-query';
import type * as ReactModule from 'react';

import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { type CouncilConfig } from '@/lib/code-reviewer-config';
import { chainAccountSave } from '@/lib/hooks/account-save-chain';
import { hasInFlightSave } from '@/lib/hooks/save-chain';
import type * as InfiniteRetentionModule from '@/lib/query/infinite-retention';

import {
  clearCouncilSaveSenders,
  COUNCIL_SAVE_DEBOUNCE_MS,
  COUNCIL_SAVE_SENDER_IDLE_TTL_MS,
  COUNCIL_SAVE_SENDERS_MAX,
  councilSaveSenderCount,
  type CouncilSaveVars,
  getCouncilSaveSender,
} from './council-save-senders';
import { clearReviewConfigSaveSenders } from './review-config-save-senders';
import { useCouncilConfigSave } from './use-council-config-save';

type MutationOptions = {
  mutationFn?: (vars: unknown) => Promise<unknown>;
  onError?: (error: unknown, vars?: unknown) => void;
  onSettled?: (data?: unknown, error?: unknown, vars?: unknown) => Promise<void> | void;
  onSuccess?: (data: unknown, vars?: unknown) => void;
};

type CachedConfig = {
  council: CouncilConfig | null;
  councilEnabledRepositoryIds: (number | string)[];
};

const orgPatchMutateMock = vi.hoisted(() => vi.fn());
const invalidateQueriesMock = vi.hoisted(() => vi.fn());
const reconcileFirstPageMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const announceFailureMock = vi.hoisted(() => vi.fn());
const mutateMock = vi.hoisted(() => vi.fn());

const queryState = vi.hoisted(() => ({
  cache: undefined as CachedConfig | undefined,
  capturedSubscribe: null as ((event: unknown) => void) | null,
}));

const queryClientMock = {
  getQueryData: () => queryState.cache,
  setQueryData: (
    _key: unknown,
    updater:
      | CachedConfig
      | undefined
      | ((old: CachedConfig | undefined) => CachedConfig | undefined)
  ) => {
    queryState.cache = typeof updater === 'function' ? updater(queryState.cache) : updater;
    return queryState.cache;
  },
  invalidateQueries: invalidateQueriesMock,
  getQueryCache: () => ({
    // eslint-disable-next-line promise/prefer-await-to-callbacks -- a cache subscription is callback-based by design
    subscribe: (cb: (event: unknown) => void) => {
      queryState.capturedSubscribe = cb;
      return () => {
        queryState.capturedSubscribe = null;
      };
    },
  }),
};

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    // Real useEffect needs a rendering context; run the effect synchronously so
    // the refetch-sync subscription is set up when the hook is called as a plain
    // function.
    useEffect: vi.fn((fn: () => void) => {
      fn();
    }),
  };
});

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

vi.mock('@/lib/query/infinite-retention', async importOriginal => {
  const actual = await importOriginal<typeof InfiniteRetentionModule>();
  return { ...actual, reconcileFirstPage: reconcileFirstPageMock };
});

vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  useReviewConfigQueryKey: (scope: string, platform: string) => ['reviewConfig', scope, platform],
  useReviewConfigCacheReader: () => () => queryState.cache,
  announceReviewerSaveFailure: (error: unknown, fallback: string, refusal: unknown) =>
    announceFailureMock(error, fallback, refusal),
}));

vi.mock('@/lib/hooks/reviewer-refusal', () => ({
  useReviewerBillingRefusal: () => ({ canManageBilling: false, action: undefined }),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      reviewAgent: {
        getReviewConfig: {
          queryKey: () => ['reviewConfig'],
          queryOptions: (input: unknown) => ({ queryKey: ['reviewConfig', input] }),
        },
      },
    },
  }),
  trpcClient: {
    organizations: {
      reviewAgent: {
        // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
        patchReviewConfig: { mutate: (vars: unknown) => orgPatchMutateMock(vars) },
      },
    },
  },
}));

let lastCapturedOptions: MutationOptions | null = null;

function baseCouncil(overrides: Partial<CouncilConfig> = {}): CouncilConfig {
  return {
    enabled: true,
    aggregation_strategy: 'advisory',
    specialists: [
      {
        id: 'security',
        role: 'security',
        name: 'Security',
        enabled: true,
        required: false,
        lens: '',
      },
      {
        id: 'performance',
        role: 'performance',
        name: 'Performance',
        enabled: true,
        required: false,
        lens: '',
      },
    ],
    ...overrides,
  };
}

function seedCache(config: CachedConfig) {
  queryState.cache = config;
}

type CouncilPatch = {
  council?: CouncilConfig;
  councilEnabledRepositoryIds?: (number | string)[];
};

function sentPatch(): CouncilPatch {
  const vars = mutateMock.mock.calls[0]?.[0] as { patch?: CouncilPatch } | undefined;
  if (!vars?.patch) {
    throw new Error('expected a patch request to have been sent');
  }
  return vars.patch;
}

function sentVars(index = 0): CouncilSaveVars {
  const vars = mutateMock.mock.calls[index]?.[0] as CouncilSaveVars | undefined;
  if (!vars) {
    throw new Error(`expected patch request ${index + 1} to have been sent`);
  }
  return vars;
}

function getSave(scope = 'org-1', platform: 'github' | 'gitlab' = 'github') {
  lastCapturedOptions = null;
  // eslint-disable-next-line react-hooks/rules-of-hooks
  const save = useCouncilConfigSave(scope, platform);
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (!lastCapturedOptions) {
    throw new Error('mutation options for useCouncilConfigSave were not captured');
  }
  return { save, options: lastCapturedOptions as MutationOptions };
}

function fireRefetch(data: CachedConfig) {
  queryState.cache = data;
  if (!queryState.capturedSubscribe) {
    throw new Error('refetch subscription was not captured');
  }
  queryState.capturedSubscribe({
    type: 'updated',
    action: { type: 'success', data },
    query: { queryHash: TanStackQuery.hashKey(['reviewConfig', 'org-1', 'github']) },
  });
}

beforeEach(() => {
  lastCapturedOptions = null;
  queryState.cache = undefined;
  queryState.capturedSubscribe = null;
  orgPatchMutateMock.mockReset();
  orgPatchMutateMock.mockResolvedValue({ success: true });
  invalidateQueriesMock.mockReset();
  reconcileFirstPageMock.mockClear();
  announceFailureMock.mockReset();
  mutateMock.mockReset();
});

afterEach(() => {
  clearReviewConfigSaveSenders();
  setSignOutActive(false);
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('useCouncilConfigSave coalesced sender', () => {
  it('collapses rapid repository opt-ins into one debounced patch', () => {
    vi.useFakeTimers();
    const council = baseCouncil();
    seedCache({ council, councilEnabledRepositoryIds: [1] });
    const { save } = getSave();

    save.setRepositoryEnabled(2, true);
    save.setRepositoryEnabled(3, true);
    save.setRepositoryEnabled(4, true);

    expect(queryState.cache?.councilEnabledRepositoryIds).toEqual([1, 2, 3, 4]);
    expect(mutateMock).not.toHaveBeenCalled();

    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);

    expect(mutateMock).toHaveBeenCalledTimes(1);
    expect(mutateMock.mock.calls[0]?.[0]).toEqual({
      patch: { councilEnabledRepositoryIds: [1, 2, 3, 4] },
      optimisticState: { council, councilEnabledRepositoryIds: [1, 2, 3, 4] },
      authEpoch: currentAuthEpoch(),
    });
  });

  it('sends no request when repository toggles return to the server snapshot', () => {
    vi.useFakeTimers();
    const council = baseCouncil();
    seedCache({ council, councilEnabledRepositoryIds: [1] });
    const { save } = getSave();

    save.setRepositoryEnabled(2, true);
    save.setRepositoryEnabled(2, false);

    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);

    expect(mutateMock).not.toHaveBeenCalled();
    expect(queryState.cache?.councilEnabledRepositoryIds).toEqual([1]);
  });

  it('sends no request when the council switch returns to the server snapshot', () => {
    vi.useFakeTimers();
    const council = baseCouncil();
    seedCache({ council, councilEnabledRepositoryIds: [] });
    const { save } = getSave();

    save.setCouncilEnabled(false);
    save.setCouncilEnabled(true);

    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);

    expect(mutateMock).not.toHaveBeenCalled();
    expect(queryState.cache?.councilEnabledRepositoryIds).toEqual([]);
    expect(queryState.cache?.council?.enabled).toBe(true);
  });

  it('includes the council config and clears opt-ins when no council is stored', () => {
    vi.useFakeTimers();
    seedCache({ council: null, councilEnabledRepositoryIds: [] });
    const { save } = getSave();

    save.setRepositoryEnabled(7, true);
    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);

    expect(mutateMock).toHaveBeenCalledTimes(1);
    const patch = sentPatch();
    expect(patch.council?.enabled).toBe(true);
    expect(patch.councilEnabledRepositoryIds).toEqual([7]);
  });

  it('clears opt-ins in the same patch that turns the council off', () => {
    vi.useFakeTimers();
    const council = baseCouncil();
    seedCache({ council, councilEnabledRepositoryIds: [1] });
    const { save } = getSave();

    save.setCouncilEnabled(false);
    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);

    const patch = sentPatch();
    expect(patch.council?.enabled).toBe(false);
    expect(patch.councilEnabledRepositoryIds).toEqual([]);
  });

  it('rolls back the optimistic cache on failure when no newer revision superseded it', () => {
    vi.useFakeTimers();
    const council = baseCouncil();
    seedCache({ council, councilEnabledRepositoryIds: [1] });
    const { save, options } = getSave();

    save.setRepositoryEnabled(2, true);
    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);
    const vars = mutateMock.mock.calls[0]?.[0];

    options.onError?.(new Error('save failed'), vars);

    expect(queryState.cache?.councilEnabledRepositoryIds).toEqual([1]);
    expect(announceFailureMock).toHaveBeenCalledTimes(1);
  });

  it('keeps a newer optimistic revision when an older save fails', () => {
    vi.useFakeTimers();
    const council = baseCouncil();
    seedCache({ council, councilEnabledRepositoryIds: [1] });
    const { save, options } = getSave();

    save.setRepositoryEnabled(2, true);
    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);
    const vars = mutateMock.mock.calls[0]?.[0];

    save.setRepositoryEnabled(3, true);
    options.onError?.(new Error('save failed'), vars);

    expect(queryState.cache?.councilEnabledRepositoryIds).toEqual([1, 2, 3]);
    expect(announceFailureMock).toHaveBeenCalledTimes(1);
  });

  it('preserves pending intent across a background refetch and reschedules the send', () => {
    vi.useFakeTimers();
    const council = baseCouncil();
    seedCache({ council, councilEnabledRepositoryIds: [1] });
    const { save } = getSave();

    save.setRepositoryEnabled(2, true);
    fireRefetch({ council, councilEnabledRepositoryIds: [3] });

    expect(queryState.cache?.councilEnabledRepositoryIds).toEqual([1, 2]);
    expect(mutateMock).not.toHaveBeenCalled();

    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);

    expect(mutateMock).toHaveBeenCalledTimes(1);
    expect(sentPatch()).toEqual({
      councilEnabledRepositoryIds: [1, 2],
    });
  });

  it('drops pending sends on clear and ignores an inactive auth epoch', () => {
    vi.useFakeTimers();
    const council = baseCouncil();
    seedCache({ council, councilEnabledRepositoryIds: [1] });
    const { save } = getSave();

    save.setRepositoryEnabled(2, true);
    clearCouncilSaveSenders();
    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);
    expect(mutateMock).not.toHaveBeenCalled();

    const second = getSave();
    second.save.setRepositoryEnabled(3, true);
    bumpAuthEpoch();
    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);
    expect(mutateMock).not.toHaveBeenCalled();
  });

  it('evicts idle senders past the TTL while keeping active ones', () => {
    vi.useFakeTimers();
    const epoch = currentAuthEpoch();
    const idle = getCouncilSaveSender('idle:github', epoch);
    const active = getCouncilSaveSender('active:github', epoch);
    active.pendingState = { council: baseCouncil(), councilEnabledRepositoryIds: [] };

    vi.advanceTimersByTime(COUNCIL_SAVE_SENDER_IDLE_TTL_MS);
    getCouncilSaveSender('next:github', epoch);

    expect(councilSaveSenderCount()).toBe(2);
    expect(getCouncilSaveSender('active:github', epoch)).toBe(active);
    expect(getCouncilSaveSender('idle:github', epoch)).not.toBe(idle);
  });

  it('bounds retained senders by evicting the least recently used idle entry', () => {
    vi.useFakeTimers();
    const epoch = currentAuthEpoch();
    const senders: ReturnType<typeof getCouncilSaveSender>[] = [];
    for (let index = 0; index < COUNCIL_SAVE_SENDERS_MAX; index += 1) {
      senders.push(getCouncilSaveSender(`org-${index}:github`, epoch));
      vi.advanceTimersByTime(1);
    }
    expect(councilSaveSenderCount()).toBe(COUNCIL_SAVE_SENDERS_MAX);

    getCouncilSaveSender('org-extra:github', epoch);
    expect(councilSaveSenderCount()).toBe(COUNCIL_SAVE_SENDERS_MAX);

    const oldest = senders[0];
    if (oldest === undefined) {
      throw new Error('expected the oldest sender');
    }
    expect(getCouncilSaveSender('org-0:github', epoch)).not.toBe(oldest);
  });

  it('sends a revert toggle whose debounce fires while the earlier save is still pending', () => {
    vi.useFakeTimers();
    const council = baseCouncil();
    seedCache({ council, councilEnabledRepositoryIds: [1] });
    const { save, options } = getSave();

    save.setRepositoryEnabled(2, true);
    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);
    expect(mutateMock).toHaveBeenCalledTimes(1);
    const first = sentVars(0);
    expect(first.patch).toEqual({ councilEnabledRepositoryIds: [1, 2] });

    // The first save is still in flight when the user reverts the toggle and
    // the revert's own debounce window elapses.
    save.setRepositoryEnabled(2, false);
    expect(queryState.cache?.councilEnabledRepositoryIds).toEqual([1]);
    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);

    expect(mutateMock).toHaveBeenCalledTimes(2);
    const second = sentVars(1);
    expect(second.patch).toEqual({ councilEnabledRepositoryIds: [1] });
    expect(second.optimisticState).toEqual({ council, councilEnabledRepositoryIds: [1] });

    // Save #1 confirms [1,2], but the revert is still pending and must not be
    // discarded by that confirmation or by the refetch of the new snapshot.
    options.onSuccess?.({ success: true }, first);
    expect(queryState.cache?.councilEnabledRepositoryIds).toEqual([1]);
    fireRefetch({ council, councilEnabledRepositoryIds: [1, 2] });
    expect(queryState.cache?.councilEnabledRepositoryIds).toEqual([1]);
    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);
    expect(mutateMock).toHaveBeenCalledTimes(2);

    // The revert's own save settles to [1] and clears the pending intent.
    options.onSuccess?.({ success: true }, second);
    fireRefetch({ council, councilEnabledRepositoryIds: [1] });
    expect(queryState.cache?.councilEnabledRepositoryIds).toEqual([1]);
  });

  it('keeps a toggle that returns to the first confirmed state while the revert is in flight', () => {
    vi.useFakeTimers();
    const council = baseCouncil();
    seedCache({ council, councilEnabledRepositoryIds: [1] });
    const { save, options } = getSave();

    // Save #1 opts repository 2 in.
    save.setRepositoryEnabled(2, true);
    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);
    const first = sentVars(0);

    // Save #2 reverts it while Save #1 is still pending and queues behind it.
    save.setRepositoryEnabled(2, false);
    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);
    const second = sentVars(1);
    expect(second.patch).toEqual({ councilEnabledRepositoryIds: [1] });

    // Save #1 confirms [1,2] while Save #2 is still queued.
    options.onSuccess?.({ success: true }, first);

    // The third toggle returns to [1,2], matching the newly confirmed snapshot,
    // but Save #2 will still overwrite the server with [1], so it must be sent.
    save.setRepositoryEnabled(2, true);
    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);

    expect(mutateMock).toHaveBeenCalledTimes(3);
    const third = sentVars(2);
    expect(third.patch).toEqual({ councilEnabledRepositoryIds: [1, 2] });

    // Save #2 confirms [1]; the third toggle stays pending until Save #3 wins.
    options.onSuccess?.({ success: true }, second);
    expect(queryState.cache?.councilEnabledRepositoryIds).toEqual([1, 2]);

    options.onSuccess?.({ success: true }, third);
    fireRefetch({ council, councilEnabledRepositoryIds: [1, 2] });
    expect(queryState.cache?.councilEnabledRepositoryIds).toEqual([1, 2]);
  });

  it('resends a field from a failed earlier save that the next in-flight save omitted', () => {
    vi.useFakeTimers();
    const council = baseCouncil({ enabled: false });
    seedCache({ council, councilEnabledRepositoryIds: [] });
    const { save, options } = getSave();

    save.setCouncilEnabled(true);
    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);
    const enable = sentVars(0);
    expect(enable.patch).toEqual({ council: { ...council, enabled: true } });

    save.setRepositoryEnabled(7, true);
    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);
    const optIn = sentVars(1);
    expect(optIn.patch).toEqual({ councilEnabledRepositoryIds: [7] });

    // The enable fails while the opt-in is already queued behind it.
    options.onError?.(new Error('save failed'), enable);
    expect(queryState.cache?.council?.enabled).toBe(true);

    // The opt-in carries only the ids, so it cannot restore the failed enable.
    options.onSuccess?.({ success: true }, optIn);
    expect(queryState.cache?.council?.enabled).toBe(true);
    expect(queryState.cache?.councilEnabledRepositoryIds).toEqual([7]);

    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);
    expect(mutateMock).toHaveBeenCalledTimes(3);
    const repair = sentVars(2);
    expect(repair.patch).toEqual({ council: { ...council, enabled: true } });

    options.onSuccess?.({ success: true }, repair);
    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);
    expect(mutateMock).toHaveBeenCalledTimes(3);
    expect(announceFailureMock).toHaveBeenCalledTimes(1);
  });

  it('detects a council change confined to specialist instructions, model, or effort', () => {
    vi.useFakeTimers();
    const council = baseCouncil();
    seedCache({ council, councilEnabledRepositoryIds: [] });
    const { save } = getSave();

    const [first, ...rest] = council.specialists;
    if (first === undefined) {
      throw new Error('expected a default specialist');
    }
    save.writeCouncil({
      ...council,
      specialists: [
        {
          ...first,
          instructions: 'Focus on authentication',
          model_slug: 'openai/gpt-5',
          thinking_effort: 'high',
        },
        ...rest,
      ],
    });
    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);

    expect(mutateMock).toHaveBeenCalledTimes(1);
    const specialist = sentPatch().council?.specialists[0];
    expect(specialist?.instructions).toBe('Focus on authentication');
    expect(specialist?.model_slug).toBe('openai/gpt-5');
    expect(specialist?.thinking_effort).toBe('high');
  });

  it('keeps a toggle that returns to the in-flight state for rollback on failure', () => {
    vi.useFakeTimers();
    const council = baseCouncil();
    seedCache({ council, councilEnabledRepositoryIds: [1] });
    const { save, options } = getSave();

    save.setRepositoryEnabled(2, true);
    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);
    const first = sentVars(0);

    // The user toggles away and back to the in-flight state. The debounce must
    // not resend a duplicate or clear the pending intent before it settles.
    save.setRepositoryEnabled(2, false);
    save.setRepositoryEnabled(2, true);
    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);
    expect(mutateMock).toHaveBeenCalledTimes(1);

    options.onError?.(new Error('save failed'), first);

    expect(queryState.cache?.councilEnabledRepositoryIds).toEqual([1]);
    expect(announceFailureMock).toHaveBeenCalledTimes(1);
  });

  it('reserves the save-chain slot synchronously from mutate and reuses it in mutationFn', async () => {
    vi.useFakeTimers();
    const key = 'org-1:github';
    const council = baseCouncil();
    seedCache({ council, councilEnabledRepositoryIds: [1] });
    const gate = Promise.withResolvers<{ success: true }>();
    orgPatchMutateMock.mockReturnValueOnce(gate.promise);
    const { save, options } = getSave();

    save.setRepositoryEnabled(2, true);
    vi.advanceTimersByTime(COUNCIL_SAVE_DEBOUNCE_MS);

    // Registered before any mutationFn microtask: a reviewer toggle queued
    // next cannot end up waiting behind the save it must let finish first.
    expect(hasInFlightSave(key)).toBe(true);
    expect(orgPatchMutateMock).toHaveBeenCalledTimes(1);
    const vars = sentVars(0);

    const mutationPromise = options.mutationFn?.(vars);
    if (mutationPromise === undefined) {
      throw new Error('expected mutationFn to return the reserved promise');
    }
    let toggleRan = false;
    const togglePromise = chainAccountSave(key, async () => {
      await mutationPromise;
      toggleRan = true;
    });

    gate.resolve({ success: true });
    await Promise.all([mutationPromise, togglePromise]);

    expect(toggleRan).toBe(true);
    // Reusing the reservation avoids sending the same patch twice.
    expect(orgPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(hasInFlightSave(key)).toBe(false);
  });
});
