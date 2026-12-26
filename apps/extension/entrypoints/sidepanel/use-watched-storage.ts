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

export const useWatchedStorage = <TValue>({
  enabled = true,
  getWatchKeys,
  initialValue,
  load,
}: UseWatchedStorageOptions<TValue>): UseWatchedStorageResult<TValue> => {
  const [value, setValue] = useState<TValue>(initialValue);
  const [isLoaded, setIsLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const refreshControlRef = useRef(createLatestOnlyRefresh());
  const initialRetryUsedRef = useRef(false);
  const effectGenerationRef = useRef(0);

  const refresh = useCallback(async (): Promise<'applied' | 'failed' | 'stale'> => {
    const result = await refreshControlRef.current.run(load);

    if (result.status === 'stale') {
      return 'stale';
    }

    if (result.status === 'failed') {
      return 'failed';
    }

    setValue(result.value);
    setLoadError(false);
    setIsLoaded(true);
    return 'applied';
  }, [load]);

  const refreshWithFailureHandling = useCallback(
    async ({ isInitialLoad }: { isInitialLoad: boolean }): Promise<void> => {
      const generation = effectGenerationRef.current;
      const outcome = await refresh();

      if (outcome === 'applied' || outcome === 'stale') {
        return;
      }

      if (isInitialLoad && !initialRetryUsedRef.current) {
        initialRetryUsedRef.current = true;
        await waitMs(INITIAL_LOAD_RETRY_MS);
        if (generation !== effectGenerationRef.current) {
          return;
        }
        const retryOutcome = await refresh();
        if (retryOutcome === 'applied' || retryOutcome === 'stale') {
          return;
        }
      }

      setLoadError(true);
      setIsLoaded(true);
    },
    [refresh]
  );

  const reload = useCallback(() => {
    setIsLoaded(false);
    setLoadError(false);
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

  return {
    isLoaded,
    loadError,
    reload,
    value,
  };
};
