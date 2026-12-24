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
      : skipToken;
  const options = trpc.cliSessionsV2.get.queryOptions(input);
  const session = useQuery({ ...options, retry: 1 });

  return getSessionSharingDisabledReason({
    kiloSessionId,
    cloudAgentSessionId,
    session: session.data,
    isError: session.isError,
  });
}
