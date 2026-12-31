import {
  appendQueryParam,
  buildGoogleOAuthRedirectPath,
  buildGoogleOAuthSettingsPath,
  GOOGLE_OAUTH_ERROR_CODE,
  GOOGLE_OAUTH_SUCCESS_CODE,
  isKnownGoogleOAuthErrorCode,
  KNOWN_GOOGLE_OAUTH_ERROR_CODES,
} from './oauth-outcomes';

describe('google oauth outcomes', () => {
  test('builds personal and organization settings paths', () => {
    expect(
      buildGoogleOAuthSettingsPath(undefined, 'error', GOOGLE_OAUTH_ERROR_CODE.MISSING_INSTANCE)
    ).toBe('/claw/settings?error=missing_instance');
    expect(
      buildGoogleOAuthSettingsPath(
        '00000000-0000-4000-8000-000000000001',
        'success',
        GOOGLE_OAUTH_SUCCESS_CODE.GOOGLE_CONNECTED
      )
    ).toBe(
      '/organizations/00000000-0000-4000-8000-000000000001/claw/settings?success=google_connected'
    );
  });

  test('prefers returnTo with and without existing query params', () => {
    expect(
      buildGoogleOAuthRedirectPath(
        { owner: { type: 'org', id: 'org-1' }, returnTo: '/claw/new' },
        'error',
        GOOGLE_OAUTH_ERROR_CODE.UNAUTHORIZED
      )
    ).toBe('/claw/new?error=unauthorized');
    expect(
      buildGoogleOAuthRedirectPath(
        { owner: { type: 'user', id: 'user-1' }, returnTo: '/claw/new?step=calendar' },
        'success',
        GOOGLE_OAUTH_SUCCESS_CODE.GOOGLE_CONNECTED
      )
    ).toBe('/claw/new?step=calendar&success=google_connected');
    expect(
      buildGoogleOAuthRedirectPath(
        { owner: { type: 'org', id: 'org-1' } },
        'error',
        GOOGLE_OAUTH_ERROR_CODE.UNAUTHORIZED
      )
    ).toBe('/organizations/org-1/claw/settings?error=unauthorized');
  });

  test('encodes dynamic query values exactly once', () => {
    expect(appendQueryParam('/claw/settings', 'error', 'user cancelled')).toBe(
      '/claw/settings?error=user%20cancelled'
    );
    expect(appendQueryParam('/claw/settings?step=1', 'error', 'a/b')).toBe(
      '/claw/settings?step=1&error=a%2Fb'
    );
  });

  test('percent-encodes special characters in settings and redirect path builders', () => {
    const specialValue = 'a/b c?d&e=f';

    expect(buildGoogleOAuthSettingsPath(undefined, 'error', specialValue)).toBe(
      '/claw/settings?error=a%2Fb%20c%3Fd%26e%3Df'
    );
    expect(buildGoogleOAuthSettingsPath('org-1', 'error', specialValue)).toBe(
      '/organizations/org-1/claw/settings?error=a%2Fb%20c%3Fd%26e%3Df'
    );
    expect(
      buildGoogleOAuthRedirectPath({ owner: { type: 'org', id: 'org-1' } }, 'error', specialValue)
    ).toBe('/organizations/org-1/claw/settings?error=a%2Fb%20c%3Fd%26e%3Df');
    expect(
      buildGoogleOAuthRedirectPath(
        { owner: { type: 'user', id: 'user-1' }, returnTo: '/claw/new?step=calendar' },
        'error',
        specialValue
      )
    ).toBe('/claw/new?step=calendar&error=a%2Fb%20c%3Fd%26e%3Df');
    expect(buildGoogleOAuthRedirectPath({ returnTo: '/claw/new' }, 'error', specialValue)).toBe(
      '/claw/new?error=a%2Fb%20c%3Fd%26e%3Df'
    );
  });

  test('defines the complete outcome code union and type guard', () => {
    expect(KNOWN_GOOGLE_OAUTH_ERROR_CODES.has('oauth_error')).toBe(true);
    expect(KNOWN_GOOGLE_OAUTH_ERROR_CODES.has('method_not_allowed')).toBe(true);
    expect(isKnownGoogleOAuthErrorCode('missing_permissions')).toBe(true);
    expect(isKnownGoogleOAuthErrorCode('not_a_real_code')).toBe(false);
  });
});
