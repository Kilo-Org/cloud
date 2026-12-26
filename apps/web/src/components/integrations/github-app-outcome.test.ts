import { buildInstallStateBlockedHref, parseGitHubAppReturnOutcome } from './github-app-outcome';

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
