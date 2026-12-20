import { describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';

import {
  type GitHubIdentityAuthorization,
  githubIdentityFailure,
  githubIdentityPrecondition,
  providedTokenExpiryDate,
} from './github-identity';

function identity(
  overrides: Partial<GitHubIdentityAuthorization> = {}
): GitHubIdentityAuthorization {
  return {
    authorizationId: 'auth-1',
    credentialVersion: 4,
    githubLogin: 'octocat',
    revokedAt: null,
    credentialSource: 'github_app',
    expiresAt: null,
    connected: true,
    revoked: false,
    grantBound: true,
    grantReconnectRequired: false,
    reconnectRequired: false,
    signingKeyVersion: 0,
    signingKeyEnabled: false,
    signingKeySource: null,
    signingKey: null,
    commitEmail: '42+octocat@users.noreply.github.com',
    ...overrides,
  };
}

describe('githubIdentityPrecondition', () => {
  it('sends the loaded authorization id and credential version', () => {
    expect(githubIdentityPrecondition(identity())).toEqual({
      authorizationId: 'auth-1',
      credentialVersion: 4,
    });
  });

  it('keeps the null precondition for a disconnected record', () => {
    expect(
      githubIdentityPrecondition(
        identity({ authorizationId: null, credentialVersion: null, connected: false })
      )
    ).toEqual({ authorizationId: null, credentialVersion: null });
  });

  it('has no precondition before the status read lands', () => {
    expect(githubIdentityPrecondition(undefined)).toBeNull();
  });
});

describe('githubIdentityFailure', () => {
  it.each([
    ['invalid_token', 'invalid-token', 'integrations.githubIdentity.errors.invalidToken'],
    [
      'invalid_github_token_request',
      'invalid-request',
      'integrations.githubIdentity.errors.invalidRequest',
    ],
    ['rate_limited', 'rate-limited', 'integrations.githubIdentity.errors.rateLimited'],
    [
      'connection_conflict',
      'connection-conflict',
      'integrations.githubIdentity.errors.connectionConflict',
    ],
    [
      'already_connected_to_another_account',
      'already-connected',
      'integrations.githubIdentity.errors.alreadyConnected',
    ],
    [
      'disconnect_existing_identity_first',
      'disconnect-existing-first',
      'integrations.githubIdentity.errors.disconnectExistingFirst',
    ],
  ] as const)('maps %s to its fixed localized copy', (code, kind, messageKey) => {
    const failure = githubIdentityFailure(
      Object.assign(new Error(code), { data: { code: 'CONFLICT', message: code } })
    );
    expect(failure).toEqual({ kind, message: i18n.t(messageKey) });
  });

  it('falls back to generic token copy without echoing server or transport text', () => {
    const failure = githubIdentityFailure(new Error('diagnostic transport detail'));
    expect(failure).toEqual({
      kind: 'token-rejected',
      message: i18n.t('integrations.githubIdentity.errors.tokenRejected'),
    });
    expect(failure.message).not.toContain('diagnostic');
  });
});

describe('providedTokenExpiryDate', () => {
  it('parses a PostgreSQL timestamp string without losing its instant', () => {
    const expiry = providedTokenExpiryDate('2026-03-16 15:21:40.957+00');
    expect(expiry?.toISOString()).toBe('2026-03-16T15:21:40.957Z');
  });

  it('treats a missing or invalid expiry as unknown', () => {
    expect(providedTokenExpiryDate(null)).toBeNull();
    expect(providedTokenExpiryDate('not-a-timestamp')).toBeNull();
  });
});
