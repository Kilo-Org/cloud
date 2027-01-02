import { hashKey, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { useCallback } from 'react';

import { i18n } from '@/i18n';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { AccountChangedError } from '@/lib/hooks/account-save-chain';
import {
  isLatestMutationGeneration,
  isLatestMutationGenerationForAccount,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';

type FavoritesData = { favorites: string[] };
type FavoritesScopeSnapshot = { queryKey: QueryKey; favorites: string[] };
export type FavoritesContext = {
  generation: number;
  epoch: number;
  previous: FavoritesScopeSnapshot[];
  unseededScopeKeys: QueryKey[];
};

// Favorites span every cached scope, so one generation key covers the whole
// burst and stays independent of any single scope's last-selected stamp.
export const FAVORITES_GENERATION_KEY = 'model-preferences-favorites-generation';
// Shared across every mounted hook instance so a failure in one instance's
// burst still reaches the latest mutation's reconciliation in another.
// The epoch ties the marker to the account that recorded it.
let favoritesDirtyEpoch: number | null = null;
let favoritesSupersededEpoch: number | null = null;

export function sameFavorites(left: string[], right: string[]): boolean {
  return left === right || (left.length === right.length && left.every((id, i) => id === right[i]));
}

function isSupersededResult(result: unknown): boolean {
  return result instanceof Object && 'kind' in result && result.kind === 'superseded';
}

export function useFavoritesController({
  queryClient,
  queryKeyPrefix,
  currentKey,
  unfilteredKey,
  setFavoritesError,
}: {
  queryClient: QueryClient;
  queryKeyPrefix: QueryKey;
  currentKey: QueryKey;
  /** The personal scope, whose favorites are not filtered by organization access. */
  unfilteredKey: QueryKey;
  setFavoritesError: (message: string | null) => void;
}) {
  const applyOptimisticFavorites = useCallback(
    async (
      update: (favorites: string[]) => string[],
      behavior: { cancelInFlight?: boolean } = {}
    ): Promise<FavoritesContext> => {
      if (behavior.cancelInFlight ?? true) {
        await queryClient.cancelQueries({ queryKey: queryKeyPrefix });
      }
      const generation = nextMutationGeneration(FAVORITES_GENERATION_KEY);
      const epoch = currentAuthEpoch();
      const currentKeyHash = hashKey(currentKey);
      const cached = queryClient.getQueriesData<FavoritesData>({ queryKey: queryKeyPrefix });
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
      queryClient.setQueriesData<FavoritesData>({ queryKey: queryKeyPrefix }, data => {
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
    [queryClient, queryKeyPrefix, currentKey]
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
          queryClient.setQueryData<FavoritesData>(snapshot.queryKey, current => {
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
      if (
        context &&
        isCurrentAuthEpoch(context.epoch) &&
        favoritesSupersededEpoch === context.epoch
      ) {
        // A superseded toggle left an unpersisted intermediate snapshot in the
        // cache, so rolling back to it would show a state the server never had.
        // Mark the burst dirty and let the latest settlement reconcile truth.
        favoritesDirtyEpoch = context.epoch;
      } else {
        revertFavorites(error, context);
      }
      const message = error instanceof Error ? error.message : '';
      setFavoritesError(message || i18n.t('models.couldNotUpdateFavorites'));
    },
    [revertFavorites, setFavoritesError]
  );

  const settleFavorites = useCallback(
    async (...[, error, , context]: [unknown, unknown, unknown, FavoritesContext?]) => {
      if (error instanceof AccountChangedError) {
        // The save was dropped, so the optimistic value is unconfirmed. A sign-out
        // that fails keeps this cache: it is marked stale for the next read, and
        // nothing is fetched for whoever is signed in now.
        if (!context || favoritesDirtyEpoch === context.epoch) {
          favoritesDirtyEpoch = null;
        }
        if (!context || favoritesSupersededEpoch === context.epoch) {
          favoritesSupersededEpoch = null;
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
          if (favoritesSupersededEpoch === context.epoch) {
            favoritesSupersededEpoch = null;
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
      if (favoritesSupersededEpoch === context.epoch) {
        favoritesSupersededEpoch = null;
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
    [queryClient, queryKeyPrefix]
  );

  const readSeededFavorites = useCallback((): string[] | null => {
    // Organization scopes receive only the favorites allowed by that
    // organization, so treating one as complete would overwrite the user's
    // other favorites. Only the unfiltered personal scope can seed a
    // whole-list setFavorites write.
    const unfilteredKeyHash = hashKey(unfilteredKey);
    for (const [key, data] of queryClient.getQueriesData<FavoritesData>({
      queryKey: queryKeyPrefix,
    })) {
      if (data && hashKey(key) === unfilteredKeyHash) {
        return data.favorites;
      }
    }
    return null;
  }, [queryClient, queryKeyPrefix, unfilteredKey]);

  const markSupersededResult = useCallback(
    (result: unknown, context: FavoritesContext | undefined) => {
      if (isSupersededResult(result) && context && isCurrentAuthEpoch(context.epoch)) {
        favoritesSupersededEpoch = context.epoch;
      }
    },
    []
  );

  return {
    applyOptimisticFavorites,
    revertFavorites,
    rollbackFavorites,
    settleFavorites,
    readSeededFavorites,
    markSupersededResult,
  };
}
