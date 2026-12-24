import { CLI_SESSION_VERSION_BY_RUNTIME_HARNESS } from '@kilocode/session-ingest-contracts';

type SharingSession = { version?: number };
type SharingHistory = { source?: { version: 'v1' | 'v2' } };

const V1_VERSION = CLI_SESSION_VERSION_BY_RUNTIME_HARNESS.kilo;
const V2_VERSION = CLI_SESSION_VERSION_BY_RUNTIME_HARNESS.kilo2;
const SHARING_UNAVAILABLE_ERROR =
  'Session sharing availability could not be checked. Reopen this dialog to retry.';
const SHARING_CHECKING = 'Checking session sharing availability…';

export function getSessionSharingDisabledReason({
  kiloSessionId,
  cloudAgentSessionId,
  session,
  history,
  isError,
  historyIsError = false,
}: {
  kiloSessionId?: string;
  cloudAgentSessionId?: string | null;
  session?: SharingSession;
  history?: SharingHistory | null;
  isError: boolean;
  historyIsError?: boolean;
}): string | undefined {
  if (!kiloSessionId) return 'Session ID not available yet.';
  if (!cloudAgentSessionId?.startsWith('workspace_')) return undefined;
  if (session === undefined) {
    return isError ? SHARING_UNAVAILABLE_ERROR : SHARING_CHECKING;
  }
  if (session.version === V2_VERSION) return 'Sharing is not available for Kilo v2 sessions.';

  // A recorded v1 harness is authoritative. Any other version (`0` means unknown, and a missing
  // field is unrecorded) falls back to the transcript source: legacy v1 sessions can share,
  // native v2 sessions cannot, and a missing registration (`null`) is a legacy v1 session.
  if (session.version !== V1_VERSION) {
    if (history?.source?.version === 'v2') return 'Sharing is not available for Kilo v2 sessions.';
    if (history === null) return undefined;
    if (isError || historyIsError) return SHARING_UNAVAILABLE_ERROR;
    if (history === undefined) return SHARING_CHECKING;
    return undefined;
  }

  if (isError) return SHARING_UNAVAILABLE_ERROR;
  return undefined;
}
