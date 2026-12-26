/* eslint-disable max-lines -- one hook owns favorites and reconciled last-selected optimistic writes, rollback, and pending-sync settlement */
import {
  hashKey,
  type QueryKey,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import {
  isLatestMutationGeneration,
  isLatestMutationGenerationForAccount,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { AccountChangedError, chainAccountSave } from '@/lib/hooks/account-save-chain';
import {
  contextKey,
  type ModelPreferenceSelection,
  selectionFromModelPreferenceEntry,
} from '@/lib/hooks/agent-model-preference';
import {
  confirmServerModelPreference,
  getHasLoadedStoredModelPreferenceSnapshot,
  getStoredModelPreferenceRecordSnapshot,
  markPendingModelPreferenceSyncAttempted,
  mirrorServerModelPreference,
  setPendingModelPreference,
  subscribeToModelPreferenceStore,
  wasPendingModelPreferenceSyncAttempted,
} from '@/lib/hooks/model-preference-store';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { trpcClient, useTRPC } from '@/lib/trpc';

type ModelPreferences = inferRouterOutputs<MobileRouter>['modelPreferences']['get'];

const onError = (error: { message: string }) => {
  announcingToast.error(error.message || i18n.t('common.somethingWentWrong'));
};

// Favorites are stored per user (not per organization), so one chain key
// covers every picker instance.
const FAVORITES_CHAIN_KEY = 'model-preferences-favorites';
// Last-selected is per user too, so rapid picks in two org scopes still land in
// the order the user made them.
const LAST_SELECTED_CHAIN_KEY = 'model-preferences-last-selected';
// Favorites span every cached scope, so one generation key covers the whole
// burst and stays independent of any single scope's last-selected stamp.
const FAVORITES_GENERATION_KEY = 'model-preferences-favorites-generation';
// Shared across every mounted hook instance so a failure in one instance's
// burst still reaches the latest mutation's reconciliation in another.
// The epoch ties the marker to the account that recorded it.
let favoritesDirtyEpoch: number | null = null;

type LastSelectedSelection = ModelPreferenceSelection;
/** The cache write this save owns, so an older save's refetch cannot replace it. */
type LastSelectedContext = { generation: number; hash: string; epoch: number };
type FavoritesScopeSnapshot = { queryKey: QueryKey; favorites: string[] };
type FavoritesContext = {
  generation: number;
  epoch: number;
  previous: FavoritesScopeSnapshot[];
  unseededScopeKeys: QueryKey[];
};

function sameFavorites(left: string[], right: string[]): boolean {
  return left === right || (left.length === right.length && left.every((id, i) => id === right[i]));
}

/**
 * `enabled: false` holds the preference read until the caller's scope is
 * resolved, so a screen that is still resolving its organization neither reads
 * nor caches the organization-less preferences as if they were its own.
 */
export function useModelPreferences(
  organizationId: string | undefined,
  hookOptions: { enabled?: boolean } = {}
) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const enabled = hookOptions.enabled ?? true;
  // Favorite-toggle failures are surfaced inline in the model picker sheet
  // (the toast layer sits behind it), not via the shared toast `onError`.
  const [favoritesError, setFavoritesError] = useState<string | null>(null);

  const input = useMemo(() => (organizationId ? { organizationId } : undefined), [organizationId]);

  const query = useQuery({
    ...trpc.modelPreferences.get.queryOptions(input),
    enabled,
    // A paused read keeps the saved model and favorites out of the picker until
    // a connectivity edge that may never come.
    ...SETTLE_WHILE_OFFLINE,
  });

  const localRecord = useSyncExternalStore(
    subscribeToModelPreferenceStore,
    getStoredModelPreferenceRecordSnapshot
  );
  const hasLoadedLocalPreference = useSyncExternalStore(
    subscribeToModelPreferenceStore,
    getHasLoadedStoredModelPreferenceSnapshot
  );
  const localEntry = localRecord[contextKey(organizationId)];
  const pendingLocalSelection =
    localEntry?.pendingSync === true && localEntry.model.length > 0
      ? selectionFromModelPreferenceEntry(localEntry)
      : null;
  const serverLastSelected = query.data?.lastSelected ?? null;

  // Partial key (no input) so org-scoped and org-less caches both refresh.
  const invalidate = useCallback(async () => {
    await queryClient.invalidateQueries({
      queryKey: trpc.modelPreferences.get.queryKey(),
    });
  }, [queryClient, trpc.modelPreferences.get]);

  const applyOptimisticFavorites = useCallback(
    async (
      update: (favorites: string[]) => string[],
      behavior: { cancelInFlight?: boolean } = {}
    ): Promise<FavoritesContext> => {
      const queryKeyPrefix = trpc.modelPreferences.get.queryKey();
      const currentKey = trpc.modelPreferences.get.queryKey(input);
      if (behavior.cancelInFlight ?? true) {
        await queryClient.cancelQueries({ queryKey: queryKeyPrefix });
      }
      const generation = nextMutationGeneration(FAVORITES_GENERATION_KEY);
      const epoch = currentAuthEpoch();
      const currentKeyHash = hashKey(currentKey);
      const cached = queryClient.getQueriesData<ModelPreferences>({ queryKey: queryKeyPrefix });
      const previous: FavoritesScopeSnapshot[] = [];
      const unseededScopeKeys: QueryKey[] = [];
      const seenKeyHashes = new Set<string>();
      let currentSeeded = false;
      for (const [key, data] of cached) {
        const keyHash = hashKey(key);
        seenKeyHashes.add(keyHash);
        if (data) {
          if (keyHash === currentKeyHash) {
            currentSeeded = true;
          }
          previous.push({ queryKey: key, favorites: data.favorites });
        } else {
          unseededScopeKeys.push(key);
        }
      }
      if (!currentSeeded && !seenKeyHashes.has(currentKeyHash)) {
        unseededScopeKeys.push(currentKey);
      }
      queryClient.setQueriesData<ModelPreferences>({ queryKey: queryKeyPrefix }, data => {
        if (!data) {
          return data;
        }
        const favorites = update(data.favorites);
        if (favorites === data.favorites) {
          return data;
        }
        return { ...data, favorites };
      });
      return {
        generation,
        epoch,
        previous,
        unseededScopeKeys,
      };
    },
    [queryClient, trpc.modelPreferences.get, input]
  );

  const revertFavorites = useCallback(
    (error: unknown, context: FavoritesContext | undefined, expectedFavorites?: string[]) => {
      if (error instanceof AccountChangedError) {
        // The person who tapped has left, and the next account asked for nothing.
        return;
      }
      if (!context || !isCurrentAuthEpoch(context.epoch)) {
        // A failure from a previous account must not touch the current
        // account's cache or its dirty marker.
        return;
      }
      if (isLatestMutationGeneration(FAVORITES_GENERATION_KEY, context.generation)) {
        // Restore only the favorites each scope held before this mutation, so a
        // concurrent last-selected write in the same scope is preserved.
        for (const snapshot of context.previous) {
          queryClient.setQueryData<ModelPreferences>(snapshot.queryKey, current => {
            if (!current || sameFavorites(current.favorites, snapshot.favorites)) {
              return current;
            }
            if (expectedFavorites && !sameFavorites(current.favorites, expectedFavorites)) {
              return current;
            }
            return { ...current, favorites: snapshot.favorites };
          });
        }
      } else {
        // An earlier mutation in the burst failed while a newer one owns the
        // cache, or the failure landed during sign-out. Record it so the latest
        // settlement reconciles once.
        favoritesDirtyEpoch = context.epoch;
      }
    },
    [queryClient]
  );

  const rollbackFavorites = useCallback(
    (error: unknown, context: FavoritesContext | undefined) => {
      if (error instanceof AccountChangedError) {
        return;
      }
      revertFavorites(error, context);
      const message = error instanceof Error ? error.message : '';
      setFavoritesError(message || i18n.t('models.couldNotUpdateFavorites'));
    },
    [revertFavorites]
  );

  const settleFavorites = useCallback(
    async (...[, error, , context]: [unknown, unknown, unknown, FavoritesContext?]) => {
      const queryKeyPrefix = trpc.modelPreferences.get.queryKey();
      if (error instanceof AccountChangedError) {
        // The save was dropped, so the optimistic value is unconfirmed. A sign-out
        // that fails keeps this cache: it is marked stale for the next read, and
        // nothing is fetched for whoever is signed in now.
        if (!context || favoritesDirtyEpoch === context.epoch) {
          favoritesDirtyEpoch = null;
        }
        await queryClient.invalidateQueries({
          queryKey: queryKeyPrefix,
          refetchType: 'none',
        });
        return;
      }
      if (!context || !isCurrentAuthEpoch(context.epoch)) {
        // A settlement from a previous account must not touch the current
        // account's cache or its dirty marker.
        return;
      }
      if (isSignOutActive()) {
        // Sign-out may still fail and keep this cache. Mark it stale without
        // fetching for whoever signs in next; the next read picks up truth.
        if (isLatestMutationGenerationForAccount(FAVORITES_GENERATION_KEY, context.generation)) {
          if (favoritesDirtyEpoch === context.epoch) {
            favoritesDirtyEpoch = null;
          }
          await queryClient.invalidateQueries({
            queryKey: queryKeyPrefix,
            refetchType: 'none',
          });
        }
        return;
      }
      if (!isLatestMutationGeneration(FAVORITES_GENERATION_KEY, context.generation)) {
        return;
      }
      const dirtyEpoch = favoritesDirtyEpoch;
      favoritesDirtyEpoch = null;
      if (dirtyEpoch === context.epoch) {
        // A non-latest failure left the optimistic state unconfirmed; one
        // reconciliation for the whole burst restores server truth.
        await queryClient.invalidateQueries({ queryKey: queryKeyPrefix });
        return;
      }
      // The local favorite edit is already visible in every cached scope, so
      // marking stale is enough; the next read will pick up server truth.
      await queryClient.invalidateQueries({
        queryKey: queryKeyPrefix,
        refetchType: 'none',
      });
      // A canceled unseeded scope had no optimistic snapshot to show, so fetch
      // each exact scope while leaving cached scopes stale without fetching.
      await Promise.all(
        context.unseededScopeKeys.map(queryKey =>
          queryClient.invalidateQueries({ queryKey, exact: true })
        )
      );
    },
    [queryClient, trpc.modelPreferences.get]
  );

  // Reopened forms resolve the reconciled preference before the local saved
  // pick, so an explicit pick is published to this scope's cache and local
  // store immediately. Saves are serialized and the settle-time refetch is
  // generation-fenced: two rapid picks must not let the older save's refetch
  // restore the older model, and must not reach the server out of order.
  const setLastSelectedMutation = useMutation({
    ...trpc.modelPreferences.setLastSelected.mutationOptions(),
    // The base settle hook is typed for an absent optimistic context; this
    // mutation owns a generation, and its fenced onSuccess/onError below
    // replace that reconcile.
    onSettled: undefined,
    mutationFn: (selection: LastSelectedSelection) =>
      chainAccountSave(LAST_SELECTED_CHAIN_KEY, () =>
        trpcClient.modelPreferences.setLastSelected.mutate(selection)
      ),
    onMutate: async (selection: LastSelectedSelection): Promise<LastSelectedContext> => {
      const pendingEntry = setPendingModelPreference(organizationId, selection);
      markPendingModelPreferenceSyncAttempted(organizationId, pendingEntry);
      const queryKey = trpc.modelPreferences.get.queryKey(input);
      const hash = hashKey(queryKey);
      const generation = nextMutationGeneration(hash);
      const epoch = currentAuthEpoch();
      await queryClient.cancelQueries({ queryKey });
      // Publish even before the first read settles. A scope with no entry has
      // shown no favorites yet, so seeding the list empty invents nothing the
      // user could see disappear; a successful save refetches, and the failure
      // path deliberately keeps the pick (see onError).
      queryClient.setQueryData(queryKey, previous => ({
        favorites: previous?.favorites ?? [],
        lastSelected: selection,
      }));
      return { generation, hash, epoch };
    },
    onSuccess: async (_data, selection, context) => {
      if (!isLatestMutationGeneration(context.hash, context.generation)) {
        return;
      }
      if (isCurrentAuthEpoch(context.epoch) && !isSignOutActive()) {
        confirmServerModelPreference(organizationId, selection);
      }
      await invalidate();
    },
    onError: error => {
      // Do not refetch here: the server still holds the previous selection,
      // and the model resolves from that cache first, so a failed sync must
      // not silently switch the form back to the older model. The local
      // preference already holds this pick; the toast reports the failure.
      if (!(error instanceof AccountChangedError)) {
        onError(error);
      }
    },
  });

  const clearLastSelected = useMutation(
    trpc.modelPreferences.clearLastSelected.mutationOptions({
      onSuccess: invalidate,
      onError,
    })
  );

  // Rapid favorite taps (add/remove in quick succession) each send a full
  // request; without serializing them, two in-flight requests can resolve
  // out of order and the earlier response can stomp the later one's result.
  // Chaining onto the prior in-flight request keeps them in order — simple
  // FIFO, no dedupe/coalescing (see save-chain.ts).
  // onError policy: roll back the onMutate snapshot (latest generation only);
  // the caller renders the error inline (no toast).
  const addFavorite = useMutation({
    mutationFn: (vars: { model: string }) =>
      chainAccountSave(FAVORITES_CHAIN_KEY, () =>
        trpcClient.modelPreferences.addFavorite.mutate(vars)
      ),
    onMutate: ({ model }) => {
      setFavoritesError(null);
      return applyOptimisticFavorites(favorites =>
        favorites.includes(model) ? favorites : [...favorites, model]
      );
    },
    onError: (error, _input, context) => {
      rollbackFavorites(error, context);
    },
    onSettled: settleFavorites,
  });

  const removeFavorite = useMutation({
    mutationFn: (vars: { model: string }) =>
      chainAccountSave(FAVORITES_CHAIN_KEY, () =>
        trpcClient.modelPreferences.removeFavorite.mutate(vars)
      ),
    onMutate: ({ model }) => {
      setFavoritesError(null);
      return applyOptimisticFavorites(favorites => {
        if (!favorites.includes(model)) {
          return favorites;
        }
        return favorites.filter(id => id !== model);
      });
    },
    onError: (error, _input, context) => {
      rollbackFavorites(error, context);
    },
    onSettled: settleFavorites,
  });

  const setFavorites = useMutation(
    trpc.modelPreferences.setFavorites.mutationOptions({
      onMutate: ({ models }: { models: string[] }) => {
        const favorites = [...new Set(models)];
        return applyOptimisticFavorites(
          current => (sameFavorites(current, favorites) ? current : favorites),
          { cancelInFlight: false }
        );
      },
      onSuccess: async (_data, { models }: { models: string[] }, context) => {
        if (!isLatestMutationGeneration(FAVORITES_GENERATION_KEY, context.generation)) {
          return;
        }
        const queryKey = trpc.modelPreferences.get.queryKey();
        await queryClient.cancelQueries({ queryKey });
        const favorites = [...new Set(models)];
        queryClient.setQueriesData<ModelPreferences>({ queryKey }, data => {
          if (!data || sameFavorites(data.favorites, favorites)) {
            return data;
          }
          return { ...data, favorites };
        });
      },
      onError: (error, { models }: { models: string[] }, context) => {
        if (error instanceof AccountChangedError) {
          return;
        }
        const favorites = [...new Set(models)];
        revertFavorites(error, context, favorites);
        onError(error);
      },
      onSettled: settleFavorites,
    })
  );

  const mutateLastSelected = setLastSelectedMutation.mutate;
  const setLastSelected = useCallback(
    (selection: LastSelectedSelection, options?: Parameters<typeof mutateLastSelected>[1]) => {
      const pendingEntry = setPendingModelPreference(organizationId, selection);
      markPendingModelPreferenceSyncAttempted(organizationId, pendingEntry);
      mutateLastSelected(selection, options);
    },
    [organizationId, mutateLastSelected]
  );

  useEffect(() => {
    // An auth transition clears the local store before the query cache is
    // cleared; never mirror the leaving account's cached selection back in.
    if (!enabled || !hasLoadedLocalPreference || isSignOutActive()) {
      return;
    }
    if (localEntry?.pendingSync === true && localEntry.model.length > 0) {
      if (wasPendingModelPreferenceSyncAttempted(organizationId, localEntry)) {
        return;
      }
      markPendingModelPreferenceSyncAttempted(organizationId, localEntry);
      mutateLastSelected(selectionFromModelPreferenceEntry(localEntry));
      return;
    }
    if (serverLastSelected) {
      mirrorServerModelPreference(organizationId, serverLastSelected);
    }
  }, [
    enabled,
    hasLoadedLocalPreference,
    localEntry,
    organizationId,
    serverLastSelected,
    mutateLastSelected,
  ]);

  return {
    favorites: query.data?.favorites ?? [],
    favoritesError,
    // A pending local selection is the user's newest reconciled choice; it
    // wins over a stale server read until the server confirms it.
    lastSelected: pendingLocalSelection ?? serverLastSelected,
    isLoading: query.isLoading,
    setLastSelected,
    clearLastSelected: clearLastSelected.mutate,
    addFavorite: addFavorite.mutate,
    removeFavorite: removeFavorite.mutate,
    setFavorites: setFavorites.mutate,
  };
}
