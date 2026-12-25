import { skipToken, useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { getSessionSharingDisabledReason } from '../session-sharing';

export function useSessionSharing({
  kiloSessionId,
  cloudAgentSessionId,
  enabled,
}: {
  kiloSessionId?: string;
  cloudAgentSessionId?: string | null;
  organizationId?: string;
  enabled: boolean;
}) {
  const trpc = useTRPC();
  const input =
    enabled && kiloSessionId && cloudAgentSessionId?.startsWith('workspace_')
      ? { session_id: kiloSessionId }
      : undefined;
  const session = useQuery({
    ...trpc.cliSessionsV2.get.queryOptions(input ?? skipToken),
    retry: 1,
  });

  return getSessionSharingDisabledReason({
    kiloSessionId,
    cloudAgentSessionId,
    sessionVersion: session.data?.version,
    isError: session.isError,
  });
}
