import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { toast } from 'sonner-native';

import { type EnvironmentBuildStatusRow } from '@/lib/cloud-environments/environment-build-copy';
import { type EnvironmentSummaryRow } from '@/lib/cloud-environments/environment-selection';
import { useEnvironmentBuildStatuses } from '@/lib/cloud-environments/use-environment-build-statuses';
import { organizationErrorMessage } from '@/lib/server-error-copy';
import { useTRPC } from '@/lib/trpc';

function environmentScope(organizationId: string | undefined): { organizationId?: string } {
  return organizationId === undefined ? {} : { organizationId };
}

/**
 * The environments list and its build statuses for one personal or
 * organization scope. Statuses are read in batches of up to 100, and a batch
 * keeps polling only while one of its environments has an active build.
 */
export function useEnvironmentsList(organizationId: string | undefined, enabled: boolean) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const scope = environmentScope(organizationId);
  const list = useQuery(trpc.cloudEnvironments.listAll.queryOptions(scope, { enabled }));
  const canManageQuery = useQuery(
    trpc.cloudAgentSettings.canManage.queryOptions(scope, { enabled })
  );
  const environments = useMemo<readonly EnvironmentSummaryRow[]>(
    () => list.data ?? [],
    [list.data]
  );
  const environmentIds = useMemo(
    () => environments.map(environment => environment.id),
    [environments]
  );
  const { buildStatusFor, buildStatusFailedFor, retryBuildStatus } = useEnvironmentBuildStatuses({
    environmentIds,
    scope,
    retentionScope: organizationId ?? '',
    enabled,
    snapshotStaleTime: 0,
    retryMode: 'failed-chunks',
  });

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
        queryClient.removeQueries({
          queryKey: trpc.cloudEnvironments.buildStatuses.queryKey({
            environmentIds: [variables.environmentId],
            ...mutationScope,
          }),
        });
        void queryClient.invalidateQueries(trpc.cloudEnvironments.listAll.pathFilter());
        void queryClient.invalidateQueries(trpc.cloudEnvironments.list.pathFilter());
        void queryClient.invalidateQueries(trpc.cloudEnvironments.buildStatuses.pathFilter());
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
      buildStatusFor(environmentId),
    buildStatusFailedFor: (environmentId: string): boolean => buildStatusFailedFor(environmentId),
    retryBuildStatus,
    deleteEnvironment: remove,
  };
}
