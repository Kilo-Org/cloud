import { getSessionSharingDisabledReason } from './session-sharing';

const cloudSession = {
  kiloSessionId: 'ses_synthetic',
  cloudAgentSessionId: 'workspace_synthetic',
  isError: false,
};

describe('session sharing availability', () => {
  it('disables native v2 sharing even if a later refresh fails', () => {
    for (const isError of [false, true]) {
      expect(
        getSessionSharingDisabledReason({
          ...cloudSession,
          sessionVersion: 2,
          isError,
        })
      ).toBe('Sharing is not available for Kilo v2 sessions.');
    }
  });

  it('keeps v1 sharing available, including legacy sessions with an unknown version', () => {
    for (const sessionVersion of [1, 0]) {
      expect(getSessionSharingDisabledReason({ ...cloudSession, sessionVersion })).toBeUndefined();
    }
  });

  it('waits for the session version before allowing sharing', () => {
    expect(getSessionSharingDisabledReason(cloudSession)).toBe(
      'Checking session sharing availability…'
    );
  });

  it('does not enable sharing when the metadata check fails', () => {
    expect(getSessionSharingDisabledReason({ ...cloudSession, isError: true })).toContain(
      'could not be checked'
    );
    for (const sessionVersion of [0, 1]) {
      expect(
        getSessionSharingDisabledReason({ ...cloudSession, sessionVersion, isError: true })
      ).toContain('could not be checked');
    }
  });

  it('preserves sharing for CLI and retired Cloud Agent sessions', () => {
    for (const cloudAgentSessionId of [undefined, null, 'agent_synthetic']) {
      expect(
        getSessionSharingDisabledReason({ ...cloudSession, cloudAgentSessionId })
      ).toBeUndefined();
    }
  });

  it('disables sharing before the native session ID is available', () => {
    expect(getSessionSharingDisabledReason({ ...cloudSession, kiloSessionId: undefined })).toBe(
      'Session ID not available yet.'
    );
  });
});
