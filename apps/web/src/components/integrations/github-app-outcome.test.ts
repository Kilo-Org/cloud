import {
  buildAppReturnOutcomeView,
  buildInstallStateBlockedHref,
  GITHUB_APP_INSTALLATION_ERROR_MESSAGES,
  getGitHubAppInstallationErrorMessage,
  INSTALLATION_LISTING_TOO_LARGE_MESSAGE,
  INSTALLATION_UNAVAILABLE_MESSAGE,
  parseGitHubAppReturnOutcome,
} from './github-app-outcome';

describe('parseGitHubAppReturnOutcome', () => {
  test('accepts the canonical and legacy success aliases', () => {
    expect(parseGitHubAppReturnOutcome({ github_install: 'success' })).toEqual({
      success: true,
      pendingApproval: false,
      error: undefined,
    });
    expect(parseGitHubAppReturnOutcome({ success: 'installed' })).toEqual({
      success: true,
      pendingApproval: false,
      error: undefined,
    });
  });

  test('accepts the canonical and legacy pending aliases', () => {
    expect(parseGitHubAppReturnOutcome({ github_pending_approval: 'true' })).toEqual({
      success: false,
      pendingApproval: true,
      error: undefined,
    });
    expect(parseGitHubAppReturnOutcome({ pending_approval: 'true' })).toEqual({
      success: false,
      pendingApproval: true,
      error: undefined,
    });
  });

  test('passes the error value through verbatim', () => {
    expect(parseGitHubAppReturnOutcome({ error: 'installation_failed' }).error).toBe(
      'installation_failed'
    );
  });

  test('resolves repeated query params to the first value', () => {
    expect(
      parseGitHubAppReturnOutcome({
        github_install: ['success', 'other'],
        success: ['other', 'installed'],
        pending_approval: ['true', 'false'],
        error: ['first_error', 'second_error'],
      })
    ).toEqual({
      success: true,
      pendingApproval: true,
      error: 'first_error',
    });
    expect(
      parseGitHubAppReturnOutcome({
        github_install: ['other', 'success'],
        pending_approval: ['false', 'true'],
      })
    ).toEqual({
      success: false,
      pendingApproval: false,
      error: undefined,
    });
  });
});

describe('buildInstallStateBlockedHref', () => {
  test('encodes the query organization for app recovery', () => {
    expect(
      buildInstallStateBlockedHref({
        fromApp: true,
        error: 'install_state_user_mismatch',
        organizationId: 'query org&scope=other',
      })
    ).toBe(
      '/cloud/sessions?error=install_state_user_mismatch&organizationId=query%20org%26scope%3Dother'
    );
  });

  test('omits organizationId when the query does not carry it', () => {
    expect(buildInstallStateBlockedHref({ fromApp: true, error: 'install_state_unusable' })).toBe(
      '/cloud/sessions?error=install_state_unusable'
    );
  });

  test('sends non-app setup to the dashboard without organization params', () => {
    expect(
      buildInstallStateBlockedHref({
        error: 'install_state_user_mismatch',
        organizationId: 'query-org',
      })
    ).toBe('/');
  });
});

describe('GitHub App installation error copy', () => {
  test('resolves each canonical code to one shared message', () => {
    for (const [code, message] of Object.entries(GITHUB_APP_INSTALLATION_ERROR_MESSAGES)) {
      expect(getGitHubAppInstallationErrorMessage(code)).toBe(message);
    }
    expect(getGitHubAppInstallationErrorMessage(undefined)).toBeUndefined();
    expect(getGitHubAppInstallationErrorMessage('unknown_error')).toBeUndefined();
  });

  test('ignores inherited object prototype keys', () => {
    for (const code of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      expect(getGitHubAppInstallationErrorMessage(code)).toBeUndefined();
    }
  });

  test('pins the canonical copy for installation errors', () => {
    expect(getGitHubAppInstallationErrorMessage('pending_installation_exists')).toBe(
      'You already have a pending GitHub installation in another organization. Please complete or cancel that installation first.'
    );
    expect(getGitHubAppInstallationErrorMessage('installation_already_claimed')).toBe(
      'That GitHub installation is already connected to another Kilo account. Disconnect it there first.'
    );
    expect(getGitHubAppInstallationErrorMessage('shared_installation_disabled')).toBe(
      'That GitHub installation is connected elsewhere, and shared access is not approved for this organization.'
    );
    expect(getGitHubAppInstallationErrorMessage('incompatible_workflow')).toBe(
      'That GitHub installation has an existing workflow that is not yet compatible with shared access.'
    );
  });

  test('resolves claimed aliases and shared message constants consistently', () => {
    expect(getGitHubAppInstallationErrorMessage('claimed_by_other_owner')).toBe(
      getGitHubAppInstallationErrorMessage('installation_already_claimed')
    );
    expect(getGitHubAppInstallationErrorMessage('installation_unavailable')).toBe(
      INSTALLATION_UNAVAILABLE_MESSAGE
    );
    expect(getGitHubAppInstallationErrorMessage('installation_listing_too_large')).toBe(
      INSTALLATION_LISTING_TOO_LARGE_MESSAGE
    );
  });

  test('uses the canonical map for app return outcome descriptions', () => {
    for (const code of [
      'not_installation_admin',
      'installation_already_claimed',
      'shared_installation_disabled',
      'incompatible_workflow',
      'multiple_installations_disabled',
      'installation_unavailable',
      'installation_listing_too_large',
    ]) {
      expect(buildAppReturnOutcomeView({ error: code }).description).toBe(
        getGitHubAppInstallationErrorMessage(code)
      );
    }
  });
});
