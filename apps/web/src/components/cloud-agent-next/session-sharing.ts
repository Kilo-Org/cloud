import { CLI_SESSION_VERSION_BY_RUNTIME_HARNESS } from '@kilocode/session-ingest-contracts';
import { isControlPlaneSessionId } from '@kilocode/session-ingest-contracts';

type SharingHistory = { source?: { version: 'v1' | 'v2' } };

export function getSessionSharingDisabledReason({
  kiloSessionId,
  cloudAgentSessionId,
  sessionVersion,
  isError,
  history,
  historyIsError = false,
}: {
  kiloSessionId?: string;
  cloudAgentSessionId?: string | null;
  sessionVersion?: number;
  isError: boolean;
  history?: SharingHistory | null;
  historyIsError?: boolean;
}): string | undefined {
  if (!kiloSessionId) return 'Session ID not available yet.';
  if (!cloudAgentSessionId || !isControlPlaneSessionId(cloudAgentSessionId)) return undefined;
  if (sessionVersion === CLI_SESSION_VERSION_BY_RUNTIME_HARNESS.kilo2) {
    return 'Sharing is not available for Kilo v2 sessions.';
  }
  if (isError) {
    return 'Session sharing availability could not be checked. Reopen this dialog to retry.';
  }
  if (sessionVersion === undefined) return 'Checking session sharing availability…';
  if (sessionVersion === CLI_SESSION_VERSION_BY_RUNTIME_HARNESS.kilo) return undefined;
  // `0` (or any version other than the recorded harnesses) is not provably v1. Check the
  // conversation source so a legacy v1 session remains shareable while a Kilo v2 session whose
  // harness record is missing is still blocked.
  if (history?.source?.version === 'v2') return 'Sharing is not available for Kilo v2 sessions.';
  // A null page means the Session DO has no registration: a legacy v1 session.
  if (history === null) return undefined;
  if (historyIsError) {
    return 'Session sharing availability could not be checked. Reopen this dialog to retry.';
  }
  if (history === undefined) return 'Checking session sharing availability…';
  return undefined;
}
