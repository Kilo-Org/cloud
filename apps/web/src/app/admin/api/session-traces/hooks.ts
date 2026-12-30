'use client';

import { useTRPC } from '@/lib/trpc/utils';
import { useQuery } from '@tanstack/react-query';

export function useAdminSessionTrace(sessionId: string | null, enabled = true) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.admin.sessionTraces.get.queryOptions({ session_id: sessionId ?? '' }),
    enabled: enabled && !!sessionId,
  });
}

export function useAdminSessionContainerTelemetry(sessionId: string | null, enabled = true) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.admin.sessionTraces.getContainerMetrics.queryOptions(
      { session_id: sessionId ?? '' },
      { trpc: { context: { skipBatch: true } } }
    ),
    enabled: enabled && !!sessionId,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
}

export function useAdminSessionMessages(sessionId: string | null, enabled = true) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.admin.sessionTraces.getMessages.queryOptions({ session_id: sessionId ?? '' }),
    enabled: enabled && !!sessionId,
    // Each fetch records an admin audit entry; avoid background refetches.
    refetchOnWindowFocus: false,
  });
}

export function useAdminApiConversationHistory(sessionId: string | null, enabled = true) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.admin.sessionTraces.getApiConversationHistory.queryOptions({
      session_id: sessionId ?? '',
    }),
    enabled: enabled && !!sessionId,
    // Each fetch records an admin audit entry; avoid background refetches.
    refetchOnWindowFocus: false,
  });
}

export function useAdminResolveCloudAgentSession(
  cloudAgentSessionId: string | null,
  enabled = true
) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.admin.sessionTraces.resolveCloudAgentSession.queryOptions({
      cloud_agent_session_id: cloudAgentSessionId ?? '',
    }),
    enabled: enabled && !!cloudAgentSessionId,
  });
}
