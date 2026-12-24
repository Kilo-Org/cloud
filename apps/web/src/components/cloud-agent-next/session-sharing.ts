import { CLI_SESSION_VERSION_BY_RUNTIME_HARNESS } from '@kilocode/session-ingest-contracts';

type SharingSession = { version?: number };

export function getSessionSharingDisabledReason({
  kiloSessionId,
  cloudAgentSessionId,
  session,
  isError,
}: {
  kiloSessionId?: string;
  cloudAgentSessionId?: string | null;
  session?: SharingSession;
  isError: boolean;
}): string | undefined {
  if (!kiloSessionId) return 'Session ID not available yet.';
  if (!cloudAgentSessionId?.startsWith('workspace_')) return undefined;
  if (session?.version === CLI_SESSION_VERSION_BY_RUNTIME_HARNESS.kilo2)
    return 'Sharing is not available for Kilo v2 sessions.';
  if (isError)
    return 'Session sharing availability could not be checked. Reopen this dialog to retry.';
  if (session === undefined) return 'Checking session sharing availability…';
  return undefined;
}
