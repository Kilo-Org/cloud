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
  organizationId?: string;
};

/**
 * Resolves whether the KFactory destination is visible in the sidebar for the current
 * workspace. Global availability alone is not enough: the per-account access check must
 * succeed for this workspace and match the signed-in email before the KFactory link is
 * considered visible. Passing an organization id partitions the cache by workspace.
 */
export function useKFactorySidebarAccess({
  user,
  isLoading = false,
  kfactoryAvailable = false,
  organizationId,
}: KFactorySidebarAccessOptions): boolean {
  const trpcClient = useRawTRPCClient();
  const queryClient = useContext(QueryClientContext);
  const kfactoryAccess = useQuery({
    queryKey: sidebarAccessQueryKey('kfactory', user, organizationId),
    queryFn: async ({ signal }) => {
      const result = await trpcClient.kfactory.uiAccess.query(
        organizationId === undefined ? undefined : { organizationId },
        { signal }
      );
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
