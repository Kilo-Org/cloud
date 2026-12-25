'use client';

import { useContext } from 'react';
import { QueryClientContext, useQuery } from '@tanstack/react-query';
import { useRawTRPCClient } from '@/lib/trpc/utils';
import {
  pruneSidebarAccessCache,
  SIDEBAR_ACCESS_QUERY_OPTIONS,
  sidebarAccessQueryKey,
  type SidebarAccessUser,
} from '@/lib/sidebar-access-queries';

type KFactorySidebarAccessOptions = {
  user: SidebarAccessUser;
  isLoading?: boolean;
  kfactoryAvailable?: boolean;
};

/**
 * Resolves whether the KFactory destination is visible in the sidebar for the current account.
 * Global availability alone is not enough: the per-account access check must succeed and match
 * the signed-in email before the KFactory link (and its footer route) is considered visible.
 */
export function useKFactorySidebarAccess({
  user,
  isLoading = false,
  kfactoryAvailable = false,
}: KFactorySidebarAccessOptions): boolean {
  const trpcClient = useRawTRPCClient();
  const queryClient = useContext(QueryClientContext);
  const kfactoryAccess = useQuery({
    queryKey: sidebarAccessQueryKey('kfactory', user),
    queryFn: async ({ signal }) => {
      const result = await trpcClient.kfactory.uiAccess.query(undefined, { signal });
      if (queryClient) pruneSidebarAccessCache(queryClient, 'kfactory');
      return result;
    },
    enabled: kfactoryAvailable && !isLoading && !!user,
    ...SIDEBAR_ACCESS_QUERY_OPTIONS,
    retry: false,
  });

  return (
    kfactoryAvailable &&
    !isLoading &&
    kfactoryAccess.isSuccess &&
    !kfactoryAccess.isPlaceholderData &&
    kfactoryAccess.data.enabled &&
    kfactoryAccess.data.email === user?.google_user_email
  );
}
