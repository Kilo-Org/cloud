import { describe, expect, it } from 'vitest';

import {
  parseAuthorizationRedirect,
  RemoteMcpOAuthRedirectError,
  remoteMcpOAuthClientInformationSchema,
  remoteMcpOAuthTokensSchema,
} from './remote-mcp-oauth';

const redirectBase = 'https://abc.chromiumapp.org/remote-mcp';
const expectedState = 'the-state';

const redirectError = (redirectUrl: string, state = expectedState): unknown => {
  try {
    parseAuthorizationRedirect(redirectUrl, state);
  } catch (error) {
    return error;
  }
  throw new Error('expected the redirect to fail');
};

describe('remote MCP OAuth schemas', () => {
  it('preserves unknown SDK and RFC metadata fields while rejecting empty credentials', () => {
    expect(
      remoteMcpOAuthClientInformationSchema.parse({
        client_id: 'client',
        issuer: 'https://auth.example',
        redirect_uris: ['https://app.example/callback'],
        token_endpoint_auth_method: 'none',
      })
    ).toEqual({
      client_id: 'client',
      issuer: 'https://auth.example',
      redirect_uris: ['https://app.example/callback'],
      token_endpoint_auth_method: 'none',
    });
    expect(
      remoteMcpOAuthTokensSchema.parse({
        access_token: 'access',
        token_type: 'Bearer',
        issuer: 'https://auth.example',
        refresh_token: 'refresh',
        scope: 'openid',
      })
    ).toMatchObject({
      access_token: 'access',
      issuer: 'https://auth.example',
      token_type: 'Bearer',
    });

    expect(remoteMcpOAuthClientInformationSchema.safeParse({ client_id: '' }).success).toBe(false);
    expect(
      remoteMcpOAuthClientInformationSchema.safeParse({ client_id: 'client', client_secret: '' })
        .success
    ).toBe(false);
    expect(
      remoteMcpOAuthTokensSchema.safeParse({ access_token: '', token_type: 'Bearer' }).success
    ).toBe(false);
    expect(
      remoteMcpOAuthTokensSchema.safeParse({ access_token: 'access', token_type: '' }).success
    ).toBe(false);
    expect(
      remoteMcpOAuthTokensSchema.safeParse({
        access_token: 'access',
        token_type: 'Bearer',
        refresh_token: '',
      }).success
    ).toBe(false);
    expect(
      remoteMcpOAuthTokensSchema.safeParse({
        access_token: 'access',
        token_type: 'Bearer',
        id_token: '',
      }).success
    ).toBe(false);
    expect(
      remoteMcpOAuthTokensSchema.safeParse({
        access_token: 'access',
        token_type: 'Bearer',
        scope: '',
      }).success
    ).toBe(false);
  });
});

describe('parseAuthorizationRedirect', () => {
  it('extracts the code from a successful redirect', () => {
    expect(
      parseAuthorizationRedirect(
        `${redirectBase}?code=the-code&state=${expectedState}`,
        expectedState
      )
    ).toBe('the-code');
  });

  it('throws a typed error for validation and OAuth failures', () => {
    expect(redirectError(`${redirectBase}?code=the-code&state=`, '')).toBeInstanceOf(
      RemoteMcpOAuthRedirectError
    );
    expect(redirectError(`${redirectBase}?code=the-code`)).toBeInstanceOf(
      RemoteMcpOAuthRedirectError
    );
    expect(redirectError(`${redirectBase}?code=the-code&state=other-state`)).toBeInstanceOf(
      RemoteMcpOAuthRedirectError
    );
    expect(
      redirectError(`${redirectBase}?error=access_denied&error_description=nope&state=wrong-state`)
    ).toBeInstanceOf(RemoteMcpOAuthRedirectError);
  });

  it('checks state before inspecting an OAuth error', () => {
    expect(() =>
      parseAuthorizationRedirect(
        `${redirectBase}?error=access_denied&error_description=nope&state=wrong-state`,
        expectedState
      )
    ).toThrow(/state/iu);
  });

  it('rejects duplicated or empty state parameters', () => {
    expect(() =>
      parseAuthorizationRedirect(
        `${redirectBase}?code=the-code&state=${expectedState}&state=${expectedState}`,
        expectedState
      )
    ).toThrow(/state/iu);
    expect(() =>
      parseAuthorizationRedirect(`${redirectBase}?code=the-code&state=`, expectedState)
    ).toThrow(/state/iu);
  });

  it('rejects missing, duplicated, and empty code parameters', () => {
    expect(() =>
      parseAuthorizationRedirect(`${redirectBase}?state=${expectedState}`, expectedState)
    ).toThrow(/code/iu);
    expect(() =>
      parseAuthorizationRedirect(
        `${redirectBase}?state=${expectedState}&code=a&code=b`,
        expectedState
      )
    ).toThrow(/code/iu);
    expect(() =>
      parseAuthorizationRedirect(`${redirectBase}?state=${expectedState}&code=`, expectedState)
    ).toThrow(/code/iu);
  });

  it('surfaces an OAuth error with a matching state', () => {
    expect(() =>
      parseAuthorizationRedirect(
        `${redirectBase}?error=access_denied&error_description=nope&state=${expectedState}`,
        expectedState
      )
    ).toThrow('access_denied: nope');
  });

  it('throws a typed error for a malformed redirect URL', () => {
    expect(redirectError('not a url')).toBeInstanceOf(RemoteMcpOAuthRedirectError);
  });
});
