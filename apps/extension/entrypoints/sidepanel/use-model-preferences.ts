import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { QueryObserverResult, RefetchOptions } from '@tanstack/react-query';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { SignedInAccount } from '@/src/shared/account-credential';
import { EXTENSION_UTS_SCOPES } from '@/src/shared/uts-scopes';
import type { KiloGatewayModelOption } from '@/src/shared/kilo-api-client';
import {
  addModelFavorite,
  classifyModelPreferencesError,
  fetchModelPreferences,
  removeModelFavorite,
} from '@/src/shared/model-preferences-client';
import type { ModelPreferencesLastSelected } from '@/src/shared/model-preferences-client';
import { createSerialAsyncChain } from '@/src/shared/serial-async-chain';
import { getModelPreferencesQueryKey } from '@/src/shared/side-panel-query-options';
import {
  applyFavoriteToggleCompletionUi,
  deriveModelPreferencesStatus,
  emptyFavoriteIds,
  reduceTerminalLatch,
  runOptimisticFavoriteToggle,
} from './model-preferences-state';
import type {
  FavoriteToggleCompletionOutcome,
  ModelPreferencesStatus,
} from './model-preferences-state';
import { useAccountCredential } from './account-credential-context';

const fetchFromWindow = (input: string, init?: RequestInit): Promise<Response> =>
  fetch(input, init);

const queryKeyFingerprint = (queryKey: readonly string[]): string => queryKey.join('\0');

interface ModelPreferencesUiState {
  readonly keyFingerprint: string;
  readonly terminalLatched: boolean;
  readonly toggleError: boolean;
}

export interface UseModelPreferencesResult {
  readonly favorites: ReadonlySet<string>;
  readonly lastSelected: ModelPreferencesLastSelected | null;
  readonly refetch: (options?: RefetchOptions) => Promise<
    QueryObserverResult<{
      favorites: string[];
      lastSelected: ModelPreferencesLastSelected | null;
    }>
  >;
  readonly status: ModelPreferencesStatus;
  readonly toggleError: boolean;
  readonly toggleFavorite: (model: KiloGatewayModelOption) => void;
}

