/* eslint-disable require-await, @typescript-eslint/require-await -- the fake chainSave factories settle without await because they resolve immediately */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as React from 'react';

import { announcingToast } from '@/lib/a11y/announcing-toast';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { i18n } from '@/i18n';

import { AccountChangedError } from './account-save-chain';
import type * as SaveChainModule from './save-chain';
import { useModelPreferences } from './use-model-preferences';
import {
  applySetQueryData,
  cache,
  cached,
  expectReconcileOnce,
  expectStaleOnly,
  keyId,
  org1,
  PREFIX_KEY,
  readQueriesData,
  resetCache,
  scopeKey,
  seed,
  seedBoth,
  seedUnseeded,
  updateQueriesData,
} from './use-model-preferences.test-helpers';

const org2 = { organizationId: 'org2' };

type MutationOptions = {
  mutationFn?: (vars: unknown) => Promise<unknown>;
  onMutate?: (vars: unknown) => Promise<unknown> | unknown;
  onError?: (error: unknown, vars: unknown, context: unknown) => void;
  onSuccess?: (result: unknown, vars: unknown, context: unknown) => Promise<void> | void;
  onSettled?: (
    ...args: [data?: unknown, error?: unknown, vars?: unknown, context?: unknown]
  ) => Promise<void> | void;
  scope?: { id: string };
};

// useModelPreferences registers its mutations in this order:
// setLastSelected, clearLastSelected, addFavorite, removeFavorite, setFavorites.
const {
  capturedMutations,
  invalidateQueriesMock,
  setQueryDataMock,
  getQueriesDataMock,
  setQueriesDataMock,
  cancelQueriesMock,
  toastErrorMock,
  announceErrorMock,
  setFavoritesErrorMock,
  chainSaveMock,
  addFavoriteMutateMock,
  removeFavoriteMutateMock,
  setFavoritesMutateMock,
} = vi.hoisted(() => ({
  capturedMutations: [] as (MutationOptions | null)[],
  invalidateQueriesMock: vi.fn(),
  setQueryDataMock: vi.fn(),
  getQueriesDataMock: vi.fn(),
  setQueriesDataMock: vi.fn(),
  cancelQueriesMock: vi.fn(),
  toastErrorMock: vi.fn(),
  announceErrorMock: vi.fn(),
  setFavoritesErrorMock: vi.fn(),
  chainSaveMock: vi.fn(async (_key: string, op: () => Promise<unknown>) => op()),
  addFavoriteMutateMock: vi.fn(),
  removeFavoriteMutateMock: vi.fn(),
  setFavoritesMutateMock: vi.fn(),
}));

const useSetup = (organizationId?: string) => {
  useModelPreferences(organizationId);
  return capturedMutations;
};

cancelQueriesMock.mockImplementation(async () => undefined);
invalidateQueriesMock.mockImplementation(async () => undefined);
setQueryDataMock.mockImplementation(applySetQueryData);
getQueriesDataMock.mockImplementation(readQueriesData);
setQueriesDataMock.mockImplementation(updateQueriesData);

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof React>('react');
  return {
    ...actual,
    useState: vi.fn((initial: unknown) => [initial, setFavoritesErrorMock] as const),
    useCallback: vi.fn(<T extends (...args: never[]) => unknown>(fn: T) => fn),
    useMemo: vi.fn(<T>(fn: () => T) => fn()),
  };
});

vi.mock('@tanstack/react-query', () => ({
  useMutation: (opts: MutationOptions) => {
    capturedMutations.push(opts);
    return { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, isError: false };
  },
  useQuery: () => ({ data: { favorites: [], lastSelected: null }, isLoading: false }),
  useQueryClient: () => ({
    invalidateQueries: invalidateQueriesMock,
    setQueryData: setQueryDataMock,
    getQueriesData: getQueriesDataMock,
    setQueriesData: setQueriesDataMock,
    cancelQueries: cancelQueriesMock,
  }),
  hashKey: (key: unknown) => JSON.stringify(key),
}));

