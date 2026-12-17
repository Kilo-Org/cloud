import { storage } from '#imports';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { LocalAgentStorageKey } from '@/src/shared/local-agents/storage';
import { createLatestOnlyRefresh } from './latest-only-refresh';

const INITIAL_LOAD_RETRY_MS = 1000;

const waitMs = (ms: number): Promise<void> =>
  // eslint-disable-next-line promise/avoid-new -- timer bridge for initial-load retry
  new Promise(resolve => {
    setTimeout(resolve, ms);
  });

export interface UseWatchedStorageOptions<TValue> {
  readonly initialValue: TValue;
  readonly keys: readonly LocalAgentStorageKey[];
  readonly load: () => Promise<TValue>;
}

export interface UseWatchedStorageResult<TValue> {
  readonly value: TValue;
  readonly isLoaded: boolean;
  readonly loadError: boolean;
  readonly reload: () => void;
}

export const useWatchedStorage = <TValue>({
  initialValue,
  keys,
  load,
}: UseWatchedStorageOptions<TValue>): UseWatchedStorageResult<TValue> => {
  const [value, setValue] = useState<TValue>(initialValue);
  const [isLoaded, setIsLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const refreshControlRef = useRef(createLatestOnlyRefresh());
  const initialRetryUsedRef = useRef(false);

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
      const outcome = await refresh();

      if (outcome === 'applied' || outcome === 'stale') {
        // Stale failures and superseded successes leave prior state untouched.
        return;
      }

      // Latest generation failed.
      if (isInitialLoad && !initialRetryUsedRef.current) {
        initialRetryUsedRef.current = true;
        await waitMs(INITIAL_LOAD_RETRY_MS);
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

  useEffect(() => {
    void refreshWithFailureHandling({ isInitialLoad: true });

    const unwatchers = keys.map(key =>
      storage.watch(key, () => {
        void refreshWithFailureHandling({ isInitialLoad: false });
      })
    );

    return () => {
      for (const unwatch of unwatchers) {
        unwatch();
      }
    };
  }, [keys, refreshWithFailureHandling]);

  return {
    isLoaded,
    loadError,
    reload,
    value,
  };
};
