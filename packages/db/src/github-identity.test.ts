import { describe, expect, it } from '@jest/globals';
import {
  buildGitHubAppGrantRevocationUrl,
  buildGitHubOAuthAccessTokenUrl,
  GITHUB_API_BASE_URL,
  GITHUB_OAUTH_BASE_URL,
  GitHubOAuthAccessTokenResponseSchema,
  GitHubUserTokenResponseSchema,
  resolveGitHubApiBaseUrl,
} from './github-identity';

const validTokenResponse = {
  access_token: 'synthetic-access-token',
  expires_in: 28800,
  refresh_token: 'synthetic-refresh-token',
  refresh_token_expires_in: 15552000,
};

describe('GitHub OAuth endpoint builders', () => {
  it('defaults the access token endpoint to github.com', () => {
    expect(GITHUB_OAUTH_BASE_URL).toBe('https://github.com');
    expect(buildGitHubOAuthAccessTokenUrl()).toBe('https://github.com/login/oauth/access_token');
  });

  it('strips trailing slashes from a custom OAuth base URL', () => {
    expect(buildGitHubOAuthAccessTokenUrl('https://github.example.test///')).toBe(
      'https://github.example.test/login/oauth/access_token'
    );
  });

  it('defaults the revocation endpoint to api.github.com', () => {
    expect(GITHUB_API_BASE_URL).toBe('https://api.github.com');
    expect(buildGitHubAppGrantRevocationUrl('synthetic-client')).toBe(
      'https://api.github.com/applications/synthetic-client/grant'
    );
  });

  it('strips trailing slashes and encodes the client id in the revocation URL', () => {
    expect(
      buildGitHubAppGrantRevocationUrl('client/id with spaces', 'https://github.example.test///')
    ).toBe('https://github.example.test/applications/client%2Fid%20with%20spaces/grant');
  });

  it('trims whitespace and falls back to the public API for empty or slash-only bases', () => {
    expect(
      buildGitHubAppGrantRevocationUrl('synthetic-client', '  https://github.example.test///  ')
    ).toBe('https://github.example.test/applications/synthetic-client/grant');
    expect(
      buildGitHubAppGrantRevocationUrl('synthetic-client', '  https://github.example.test/ ')
    ).toBe('https://github.example.test/applications/synthetic-client/grant');
    expect(buildGitHubAppGrantRevocationUrl('synthetic-client', '')).toBe(
      'https://api.github.com/applications/synthetic-client/grant'
    );
    expect(buildGitHubAppGrantRevocationUrl('synthetic-client', '   ')).toBe(
      'https://api.github.com/applications/synthetic-client/grant'
    );
    expect(buildGitHubAppGrantRevocationUrl('synthetic-client', '///')).toBe(
      'https://api.github.com/applications/synthetic-client/grant'
    );
  });
});

describe('resolveGitHubApiBaseUrl', () => {
  it('defaults to the public GitHub API for empty, whitespace, and slash-only overrides', () => {
    expect(resolveGitHubApiBaseUrl()).toBe(GITHUB_API_BASE_URL);
    expect(resolveGitHubApiBaseUrl('')).toBe(GITHUB_API_BASE_URL);
    expect(resolveGitHubApiBaseUrl('   ')).toBe(GITHUB_API_BASE_URL);
    expect(resolveGitHubApiBaseUrl('///')).toBe(GITHUB_API_BASE_URL);
  });

  it('trims whitespace and strips trailing slashes from a configured base URL', () => {
    expect(resolveGitHubApiBaseUrl(' https://api.github.example.test/// ')).toBe(
      'https://api.github.example.test'
    );
  });
});

describe('GitHubOAuthAccessTokenResponseSchema', () => {
  it('accepts a minimal access-token response', () => {
    const response = { access_token: 'synthetic-access-token' };
    expect(GitHubOAuthAccessTokenResponseSchema.parse(response)).toEqual(response);
  });

  it('rejects an empty access_token', () => {
    expect(GitHubOAuthAccessTokenResponseSchema.safeParse({ access_token: '' }).success).toBe(
      false
    );
  });
});

describe('GitHubUserTokenResponseSchema', () => {
  it('accepts the complete GitHub App user-token response contract', () => {
    expect(GitHubUserTokenResponseSchema.parse(validTokenResponse)).toEqual(validTokenResponse);
  });

  it.each([
    ['missing access_token', { ...validTokenResponse, access_token: undefined }],
    ['empty access_token', { ...validTokenResponse, access_token: '' }],
    ['missing refresh_token', { ...validTokenResponse, refresh_token: undefined }],
    ['empty refresh_token', { ...validTokenResponse, refresh_token: '' }],
    ['missing expires_in', { ...validTokenResponse, expires_in: undefined }],
    ['zero expires_in', { ...validTokenResponse, expires_in: 0 }],
    ['negative expires_in', { ...validTokenResponse, expires_in: -1 }],
    [
      'missing refresh_token_expires_in',
      { ...validTokenResponse, refresh_token_expires_in: undefined },
    ],
    ['zero refresh_token_expires_in', { ...validTokenResponse, refresh_token_expires_in: 0 }],
    ['negative refresh_token_expires_in', { ...validTokenResponse, refresh_token_expires_in: -1 }],
  ])('rejects %s', (_label, response) => {
    expect(GitHubUserTokenResponseSchema.safeParse(response).success).toBe(false);
  });
});