vi.mock('sonner-native', () => ({ toast: { error: toastErrorMock } }));

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { error: announceErrorMock, success: vi.fn(), warning: vi.fn() },
}));

announceErrorMock.mockImplementation((...args: unknown[]) => toastErrorMock(...args));

vi.mock('@/lib/hooks/save-chain', async () => {
  const actual = await vi.importActual<typeof SaveChainModule>('./save-chain');
  return {
    ...actual,
    chainSave: async (key: string, op: () => Promise<unknown>) => chainSaveMock(key, op),
  };
});

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    modelPreferences: {
      get: {
        queryOptions: () => ({ queryKey: PREFIX_KEY, queryFn: () => undefined }),
        // With no argument this is the shared prefix; an explicit input (even
        // undefined) names one scope's cache entry.
        queryKey: (...args: unknown[]) =>
          args.length === 0 ? PREFIX_KEY : ['modelPreferences', 'get', args[0]],
      },
      setLastSelected: { mutationOptions: (opts: MutationOptions) => opts },
      clearLastSelected: { mutationOptions: (opts: MutationOptions) => opts },
      setFavorites: { mutationOptions: (opts: MutationOptions) => opts },
    },
  }),
  trpcClient: {
    modelPreferences: {
      addFavorite: { mutate: addFavoriteMutateMock },
      removeFavorite: { mutate: removeFavoriteMutateMock },
      setFavorites: { mutate: setFavoritesMutateMock },
      setLastSelected: { mutate: vi.fn(async () => ({ success: true })) },
    },
  },
}));

afterEach(() => {
  setSignOutActive(false);
});

beforeEach(() => {
  capturedMutations.length = 0;
  resetCache();
  for (const mock of [
    invalidateQueriesMock,
    cancelQueriesMock,
    setQueryDataMock,
    getQueriesDataMock,
    setQueriesDataMock,
    toastErrorMock,
    announceErrorMock,
    setFavoritesErrorMock,
    chainSaveMock,
    addFavoriteMutateMock,
    removeFavoriteMutateMock,
    setFavoritesMutateMock,
  ]) {
    mock.mockClear();
  }
});

