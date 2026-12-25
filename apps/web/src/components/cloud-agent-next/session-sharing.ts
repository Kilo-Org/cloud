import { CLI_SESSION_VERSION_BY_RUNTIME_HARNESS } from '@kilocode/session-ingest-contracts';

export function getSessionSharingDisabledReason({
  kiloSessionId,
  cloudAgentSessionId,
  sessionVersion,
  isError,
}: {
  kiloSessionId?: string;
  cloudAgentSessionId?: string | null;
  sessionVersion?: number;
  isError: boolean;
}): string | undefined {
  if (!kiloSessionId) return 'Session ID not available yet.';
  if (!cloudAgentSessionId?.startsWith('workspace_')) return undefined;
  if (sessionVersion === CLI_SESSION_VERSION_BY_RUNTIME_HARNESS.kilo2) {
    return 'Sharing is not available for Kilo v2 sessions.';
  }
  if (isError) {
    return 'Session sharing availability could not be checked. Reopen this dialog to retry.';
  }
  if (sessionVersion !== undefined) return undefined;
  return 'Checking session sharing availability…';
}
