import { storage } from '#imports';
import type { StorageItemKey } from '#imports';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createLatestOnlyRefresh } from './latest-only-refresh';

const INITIAL_LOAD_RETRY_MS = 1000;

const waitMs = (ms: number): Promise<void> =>
  // eslint-disable-next-line promise/avoid-new -- timer bridge for initial-load retry
  new Promise(resolve => {
    setTimeout(resolve, ms);
  });

export interface UseWatchedStorageOptions<TValue> {
  /** When false, skip loading and watching while preserving the last loaded value. */
  readonly enabled?: boolean;
  /** Resolved at subscription time so account-scoped keys follow the active account. */
  readonly getWatchKeys: () => readonly StorageItemKey[];
  readonly initialValue: TValue;
  readonly load: () => Promise<TValue>;
}

export interface UseWatchedStorageResult<TValue> {
  readonly isLoaded: boolean;
  readonly loadError: boolean;
  readonly reload: () => void;
  readonly value: TValue;
}

interface LoadState {
  readonly generation: number;
  readonly isLoaded: boolean;
  readonly loadError: boolean;
}

export const useWatchedStorage = <TValue>({
  enabled = true,
  getWatchKeys,
  initialValue,
  load,
}: UseWatchedStorageOptions<TValue>): UseWatchedStorageResult<TValue> => {
  const [value, setValue] = useState<TValue>(initialValue);
  const [loadState, setLoadState] = useState<LoadState>({
    generation: 0,
    isLoaded: false,
    loadError: false,
  });
  const refreshControlRef = useRef(createLatestOnlyRefresh());
  const initialRetryUsedRef = useRef(false);
  const effectGenerationRef = useRef(0);
  const refreshGenerationRef = useRef(0);
  const wasEnabledRef = useRef(enabled);
  const loadGenerationRef = useRef(enabled ? 1 : 0);

  if (wasEnabledRef.current !== enabled) {
    wasEnabledRef.current = enabled;
    effectGenerationRef.current += 1;
    if (enabled) {
      // Re-enabling starts a fresh load cycle while keeping the last value.
      // Hide its settled state until the new refresh completes.
      loadGenerationRef.current += 1;
    }
  }

  const refresh = useCallback(async (): Promise<'applied' | 'failed' | 'stale'> => {
    const effectGeneration = effectGenerationRef.current;
    const loadGeneration = loadGenerationRef.current;
    const result = await refreshControlRef.current.run(load);

    if (
      result.status === 'stale' ||
      effectGeneration !== effectGenerationRef.current ||
      loadGeneration !== loadGenerationRef.current
    ) {
      return 'stale';
    }

    if (result.status === 'failed') {
      return 'failed';
    }

    setValue(result.value);
    setLoadState({ generation: loadGeneration, isLoaded: true, loadError: false });
    return 'applied';
  }, [load]);

  const refreshWithFailureHandling = useCallback(
    async ({ isInitialLoad }: { isInitialLoad: boolean }): Promise<void> => {
      const generation = effectGenerationRef.current;
      refreshGenerationRef.current += 1;
      const refreshGeneration = refreshGenerationRef.current;
      const outcome = await refresh();

      if (outcome === 'applied' || outcome === 'stale') {
        return;
      }

      if (isInitialLoad && !initialRetryUsedRef.current) {
        initialRetryUsedRef.current = true;
        await waitMs(INITIAL_LOAD_RETRY_MS);
        if (
          generation !== effectGenerationRef.current ||
          refreshGeneration !== refreshGenerationRef.current
        ) {
          return;
        }
        const retryOutcome = await refresh();
        if (retryOutcome === 'applied' || retryOutcome === 'stale') {
          return;
        }
      }

      if (
        generation !== effectGenerationRef.current ||
        refreshGeneration !== refreshGenerationRef.current
      ) {
        return;
      }
      setLoadState({ generation: loadGenerationRef.current, isLoaded: true, loadError: true });
    },
    [refresh]
  );

  const reload = useCallback(() => {
    setLoadState({ generation: loadGenerationRef.current, isLoaded: false, loadError: false });
    void refreshWithFailureHandling({ isInitialLoad: false });
  }, [refreshWithFailureHandling]);

  const invalidateEffectGeneration = useCallback(() => {
    effectGenerationRef.current += 1;
  }, []);
  const cancelRefreshes = useCallback(() => {
    refreshControlRef.current.begin();
  }, []);

  useEffect(() => {
    invalidateEffectGeneration();
    if (!enabled) {
      cancelRefreshes();
      return invalidateEffectGeneration;
    }

    initialRetryUsedRef.current = false;
    void refreshWithFailureHandling({ isInitialLoad: true });

    const unwatchCallbacks = getWatchKeys().map(key =>
      storage.watch(key, () => {
        void refreshWithFailureHandling({ isInitialLoad: false });
      })
    );

    return () => {
      invalidateEffectGeneration();
      for (const unwatch of unwatchCallbacks) {
        unwatch();
      }
      cancelRefreshes();
    };
  }, [
    cancelRefreshes,
    enabled,
    getWatchKeys,
    invalidateEffectGeneration,
    refreshWithFailureHandling,
  ]);

  const isCurrentGeneration = loadState.generation === loadGenerationRef.current;

  return {
    isLoaded: isCurrentGeneration && loadState.isLoaded,
    loadError: isCurrentGeneration && loadState.loadError,
    reload,
    value,
  };
};
