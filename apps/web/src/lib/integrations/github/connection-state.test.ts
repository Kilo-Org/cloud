import { createHash } from 'node:crypto';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import { createOAuthState } from '@/lib/integrations/oauth-state';
import { githubConnectionPkceRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import {
  consumeGitHubConnectionOAuthState,
  createGitHubConnectionOAuthState,
  verifyGitHubConnectionOAuthState,
} from './connection-state';

jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = { set: jest.fn(), get: jest.fn(), getdel: jest.fn() };
  return { redisClient, getRedisClient: async () => redisClient };
});
const { redisClient } = jest.requireMock<{ redisClient: RedisClient }>(
  '@kilocode/web-shared/lib/redis'
);

const mockedSet = jest.mocked(redisClient.set);
const mockedGet = jest.mocked(redisClient.get);
const mockedGetDel = jest.mocked(redisClient.getdel);
const userId = 'oauth/github-connection-user';
const attemptId = '00000000-0000-4000-8000-000000000001';

describe('GitHub connection OAuth state', () => {
  const verifiers = new Map<string, string>();

  beforeEach(() => {
    jest.resetAllMocks();
    verifiers.clear();
    mockedSet.mockImplementation(async (key, value) => {
      if (typeof value !== 'string') throw new Error('Expected string verifier');
      verifiers.set(key, value);
      return 'OK';
    });
    mockedGet.mockImplementation(async key => verifiers.get(key) ?? null);
    mockedGetDel.mockImplementation(async key => {
      const verifier = verifiers.get(key) ?? null;
      verifiers.delete(key);
      return verifier;
    });
  });

  test.each(['discover', 'confirm'] as const)(
    'round-trips a single-use %s state bound to its attempt and user',
    async stage => {
      const created = await createGitHubConnectionOAuthState({ attemptId, userId, stage });
      const verifier = mockedSet.mock.calls[0]?.[1];
      if (typeof verifier !== 'string') throw new Error('Expected string verifier');
      expect(created.codeChallenge).toBe(createHash('sha256').update(verifier).digest('base64url'));
      await expect(consumeGitHubConnectionOAuthState(created.state, userId)).resolves.toEqual({
        status: 'consumed',
        attemptId,
        stage,
        verifierRef: expect.any(String),
        codeVerifier: verifier,
      });
      await expect(consumeGitHubConnectionOAuthState(created.state, userId)).resolves.toEqual({
        status: 'invalid',
        reason: 'verifier_missing',
      });
    }
  );

  test('consumes a legacy confirm state that still carries selectedInstallationId', async () => {
    const verifierRef = 'legacy-verifier-ref';
    const legacyVerifier = 'legacy-verifier';
    verifiers.set(githubConnectionPkceRedisKey(verifierRef), legacyVerifier);
    const payload = Buffer.from(
      JSON.stringify({
        attemptId,
        stage: 'confirm',
        verifierRef,
        selectedInstallationId: '123',
      })
    ).toString('base64url');
    const state = await createOAuthState(`github-connection:${payload}`, userId, undefined, {
      provider: 'github',
    });

    await expect(consumeGitHubConnectionOAuthState(state, userId)).resolves.toEqual({
      status: 'consumed',
      attemptId,
      stage: 'confirm',
      verifierRef,
      selectedInstallationId: '123',
      codeVerifier: legacyVerifier,
    });
  });

  test('does not consume state presented by another Kilo user', async () => {
    const created = await createGitHubConnectionOAuthState({
      attemptId,
      userId,
      stage: 'discover',
    });
    await expect(
      consumeGitHubConnectionOAuthState(created.state, 'oauth/other-user')
    ).resolves.toEqual({ status: 'invalid', reason: 'user_mismatch' });
    expect(mockedGetDel).not.toHaveBeenCalled();
    await expect(consumeGitHubConnectionOAuthState(created.state, userId)).resolves.toMatchObject({
      status: 'consumed',
      attemptId,
    });
  });

  test('fails before issuing state when PKCE storage is unavailable', async () => {
    mockedSet.mockResolvedValue(null);
    await expect(
      createGitHubConnectionOAuthState({ attemptId, userId, stage: 'discover' })
    ).rejects.toThrow('configured transient state storage');
  });

  test.each(['not-json', 'null', '{}', '{"attemptId":"not-a-uuid"}'])(
    'rejects an invalid payload without touching storage: %s',
    async payload => {
      const state = await createOAuthState(
        `github-connection:${Buffer.from(payload).toString('base64url')}`,
        userId,
        undefined,
        { provider: 'github' }
      );
      await expect(consumeGitHubConnectionOAuthState(state, userId)).resolves.toEqual({
        status: 'invalid',
        reason: 'payload_invalid',
      });
      expect(mockedGetDel).not.toHaveBeenCalled();
    }
  );

  test('rejects state minted for another provider or flow before touching storage', async () => {
    const otherProvider = await createOAuthState('github-connection:{}', userId, undefined, {
      provider: 'bitbucket',
    });
    const otherFlow = await createOAuthState('other-flow', userId, undefined, {
      provider: 'github',
    });
    await expect(consumeGitHubConnectionOAuthState(otherProvider, userId)).resolves.toEqual({
      status: 'invalid',
      reason: 'flow_mismatch',
    });
    await expect(consumeGitHubConnectionOAuthState(otherFlow, userId)).resolves.toEqual({
      status: 'invalid',
      reason: 'flow_mismatch',
    });
    await expect(consumeGitHubConnectionOAuthState('malformed', userId)).resolves.toEqual({
      status: 'invalid',
      reason: 'state_malformed',
    });
    expect(mockedGetDel).not.toHaveBeenCalled();
  });

  test('verifies the signed payload without consuming the PKCE verifier', async () => {
    const created = await createGitHubConnectionOAuthState({
      attemptId,
      userId,
      stage: 'discover',
    });
    await expect(verifyGitHubConnectionOAuthState(created.state, userId)).resolves.toEqual({
      attemptId,
      stage: 'discover',
      verifierRef: expect.any(String),
    });
    expect(mockedGetDel).not.toHaveBeenCalled();
    await expect(consumeGitHubConnectionOAuthState(created.state, userId)).resolves.toMatchObject({
      status: 'consumed',
      attemptId,
      stage: 'discover',
    });
  });

  test('does not verify state presented by another Kilo user', async () => {
    const created = await createGitHubConnectionOAuthState({
      attemptId,
      userId,
      stage: 'discover',
    });
    await expect(
      verifyGitHubConnectionOAuthState(created.state, 'oauth/other-user')
    ).resolves.toBeNull();
    await expect(verifyGitHubConnectionOAuthState(created.state, userId)).resolves.not.toBeNull();
  });

  test('distinguishes transient storage failures during consumption', async () => {
    const created = await createGitHubConnectionOAuthState({
      attemptId,
      userId,
      stage: 'discover',
    });
    mockedGetDel.mockRejectedValue(new Error('redis unavailable'));
    await expect(consumeGitHubConnectionOAuthState(created.state, userId)).resolves.toEqual({
      status: 'storage_error',
      reason: 'storage_unavailable',
    });
  });

  test('consumes a state exactly once under concurrent callbacks', async () => {
    const created = await createGitHubConnectionOAuthState({
      attemptId,
      userId,
      stage: 'discover',
    });
    const results = await Promise.all([
      consumeGitHubConnectionOAuthState(created.state, userId),
      consumeGitHubConnectionOAuthState(created.state, userId),
    ]);
    expect(results.filter(result => result.status === 'consumed')).toHaveLength(1);
    expect(results.filter(result => result.status === 'invalid')).toEqual([
      { status: 'invalid', reason: 'verifier_missing' },
    ]);
  });
});
