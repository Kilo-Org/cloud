import {
  GOOGLE_CAPABILITY,
  GOOGLE_IDENTITY_SCOPES,
  hasRequiredScopesForCapabilities,
  parseGoogleScopeString,
  resolveGoogleScopesForCapabilities,
} from './capabilities';

describe('google capabilities', () => {
  test('resolveGoogleScopesForCapabilities always includes identity scopes', () => {
    const scopes = resolveGoogleScopesForCapabilities([GOOGLE_CAPABILITY.CALENDAR_READ]);

    for (const identityScope of GOOGLE_IDENTITY_SCOPES) {
      expect(scopes).toContain(identityScope);
    }

    expect(scopes).toContain('https://www.googleapis.com/auth/calendar.readonly');
    expect(scopes).not.toContain('https://www.googleapis.com/auth/gmail.readonly');
    expect(scopes).not.toContain('https://www.googleapis.com/auth/drive.readonly');
  });

  test('hasRequiredScopesForCapabilities validates required scopes', () => {
    const grantedScopes = resolveGoogleScopesForCapabilities([
      GOOGLE_CAPABILITY.CALENDAR_READ,
      GOOGLE_CAPABILITY.GMAIL_READ,
      GOOGLE_CAPABILITY.DRIVE_READ,
    ]);

    expect(hasRequiredScopesForCapabilities(grantedScopes, [GOOGLE_CAPABILITY.CALENDAR_READ])).toBe(
      true
    );
    expect(hasRequiredScopesForCapabilities(grantedScopes, [GOOGLE_CAPABILITY.GMAIL_READ])).toBe(
      true
    );
    expect(hasRequiredScopesForCapabilities(grantedScopes, [GOOGLE_CAPABILITY.DRIVE_READ])).toBe(
      true
    );
    expect(
      hasRequiredScopesForCapabilities(
        resolveGoogleScopesForCapabilities([GOOGLE_CAPABILITY.CALENDAR_READ]),
        [GOOGLE_CAPABILITY.GMAIL_READ]
      )
    ).toBe(false);
  });

  test('parseGoogleScopeString handles empty input and normalizes output', () => {
    expect(parseGoogleScopeString(undefined)).toEqual([]);
    expect(parseGoogleScopeString('')).toEqual([]);
    expect(parseGoogleScopeString('b a b')).toEqual(['a', 'b']);
  });
});
