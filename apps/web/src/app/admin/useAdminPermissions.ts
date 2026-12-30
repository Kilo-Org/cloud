'use client';

import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useTRPC } from '@/lib/trpc/utils';
import type { RootRouter } from '@/routers/root-router';
import { DEFAULT_ADMIN_PERMISSIONS } from '@/lib/admin/admin-permission-fields';

type AdminPermissionData = inferRouterOutputs<RootRouter>['admin']['getPermissions'];

export function deriveAdminPermissions(
  enabled: boolean,
  query: { isSuccess: boolean; isFetching?: boolean; data?: AdminPermissionData }
) {
  if (!enabled || !query.isSuccess || query.data === undefined) {
    return {
      isPermissionResolved: false,
      ...DEFAULT_ADMIN_PERMISSIONS,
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
