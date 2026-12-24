import { describe, expect, it } from 'vitest';
import {
  KILO_EXTENSION_REMOTE_MCP_CLIENT_METADATA_URL,
  KILO_EXTENSION_REMOTE_MCP_RELEASE_REDIRECT_URIS,
} from '@kilocode/uts-contracts';
import {
  buildPublicClientMetadata,
  generateOAuthState,
  parseAuthorizationRedirect,
  resolveClientMetadataUrl,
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
    expect(() => parseAuthorizationRedirect(`${redirectBase}?code=the-code&state=`, '')).toThrow(
      /state/iu
    );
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

describe('client metadata URL resolution', () => {
  it('uses the hosted CIMD document for released extension redirect URIs', () => {
    for (const redirectUrl of KILO_EXTENSION_REMOTE_MCP_RELEASE_REDIRECT_URIS) {
      expect(resolveClientMetadataUrl(redirectUrl)).toBe(
        KILO_EXTENSION_REMOTE_MCP_CLIENT_METADATA_URL
      );
    }
  });

  it('leaves unpacked and development redirect URIs without a CIMD document', () => {
    expect(resolveClientMetadataUrl('https://abc.chromiumapp.org/remote-mcp')).toBeUndefined();
  });

  it('accepts a valid explicit CIMD override even for a non-release redirect', () => {
    const override = 'https://client.example.com/oauth/extension.json';
    expect(resolveClientMetadataUrl('https://abc.chromiumapp.org/remote-mcp', override)).toBe(
      override
    );
  });

  it.each([
    'not a URL',
    'http://client.example.com/oauth/extension.json',
    'https://client.example.com/',
    'https://client.example.com/oauth/extension.json?x=1',
    'https://client.example.com/oauth/extension.json#x',
    'https://user@client.example.com/oauth/extension.json',
    'https://client.example.com:8443/oauth/extension.json',
    'https://printer/oauth/extension.json',
    'https://fileserver/oauth/extension.json',
  ])('fails closed on an invalid explicit override %s', override => {
    expect(
      resolveClientMetadataUrl('https://abc.chromiumapp.org/remote-mcp', override)
    ).toBeUndefined();
  });
});
