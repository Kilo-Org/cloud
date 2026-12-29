import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner-native';

import {
  type EnvironmentBuildStatusRow,
  isBuildActive,
} from '@/lib/cloud-environments/environment-build-copy';
import { type EnvironmentSummaryRow } from '@/lib/cloud-environments/environment-selection';
import { organizationErrorMessage } from '@/lib/server-error-copy';
import { useTRPC } from '@/lib/trpc';

const BUILD_POLL_MS = 3_000;

function environmentScope(organizationId: string | undefined): { organizationId?: string } {
  return organizationId === undefined ? {} : { organizationId };
}

/**
 * The environments list and its build statuses for one personal or
 * organization scope. Each build status polls while that environment's active
 * build is running, and stops as soon as the build settles.
 */
export function useEnvironmentsList(organizationId: string | undefined, enabled: boolean) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const scope = environmentScope(organizationId);
  const list = useQuery(trpc.cloudEnvironments.listAll.queryOptions(scope, { enabled }));
  const canManageQuery = useQuery(
    trpc.cloudAgentSettings.canManage.queryOptions(scope, { enabled })
  );
  const environments: readonly EnvironmentSummaryRow[] = list.data ?? [];
  const statusQueries = useQueries({
    queries: environments.map(environment =>
      trpc.cloudEnvironments.buildStatus.queryOptions(
        { environmentId: environment.id, ...scope },
        {
          enabled,
          staleTime: 0,
          refetchInterval: query =>
            isBuildActive(query.state.data?.activeBuild) ? BUILD_POLL_MS : false,
        }
      )
    ),
  });
  const statuses = new Map<string, EnvironmentBuildStatusRow>();
  const failed = new Set<string>();
  for (const [index, environment] of environments.entries()) {
    const query = statusQueries[index];
    if (query?.data !== undefined) {
      statuses.set(environment.id, query.data);
    } else if (query?.isError === true) {
      failed.add(environment.id);
    }
  }
  const remove = useMutation(
    trpc.cloudEnvironments.delete.mutationOptions({
      onSuccess: (_result, variables) => {
        const mutationScope = environmentScope(variables.organizationId);
        queryClient.removeQueries({
          queryKey: trpc.cloudEnvironments.buildStatus.queryKey({
            environmentId: variables.environmentId,
            ...mutationScope,
          }),
        });
        void queryClient.invalidateQueries(trpc.cloudEnvironments.listAll.pathFilter());
      },
      onError: error => {
        toast.error(organizationErrorMessage(error));
      },
    })
  );
  return {
    list,
    canManage: canManageQuery.data?.canManage ?? false,
    buildStatusFor: (environmentId: string): EnvironmentBuildStatusRow | undefined =>
      statuses.get(environmentId),
    buildStatusFailedFor: (environmentId: string): boolean => failed.has(environmentId),
    retryBuildStatus: () => {
      for (const query of statusQueries) {
        if (query.isError) {
          void query.refetch();
        }
      }
    },
    deleteEnvironment: remove,
  };
}
