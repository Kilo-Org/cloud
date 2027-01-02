import { hashKey, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';

import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import {
  type FavoritesContext,
  useFavoritesController,
} from '@/lib/hooks/model-preferences-favorite-save';
import {
  AccountChangedError,
  chainAccountSave,
  coalesceAccountSave,
} from '@/lib/hooks/account-save-chain';
import { saveLastSelectedPreference } from '@/lib/hooks/model-preference-sync';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { knownServerErrorMessage } from '@/lib/server-error-copy';
import { trpcClient, useTRPC } from '@/lib/trpc';

const onError = (error: unknown) => {
  announcingToast.error(knownServerErrorMessage(error) ?? i18n.t('common.somethingWentWrong'));
};

// Favorites are stored per user (not per organization), so one chain key
// covers every picker instance.
const FAVORITES_CHAIN_KEY = 'model-preferences-favorites';

type LastSelectedSelection = { model: string; variant?: string };
/** The cache write this save owns, so an older save's refetch cannot replace it. */
type LastSelectedContext = { hash: string };

/**
 * `enabled: false` holds the preference read until the caller's scope is
 * resolved, so a screen that is still resolving its organization neither reads
 * nor caches the organization-less preferences as if they were its own.
 */
export function useModelPreferences(
  organizationId: string | undefined,
  options: { enabled?: boolean } = {}
) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  // Favorite-toggle failures are surfaced inline in the model picker sheet
  // (the toast layer sits behind it), not via the shared toast `onError`.
  const [favoritesError, setFavoritesError] = useState<string | null>(null);

  const input = useMemo(() => (organizationId ? { organizationId } : undefined), [organizationId]);

  const query = useQuery({
    ...trpc.modelPreferences.get.queryOptions(input),
    enabled: options.enabled ?? true,
    // A paused read keeps the saved model and favorites out of the picker until
    // a connectivity edge that may never come.
    ...SETTLE_WHILE_OFFLINE,
  });

  // Partial key (no input) so org-scoped and org-less caches both refresh.
  const invalidate = useCallback(async () => {
    await queryClient.invalidateQueries({
      queryKey: trpc.modelPreferences.get.queryKey(),
    });
  }, [queryClient, trpc.modelPreferences.get]);

  const {
    applyOptimisticFavorites,
    rollbackFavorites,
    settleFavorites,
    readSeededFavorites,
    markSupersededResult,
  } = useFavoritesController({
    queryClient,
    queryKeyPrefix: trpc.modelPreferences.get.queryKey(),
    currentKey: trpc.modelPreferences.get.queryKey(input),
    unfilteredKey: trpc.modelPreferences.get.queryKey(undefined),
    setFavoritesError,
  });

  // Reopened forms resolve the server preference before the local saved pick,
  // so an explicit pick is published to this scope's cache immediately. Saves
  // are serialized and the settle-time refetch is generation-fenced: two rapid
  // picks must not let the older save's refetch restore the older model, and
  // must not reach the server out of order.
  const setLastSelected = useMutation({
    ...trpc.modelPreferences.setLastSelected.mutationOptions(),
    // The base settle hook is typed for an absent optimistic context; this
    // mutation owns a generation, and its fenced onSuccess/onError below
    // replace that reconcile.
    onSettled: undefined,
    mutationFn: (selection: LastSelectedSelection) => {
      const hash = hashKey(trpc.modelPreferences.get.queryKey(input));
      return saveLastSelectedPreference(selection, hash);
    },
    onMutate: async (selection: LastSelectedSelection): Promise<LastSelectedContext> => {
      const queryKey = trpc.modelPreferences.get.queryKey(input);
      const hash = hashKey(queryKey);
      // Fence an older in-flight agent write's publication against this
      // optimistic pick before the queued save takes the chain slot.
      nextMutationGeneration(hash);
      await queryClient.cancelQueries({ queryKey });
      // Publish even before the first read settles. A scope with no entry has
      // shown no favorites yet, so seeding the list empty invents nothing the
      // user could see disappear; a successful save refetches, and the failure
      // path deliberately keeps the pick (see onError).
      queryClient.setQueryData(queryKey, previous => ({
        favorites: previous?.favorites ?? [],
        lastSelected: selection,
      }));
      return { hash };
    },
    onSuccess: async (data, _selection, context) => {
      if (!isLatestMutationGeneration(context.hash, data.generation)) {
        return;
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

  // Rapid favorite taps replace the whole favorites list. When the unfiltered
  // personal scope is seeded, coalesce the queued writes into the latest list
  // and send one setFavorites mutation; organization scopes are filtered and
  // an unseeded personal scope has no complete list to send, so fall back to
  // FIFO single-item mutations that cannot wipe favorites the cache has not
  // seen yet.
  // onError policy: roll back the onMutate snapshot (latest generation only);
  // the caller renders the error inline (no toast).
  const addFavorite = useMutation({
    mutationFn: (vars: { model: string }) => {
      const seeded = readSeededFavorites();
      if (seeded !== null) {
        const models = seeded.includes(vars.model) ? seeded : [...seeded, vars.model];
        return coalesceAccountSave(FAVORITES_CHAIN_KEY, () =>
          trpcClient.modelPreferences.setFavorites.mutate({ models })
        );
      }
      return chainAccountSave(FAVORITES_CHAIN_KEY, () =>
        trpcClient.modelPreferences.addFavorite.mutate(vars)
      );
    },
    onMutate: ({ model }) => {
      setFavoritesError(null);
      return applyOptimisticFavorites(favorites =>
        favorites.includes(model) ? favorites : [...favorites, model]
      );
    },
    onSuccess: (
      result: unknown,
      _input: { model: string },
      context: FavoritesContext | undefined
    ) => {
      markSupersededResult(result, context);
    },
    onError: (error, _input, context) => {
      rollbackFavorites(error, context);
    },
    onSettled: settleFavorites,
  });

  const removeFavorite = useMutation({
    mutationFn: (vars: { model: string }) => {
      const seeded = readSeededFavorites();
      if (seeded !== null) {
        const models = seeded.filter(id => id !== vars.model);
        return coalesceAccountSave(FAVORITES_CHAIN_KEY, () =>
          trpcClient.modelPreferences.setFavorites.mutate({ models })
        );
      }
      return chainAccountSave(FAVORITES_CHAIN_KEY, () =>
        trpcClient.modelPreferences.removeFavorite.mutate(vars)
      );
    },
    onMutate: ({ model }) => {
      setFavoritesError(null);
      return applyOptimisticFavorites(favorites => {
        if (!favorites.includes(model)) {
          return favorites;
        }
        return favorites.filter(id => id !== model);
      });
    },
    onSuccess: (
      result: unknown,
      _input: { model: string },
      context: FavoritesContext | undefined
    ) => {
      markSupersededResult(result, context);
    },
    onError: (error, _input, context) => {
      rollbackFavorites(error, context);
    },
    onSettled: settleFavorites,
  });

  return {
    favorites: query.data?.favorites ?? [],
    favoritesError,
    lastSelected: query.data?.lastSelected ?? null,
    isLoading: query.isLoading,
    isSuccess: query.isSuccess || query.data !== undefined,
    setLastSelected: setLastSelected.mutate,
    addFavorite: addFavorite.mutate,
    removeFavorite: removeFavorite.mutate,
  };
}
