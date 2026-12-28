import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { type ToolDetailMarker } from '@kilocode/cloud-agent-sdk/tool-part-detail';
import { useQuery } from '@tanstack/react-query';
import { useCallback } from 'react';

import { deriveToolDetailView, shouldRetryToolDetail } from './tool-part-detail-state';

const TOOL_DETAIL_QUERY_ROOT = 'mobile-tool-part-detail';
const TOOL_DETAIL_GC_MS = 5 * 60_000;

/**
 * Lazily reads the complete stored call for a previewed tool part while the
 * Part Detail sheet is visible for a personal Cloud Agent session. Organization
 * sessions and missing workspace scopes never issue a read.
 */
export function useToolPartDetail({
  preview,
  marker,
  visible,
  cloudAgentSessionId,
  organizationId,
}: Readonly<{
  preview: ToolPart;
  marker: ToolDetailMarker;
  visible: boolean;
  cloudAgentSessionId: string | null;
  organizationId: string | undefined;
}>) {
  const scoped = cloudAgentSessionId !== null && organizationId === undefined;
  const requested = visible;
  const input = {
    sessionId: cloudAgentSessionId ?? '',
    kiloSessionId: preview.sessionID,
    messageId: preview.messageID,
    partId: preview.id,
    callId: preview.callID,
  };
  const query = useQuery({
    queryKey: [
      TOOL_DETAIL_QUERY_ROOT,
      organizationId ?? 'personal',
      cloudAgentSessionId,
      preview.sessionID,
      preview.messageID,
      preview.id,
      marker.revision,
    ],
    queryFn: async () => {
      const { trpcClient } = await import('@/lib/trpc');
      return trpcClient.cloudAgentNext.getSessionToolPartDetail.query(input);
    },
    enabled: requested && scoped,
    staleTime: Infinity,
    gcTime: TOOL_DETAIL_GC_MS,
    retry: shouldRetryToolDetail,
  });
  const view = deriveToolDetailView({
    preview,
    revision: marker.revision,
    requested,
    scoped,
    query: { status: query.status, data: query.data, error: query.error },
  });
  const { refetch } = query;
  const retry = useCallback(() => {
    void refetch();
  }, [refetch]);
  return { part: view.part, state: view.state, retry };
}
