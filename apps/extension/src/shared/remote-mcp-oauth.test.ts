import { describe, expect, it } from 'vitest';
import {
  buildPublicClientMetadata,
  generateOAuthState,
  parseAuthorizationRedirect,
} from './remote-mcp-oauth';

describe('oauth state generation', () => {
  it('generates URL-safe random state values', () => {
    const first = generateOAuthState();
    const second = generateOAuthState();
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(second).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(first).not.toBe(second);
  });
});

describe('authorization redirect parsing', () => {
  const redirectBase = 'https://abc.chromiumapp.org/remote-mcp';
  const expectedState = 'the-state';

  it('extracts the code from a successful redirect', () => {
    expect(
      parseAuthorizationRedirect(
        `${redirectBase}?code=the-code&state=${expectedState}`,
        expectedState
      )
    ).toBe('the-code');
  });

  it('throws when the expected state is empty', () => {
    expect(() =>
      parseAuthorizationRedirect(`${redirectBase}?code=the-code&state=${expectedState}`, '')
    ).toThrow(/state/iu);
  });

  it('throws when state is missing', () => {
    expect(() =>
      parseAuthorizationRedirect(`${redirectBase}?code=the-code`, expectedState)
    ).toThrow(/state/iu);
  });

  it('throws when state does not match', () => {
    expect(() =>
      parseAuthorizationRedirect(`${redirectBase}?code=the-code&state=other-state`, expectedState)
    ).toThrow(/state/iu);
  });

  it('throws when state is duplicated', () => {
    expect(() =>
      parseAuthorizationRedirect(
        `${redirectBase}?code=the-code&state=${expectedState}&state=${expectedState}`,
        expectedState
      )
    ).toThrow(/state/iu);
  });

  it('rejects transient state before accepting an OAuth error', () => {
    expect(() =>
      parseAuthorizationRedirect(
        `${redirectBase}?error=access_denied&error_description=nope&state=wrong-state`,
        expectedState
      )
    ).toThrow(/state/iu);
  });

  it('throws when code is missing', () => {
    expect(() =>
      parseAuthorizationRedirect(`${redirectBase}?state=${expectedState}`, expectedState)
    ).toThrow(/code/iu);
  });

  it('throws when code is empty', () => {
    expect(() =>
      parseAuthorizationRedirect(`${redirectBase}?state=${expectedState}&code=`, expectedState)
    ).toThrow(/code/iu);
  });

  it('throws when code is duplicated', () => {
    expect(() =>
      parseAuthorizationRedirect(
        `${redirectBase}?state=${expectedState}&code=a&code=b`,
        expectedState
      )
    ).toThrow(/code/iu);
  });

  it('throws when the redirect carries an OAuth error with valid state', () => {
    expect(() =>
      parseAuthorizationRedirect(
        `${redirectBase}?error=access_denied&error_description=nope&state=${expectedState}`,
        expectedState
      )
    ).toThrow(/access_denied/);
  });

  it('throws on a malformed redirect URL', () => {
    expect(() => parseAuthorizationRedirect('not a url', expectedState)).toThrow(Error);
  });
});

describe('public client metadata builder', () => {
  it('builds public-client PKCE metadata for the given redirect URL', () => {
    const metadata = buildPublicClientMetadata('https://abc.chromiumapp.org/remote-mcp');
    expect(metadata.redirect_uris).toStrictEqual(['https://abc.chromiumapp.org/remote-mcp']);
    expect(metadata.token_endpoint_auth_method).toBe('none');
    expect(metadata.grant_types).toContain('authorization_code');
    expect(metadata.grant_types).toContain('refresh_token');
    expect(metadata.response_types).toContain('code');
  });
});
