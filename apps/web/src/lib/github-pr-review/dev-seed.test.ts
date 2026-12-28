/**
 * @jest-environment node
 */

const mockEncryptKeyedEnvelope = jest.fn(
  (value: string, _scheme: string, _key: unknown, aad: string) => `envelope:${value}:${aad}`
);

const mockStoreIdentity = jest.fn();
const mockExpected = { authorizationId: null, credentialVersion: null };
jest.mock('@/lib/integrations/platforms/github/identity-store', () => ({
  storeGitHubIdentity: (...args: unknown[]) => mockStoreIdentity(...args),
}));
jest.mock('@/lib/integrations/platforms/github/user-authorization', () => ({
  getGitHubUserAuthorizationStatus: async () => mockExpected,
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  isConfirmedProductionRuntime: () => false,
  get USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID() {
    return 'github-token-key-v1';
  },
  get USER_GITHUB_APP_TOKEN_ACTIVE_PUBLIC_KEY() {
    return Buffer.from('test-public-key').toString('base64');
  },
}));

jest.mock('@kilocode/web-shared/lib/encryption', () => ({
  encryptKeyedEnvelope: (...args: [string, string, unknown, string]) =>
    mockEncryptKeyedEnvelope(...args),
}));

import { seedUserGithubToken } from './dev-seed';

beforeEach(() => {
  jest.clearAllMocks();
  mockStoreIdentity.mockResolvedValue({ status: 'connected' });
});

describe('seedUserGithubToken', () => {
  it('encrypts the token twice with the matching AADs and upserts a standard row', async () => {
    const result = await seedUserGithubToken({
      kiloUserId: 'user-1',
      token: 'fake-token',
      githubLogin: 'octocat',
      githubUserId: '42',
    });

    expect(result).toEqual({ upserted: true, githubLogin: 'octocat' });

    // Two encryption calls — one for access, one for refresh — each with the
    // AAD the real authorization path produces.
    expect(mockEncryptKeyedEnvelope).toHaveBeenCalledTimes(2);
    expect(mockEncryptKeyedEnvelope).toHaveBeenNthCalledWith(
      1,
      'fake-token',
      'github-user-token-rsa-aes-256-gcm',
      expect.objectContaining({ keyId: 'github-token-key-v1' }),
      'github-user-authorization:v1:user-1:standard:42:access'
    );
    expect(mockEncryptKeyedEnvelope).toHaveBeenNthCalledWith(
      2,
      'fake-token',
      'github-user-token-rsa-aes-256-gcm',
      expect.objectContaining({ keyId: 'github-token-key-v1' }),
      'github-user-authorization:v1:user-1:standard:42:refresh'
    );
  });

  it('persists a standard row with far-future expiries and revoked-at null', async () => {
    await seedUserGithubToken({
      kiloUserId: 'user-1',
      token: 'fake-token',
      githubLogin: 'octocat',
      githubUserId: '42',
    });

    const passedValues = mockStoreIdentity.mock.calls[0]?.[0];
    expect(passedValues).toEqual(
      expect.objectContaining({
        kilo_user_id: 'user-1',
        github_app_type: 'standard',
        github_user_id: '42',
        github_login: 'octocat',
        access_token_expires_at: '9999-12-31T23:59:59.000Z',
        refresh_token_expires_at: '9999-12-31T23:59:59.000Z',
        revoked_at: null,
        revocation_reason: null,
      })
    );
    expect(passedValues.access_token_encrypted).toContain('access');
    expect(passedValues.refresh_token_encrypted).toContain('refresh');
  });

  it('uses the shared identity writer with the current revision', async () => {
    await seedUserGithubToken({
      kiloUserId: 'user-1',
      token: 'fake-token',
      githubLogin: 'octocat',
      githubUserId: '42',
    });
    expect(mockStoreIdentity).toHaveBeenCalledWith(
      expect.objectContaining({ credential_source: 'github_app' }),
      mockExpected
    );
  });

  it('returns upserted=false when no row is returned', async () => {
    mockStoreIdentity.mockResolvedValueOnce({ status: 'disconnect_existing_identity_first' });
    const result = await seedUserGithubToken({
      kiloUserId: 'user-1',
      token: 'fake-token',
      githubLogin: 'octocat',
      githubUserId: '42',
    });
    expect(result.upserted).toBe(false);
  });
});
