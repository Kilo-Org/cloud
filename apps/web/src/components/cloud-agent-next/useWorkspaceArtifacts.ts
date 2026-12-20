'use client';

import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAtomValue } from 'jotai';
import type { TRPCClientErrorLike } from '@trpc/client';
import type { ListWorkspaceArtifactsOutput } from '@kilocode/worker-utils/cloud-agent-workspace-artifacts';
import { useRawTRPCClient } from '@/lib/trpc/utils';
import type { RootRouter } from '@/routers/root-router';
import { baseGetSandboxStatusNextOutputSchema } from '@/routers/cloud-agent-next-schemas';
import { useManager } from './CloudAgentProvider';
import { publishSandboxStatusPush } from './sandbox-status-push';
import { getWorkspaceArtifactsQueryKey } from './workspace-artifacts';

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
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    retry: (failureCount, error) => {
      const status = error.data?.httpStatus;
      return (
        failureCount < 2 &&
        (status === undefined || status === 408 || status === 429 || status >= 500)
      );
    },
  });

  const sandboxScope = sandboxScopeId ?? cloudAgentSessionId;
  const sandboxRequest = useRef<AbortController | null>(null);

  // A read for a retired session or worktree must never publish: abort it as
  // soon as the scope changes or the hook unmounts.
  useEffect(
    () => () => {
      sandboxRequest.current?.abort();
      sandboxRequest.current = null;
    },
    [cloudAgentSessionId, sandboxScopeId, organizationId]
  );

  const refreshSandboxStatus = useCallback(async () => {
    sandboxRequest.current?.abort();
    const controller = new AbortController();
    sandboxRequest.current = controller;
    try {
      const snapshot = await (organizationId
        ? trpcClient.organizations.cloudAgentNext.getSandboxStatus.query(
            { organizationId, cloudAgentSessionId },
            { signal: controller.signal, context: { skipBatch: true } }
          )
        : trpcClient.cloudAgentNext.getSandboxStatus.query(
            { cloudAgentSessionId },
            { signal: controller.signal, context: { skipBatch: true } }
          ));
      if (controller.signal.aborted) return;
      const parsed = baseGetSandboxStatusNextOutputSchema.safeParse(snapshot);
      if (!parsed.success) return;
      publishSandboxStatusPush({
        scopeId: sandboxScope,
        sessionId: cloudAgentSessionId,
        snapshot: parsed.data,
      });
    } catch {
      // The status is advisory: a failed read leaves the last pushed snapshot.
    } finally {
      if (sandboxRequest.current === controller) sandboxRequest.current = null;
    }
  }, [organizationId, cloudAgentSessionId, sandboxScope, trpcClient]);

  useEffect(() => {
    if (!enabled || !sandboxStatusEnabled) return;
    void refreshSandboxStatus();
    if (typeof window === 'undefined') return;
    const onRefresh = () => void refreshSandboxStatus();
    window.addEventListener('focus', onRefresh);
    window.addEventListener('online', onRefresh);
    return () => {
      window.removeEventListener('focus', onRefresh);
      window.removeEventListener('online', onRefresh);
    };
  }, [enabled, sandboxStatusEnabled, refreshSandboxStatus]);

  const handledSignal = useRef(refreshSignal);
  useEffect(() => {
    const previous = handledSignal.current;
    if (previous === refreshSignal) return;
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
  }, [refreshSignal, cloudAgentSessionId, queryClient, queryKey]);

  return { list, refreshSandboxStatus, queryKey };
}
