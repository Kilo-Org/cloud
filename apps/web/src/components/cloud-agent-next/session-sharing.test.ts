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
          session: { version: 2 },
          isError,
        })
      ).toBe('Sharing is not available for Kilo v2 sessions.');
    }
  });

  it('keeps a recorded v1 harness available', () => {
    expect(getSessionSharingDisabledReason({ ...cloudSession, session: { version: 1 } })).toBe(
      undefined
    );
  });

  it('falls back to the history source when the recorded version is unknown', () => {
    for (const session of [{ version: 0 }, {}]) {
      expect(
        getSessionSharingDisabledReason({
          ...cloudSession,
          session,
          history: { source: { version: 'v2' } },
        })
      ).toBe('Sharing is not available for Kilo v2 sessions.');
      for (const history of [{ source: { version: 'v1' as const } }, {}, null]) {
        expect(
          getSessionSharingDisabledReason({ ...cloudSession, session, history })
        ).toBeUndefined();
      }
      expect(getSessionSharingDisabledReason({ ...cloudSession, session })).toBe(
        'Checking session sharing availability…'
      );
    }
  });

  it('waits for the session metadata before allowing sharing', () => {
    expect(getSessionSharingDisabledReason(cloudSession)).toBe(
      'Checking session sharing availability…'
    );
  });

  it('does not enable sharing when either availability check fails', () => {
    for (const state of [
      { isError: true },
      { session: { version: 1 }, isError: true },
      { session: { version: 0 }, historyIsError: true },
      { session: { version: 0 }, history: {}, historyIsError: true },
      { session: { version: 0 }, history: null, isError: true },
      { session: { version: 0 }, history: null, historyIsError: true },
    ]) {
      expect(getSessionSharingDisabledReason({ ...cloudSession, ...state })).toContain(
        'could not be checked'
      );
    }
  });

  it('keeps v2 sharing unavailable when the fallback history read fails', () => {
    expect(
      getSessionSharingDisabledReason({
        ...cloudSession,
        session: { version: 0 },
        history: { source: { version: 'v2' } },
        historyIsError: true,
      })
    ).toBe('Sharing is not available for Kilo v2 sessions.');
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
