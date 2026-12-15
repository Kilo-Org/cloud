import { getSessionSharePanelControls, getSessionSharingDisabledReason } from './session-sharing';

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
          history: { source: { version: 'v2' } },
          isError,
        })
      ).toBe('Sharing is not available for Kilo v2 sessions.');
    }
  });

  it('keeps v1 sharing available, including legacy sessions without a source or registration', () => {
    for (const history of [{ source: { version: 'v1' as const } }, {}, null]) {
      expect(getSessionSharingDisabledReason({ ...cloudSession, history })).toBeUndefined();
    }
  });

  it('waits for the session source before allowing sharing', () => {
    expect(getSessionSharingDisabledReason(cloudSession)).toBe(
      'Checking session sharing availability…'
    );
  });

  it('does not enable sharing when the history check fails', () => {
    for (const state of [{ isError: true }, { history: {}, isError: true }]) {
      expect(getSessionSharingDisabledReason({ ...cloudSession, ...state })).toContain(
        'could not be checked'
      );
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

describe('session share panel controls', () => {
  it('offers unshare after reload when the authorized detail reports a live share', () => {
    const controls = getSessionSharePanelControls({
      sessionDetail: { public_id: 'public-id' },
      hasCreatedLink: false,
      sharingDisabledReason: undefined,
    });
    expect(controls).toEqual({
      showUnshare: true,
      showCreateLink: true,
      disabledReason: undefined,
    });
  });

  it('offers unshare for a link created in this dialog before the detail refreshes', () => {
    expect(
      getSessionSharePanelControls({
        sessionDetail: null,
        hasCreatedLink: true,
        sharingDisabledReason: undefined,
      }).showUnshare
    ).toBe(true);
  });

  it('keeps unshare available when creating a new link is disabled', () => {
    const disabledReason = getSessionSharingDisabledReason({
      ...cloudSession,
      history: { source: { version: 'v2' } },
      isError: false,
    });
    const controls = getSessionSharePanelControls({
      sessionDetail: { public_id: 'public-id' },
      hasCreatedLink: false,
      sharingDisabledReason: disabledReason,
    });
    expect(controls).toEqual({
      showUnshare: true,
      showCreateLink: false,
      disabledReason,
    });
  });

  it('shows only the disabled reason without a live share', () => {
    const disabledReason = 'Checking session sharing availability…';
    expect(
      getSessionSharePanelControls({
        sessionDetail: { public_id: null },
        hasCreatedLink: false,
        sharingDisabledReason: disabledReason,
      })
    ).toEqual({
      showUnshare: false,
      showCreateLink: false,
      disabledReason,
    });
  });

  it('correlates a non-revoked share with a non-empty public_id', () => {
    for (const sessionDetail of [undefined, null, {}, { public_id: null }, { public_id: '' }]) {
      expect(
        getSessionSharePanelControls({
          sessionDetail,
          hasCreatedLink: false,
          sharingDisabledReason: undefined,
        }).showUnshare
      ).toBe(false);
    }
  });
});
