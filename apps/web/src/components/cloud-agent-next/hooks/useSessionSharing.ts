import { skipToken, useQuery } from '@tanstack/react-query';
import { CLI_SESSION_VERSION_BY_RUNTIME_HARNESS } from '@kilocode/session-ingest-contracts';
import { useTRPC } from '@/lib/trpc/utils';
import { getSessionSharingDisabledReason } from '../session-sharing';

export function useSessionSharing({
  kiloSessionId,
  cloudAgentSessionId,
  organizationId,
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

  // `version === 0` (or a missing field) is unrecorded: only a session-history read knows
  // whether the transcript is native v2 or legacy v1.
  const historyInput =
    enabled &&
    kiloSessionId &&
    cloudAgentSessionId?.startsWith('workspace_') &&
    session.data !== undefined &&
    session.data.version !== CLI_SESSION_VERSION_BY_RUNTIME_HARNESS.kilo &&
    session.data.version !== CLI_SESSION_VERSION_BY_RUNTIME_HARNESS.kilo2
      ? { sessionId: cloudAgentSessionId, kiloSessionId, limit: 1 }
      : undefined;
  const historyOptions = organizationId
    ? trpc.organizations.cloudAgentNext.getSessionMessagesPage.queryOptions(
        historyInput ? { ...historyInput, organizationId } : skipToken
      )
    : trpc.cloudAgentNext.getSessionMessagesPage.queryOptions(historyInput ?? skipToken);
  const history = useQuery({ ...historyOptions, retry: 1 });

  return getSessionSharingDisabledReason({
    kiloSessionId,
    cloudAgentSessionId,
    session: session.data,
    history: historyInput ? history.data : undefined,
    isError: session.isError,
    historyIsError: historyInput !== undefined && history.isError,
  });
}
