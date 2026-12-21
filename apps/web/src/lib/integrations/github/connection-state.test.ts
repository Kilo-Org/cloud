import { createHash } from 'node:crypto';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import {
  consumeGitHubConnectionOAuthState,
  createGitHubConnectionOAuthState,
} from './connection-state';

jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = { set: jest.fn(), getdel: jest.fn() };
  return { redisClient, getRedisClient: async () => redisClient };
});
const { redisClient } = jest.requireMock<{ redisClient: RedisClient }>(
  '@kilocode/web-shared/lib/redis'
);

const mockedSet = jest.mocked(redisClient.set);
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
    mockedGetDel.mockImplementation(async key => {
      const verifier = verifiers.get(key) ?? null;
      verifiers.delete(key);
      return verifier;
    });
  });

  test.each(['discover', 'confirm'] as const)(
    'round-trips a single-use %s state bound to its attempt and user',
    async stage => {
      const created = await createGitHubConnectionOAuthState(
        stage === 'confirm'
          ? { attemptId, userId, stage, selectedInstallationId: '123' }
          : { attemptId, userId, stage }
      );
      const verifier = mockedSet.mock.calls[0]?.[1];
      if (typeof verifier !== 'string') throw new Error('Expected string verifier');
      expect(created.codeChallenge).toBe(createHash('sha256').update(verifier).digest('base64url'));
      await expect(consumeGitHubConnectionOAuthState(created.state, userId)).resolves.toEqual({
        status: 'consumed',
        attemptId,
        stage,
        verifierRef: expect.any(String),
        codeVerifier: verifier,
        ...(stage === 'confirm' ? { selectedInstallationId: '123' } : {}),
      });
      await expect(consumeGitHubConnectionOAuthState(created.state, userId)).resolves.toEqual({
        status: 'invalid',
        reason: 'verifier_missing',
      });
    }
  );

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

  test('classifies storage failures separately from invalid verifiers', async () => {
    const created = await createGitHubConnectionOAuthState({
      attemptId,
      userId,
      stage: 'discover',
    });
    mockedGetDel.mockRejectedValueOnce(new Error('synthetic-sensitive-redis-details'));
    await expect(consumeGitHubConnectionOAuthState(created.state, userId)).resolves.toEqual({
      status: 'storage_error',
      reason: 'storage_unavailable',
    });
    expect(mockedGetDel).toHaveBeenCalledTimes(1);
  });

  test('rejects malformed payloads without touching storage', async () => {
    const { createOAuthState } = await import('@/lib/integrations/oauth-state');
    const state = await createOAuthState(
      `github-connection:${Buffer.from('not-json').toString('base64url')}`,
      userId,
      undefined,
      { provider: 'github' }
    );
    await expect(consumeGitHubConnectionOAuthState(state, userId)).resolves.toEqual({
      status: 'invalid',
      reason: 'payload_invalid',
    });
    expect(mockedGetDel).not.toHaveBeenCalled();
  });

  test('fails before issuing state when PKCE storage is unavailable', async () => {
    mockedSet.mockResolvedValue(null);
    await expect(
      createGitHubConnectionOAuthState({ attemptId, userId, stage: 'discover' })
    ).rejects.toThrow('configured transient state storage');
  });
});
