/* eslint-disable drizzle/enforce-delete-with-where */
import { GitHubIdentityConflictError } from '@kilocode/db/github-identity';
import { captureException } from '@sentry/nextjs';
import { randomUUID } from 'node:crypto';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  kilocode_users,
  user_github_app_tokens,
  user_github_forge_grants,
} from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import {
  disconnectGitHubUserAuthorization,
  exchangeAndStoreGitHubUserAuthorization,
  getGitHubUserAuthorizationStatus,
  revokeStoredGitHubUserAuthorization,
} from './user-authorization';
import { disconnectStoredGitHubUserAuthorization } from './user-authorization-client';
import { resolveGitHubForgeGrant } from './forge-grant';
import { mintGitForgeToken } from '../git-forge-grants';

const mockGetAuthenticated = jest.fn();
const mockEncryptKeyedEnvelope = jest.fn(
  (value: string, _scheme: string, _key: unknown, aad: string) => `envelope:${value}:${aad}`
);
const mockDisconnectStoredGitHubUserAuthorization = jest.mocked(
  disconnectStoredGitHubUserAuthorization
);
const mockTokenEncryptionConfig = {
  keyId: 'github-token-key-v1',
  publicKey: Buffer.from('test-public-key').toString('base64'),
};

jest.mock('@octokit/rest', () => ({
  Octokit: jest.fn().mockImplementation(() => ({
    rest: { users: { getAuthenticated: mockGetAuthenticated } },
  })),
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  isConfirmedProductionRuntime: () => false,
  get USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID() {
    return mockTokenEncryptionConfig.keyId;
  },
  get USER_GITHUB_APP_TOKEN_ACTIVE_PUBLIC_KEY() {
    return mockTokenEncryptionConfig.publicKey;
  },
  GIT_TOKEN_SERVICE_API_URL: 'https://git-token-service.example.test',
}));

jest.mock('@kilocode/web-shared/lib/encryption', () => ({
  encryptKeyedEnvelope: (...args: [string, string, unknown, string]) =>
    mockEncryptKeyedEnvelope(...args),
}));

jest.mock('./app-selector', () => ({
  getGitHubAppCredentials: () => ({
    clientId: 'github-client-id',
    clientSecret: 'github-client-secret',
  }),
}));

jest.mock('./user-authorization-client', () => ({
  disconnectStoredGitHubUserAuthorization: jest.fn(),
}));

jest.mock('./forge-grant', () => ({
  ...jest.requireActual<Record<string, unknown>>('./forge-grant'),
  resolveGitHubForgeGrant: jest.fn(),
}));

jest.mock('../git-forge-grants', () => ({
  ...jest.requireActual<Record<string, unknown>>('../git-forge-grants'),
  mintGitForgeToken: jest.fn(),
}));

function exchangeResponse() {
  return Response.json({
    access_token: 'new-access-token',
    expires_in: 28_800,
    refresh_token: 'new-refresh-token',
    refresh_token_expires_in: 15_552_000,
  });
}

