'use client';

import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useTRPC } from '@/lib/trpc/utils';
import type { RootRouter } from '@/routers/root-router';

type AdminPermissionData = inferRouterOutputs<RootRouter>['admin']['getPermissions'];

export function deriveAdminPermissions(
  enabled: boolean,
  query: { isSuccess: boolean; isFetching?: boolean; data?: AdminPermissionData }
) {
  if (!enabled || !query.isSuccess || query.data === undefined) {
    return {
      isPermissionResolved: false,
      isSuperadmin: false,
      canViewSessions: false,
      canManageCredits: false,
      canExportApiRequestLogs: false,
      canUseInternalReadProxy: false,
      canAccessFactory: false,
    };
  }

  return {
    isPermissionResolved: true,
    ...query.data,
  };
}

export function useAdminPermissions(enabled = true) {
  const trpc = useTRPC();
  const query = useQuery({
    ...trpc.admin.getPermissions.queryOptions(undefined, {
      staleTime: 0,
      refetchOnWindowFocus: true,
    }),
    enabled,
  });

  return {
    ...query,
    ...deriveAdminPermissions(enabled, query),
  };
}