describe('useModelPreferences (generation guard)', () => {
  it('serializes favorite mutations through chainSave (rule 1) and adds no scope', async () => {
    const addFavorite = useSetup()[2];
    await addFavorite?.mutationFn?.({ model: 'm1' });
    expect(chainSaveMock).toHaveBeenCalledWith('model-preferences-favorites', expect.any(Function));
    expect(addFavoriteMutateMock).toHaveBeenCalledWith({ model: 'm1' });
    expect(setFavoritesMutateMock).not.toHaveBeenCalled();
    expect(addFavorite?.scope).toBeUndefined();
    expect(capturedMutations[3]?.scope).toBeUndefined();
  });

  it('falls back to single-item mutations when only an organization scope is seeded', async () => {
    seed(org1, { favorites: ['org-only'], lastSelected: null });
    const addFavorite = useSetup('org1')[2];
    await addFavorite?.mutationFn?.({ model: 'm1' });
    expect(addFavoriteMutateMock).toHaveBeenCalledWith({ model: 'm1' });
    expect(setFavoritesMutateMock).not.toHaveBeenCalled();
  });

  it('falls back to single-item mutations for a personal hook with only an organization cache', async () => {
    seed(org1, { favorites: ['org-only'], lastSelected: null });
    const addFavorite = useSetup()[2];
    await addFavorite?.mutationFn?.({ model: 'm1' });
    expect(addFavoriteMutateMock).toHaveBeenCalledWith({ model: 'm1' });
    expect(setFavoritesMutateMock).not.toHaveBeenCalled();
  });

  it('uses unfiltered personal favorites for an organization-scoped coalesced removal', async () => {
    seed(undefined, { favorites: ['a', 'b'], lastSelected: null });
    seed(org1, { favorites: ['a'], lastSelected: null });
    const removeFavorite = useSetup('org1')[3];
    await removeFavorite?.mutationFn?.({ model: 'a' });
    expect(setFavoritesMutateMock).toHaveBeenCalledWith({ models: ['b'] });
    expect(removeFavoriteMutateMock).not.toHaveBeenCalled();
  });

  it('coalesces rapid favorite toggles through setFavorites when a scope is seeded', async () => {
    seed(undefined, { favorites: ['a'], lastSelected: null });
    const addFavorite = useSetup()[2];
    const firstGate = Promise.withResolvers<undefined>();
    const sent: string[][] = [];
    setFavoritesMutateMock.mockImplementation(async ({ models }: { models: string[] }) => {
      sent.push(models);
      if (sent.length === 1) {
        await firstGate.promise;
      }
      return { models };
    });

    const firstContext = await addFavorite?.onMutate?.({ model: 'm1' });
    const first = addFavorite?.mutationFn?.({ model: 'm1' });
    const secondContext = await addFavorite?.onMutate?.({ model: 'm2' });
    const superseded = addFavorite?.mutationFn?.({ model: 'm2' });
    const thirdContext = await addFavorite?.onMutate?.({ model: 'm3' });
    const latest = addFavorite?.mutationFn?.({ model: 'm3' });

    await expect(superseded).resolves.toEqual({ kind: 'superseded' });
    expect(addFavoriteMutateMock).not.toHaveBeenCalled();
    expect(sent).toEqual([['a', 'm1']]);

    firstGate.resolve(undefined);
    await Promise.all([first, latest]);
    expect(sent).toEqual([
      ['a', 'm1'],
      ['a', 'm1', 'm2', 'm3'],
    ]);
    expect(thirdContext).toBeTruthy();
    expect(secondContext).toBeTruthy();
    expect(firstContext).toBeTruthy();
  });

  it('reconciles once when the latest coalesced toggle fails after a superseded toggle', async () => {
    seed(undefined, { favorites: ['a'], lastSelected: null });
    const addFavorite = useSetup()[2];
    const firstGate = Promise.withResolvers<undefined>();
    let calls = 0;
    setFavoritesMutateMock.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        await firstGate.promise;
        return { models: ['a', 'm1'] };
      }
      throw new Error('latest failed');
    });

    const firstContext = await addFavorite?.onMutate?.({ model: 'm1' });
    const first = addFavorite?.mutationFn?.({ model: 'm1' });
    const secondContext = await addFavorite?.onMutate?.({ model: 'm2' });
    const superseded = addFavorite?.mutationFn?.({ model: 'm2' });
    const thirdContext = await addFavorite?.onMutate?.({ model: 'm3' });
    const latest = addFavorite?.mutationFn?.({ model: 'm3' });

    const supersededResult = await superseded;
    await addFavorite?.onSuccess?.(supersededResult, { model: 'm2' }, secondContext);
    firstGate.resolve(undefined);
    await first;
    let error: unknown = undefined;
    try {
      await latest;
    } catch (error_) {
      error = error_;
    }
    expect(error).toBeInstanceOf(Error);
    addFavorite?.onError?.(error, { model: 'm3' }, thirdContext);

    // Keep the latest optimistic state rather than rolling back to the
    // intermediate m1+m2 snapshot the server never persisted.
    expect(cached(undefined)?.favorites).toEqual(['a', 'm1', 'm2', 'm3']);
    invalidateQueriesMock.mockClear();
    await addFavorite?.onSettled?.(undefined, error, { model: 'm3' }, thirdContext);
    expectReconcileOnce(invalidateQueriesMock);
    expect(firstContext).toBeTruthy();
  });

  it('marks stale only when the latest coalesced toggle succeeds after a superseded toggle', async () => {
    seed(undefined, { favorites: ['a'], lastSelected: null });
    const addFavorite = useSetup()[2];
    const firstGate = Promise.withResolvers<undefined>();
    let calls = 0;
    setFavoritesMutateMock.mockImplementation(async ({ models }: { models: string[] }) => {
      calls += 1;
      if (calls === 1) {
        await firstGate.promise;
      }
      return { models };
    });

    await addFavorite?.onMutate?.({ model: 'm1' });
    const first = addFavorite?.mutationFn?.({ model: 'm1' });
    const secondContext = await addFavorite?.onMutate?.({ model: 'm2' });
    const superseded = addFavorite?.mutationFn?.({ model: 'm2' });
    const thirdContext = await addFavorite?.onMutate?.({ model: 'm3' });
    const latest = addFavorite?.mutationFn?.({ model: 'm3' });

    const supersededResult = await superseded;
    await addFavorite?.onSuccess?.(supersededResult, { model: 'm2' }, secondContext);
    firstGate.resolve(undefined);
    await Promise.all([first, latest]);
    invalidateQueriesMock.mockClear();
    await addFavorite?.onSettled?.(undefined, undefined, { model: 'm3' }, thirdContext);
    expectStaleOnly(invalidateQueriesMock);
  });

  it('updates every cached scope locally and marks stale without eager refetch', async () => {
    seed(undefined, { favorites: ['a'], lastSelected: { model: 'personal' } });
    seed(org1, { favorites: ['a'], lastSelected: { model: 'org' } });
    const addFavorite = useSetup()[2];
    const context = await addFavorite?.onMutate?.({ model: 'b' });
    expect(cancelQueriesMock).toHaveBeenCalledWith({ queryKey: PREFIX_KEY });
    expect(cached(undefined)?.favorites).toEqual(['a', 'b']);
    expect(cached(org1)?.favorites).toEqual(['a', 'b']);
    expect(cached(undefined)?.lastSelected).toEqual({ model: 'personal' });
    expect(cached(org1)?.lastSelected).toEqual({ model: 'org' });
    expect(context).toMatchObject({ unseededScopeKeys: [] });
    invalidateQueriesMock.mockClear();
    await addFavorite?.onSettled?.(undefined, undefined, { model: 'b' }, context);
    expectStaleOnly(invalidateQueriesMock);
    // Adding an already present favorite leaves the scope untouched.
    const before = cache.get(keyId(scopeKey(undefined)));
    await addFavorite?.onMutate?.({ model: 'b' });
    expect(cache.get(keyId(scopeKey(undefined)))).toBe(before);
  });

  it('coalesces stale marking to the latest mutation in a rapid burst', async () => {
    seedBoth([], null);
    const addFavorite = useSetup()[2];
    const older = await addFavorite?.onMutate?.({ model: 'm1' });
    const newer = await addFavorite?.onMutate?.({ model: 'm2' });
    expect(cached(undefined)?.favorites).toEqual(['m1', 'm2']);
    expect(cached(org1)?.favorites).toEqual(['m1', 'm2']);
    invalidateQueriesMock.mockClear();
    await addFavorite?.onSettled?.(undefined, undefined, { model: 'm1' }, older);
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
    await addFavorite?.onSettled?.(undefined, undefined, { model: 'm2' }, newer);
    expectStaleOnly(invalidateQueriesMock);
  });

  it('rolls back every scope on latest failure while keeping a concurrent lastSelected pick', async () => {
    seed(undefined, { favorites: ['a'], lastSelected: { model: 'old' } });
    seed(org1, { favorites: ['a'], lastSelected: { model: 'old' } });
    const addFavorite = useSetup()[2];
    const context = await addFavorite?.onMutate?.({ model: 'm1' });
    // A concurrent lastSelected write in the same scope must survive rollback.
    seed(undefined, { favorites: ['a', 'm1'], lastSelected: { model: 'new' } });
    invalidateQueriesMock.mockClear();
    addFavorite?.onError?.(new Error('boom'), { model: 'm1' }, context);
    expect(cached(undefined)).toEqual({ favorites: ['a'], lastSelected: { model: 'new' } });
    expect(cached(org1)).toEqual({ favorites: ['a'], lastSelected: { model: 'old' } });
    expect(announcingToast.error).not.toHaveBeenCalled();
    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(setFavoritesErrorMock).toHaveBeenCalledWith('boom');
    await addFavorite?.onSettled?.(undefined, new Error('boom'), { model: 'm1' }, context);
    expectStaleOnly(invalidateQueriesMock);
  });

  it('a failed non-latest mutation skips rollback and makes the latest settlement reconcile once', async () => {
    seed(undefined, { favorites: ['a'], lastSelected: null });
    const addFavorite = useSetup()[2];
    const older = await addFavorite?.onMutate?.({ model: 'm1' });
    const newer = await addFavorite?.onMutate?.({ model: 'm2' });
    invalidateQueriesMock.mockClear();
    addFavorite?.onError?.(new Error('boom'), { model: 'm1' }, older);
    expect(cached(undefined)?.favorites).toEqual(['a', 'm1', 'm2']);
    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(setFavoritesErrorMock).toHaveBeenCalledWith('boom');
    await addFavorite?.onSettled?.(undefined, new Error('boom'), { model: 'm1' }, older);
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
    await addFavorite?.onSettled?.(undefined, undefined, { model: 'm2' }, newer);
    expectReconcileOnce(invalidateQueriesMock);
  });

  it('refetches only the exact unseeded current scope and marks other scopes stale', async () => {
    seed(undefined, { favorites: ['a'], lastSelected: null });
    const addFavorite = useSetup('org1')[2];
    const context = await addFavorite?.onMutate?.({ model: 'b' });
    expect(cached(undefined)?.favorites).toEqual(['a', 'b']);
    expect(cached(org1)).toBeUndefined();
    invalidateQueriesMock.mockClear();
    await addFavorite?.onSettled?.(undefined, undefined, { model: 'b' }, context);
    expect(invalidateQueriesMock.mock.calls).toEqual([
      [{ queryKey: PREFIX_KEY, refetchType: 'none' }],
      [{ queryKey: scopeKey(org1), exact: true }],
    ]);
  });

  it('says and fetches nothing when the account left, and leaves the favorites stale', async () => {
    seedBoth([], null);
    const addFavorite = useSetup()[2];
    const context = await addFavorite?.onMutate?.({ model: 'm1' });
    invalidateQueriesMock.mockClear();
    setFavoritesErrorMock.mockClear();
    const error = new AccountChangedError();
    addFavorite?.onError?.(error, { model: 'm1' }, context);
    expect(cached(undefined)?.favorites).toEqual(['m1']);
    expect(cached(org1)?.favorites).toEqual(['m1']);
    expect(setFavoritesErrorMock).not.toHaveBeenCalled();
    expect(toastErrorMock).not.toHaveBeenCalled();
    await addFavorite?.onSettled?.(undefined, error, { model: 'm1' }, context);
    expectStaleOnly(invalidateQueriesMock);
  });

  it('setFavorites updates every cached scope with deduplicated models and marks stale only', async () => {
    seed(undefined, { favorites: ['old'], lastSelected: { model: 'personal' } });
    seed(org1, { favorites: ['old'], lastSelected: { model: 'org' } });
    const setFavorites = useSetup()[4];
    await setFavorites?.onMutate?.({ models: ['x', 'x', 'y'] });
    expect(cached(undefined)).toEqual({
      favorites: ['x', 'y'],
      lastSelected: { model: 'personal' },
    });
    expect(cached(org1)).toEqual({ favorites: ['x', 'y'], lastSelected: { model: 'org' } });
    const unchanged = cache.get(keyId(scopeKey(undefined)));
    const context = await setFavorites?.onMutate?.({ models: ['x', 'y'] });
    expect(cache.get(keyId(scopeKey(undefined)))).toBe(unchanged);
    invalidateQueriesMock.mockClear();
    cancelQueriesMock.mockClear();
    await setFavorites?.onSuccess?.(undefined, { models: ['x', 'y'] }, context);
    expect(cancelQueriesMock).toHaveBeenCalledWith({ queryKey: PREFIX_KEY });
    await setFavorites?.onSettled?.(undefined, undefined, { models: ['x', 'y'] }, context);
    expectStaleOnly(invalidateQueriesMock);
  });

  it('rolls back every cached scope when setFavorites fails and keeps concurrent lastSelected', async () => {
    seed(undefined, { favorites: ['old'], lastSelected: { model: 'personal' } });
    seed(org1, { favorites: ['old'], lastSelected: { model: 'org' } });
    const setFavorites = useSetup()[4];
    const context = await setFavorites?.onMutate?.({ models: ['x', 'x', 'y'] });
    expect(cached(undefined)?.favorites).toEqual(['x', 'y']);
    expect(cached(org1)?.favorites).toEqual(['x', 'y']);
    seed(undefined, { favorites: ['x', 'y'], lastSelected: { model: 'new' } });
    invalidateQueriesMock.mockClear();
    toastErrorMock.mockClear();
    setFavorites?.onError?.(new Error('boom'), { models: ['x', 'y'] }, context);
    expect(cached(undefined)).toEqual({ favorites: ['old'], lastSelected: { model: 'new' } });
    expect(cached(org1)).toEqual({ favorites: ['old'], lastSelected: { model: 'org' } });
    expect(announcingToast.error).toHaveBeenCalledWith(i18n.t('common.somethingWentWrong'));
    expect(toastErrorMock).toHaveBeenCalledWith(i18n.t('common.somethingWentWrong'));
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
  });

  it('refetches every canceled unseeded scope when a favorite toggle settles', async () => {
    seed(undefined, { favorites: ['a'], lastSelected: null });
    seedUnseeded(org2);
    const addFavorite = useSetup()[2];
    const context = await addFavorite?.onMutate?.({ model: 'b' });
    expect(context).toMatchObject({ unseededScopeKeys: [scopeKey(org2)] });
    invalidateQueriesMock.mockClear();
    await addFavorite?.onSettled?.(undefined, undefined, { model: 'b' }, context);
    expect(invalidateQueriesMock.mock.calls).toEqual([
      [{ queryKey: PREFIX_KEY, refetchType: 'none' }],
      [{ queryKey: scopeKey(org2), exact: true }],
    ]);
  });

  it('ignores a stale-account failure so it cannot clobber the current dirty marker', async () => {
    seed(undefined, { favorites: ['a'], lastSelected: null });
    const addFavorite = useSetup()[2];
    const stale = await addFavorite?.onMutate?.({ model: 'old' });
    bumpAuthEpoch();
    seed(undefined, { favorites: ['b'], lastSelected: null });
    const older = await addFavorite?.onMutate?.({ model: 'm1' });
    const newer = await addFavorite?.onMutate?.({ model: 'm2' });
    invalidateQueriesMock.mockClear();
    // Record the current account's dirty marker first; a late failure from the
    // previous account must not overwrite it.
    addFavorite?.onError?.(new Error('boom'), { model: 'm1' }, older);
    await addFavorite?.onSettled?.(undefined, new Error('boom'), { model: 'm1' }, older);
    addFavorite?.onError?.(new Error('old account'), { model: 'old' }, stale);
    await addFavorite?.onSettled?.(undefined, new Error('old account'), { model: 'old' }, stale);
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
    await addFavorite?.onSettled?.(undefined, undefined, { model: 'm2' }, newer);
    expectReconcileOnce(invalidateQueriesMock);
  });

  it('marks a kept cache stale without fetching when a failure settles during sign-out', async () => {
    seedBoth([], null);
    const addFavorite = useSetup()[2];
    const context = await addFavorite?.onMutate?.({ model: 'm1' });
    setSignOutActive(true);
    invalidateQueriesMock.mockClear();
    addFavorite?.onError?.(new Error('boom'), { model: 'm1' }, context);
    expect(cached(undefined)?.favorites).toEqual(['m1']);
    await addFavorite?.onSettled?.(undefined, new Error('boom'), { model: 'm1' }, context);
    expectStaleOnly(invalidateQueriesMock);
  });

  it('does not let an older setFavorites success overwrite a newer favorite toggle', async () => {
    seed(undefined, { favorites: ['a'], lastSelected: null });
    const mutations = useSetup();
    const addFavorite = mutations[2];
    const setFavorites = mutations[4];
    const olderSet = await setFavorites?.onMutate?.({ models: ['old'] });
    const newerAdd = await addFavorite?.onMutate?.({ model: 'new' });
    expect(cached(undefined)?.favorites).toEqual(['old', 'new']);
    invalidateQueriesMock.mockClear();
    cancelQueriesMock.mockClear();
    await setFavorites?.onSuccess?.(undefined, { models: ['old'] }, olderSet);
    await setFavorites?.onSettled?.(undefined, undefined, { models: ['old'] }, olderSet);
    expect(cached(undefined)?.favorites).toEqual(['old', 'new']);
    expect(cancelQueriesMock).not.toHaveBeenCalled();
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
    await addFavorite?.onSettled?.(undefined, undefined, { model: 'new' }, newerAdd);
    expectStaleOnly(invalidateQueriesMock);
  });

  it('reconciles a dirty burst when the latest setFavorites fails', async () => {
    seed(undefined, { favorites: ['a'], lastSelected: null });
    const mutations = useSetup();
    const addFavorite = mutations[2];
    const setFavorites = mutations[4];
    const failedAdd = await addFavorite?.onMutate?.({ model: 'm1' });
    const setContext = await setFavorites?.onMutate?.({ models: ['x'] });
    addFavorite?.onError?.(new Error('boom'), { model: 'm1' }, failedAdd);
    await addFavorite?.onSettled?.(undefined, new Error('boom'), { model: 'm1' }, failedAdd);
    expect(cached(undefined)?.favorites).toEqual(['x']);
    invalidateQueriesMock.mockClear();
    setFavorites?.onError?.(new Error('set failed'), { models: ['x'] }, setContext);
    expect(cached(undefined)?.favorites).toEqual(['a', 'm1']);
    await setFavorites?.onSettled?.(
      undefined,
      new Error('set failed'),
      { models: ['x'] },
      setContext
    );
    expectReconcileOnce(invalidateQueriesMock);
  });

  it('clears a dirty burst marker when a later setFavorites succeeds', async () => {
    seed(undefined, { favorites: ['a'], lastSelected: null });
    const mutations = useSetup();
    const addFavorite = mutations[2];
    const setFavorites = mutations[4];
    const failedAdd = await addFavorite?.onMutate?.({ model: 'm1' });
    const setContext = await setFavorites?.onMutate?.({ models: ['x'] });
    addFavorite?.onError?.(new Error('boom'), { model: 'm1' }, failedAdd);
    await addFavorite?.onSettled?.(undefined, new Error('boom'), { model: 'm1' }, failedAdd);
    invalidateQueriesMock.mockClear();
    await setFavorites?.onSuccess?.(undefined, { models: ['x'] }, setContext);
    expect(cached(undefined)?.favorites).toEqual(['x']);
    await setFavorites?.onSettled?.(undefined, undefined, { models: ['x'] }, setContext);
    expectReconcileOnce(invalidateQueriesMock);
    invalidateQueriesMock.mockClear();
    const later = await addFavorite?.onMutate?.({ model: 'm2' });
    await addFavorite?.onSettled?.(undefined, undefined, { model: 'm2' }, later);
    expectStaleOnly(invalidateQueriesMock);
  });

  it('shares a dirty burst across mounted hook instances for one reconciliation', async () => {
    seed(undefined, { favorites: ['a'], lastSelected: null });
    useSetup();
    const olderHookAdd = capturedMutations[2];
    const secondHookOffset = capturedMutations.length;
    useSetup('org1');
    const newerHookAdd = capturedMutations[secondHookOffset + 2];
    const older = await olderHookAdd?.onMutate?.({ model: 'm1' });
    const newer = await newerHookAdd?.onMutate?.({ model: 'm2' });
    invalidateQueriesMock.mockClear();
    olderHookAdd?.onError?.(new Error('boom'), { model: 'm1' }, older);
    await olderHookAdd?.onSettled?.(undefined, new Error('boom'), { model: 'm1' }, older);
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
    await newerHookAdd?.onSettled?.(undefined, undefined, { model: 'm2' }, newer);
    expectReconcileOnce(invalidateQueriesMock);
  });

  it('serializes last-selected saves and refetches only for the newest pick', async () => {
    const setLastSelected = useSetup()[0];
    const older = await setLastSelected?.onMutate?.({ model: 'first' });
    const olderResult = await setLastSelected?.mutationFn?.({ model: 'first' });
    expect(chainSaveMock).toHaveBeenCalledWith(
      'model-preferences-last-selected',
      expect.any(Function)
    );
    const newer = await setLastSelected?.onMutate?.({ model: 'chosen', variant: 'high' });
    const newerResult = await setLastSelected?.mutationFn?.({
      model: 'chosen',
      variant: 'high',
    });
    invalidateQueriesMock.mockClear();
    await setLastSelected?.onSuccess?.(olderResult, { model: 'first' }, older);
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
    await setLastSelected?.onSuccess?.(newerResult, { model: 'chosen', variant: 'high' }, newer);
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(1);
  });

  it('stamps the last-selected generation on the optimistic pick and again when the save takes the queue slot', async () => {
    const setLastSelected = useSetup()[0];
    const hash = JSON.stringify(['modelPreferences', 'get', undefined]);
    const beforeOptimistic = nextMutationGeneration(hash);
    const context = (await setLastSelected?.onMutate?.({ model: 'chosen' })) as {
      hash: string;
    };
    expect(context.hash).toBe(hash);
    const afterOptimistic = nextMutationGeneration(hash);
    expect(afterOptimistic).toBe(beforeOptimistic + 2);

    const queue: (() => Promise<unknown>)[] = [];
    chainSaveMock.mockImplementationOnce(
      (_key: string, op: () => Promise<unknown>) =>
        new Promise((resolve, reject) => {
          queue.push(async () => {
            try {
              resolve(await op());
            } catch (error) {
              reject(error instanceof Error ? error : new Error(String(error)));
            }
          });
        })
    );
    const pending = setLastSelected?.mutationFn?.({ model: 'chosen' });
    expect(queue).toHaveLength(1);
    // Another writer stamps the key while this save is queued; stamping at
    // execution keeps this serialized write newer than the queued-ahead stamp.
    const stampBeforeSlot = nextMutationGeneration(context.hash);
    await queue[0]?.();
    const result = (await pending) as { generation: number };
    expect(result.generation).toBe(stampBeforeSlot + 1);
    expect(isLatestMutationGeneration(context.hash, result.generation)).toBe(true);
  });

  it('keeps the explicit pick cached when its save fails', async () => {
    const setLastSelected = useSetup()[0];
    await setLastSelected?.onMutate?.({ model: 'chosen', variant: 'high' });
    invalidateQueriesMock.mockClear();
    toastErrorMock.mockClear();
    announceErrorMock.mockClear();
    setLastSelected?.onError?.(new Error('boom'), { model: 'chosen' }, undefined);
    expect(announcingToast.error).toHaveBeenCalledWith(i18n.t('common.somethingWentWrong'));
    expect(toastErrorMock).toHaveBeenCalledWith(i18n.t('common.somethingWentWrong'));
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
  });

  it('does not show a failure toast when a queued clear is abandoned by an account change', () => {
    const clearLastSelected = useSetup()[1];
    expect(clearLastSelected?.onError).toBeTypeOf('function');
    toastErrorMock.mockClear();
    announceErrorMock.mockClear();

    clearLastSelected?.onError?.(new AccountChangedError(), undefined, undefined);

    expect(announcingToast.error).not.toHaveBeenCalled();
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it('shows a failure toast when a clear fails for another reason', () => {
    const clearLastSelected = useSetup()[1];
    expect(clearLastSelected?.onError).toBeTypeOf('function');
    toastErrorMock.mockClear();
    announceErrorMock.mockClear();

    clearLastSelected?.onError?.(new Error('boom'), undefined, undefined);

    expect(announcingToast.error).toHaveBeenCalledWith(i18n.t('common.somethingWentWrong'));
    expect(toastErrorMock).toHaveBeenCalledWith(i18n.t('common.somethingWentWrong'));
  });
});
