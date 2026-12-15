type SharingHistory = { source?: { version: 'v1' | 'v2' } };
type SessionShareDetail = { public_id?: string | null } | null | undefined;

/** The authorized session detail reports a non-revoked public share. */
export function hasLiveSessionShare(sessionDetail: SessionShareDetail): boolean {
  return typeof sessionDetail?.public_id === 'string' && sessionDetail.public_id.length > 0;
}

/**
 * What the Share panel offers. Unshare follows a live share (the authorized detail after a reload,
 * or a link created in this dialog); the create-link check never hides revocation.
 */
export function getSessionSharePanelControls({
  sessionDetail,
  hasCreatedLink,
  sharingDisabledReason,
}: {
  sessionDetail: SessionShareDetail;
  hasCreatedLink: boolean;
  sharingDisabledReason: string | undefined;
}): { showUnshare: boolean; showCreateLink: boolean; disabledReason: string | undefined } {
  return {
    showUnshare: hasCreatedLink || hasLiveSessionShare(sessionDetail),
    showCreateLink: sharingDisabledReason === undefined,
    disabledReason: sharingDisabledReason,
  };
}

export function getSessionSharingDisabledReason({
  kiloSessionId,
  cloudAgentSessionId,
  history,
  isError,
}: {
  kiloSessionId?: string;
  cloudAgentSessionId?: string | null;
  history?: SharingHistory | null;
  isError: boolean;
}): string | undefined {
  if (!kiloSessionId) return 'Session ID not available yet.';
  if (!cloudAgentSessionId?.startsWith('workspace_')) return undefined;
  if (history?.source?.version === 'v2') return 'Sharing is not available for Kilo v2 sessions.';
  // A null page means the Session DO has no registration: a legacy v1 session.
  if (history === null) return undefined;
  if (isError)
    return 'Session sharing availability could not be checked. Reopen this dialog to retry.';
  if (history === undefined) return 'Checking session sharing availability…';
  return undefined;
}