describe('GitHub user authorization', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockTokenEncryptionConfig.keyId = 'github-token-key-v1';
    mockTokenEncryptionConfig.publicKey = Buffer.from('test-public-key').toString('base64');
    mockDisconnectStoredGitHubUserAuthorization.mockResolvedValue(undefined);
    jest.mocked(resolveGitHubForgeGrant).mockResolvedValue({ kind: 'refused' });
    jest.mocked(mintGitForgeToken).mockResolvedValue({ kind: 'ok', token: 'synthetic-mint' });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await db.delete(user_github_forge_grants);
    await db.delete(user_github_app_tokens);
    await db.delete(kilocode_users);
  });

  it('rejects malformed token JSON before looking up or storing an identity', async () => {
    const user = await insertTestUser();
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response('synthetic-github-user-token-detail'));

    const request = exchangeAndStoreGitHubUserAuthorization({
      kiloUserId: user.id,
      code: 'authorization-code',
      codeVerifier: 'code-verifier',
      expected: await getGitHubUserAuthorizationStatus(user.id),
    });
    await expect(request).rejects.toHaveProperty(
      'message',
      'GitHub user authorization exchange returned invalid JSON'
    );
    await expect(request).rejects.not.toHaveProperty('cause');
    expect(mockGetAuthenticated).not.toHaveBeenCalled();
    expect(mockEncryptKeyedEnvelope).not.toHaveBeenCalled();
  });

  it('stores access and refresh tokens as owner-scoped keyed envelopes', async () => {
    const user = await insertTestUser();
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValueOnce(exchangeResponse());
    mockGetAuthenticated.mockResolvedValue({
      data: { id: 101, login: 'octocat', site_admin: false },
    });

    await expect(
      exchangeAndStoreGitHubUserAuthorization({
        kiloUserId: user.id,
        code: 'authorization-code',
        codeVerifier: 'code-verifier',
        expected: await getGitHubUserAuthorizationStatus(user.id),
      })
    ).resolves.toMatchObject({ status: 'connected', githubLogin: 'octocat' });

    const accessAad = `github-user-authorization:v1:${user.id}:standard:101:access`;
    const refreshAad = `github-user-authorization:v1:${user.id}:standard:101:refresh`;
    expect(mockEncryptKeyedEnvelope).toHaveBeenNthCalledWith(
      1,
      'new-access-token',
      'github-user-token-rsa-aes-256-gcm',
      { keyId: 'github-token-key-v1', publicKeyPem: Buffer.from('test-public-key') },
      accessAad
    );
    expect(mockEncryptKeyedEnvelope).toHaveBeenNthCalledWith(
      2,
      'new-refresh-token',
      'github-user-token-rsa-aes-256-gcm',
      { keyId: 'github-token-key-v1', publicKeyPem: Buffer.from('test-public-key') },
      refreshAad
    );
    const [authorization] = await db
      .select()
      .from(user_github_app_tokens)
      .where(eq(user_github_app_tokens.kilo_user_id, user.id));
    expect(authorization?.github_user_id).toBe('101');
    expect(authorization?.github_login).toBe('octocat');
    expect(authorization?.access_token_encrypted).toBe(`envelope:new-access-token:${accessAad}`);
    expect(authorization?.refresh_token_encrypted).toBe(`envelope:new-refresh-token:${refreshAad}`);
    expect(mockGetAuthenticated).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://github.com/login/oauth/access_token');
    expect(fetchMock.mock.calls[0]?.[1]).toEqual({
      method: 'POST',
      signal: expect.any(AbortSignal),
      redirect: 'error',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'github-client-id',
        client_secret: 'github-client-secret',
        code: 'authorization-code',
        code_verifier: 'code-verifier',
        redirect_uri: new URL('/api/integrations/github/user-connect/callback', APP_URL).toString(),
      }),
    });
  });

  it.each([
    { id: 0, login: 'octocat' },
    { id: -1, login: 'octocat' },
    { id: 1.5, login: 'octocat' },
    { id: Number.MAX_SAFE_INTEGER + 1, login: 'octocat' },
    { id: '101', login: 'octocat' },
    { id: 101, login: '' },
    { id: 101, login: 'x'.repeat(101) },
  ])(
    'rejects an invalid authenticated GitHub user identity %p without storing credentials',
    async data => {
      const user = await insertTestUser();
      jest.spyOn(global, 'fetch').mockResolvedValueOnce(exchangeResponse());
      mockGetAuthenticated.mockResolvedValueOnce({ data });

      await expect(
        exchangeAndStoreGitHubUserAuthorization({
          kiloUserId: user.id,
          code: 'authorization-code',
          codeVerifier: 'code-verifier',
          expected: await getGitHubUserAuthorizationStatus(user.id),
        })
      ).rejects.toThrow('GitHub user authorization returned invalid user identity');

      expect(mockEncryptKeyedEnvelope).not.toHaveBeenCalled();
      await expect(
        db
          .select()
          .from(user_github_app_tokens)
          .where(eq(user_github_app_tokens.kilo_user_id, user.id))
      ).resolves.toHaveLength(0);
    }
  );

  it('does not store a callback grant when token encryption configuration is missing', async () => {
    const user = await insertTestUser();
    mockTokenEncryptionConfig.publicKey = '';
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(exchangeResponse());
    mockGetAuthenticated.mockResolvedValue({ data: { id: 101, login: 'octocat' } });

    await expect(
      exchangeAndStoreGitHubUserAuthorization({
        kiloUserId: user.id,
        code: 'authorization-code',
        codeVerifier: 'code-verifier',
        expected: await getGitHubUserAuthorizationStatus(user.id),
      })
    ).rejects.toThrow('GitHub user token envelope encryption is not configured');

    await expect(
      db
        .select()
        .from(user_github_app_tokens)
        .where(eq(user_github_app_tokens.kilo_user_id, user.id))
    ).resolves.toHaveLength(0);
    expect(mockEncryptKeyedEnvelope).not.toHaveBeenCalled();
  });

  it('does not persist a callback grant when the user lookup fails', async () => {
    const user = await insertTestUser();
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(exchangeResponse());
    mockGetAuthenticated.mockRejectedValueOnce(
      Object.assign(new Error('synthetic-github-grant-detail'), { status: 401 })
    );

    await expect(
      exchangeAndStoreGitHubUserAuthorization({
        kiloUserId: user.id,
        code: 'authorization-code',
        codeVerifier: 'code-verifier',
        expected: await getGitHubUserAuthorizationStatus(user.id),
      })
    ).rejects.toMatchObject({
      message: 'GitHub user authorization authenticated user lookup failed (401)',
      status: 401,
    });

    expect(mockGetAuthenticated).toHaveBeenCalledTimes(1);
    await expect(
      db
        .select()
        .from(user_github_app_tokens)
        .where(eq(user_github_app_tokens.kilo_user_id, user.id))
    ).resolves.toHaveLength(0);
  });

  it('delegates persisted authorization disconnect without reading stored tokens', async () => {
    const user = await insertTestUser();
    await db.insert(user_github_app_tokens).values({
      kilo_user_id: user.id,
      github_app_type: 'standard',
      github_user_id: '101',
      github_login: 'octocat',
      access_token_encrypted: 'opaque-access-envelope',
      access_token_expires_at: '2030-01-01T00:00:00.000Z',
      refresh_token_encrypted: 'opaque-refresh-envelope',
      refresh_token_expires_at: '2030-01-01T00:00:00.000Z',
    });
    const fetchMock = jest.spyOn(global, 'fetch');

    await disconnectGitHubUserAuthorization(
      user.id,
      await getGitHubUserAuthorizationStatus(user.id)
    );

    expect(mockDisconnectStoredGitHubUserAuthorization).toHaveBeenCalledWith(
      user.id,
      expect.objectContaining({ credentialVersion: 1 }),
      undefined
    );
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(
      db
        .select()
        .from(user_github_app_tokens)
        .where(eq(user_github_app_tokens.kilo_user_id, user.id))
    ).resolves.toHaveLength(1);
  });

  it('captures sanitized delegated disconnect failures', async () => {
    const user = await insertTestUser();
    const serviceError = new Error('GitHub authorization disconnect failed (503)');
    mockDisconnectStoredGitHubUserAuthorization.mockRejectedValueOnce(serviceError);

    await expect(
      disconnectGitHubUserAuthorization(user.id, await getGitHubUserAuthorizationStatus(user.id))
    ).rejects.toThrow(serviceError);

    expect(captureException).toHaveBeenCalledWith(serviceError, {
      tags: { source: 'github_user_authorization_disconnect' },
    });
  });

  it('does not report a stale disconnect precondition as a failure', async () => {
    const user = await insertTestUser();
    mockDisconnectStoredGitHubUserAuthorization.mockRejectedValueOnce(
      new GitHubIdentityConflictError()
    );

    await expect(
      disconnectGitHubUserAuthorization(user.id, await getGitHubUserAuthorizationStatus(user.id))
    ).rejects.toBeInstanceOf(GitHubIdentityConflictError);

    expect(captureException).not.toHaveBeenCalled();
  });

  it('revokes the stored authorization and evicts the cached credential for its Kilo user', async () => {
    const user = await insertTestUser();
    await db.insert(user_github_app_tokens).values({
      kilo_user_id: user.id,
      github_app_type: 'standard',
      github_user_id: '101',
      github_login: 'octocat',
      access_token_encrypted: 'opaque-access-envelope',
      access_token_expires_at: '2030-01-01T00:00:00.000Z',
      refresh_token_encrypted: 'opaque-refresh-envelope',
      refresh_token_expires_at: '2030-01-01T00:00:00.000Z',
    });

    await expect(
      revokeStoredGitHubUserAuthorization('101', 'standard', 'github_app_authorization')
    ).resolves.toEqual({ kiloUserId: user.id });

    const [authorization] = await db
      .select()
      .from(user_github_app_tokens)
      .where(eq(user_github_app_tokens.kilo_user_id, user.id));
    expect(authorization?.revoked_at).not.toBeNull();
    expect(authorization?.revocation_reason).toBe('github_app_authorization');
  });

  it('does not evict when the revocation matches no standard authorization', async () => {
    await expect(
      revokeStoredGitHubUserAuthorization('101', 'standard', 'github_app_authorization')
    ).resolves.toBeNull();
    await expect(
      revokeStoredGitHubUserAuthorization('101', 'lite', 'github_app_authorization')
    ).resolves.toBeNull();
  });

  it('revokes the transient callback grant when replacing an existing identity', async () => {
    const user = await insertTestUser();
    await db.insert(user_github_app_tokens).values({
      kilo_user_id: user.id,
      github_app_type: 'standard',
      github_user_id: '101',
      github_login: 'octocat',
      access_token_encrypted: 'original-access-envelope',
      access_token_expires_at: '2030-01-01T00:00:00.000Z',
      refresh_token_encrypted: 'original-refresh-envelope',
      refresh_token_expires_at: '2030-01-01T00:00:00.000Z',
    });
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(exchangeResponse())
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    mockGetAuthenticated.mockResolvedValue({ data: { id: 202, login: 'hub-b' } });

    await expect(
      exchangeAndStoreGitHubUserAuthorization({
        kiloUserId: user.id,
        code: 'authorization-code',
        codeVerifier: 'code-verifier',
        expected: await getGitHubUserAuthorizationStatus(user.id),
      })
    ).resolves.toEqual({ status: 'disconnect_existing_identity_first' });

    const [authorization] = await db
      .select()
      .from(user_github_app_tokens)
      .where(eq(user_github_app_tokens.kilo_user_id, user.id));
    expect(authorization?.github_user_id).toBe('101');
    expect(authorization?.access_token_encrypted).toBe('original-access-envelope');
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'https://api.github.com/applications/github-client-id/grant'
    );
    expect(fetchMock.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({
        method: 'DELETE',
        body: JSON.stringify({ access_token: 'new-access-token' }),
      })
    );
  });

  it('does not revoke a callback grant already owned by another Kilo account', async () => {
    const owner = await insertTestUser();
    const connectingUser = await insertTestUser();
    await db.insert(user_github_app_tokens).values({
      kilo_user_id: owner.id,
      github_app_type: 'standard',
      github_user_id: '202',
      github_login: 'hub-b',
      access_token_encrypted: 'owner-access-envelope',
      access_token_expires_at: '2030-01-01T00:00:00.000Z',
      refresh_token_encrypted: 'owner-refresh-envelope',
      refresh_token_expires_at: '2030-01-01T00:00:00.000Z',
    });
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValueOnce(exchangeResponse());
    mockGetAuthenticated.mockResolvedValue({ data: { id: 202, login: 'hub-b' } });

    await expect(
      exchangeAndStoreGitHubUserAuthorization({
        kiloUserId: connectingUser.id,
        code: 'authorization-code',
        codeVerifier: 'code-verifier',
        expected: await getGitHubUserAuthorizationStatus(connectingUser.id),
      })
    ).resolves.toEqual({ status: 'already_connected_to_another_account' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('rejects an App callback authenticated before account deletion', async () => {
    const user = await insertTestUser();
    const expected = await getGitHubUserAuthorizationStatus(user.id);
    let resume = (_response: Response) => {};
    jest.spyOn(global, 'fetch').mockImplementationOnce(
      () =>
        new Promise<Response>(resolve => {
          resume = resolve;
        })
    );
    mockGetAuthenticated.mockResolvedValue({ data: { id: 101, login: 'octocat' } });
    const pending = exchangeAndStoreGitHubUserAuthorization({
      kiloUserId: user.id,
      code: 'old-code',
      codeVerifier: 'verifier',
      expected,
    });
    await db
      .update(kilocode_users)
      .set({ blocked_reason: 'soft-deleted at 2026-11-05T00:00:00.000Z' })
      .where(eq(kilocode_users.id, user.id));
    resume(exchangeResponse());
    await expect(pending).rejects.toThrow('github_identity_conflict');
    expect(
      await db
        .select()
        .from(user_github_app_tokens)
        .where(eq(user_github_app_tokens.kilo_user_id, user.id))
    ).toHaveLength(0);
  });

  it('reports a live connection with no grant binding as unbound without asking for a reconnect', async () => {
    const user = await insertTestUser();
    const [authorization] = await db
      .insert(user_github_app_tokens)
      .values({
        kilo_user_id: user.id,
        github_app_type: 'standard',
        github_user_id: '101',
        github_login: 'octocat',
        access_token_encrypted: 'access-envelope',
        access_token_expires_at: '2030-01-01T00:00:00.000Z',
        refresh_token_encrypted: 'refresh-envelope',
        refresh_token_expires_at: '2030-01-01T00:00:00.000Z',
      })
      .returning({ id: user_github_app_tokens.id });
    jest
      .mocked(resolveGitHubForgeGrant)
      .mockResolvedValue({ kind: 'unenrolled', authorizationId: authorization.id });

    await expect(getGitHubUserAuthorizationStatus(user.id)).resolves.toMatchObject({
      connected: true,
      grantBound: false,
      // The legacy fallback still serves this connection, so it needs no user action.
      grantReconnectRequired: false,
    });
  });

  it('asks for a reconnect when the fallback is switched off for an unenrolled connection', async () => {
    const user = await insertTestUser();
    const [authorization] = await db
      .insert(user_github_app_tokens)
      .values({
        kilo_user_id: user.id,
        github_app_type: 'standard',
        github_user_id: '101',
        github_login: 'octocat',
        access_token_encrypted: 'access-envelope',
        access_token_expires_at: '2030-01-01T00:00:00.000Z',
        refresh_token_encrypted: 'refresh-envelope',
        refresh_token_expires_at: '2030-01-01T00:00:00.000Z',
      })
      .returning({ id: user_github_app_tokens.id });
    jest
      .mocked(resolveGitHubForgeGrant)
      .mockResolvedValue({ kind: 'unenrolled', authorizationId: authorization.id });
    const previous = process.env.UTS_FORGE_GRANT_UNENROLLED_FALLBACK;
    process.env.UTS_FORGE_GRANT_UNENROLLED_FALLBACK = 'off';
    try {
      await expect(getGitHubUserAuthorizationStatus(user.id)).resolves.toMatchObject({
        connected: true,
        grantBound: false,
        grantReconnectRequired: true,
      });
    } finally {
      if (previous === undefined) delete process.env.UTS_FORGE_GRANT_UNENROLLED_FALLBACK;
      else process.env.UTS_FORGE_GRANT_UNENROLLED_FALLBACK = previous;
    }
  });

  it('asks for a reconnect when the connection carries a refused grant', async () => {
    const user = await insertTestUser();
    await db.insert(user_github_app_tokens).values({
      kilo_user_id: user.id,
      github_app_type: 'standard',
      github_user_id: '101',
      github_login: 'octocat',
      access_token_encrypted: 'access-envelope',
      access_token_expires_at: '2030-01-01T00:00:00.000Z',
      refresh_token_encrypted: 'refresh-envelope',
      refresh_token_expires_at: '2030-01-01T00:00:00.000Z',
    });
    jest.mocked(resolveGitHubForgeGrant).mockResolvedValue({ kind: 'refused' });

    await expect(getGitHubUserAuthorizationStatus(user.id)).resolves.toMatchObject({
      connected: true,
      grantBound: false,
      grantReconnectRequired: true,
    });
  });

  it('reports a live connection whose grant is bound', async () => {
    const user = await insertTestUser();
    await db.insert(user_github_app_tokens).values({
      kilo_user_id: user.id,
      github_app_type: 'standard',
      github_user_id: '101',
      github_login: 'octocat',
      access_token_encrypted: 'access-envelope',
      access_token_expires_at: '2030-01-01T00:00:00.000Z',
      refresh_token_encrypted: 'refresh-envelope',
      refresh_token_expires_at: '2030-01-01T00:00:00.000Z',
    });
    jest
      .mocked(resolveGitHubForgeGrant)
      .mockResolvedValue({ kind: 'bound', grantId: randomUUID() });

    await expect(getGitHubUserAuthorizationStatus(user.id)).resolves.toMatchObject({
      connected: true,
      grantBound: true,
      grantReconnectRequired: false,
    });
  });

  it('asks for a reconnect when the bound grant refuses the mint', async () => {
    const user = await insertTestUser();
    await db.insert(user_github_app_tokens).values({
      kilo_user_id: user.id,
      github_app_type: 'standard',
      github_user_id: '101',
      github_login: 'octocat',
      access_token_encrypted: 'access-envelope',
      access_token_expires_at: '2030-01-01T00:00:00.000Z',
      refresh_token_encrypted: 'refresh-envelope',
      refresh_token_expires_at: '2030-01-01T00:00:00.000Z',
    });
    const grantId = randomUUID();
    jest.mocked(resolveGitHubForgeGrant).mockResolvedValue({ kind: 'bound', grantId });
    jest.mocked(mintGitForgeToken).mockResolvedValue({ kind: 'refused' });

    await expect(getGitHubUserAuthorizationStatus(user.id)).resolves.toMatchObject({
      connected: true,
      grantBound: false,
      grantReconnectRequired: true,
    });
    expect(mintGitForgeToken).toHaveBeenCalledWith({
      grantId,
      scope: 'git-token-service:github-user-authorizations.read',
      userId: user.id,
      org: null,
      destination: 'https://git-token-service.example.test',
    });
  });

  it('keeps a bound connection usable through a transient mint outage', async () => {
    const user = await insertTestUser();
    await db.insert(user_github_app_tokens).values({
      kilo_user_id: user.id,
      github_app_type: 'standard',
      github_user_id: '101',
      github_login: 'octocat',
      access_token_encrypted: 'access-envelope',
      access_token_expires_at: '2030-01-01T00:00:00.000Z',
      refresh_token_encrypted: 'refresh-envelope',
      refresh_token_expires_at: '2030-01-01T00:00:00.000Z',
    });
    jest
      .mocked(resolveGitHubForgeGrant)
      .mockResolvedValue({ kind: 'bound', grantId: randomUUID() });
    jest.mocked(mintGitForgeToken).mockResolvedValue({ kind: 'unavailable' });

    await expect(getGitHubUserAuthorizationStatus(user.id)).resolves.toMatchObject({
      connected: true,
      grantBound: true,
      grantReconnectRequired: false,
    });
  });

  it('answers an unbound disconnected account without reading the grant state', async () => {
    const user = await insertTestUser();

    await expect(getGitHubUserAuthorizationStatus(user.id)).resolves.toMatchObject({
      connected: false,
      grantBound: false,
      grantReconnectRequired: false,
    });
    expect(resolveGitHubForgeGrant).not.toHaveBeenCalled();
  });

  it('answers unbound and no reconnect when the grant state cannot be read', async () => {
    const user = await insertTestUser();
    await db.insert(user_github_app_tokens).values({
      kilo_user_id: user.id,
      github_app_type: 'standard',
      github_user_id: '101',
      github_login: 'octocat',
      access_token_encrypted: 'access-envelope',
      access_token_expires_at: '2030-01-01T00:00:00.000Z',
      refresh_token_encrypted: 'refresh-envelope',
      refresh_token_expires_at: '2030-01-01T00:00:00.000Z',
    });
    jest.mocked(resolveGitHubForgeGrant).mockRejectedValue(new Error('issuer is not configured'));

    await expect(getGitHubUserAuthorizationStatus(user.id)).resolves.toMatchObject({
      connected: true,
      grantBound: false,
      grantReconnectRequired: false,
    });
  });

  it('re-binds an unbound live identity when the same account re-consents', async () => {
    const user = await insertTestUser();
    await db.insert(user_github_app_tokens).values({
      kilo_user_id: user.id,
      github_app_type: 'standard',
      github_user_id: '101',
      github_login: 'octocat',
      access_token_encrypted: 'original-access-envelope',
      access_token_expires_at: '2030-01-01T00:00:00.000Z',
      refresh_token_encrypted: 'original-refresh-envelope',
      refresh_token_expires_at: '2030-01-01T00:00:00.000Z',
    });
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(exchangeResponse());
    mockGetAuthenticated.mockResolvedValue({ data: { id: 101, login: 'octocat' } });
    const grantId = randomUUID();
    const forgeGrantConsent = jest.fn(async () => ({
      grantId,
      environment: 'production' as const,
    }));

    await expect(
      exchangeAndStoreGitHubUserAuthorization({
        kiloUserId: user.id,
        code: 'authorization-code',
        codeVerifier: 'code-verifier',
        expected: await getGitHubUserAuthorizationStatus(user.id),
        forgeGrantConsent,
      })
    ).resolves.toMatchObject({ status: 'connected' });

    expect(forgeGrantConsent).toHaveBeenCalledTimes(1);
    const [authorization] = await db
      .select()
      .from(user_github_app_tokens)
      .where(eq(user_github_app_tokens.kilo_user_id, user.id));
    expect(authorization.connection_generation).not.toBeNull();
    const [grant] = await db
      .select()
      .from(user_github_forge_grants)
      .where(eq(user_github_forge_grants.authorization_id, authorization.id));
    expect(grant).toMatchObject({
      grant_id: grantId,
      connection_generation: authorization.connection_generation,
      environment: 'production',
    });
  });
});
