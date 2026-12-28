import { CLI_SESSION_VERSION_BY_RUNTIME_HARNESS } from '@kilocode/session-ingest-contracts';
import { isControlPlaneSessionId } from '@kilocode/session-ingest-contracts';
import { skipToken, useQuery } from '@tanstack/react-query';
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
  const workspaceSession =
    enabled && kiloSessionId && cloudAgentSessionId && isControlPlaneSessionId(cloudAgentSessionId)
      ? { kiloSessionId, cloudAgentSessionId }
      : undefined;
  const session = useQuery({
    ...trpc.cliSessionsV2.get.queryOptions(
      workspaceSession === undefined ? skipToken : { session_id: workspaceSession.kiloSessionId }
    ),
    retry: 1,
  });
  const sessionVersion = session.data?.version;
  const isUnknownVersion =
    sessionVersion !== undefined &&
    sessionVersion !== CLI_SESSION_VERSION_BY_RUNTIME_HARNESS.kilo &&
    sessionVersion !== CLI_SESSION_VERSION_BY_RUNTIME_HARNESS.kilo2;
  const needsHistory = workspaceSession !== undefined && !session.isError && isUnknownVersion;
  const historyInput =
    needsHistory && workspaceSession !== undefined
      ? {
          sessionId: workspaceSession.cloudAgentSessionId,
          kiloSessionId: workspaceSession.kiloSessionId,
          limit: 1,
        }
      : undefined;
  // The history procedure is only addressed when the persisted version is unknown. A skipped
  // query still carries the same options type so `history.data` keeps its inferred page shape.
  const activeHistoryQuery =
    historyInput === undefined
      ? null
      : organizationId
        ? trpc.organizations.cloudAgentNext.getSessionMessagesPage.queryOptions({
            ...historyInput,
            organizationId,
          })
        : trpc.cloudAgentNext.getSessionMessagesPage.queryOptions(historyInput);
  const historyQuery =
    activeHistoryQuery ??
    ({
      queryKey: [['session-sharing-history-skip']],
      queryFn: skipToken,
    } as unknown as NonNullable<typeof activeHistoryQuery>);
  const history = useQuery({ ...historyQuery, retry: 1 });

  return getSessionSharingDisabledReason({
    kiloSessionId,
    cloudAgentSessionId,
    sessionVersion,
    isError: session.isError,
    history: needsHistory ? history.data : undefined,
    historyIsError: history.isError,
  });
}
