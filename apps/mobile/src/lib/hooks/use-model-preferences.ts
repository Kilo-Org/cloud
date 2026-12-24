import { hashKey, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useCallback, useMemo, useState } from 'react';
import { toast } from 'sonner-native';

import { i18n } from '@/i18n';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { AccountChangedError, chainAccountSave } from '@/lib/hooks/account-save-chain';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { trpcClient, useTRPC } from '@/lib/trpc';

type ModelPreferences = inferRouterOutputs<MobileRouter>['modelPreferences']['get'];

const onError = (error: { message: string }) => {
  toast.error(error.message || i18n.t('common.somethingWentWrong'));
};

// Favorites are stored per user (not per organization), so one chain key
// covers every picker instance.
const FAVORITES_CHAIN_KEY = 'model-preferences-favorites';
// Last-selected is per user too, so rapid picks in two org scopes still land in
// the order the user made them.
const LAST_SELECTED_CHAIN_KEY = 'model-preferences-last-selected';

type LastSelectedSelection = { model: string; variant?: string };
/** The cache write this save owns, so an older save's refetch cannot replace it. */
type LastSelectedContext = { generation: number; hash: string };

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

  const applyOptimisticFavorites = useCallback(
    async (update: (favorites: string[]) => string[]) => {
      const queryKey = trpc.modelPreferences.get.queryKey(input);
      await queryClient.cancelQueries({ queryKey });
      const generation = nextMutationGeneration(hashKey(queryKey));
      const previous = queryClient.getQueryData<ModelPreferences>(queryKey);
      if (previous) {
        queryClient.setQueryData(queryKey, {
          ...previous,
          favorites: update(previous.favorites),
        });
      }
      return { previous, generation };
    },
    [queryClient, trpc.modelPreferences.get, input]
  );

  const rollbackFavorites = useCallback(
    (error: unknown, context: { previous?: ModelPreferences; generation: number } | undefined) => {
      const queryKey = trpc.modelPreferences.get.queryKey(input);
      if (context?.previous && isLatestMutationGeneration(hashKey(queryKey), context.generation)) {
        queryClient.setQueryData(queryKey, context.previous);
      }
      if (error instanceof AccountChangedError) {
        // The person who tapped has left, and the next account asked for nothing.
        return;
      }
      const message = error instanceof Error ? error.message : '';
      setFavoritesError(message || i18n.t('models.couldNotUpdateFavorites'));
    },
    [queryClient, trpc.modelPreferences.get, input]
  );

  const settleFavorites = useCallback(
    async (_data: unknown, error: unknown) => {
      if (!(error instanceof AccountChangedError)) {
        await invalidate();
        return;
      }
      // The save was dropped, so the optimistic value is unconfirmed. A sign-out
      // that fails keeps this cache: it is marked stale for the next read, and
      // nothing is fetched for whoever is signed in now.
      await queryClient.invalidateQueries({
        queryKey: trpc.modelPreferences.get.queryKey(),
        refetchType: 'none',
      });
    },
    [invalidate, queryClient, trpc.modelPreferences.get]
  );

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
    mutationFn: (selection: LastSelectedSelection) =>
      chainAccountSave(LAST_SELECTED_CHAIN_KEY, () =>
        trpcClient.modelPreferences.setLastSelected.mutate(selection)
      ),
    onMutate: async (selection: LastSelectedSelection): Promise<LastSelectedContext> => {
      const queryKey = trpc.modelPreferences.get.queryKey(input);
      const hash = hashKey(queryKey);
      const generation = nextMutationGeneration(hash);
      await queryClient.cancelQueries({ queryKey });
      // Publish even before the first read settles. A scope with no entry has
      // shown no favorites yet, so seeding the list empty invents nothing the
      // user could see disappear; a successful save refetches, and the failure
      // path deliberately keeps the pick (see onError).
      queryClient.setQueryData(queryKey, previous => ({
        favorites: previous?.favorites ?? [],
        lastSelected: selection,
      }));
      return { generation, hash };
    },
    onSuccess: async (_data, _selection, context) => {
      if (!isLatestMutationGeneration(context.hash, context.generation)) {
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
      return applyOptimisticFavorites(favorites => favorites.filter(id => id !== model));
    },
    onError: (error, _input, context) => {
      rollbackFavorites(error, context);
    },
    onSettled: settleFavorites,
  });

  const setFavorites = useMutation(
    trpc.modelPreferences.setFavorites.mutationOptions({
      onSuccess: invalidate,
      onError,
    })
  );

  return {
    favorites: query.data?.favorites ?? [],
    favoritesError,
    lastSelected: query.data?.lastSelected ?? null,
    isLoading: query.isLoading,
    setLastSelected: setLastSelected.mutate,
    clearLastSelected: clearLastSelected.mutate,
    addFavorite: addFavorite.mutate,
    removeFavorite: removeFavorite.mutate,
    setFavorites: setFavorites.mutate,
  };
}