export const useModelPreferences = ({
  auth,
  enabled = true,
  organizationId,
}: {
  readonly auth: SignedInAccount;
  readonly enabled?: boolean;
  readonly organizationId: string | undefined;
}): UseModelPreferencesResult => {
  const queryClient = useQueryClient();
  const credential = useAccountCredential();
  const queryKey = useMemo(
    () => getModelPreferencesQueryKey({ organizationId, token: auth.identity }),
    [auth.identity, organizationId]
  );
  const keyFingerprint = queryKeyFingerprint(queryKey);
  const [uiState, setUiState] = useState<ModelPreferencesUiState>(() => ({
    keyFingerprint,
    terminalLatched: false,
    toggleError: false,
  }));
  /* One serial chain for the hook lifetime (favorites are user-global). */
  const chainRef = useRef(createSerialAsyncChain());
  /* Pending toggles per enqueued key; the last settle reconciles via one GET. */
  const pendingToggleCountsRef = useRef(new Map<string, number>());

  const query = useQuery({
    enabled: enabled && auth.identity !== '',
    queryFn: async ({ signal }) =>
      fetchModelPreferences({
        apiBaseUrl: credential.apiBaseUrl,
        fetch: fetchFromWindow,
        organizationId,
        signal,
        token: await credential.tokenFor(EXTENSION_UTS_SCOPES.modelPreferencesRead),
      }),
    queryKey,
    staleTime: 5 * 60_000,
  });

  useLayoutEffect(() => {
    setUiState(previous => {
      const reset = previous.keyFingerprint !== keyFingerprint;
      let terminalLatched = reset ? false : previous.terminalLatched;
      if (query.isSuccess) {
        terminalLatched = reduceTerminalLatch(terminalLatched, { type: 'query-success' });
      } else if (query.isError) {
        terminalLatched = reduceTerminalLatch(terminalLatched, {
          classification: classifyModelPreferencesError(query.error),
          type: 'query-error',
        });
      }
      const toggleError = reset ? false : previous.toggleError;

      return !reset &&
        terminalLatched === previous.terminalLatched &&
        toggleError === previous.toggleError
        ? previous
        : { keyFingerprint, terminalLatched, toggleError };
    });
  }, [keyFingerprint, query.dataUpdatedAt, query.error, query.isError, query.isSuccess]);

  const terminalLatched =
    uiState.keyFingerprint === keyFingerprint ? uiState.terminalLatched : false;
  const toggleError = uiState.keyFingerprint === keyFingerprint ? uiState.toggleError : false;

  const status = deriveModelPreferencesStatus({
    isError: query.isError,
    isPending: query.isPending,
    queryErrorClassification: query.isError ? classifyModelPreferencesError(query.error) : null,
    terminalLatched,
  });

  const favorites = useMemo((): ReadonlySet<string> => {
    const list = query.data?.favorites;
    if (list === undefined) {
      return emptyFavoriteIds;
    }

    return new Set(list);
  }, [query.data?.favorites]);

  const toggleFavorite = useCallback(
    (model: KiloGatewayModelOption): void => {
      if (status === 'terminal') {
        return;
      }

      /* Capture at enqueue: stale-guard UI; cache ops keep this query key. */
      const enqueuedFingerprint = keyFingerprint;
      const enqueuedQueryKey = [...queryKey];
      const pendingToggleCounts = pendingToggleCountsRef.current;
      pendingToggleCounts.set(
        enqueuedFingerprint,
        (pendingToggleCounts.get(enqueuedFingerprint) ?? 0) + 1
      );

      void chainRef.current.enqueue(async () => {
        try {
          const cached = queryClient.getQueryData<{ favorites: readonly string[] }>(
            enqueuedQueryKey
          );
          const isFavorite = (cached?.favorites ?? []).includes(model.id);
          const result = await runOptimisticFavoriteToggle({
            modelId: model.id,
            mutate: async () => {
              const token = await credential.tokenFor(EXTENSION_UTS_SCOPES.modelPreferencesWrite);
              return isFavorite
                ? removeModelFavorite({
                    apiBaseUrl: credential.apiBaseUrl,
                    fetch: fetchFromWindow,
                    model: model.id,
                    token,
                  })
                : addModelFavorite({
                    apiBaseUrl: credential.apiBaseUrl,
                    fetch: fetchFromWindow,
                    model: model.id,
                    token,
                  });
            },
            queryClient,
            queryKey: enqueuedQueryKey,
          });

          const outcome: FavoriteToggleCompletionOutcome = result.ok
            ? { ok: true }
            : {
                classification: classifyModelPreferencesError(result.error),
                ok: false,
              };

          setUiState(previous => {
            const next = applyFavoriteToggleCompletionUi({
              activeKeyFingerprint: previous.keyFingerprint,
              enqueuedKeyFingerprint: enqueuedFingerprint,
              outcome,
              ui: previous,
            });
            return next.applied &&
              (next.terminalLatched !== previous.terminalLatched ||
                next.toggleError !== previous.toggleError)
              ? {
                  ...previous,
                  terminalLatched: next.terminalLatched,
                  toggleError: next.toggleError,
                }
              : previous;
          });
        } finally {
          const remaining = (pendingToggleCounts.get(enqueuedFingerprint) ?? 1) - 1;
          if (remaining > 0) {
            pendingToggleCounts.set(enqueuedFingerprint, remaining);
          } else {
            pendingToggleCounts.delete(enqueuedFingerprint);
            /* Reconcile outside the serial chain (app parity): awaiting the
               refetch would delay the next queued toggle by its retry/backoff. */
            void queryClient.invalidateQueries({ queryKey: enqueuedQueryKey });
          }
        }
      });
    },
    [credential, keyFingerprint, queryClient, queryKey, status]
  );

  return {
    favorites,
    lastSelected: query.data?.lastSelected ?? null,
    refetch: query.refetch,
    status,
    toggleError,
    toggleFavorite,
  };
};
