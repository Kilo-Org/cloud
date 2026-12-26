'use client';

import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAtomValue } from 'jotai';
import type { TRPCClientErrorLike } from '@trpc/client';
import type { ListWorkspaceArtifactsOutput } from '@kilocode/worker-utils/cloud-agent-workspace-artifacts';
import { readCloudAgentErrorFields } from '@kilocode/app-shared/cloud-agent-error';
import { useRawTRPCClient } from '@/lib/trpc/utils';
import type { RootRouter } from '@/routers/root-router';
import { baseGetSandboxStatusNextOutputSchema } from '@/routers/cloud-agent-next-schemas';
import { useManager } from './CloudAgentProvider';
import { publishSandboxStatusPush } from './sandbox-status-push';
import { getWorkspaceArtifactsQueryKey } from './workspace-artifacts';

const WORKSPACE_ARTIFACTS_STALE_TIME_MS = 30_000;

export function useWorkspaceArtifacts({
  userId,
  cloudAgentSessionId,
  sandboxScopeId,
  organizationId,
  enabled,
  sandboxStatusEnabled = true,
}: {
  userId: string;
  cloudAgentSessionId: string;
  /** The worktree scope its chats share; falls back to the chat id. */
  sandboxScopeId?: string | null;
  organizationId?: string;
  enabled: boolean;
  sandboxStatusEnabled?: boolean;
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

  const sandboxScope = sandboxScopeId ?? cloudAgentSessionId;
  const sandboxStatusKey = useMemo(
    () => [
      'workspace-artifacts-sandbox-status',
      organizationId ?? null,
      cloudAgentSessionId,
      sandboxScope,
    ],
    [organizationId, cloudAgentSessionId, sandboxScope]
  );
  const sandboxStatus = useQuery({
    queryKey: sandboxStatusKey,
    queryFn: ({ signal }) =>
      organizationId
        ? trpcClient.organizations.cloudAgentNext.getSandboxStatus.query(
            { organizationId, cloudAgentSessionId },
            { signal, context: { skipBatch: true } }
          )
        : trpcClient.cloudAgentNext.getSandboxStatus.query(
            { cloudAgentSessionId },
            { signal, context: { skipBatch: true } }
          ),
    enabled: enabled && sandboxStatusEnabled,
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    retry: false,
    // Every successful read must reach the push store even when its payload is
    // deeply equal, e.g. after the store evicted this key or a push diverged.
    structuralSharing: false,
  });
  const sandboxSnapshot = sandboxStatus.data;
  const sandboxDataUpdatedAt = sandboxStatus.dataUpdatedAt;
  const refetchSandboxStatus = sandboxStatus.refetch;

  // The panel's read feeds the shared push store rather than keeping a second
  // copy of the status, so the indicator and wakeup bar see the same snapshot.
  useEffect(() => {
    if (!sandboxStatusEnabled || sandboxSnapshot === undefined) return;
    const parsed = baseGetSandboxStatusNextOutputSchema.safeParse(sandboxSnapshot);
    if (!parsed.success) return;
    publishSandboxStatusPush({
      scopeId: sandboxScope,
      sessionId: cloudAgentSessionId,
      snapshot: parsed.data,
    });
  }, [
    cloudAgentSessionId,
    sandboxScope,
    sandboxSnapshot,
    sandboxDataUpdatedAt,
    sandboxStatusEnabled,
  ]);

  // A read for a retired session, organization, or worktree scope must never
  // publish: cancel it as soon as the key changes or the hook unmounts.
  useEffect(
    () => () => {
      void queryClient.cancelQueries({ queryKey: sandboxStatusKey, exact: true });
    },
    [queryClient, sandboxStatusKey]
  );

  const refreshSandboxStatus = useCallback(async () => {
    try {
      // A manual refresh bypasses staleTime and restarts a read already in flight.
      await queryClient.cancelQueries({ queryKey: sandboxStatusKey, exact: true });
      await refetchSandboxStatus({ cancelRefetch: true });
    } catch {
      // The status is advisory: a failed read leaves the last pushed snapshot.
    }
  }, [queryClient, refetchSandboxStatus, sandboxStatusKey]);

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

  return { list, refreshSandboxStatus, queryKey };
}
