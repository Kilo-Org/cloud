'use client';

import { useState, useCallback } from 'react';
import { useQueryClient, type QueryKey, type QueryOptions } from '@tanstack/react-query';
import { toast } from 'sonner';

type UseRefreshRepositoriesOptions<
  TQueryFnData = unknown,
  TError = Error,
  TQueryKey extends QueryKey = QueryKey,
> = {
  /**
   * Returns query options for fetching fresh data (forceRefresh: true)
   * Compatible with TRPC's queryOptions()
   */
  getRefreshQueryOptions: () => Omit<
    QueryOptions<TQueryFnData, TError, TQueryFnData, TQueryKey>,
    'queryKey'
  > & {
    queryKey: NoInfer<TQueryKey>;
  };
  /**
   * Returns the cache key for the non-refresh query (forceRefresh: false)
   * This is used to update the cache after refresh
   */
  getCacheQueryKey: () => QueryKey;
  /** Suppress toasts — useful when combining multiple refreshes into one. */
  silent?: boolean;
};

/**
 * Hook for refreshing repository lists across different features
 * Handles the common pattern of:
 * 1. Fetching fresh data with forceRefresh: true
 * 2. Updating the cache for forceRefresh: false queries
 * 3. Showing success/error toasts
 * 4. Managing loading state
 */
export function useRefreshRepositories<
  TQueryFnData = unknown,
  TError = Error,
  TQueryKey extends QueryKey = QueryKey,
>({
  getRefreshQueryOptions,
  getCacheQueryKey,
  silent = false,
}: UseRefreshRepositoriesOptions<TQueryFnData, TError, TQueryKey>) {
  const [isRefreshing, setIsRefreshing] = useState(false);
  const queryClient = useQueryClient();

  const refresh = useCallback(async () => {
    setIsRefreshing(true);
    try {
      const freshData = await queryClient.query({
        ...getRefreshQueryOptions(),
        staleTime: 0,
      });
      queryClient.setQueryData(getCacheQueryKey(), freshData);
      if (!silent) toast.success('Repositories refreshed');
    } catch (error) {
      if (!silent) {
        toast.error('Failed to refresh repositories', {
          description: error instanceof Error ? error.message : 'Unknown error',
        });
      }
      if (silent) throw error;
    } finally {
      setIsRefreshing(false);
    }
  }, [queryClient, getRefreshQueryOptions, getCacheQueryKey, silent]);

  return { refresh, isRefreshing };
}
