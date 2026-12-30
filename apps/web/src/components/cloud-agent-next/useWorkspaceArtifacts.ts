'use client';

import { useEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAtomValue } from 'jotai';
import type { TRPCClientErrorLike } from '@trpc/client';
import type { ListWorkspaceArtifactsOutput } from '@kilocode/worker-utils/cloud-agent-workspace-artifacts';
import { readCloudAgentErrorFields } from '@kilocode/app-shared/cloud-agent-error';
import { useRawTRPCClient } from '@/lib/trpc/utils';
import type { RootRouter } from '@/routers/root-router';
import { useManager } from './CloudAgentProvider';
import { getWorkspaceArtifactsQueryKey } from './workspace-artifacts';

const WORKSPACE_ARTIFACTS_STALE_TIME_MS = 30_000;

export function useWorkspaceArtifacts({
  userId,
  cloudAgentSessionId,
  organizationId,
  enabled,
}: {
  userId: string;
  cloudAgentSessionId: string;
  organizationId?: string;
  enabled: boolean;
}) {
  const trpcClient = useRawTRPCClient();
  const queryClient = useQueryClient();
  const manager = useManager();
  const refreshSignal = useAtomValue(manager.atoms.workspaceArtifactsRefresh);
  const queryKey = useMemo(
    () => getWorkspaceArtifactsQueryKey({ userId, organizationId, cloudAgentSessionId }),
    [userId, organizationId, cloudAgentSessionId]
  );

  const list = useQuery<ListWorkspaceArtifactsOutput, TRPCClientErrorLike<RootRouter>>({
    queryKey,
    queryFn: ({ signal }) =>
      organizationId
        ? trpcClient.organizations.cloudAgentNext.listWorkspaceArtifacts.query(
            { organizationId, cloudAgentSessionId },
            { signal, context: { skipBatch: true } }
          )
        : trpcClient.cloudAgentNext.listWorkspaceArtifacts.query(
            { cloudAgentSessionId },
            { signal, context: { skipBatch: true } }
          ),
    enabled,
    staleTime: WORKSPACE_ARTIFACTS_STALE_TIME_MS,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    retry: (failureCount, error) => {
      const status = readCloudAgentErrorFields(error).httpStatus;
      return (
        failureCount < 2 &&
        (status === undefined || status === 408 || status === 429 || status >= 500)
      );
    },
  });

  const handledSignal = useRef(refreshSignal);
  useEffect(() => {
    const previous = handledSignal.current;
    if (previous !== refreshSignal) {
      handledSignal.current = refreshSignal;
      if (refreshSignal?.cloudSessionId !== cloudAgentSessionId) return;
      const reconnected =
        previous?.cloudSessionId !== refreshSignal.cloudSessionId ||
        previous?.connectionVersion !== refreshSignal.connectionVersion;
      const cached = queryClient.getQueryData<ListWorkspaceArtifactsOutput>(queryKey);
      if (
        !reconnected &&
        refreshSignal.revision !== undefined &&
        (cached?.revision ?? 0) >= refreshSignal.revision
      ) {
        return;
      }
      void queryClient.invalidateQueries({ queryKey, exact: true }, { cancelRefetch: false });
      return;
    }
    // On mount (or a query key change), do not serve a cached list that a push
    // revision already observed before this hook mounted has superseded.
    if (refreshSignal?.cloudSessionId !== cloudAgentSessionId) return;
    const cached = queryClient.getQueryData<ListWorkspaceArtifactsOutput>(queryKey);
    if (
      cached !== undefined &&
      refreshSignal.revision !== undefined &&
      (cached.revision ?? 0) < refreshSignal.revision
    ) {
      void queryClient.invalidateQueries({ queryKey, exact: true }, { cancelRefetch: false });
    }
  }, [refreshSignal, cloudAgentSessionId, queryClient, queryKey]);

  return { list, queryKey };
}
