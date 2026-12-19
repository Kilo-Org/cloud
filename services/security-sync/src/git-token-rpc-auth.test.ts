import { STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ, type MintRequest } from '@kilocode/sts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GIT_TOKEN_CACHE_MAX_ENTRIES,
  GIT_TOKEN_CACHE_TTL_MS,
  gitTokenServiceWithAuth,
} from './git-token-rpc-auth';

afterEach(() => {
  vi.useRealTimers();
});

const KEY = 'synthetic-sts-worker-test-broker-key';
const READ_TOKEN = 'minted-git-token-read';

function issuingSts() {
  return {
    mintTokens: vi.fn(async (request: MintRequest) => ({
      status: 'ok' as const,
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued' as const,
        audience,
        scope,
        token: READ_TOKEN,
        jti: 'jti-git-token-read',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    })),
  };
}

function tokenService() {
  return {
    getToken: vi.fn(async () => 'installation-token'),
    getRepositoryToken: vi.fn(async () => 'repository-token'),
  };
}

describe('gitTokenServiceWithAuth', () => {
  it('fills the getToken defaults and sends the tokens.read token in the trailing slot', async () => {
    const service = tokenService();
    const STS = issuingSts();
    const tokens = gitTokenServiceWithAuth({
      GIT_TOKEN_SERVICE: service,
      STS,
      STS_BROKER_CALLER_HMAC_KEY: KEY,
    });

    await expect(tokens.getToken('installation-1', 'lite', 'integration-1')).resolves.toBe(
      'installation-token'
    );
    await tokens.getToken('installation-1', 'lite', 'integration-1', true);

    expect(service.getToken.mock.calls).toEqual([
      ['installation-1', 'lite', 'integration-1', false, READ_TOKEN],
      ['installation-1', 'lite', 'integration-1', true, READ_TOKEN],
    ]);
    expect(STS.mintTokens).toHaveBeenCalledWith(
      { tokens: [STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ] },
      expect.any(String)
    );
  });

  it('sends the tokens.read token after the repository ID', async () => {
    const service = tokenService();
    const tokens = gitTokenServiceWithAuth({
      GIT_TOKEN_SERVICE: service,
      STS: issuingSts(),
      STS_BROKER_CALLER_HMAC_KEY: KEY,
    });

    await expect(
      tokens.getRepositoryToken('installation-1', 'standard', 'integration-1', 4242)
    ).resolves.toBe('repository-token');

    expect(service.getRepositoryToken).toHaveBeenCalledExactlyOnceWith(
      'installation-1',
      'standard',
      'integration-1',
      4242,
      READ_TOKEN
    );
  });

  it('keeps the exact pre-STS arguments when the deployment cannot mint', async () => {
    const service = tokenService();
    const STS = issuingSts();
    const tokens = gitTokenServiceWithAuth({ GIT_TOKEN_SERVICE: service, STS });

    await tokens.getToken('installation-1', 'standard', 'integration-1');
    await tokens.getToken('installation-1', 'standard', 'integration-1', true);
    await tokens.getToken('installation-2', 'standard', 'integration-1', false);
    await tokens.getRepositoryToken('installation-1', 'standard', 'integration-1', 4242);

    expect(service.getToken.mock.calls).toEqual([
      ['installation-1', 'standard', 'integration-1'],
      ['installation-1', 'standard', 'integration-1', true],
      ['installation-2', 'standard', 'integration-1', false],
    ]);
    expect(service.getRepositoryToken).toHaveBeenCalledExactlyOnceWith(
      'installation-1',
      'standard',
      'integration-1',
      4242
    );
    expect(STS.mintTokens).not.toHaveBeenCalled();
  });

  it('memoizes repeated getToken calls within an invocation and isolates distinct keys', async () => {
    const service = {
      getToken: vi.fn(
        async (
          installationId: string,
          appType?: 'standard' | 'lite',
          expectedIntegrationId?: string,
          allowAuthenticationRecovery?: boolean
        ) => `${installationId}:${appType}:${expectedIntegrationId}:${allowAuthenticationRecovery}`
      ),
      getRepositoryToken: vi.fn(async () => 'repository-token'),
    };
    const STS = issuingSts();
    const tokens = gitTokenServiceWithAuth({
      GIT_TOKEN_SERVICE: service,
      STS,
      STS_BROKER_CALLER_HMAC_KEY: KEY,
    });

    await expect(tokens.getToken('installation-1', 'lite', 'integration-1')).resolves.toBe(
      'installation-1:lite:integration-1:false'
    );
    await expect(tokens.getToken('installation-1', 'lite', 'integration-1')).resolves.toBe(
      'installation-1:lite:integration-1:false'
    );
    await expect(tokens.getToken('installation-1', 'lite', 'integration-1', true)).resolves.toBe(
      'installation-1:lite:integration-1:true'
    );
    await expect(tokens.getToken('installation-2', 'lite', 'integration-1')).resolves.toBe(
      'installation-2:lite:integration-1:false'
    );
    await expect(tokens.getToken('installation-1', 'standard', 'integration-1')).resolves.toBe(
      'installation-1:standard:integration-1:false'
    );
    await expect(tokens.getToken('installation-1', undefined, 'integration-1')).resolves.toBe(
      'installation-1:standard:integration-1:false'
    );
    await expect(tokens.getToken('installation-1', 'lite', 'integration-2')).resolves.toBe(
      'installation-1:lite:integration-2:false'
    );
    await expect(tokens.getToken('installation-1', 'lite', 'integration-1', false)).resolves.toBe(
      'installation-1:lite:integration-1:false'
    );
    await expect(tokens.getToken('installation-1', undefined, 'integration-1')).resolves.toBe(
      'installation-1:standard:integration-1:false'
    );
    await expect(tokens.getToken('installation-3', undefined, 'integration-1')).resolves.toBe(
      'installation-3:standard:integration-1:false'
    );
    await expect(tokens.getToken('installation-1', 'standard', 'integration-1')).resolves.toBe(
      'installation-1:standard:integration-1:false'
    );
    await expect(tokens.getToken('installation-3', 'standard', 'integration-1')).resolves.toBe(
      'installation-3:standard:integration-1:false'
    );

    expect(service.getToken.mock.calls).toEqual([
      ['installation-1', 'lite', 'integration-1', false, READ_TOKEN],
      ['installation-1', 'lite', 'integration-1', true, READ_TOKEN],
      ['installation-2', 'lite', 'integration-1', false, READ_TOKEN],
      ['installation-1', 'standard', 'integration-1', false, READ_TOKEN],
      ['installation-1', 'lite', 'integration-2', false, READ_TOKEN],
      ['installation-3', 'standard', 'integration-1', false, READ_TOKEN],
    ]);
    expect(STS.mintTokens).toHaveBeenCalledTimes(1);
  });

  it('scopes the cache to one invocation', async () => {
    const service = tokenService();
    const env = { GIT_TOKEN_SERVICE: service };
    const first = gitTokenServiceWithAuth(env);
    const second = gitTokenServiceWithAuth(env);

    await first.getToken('installation-1', 'standard', 'integration-1');
    await first.getToken('installation-1', 'standard', 'integration-1');
    await second.getToken('installation-1', 'standard', 'integration-1');

    expect(service.getToken).toHaveBeenCalledTimes(2);
  });

  it('expires cached tokens after the TTL', async () => {
    expect(GIT_TOKEN_CACHE_TTL_MS).toBeGreaterThan(0);
    expect(GIT_TOKEN_CACHE_TTL_MS).toBeLessThan(5 * 60 * 1000);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const service = tokenService();
    const tokens = gitTokenServiceWithAuth({ GIT_TOKEN_SERVICE: service });

    await tokens.getToken('installation-1', 'standard', 'integration-1');
    vi.setSystemTime(Date.now() + GIT_TOKEN_CACHE_TTL_MS - 1);
    await tokens.getToken('installation-1', 'standard', 'integration-1');
    expect(service.getToken).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 1);
    await tokens.getToken('installation-1', 'standard', 'integration-1');
    expect(service.getToken).toHaveBeenCalledTimes(2);
  });

  it('bounds the cache and evicts the least-recently-used key', async () => {
    const service = tokenService();
    const tokens = gitTokenServiceWithAuth({ GIT_TOKEN_SERVICE: service });

    for (let index = 0; index < GIT_TOKEN_CACHE_MAX_ENTRIES; index++) {
      await tokens.getToken(`installation-${index}`, 'standard', 'integration-1');
    }
    await tokens.getToken('installation-0', 'standard', 'integration-1');
    await tokens.getToken('installation-overflow', 'standard', 'integration-1');
    expect(service.getToken).toHaveBeenCalledTimes(GIT_TOKEN_CACHE_MAX_ENTRIES + 1);

    await tokens.getToken('installation-0', 'standard', 'integration-1');
    expect(service.getToken).toHaveBeenCalledTimes(GIT_TOKEN_CACHE_MAX_ENTRIES + 1);

    await tokens.getToken('installation-1', 'standard', 'integration-1');
    expect(service.getToken).toHaveBeenCalledTimes(GIT_TOKEN_CACHE_MAX_ENTRIES + 2);
  });

  it('deduplicates concurrent in-flight calls for the same key', async () => {
    let resolveToken!: (value: string) => void;
    const service = {
      getToken: vi.fn(
        () =>
          new Promise<string>(resolve => {
            resolveToken = resolve;
          })
      ),
      getRepositoryToken: vi.fn(async () => 'repository-token'),
    };
    const tokens = gitTokenServiceWithAuth({ GIT_TOKEN_SERVICE: service });

    const first = tokens.getToken('installation-1', 'standard', 'integration-1');
    const second = tokens.getToken('installation-1', 'standard', 'integration-1');
    await Promise.resolve();
    await Promise.resolve();
    expect(service.getToken).toHaveBeenCalledTimes(1);

    resolveToken('deduped-token');
    await expect(Promise.all([first, second])).resolves.toEqual(['deduped-token', 'deduped-token']);
  });

  it('does not cache rejected RPCs', async () => {
    const service = {
      getToken: vi
        .fn()
        .mockRejectedValueOnce(new Error('temporary'))
        .mockResolvedValueOnce('recovered-token'),
      getRepositoryToken: vi.fn(async () => 'repository-token'),
    };
    const tokens = gitTokenServiceWithAuth({ GIT_TOKEN_SERVICE: service });

    await expect(tokens.getToken('installation-1', 'standard', 'integration-1')).rejects.toThrow(
      'temporary'
    );
    await expect(tokens.getToken('installation-1', 'standard', 'integration-1')).resolves.toBe(
      'recovered-token'
    );
    expect(service.getToken).toHaveBeenCalledTimes(2);
  });

  it('invalidates entries explicitly, including racing in-flight responses', async () => {
    let resolveOld!: (value: string) => void;
    const service = {
      getToken: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<string>(resolve => {
              resolveOld = resolve;
            })
        )
        .mockResolvedValue('fresh-token'),
      getRepositoryToken: vi.fn(async () => 'repository-token'),
    };
    const tokens = gitTokenServiceWithAuth({ GIT_TOKEN_SERVICE: service });

    const oldCall = tokens.getToken('installation-1', 'standard', 'integration-1');
    await Promise.resolve();
    await Promise.resolve();
    expect(service.getToken).toHaveBeenCalledTimes(1);

    tokens.invalidateToken('installation-1', 'standard', 'integration-1');
    const freshCall = tokens.getToken('installation-1', 'standard', 'integration-1');
    await expect(freshCall).resolves.toBe('fresh-token');
    expect(service.getToken).toHaveBeenCalledTimes(2);

    resolveOld('stale-token');
    await expect(oldCall).resolves.toBe('stale-token');
    await expect(tokens.getToken('installation-1', 'standard', 'integration-1')).resolves.toBe(
      'fresh-token'
    );
    expect(service.getToken).toHaveBeenCalledTimes(2);

    tokens.clearTokenCache();
    await expect(tokens.getToken('installation-1', 'standard', 'integration-1')).resolves.toBe(
      'fresh-token'
    );
    expect(service.getToken).toHaveBeenCalledTimes(3);
  });

  it('keeps a fresh token cached when a replaced in-flight call rejects', async () => {
    let rejectOld!: (error: Error) => void;
    const service = {
      getToken: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<string>((_resolve, reject) => {
              rejectOld = reject;
            })
        )
        .mockResolvedValueOnce('fresh-token')
        .mockResolvedValue('other-token'),
      getRepositoryToken: vi.fn(async () => 'repository-token'),
    };
    const tokens = gitTokenServiceWithAuth({ GIT_TOKEN_SERVICE: service });

    const oldCall = tokens.getToken('installation-1', 'standard', 'integration-1');
    await Promise.resolve();
    await Promise.resolve();
    expect(service.getToken).toHaveBeenCalledTimes(1);

    tokens.invalidateToken('installation-1', 'standard', 'integration-1');
    await expect(tokens.getToken('installation-1', 'standard', 'integration-1')).resolves.toBe(
      'fresh-token'
    );
    expect(service.getToken).toHaveBeenCalledTimes(2);

    await expect(tokens.getToken('installation-2', 'standard', 'integration-1')).resolves.toBe(
      'other-token'
    );
    expect(service.getToken).toHaveBeenCalledTimes(3);

    rejectOld(new Error('stale failure'));
    await expect(oldCall).rejects.toThrow('stale failure');
    await expect(tokens.getToken('installation-1', 'standard', 'integration-1')).resolves.toBe(
      'fresh-token'
    );
    expect(service.getToken).toHaveBeenCalledTimes(3);
  });
});
