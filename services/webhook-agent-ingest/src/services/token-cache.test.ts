import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as TokenMintingModule from './token-minting-service.js';
import type { TriggerConfig } from '../dos/TriggerDO';
import { evictCachedToken, getCachedToken, getOrMintToken, mintAndCacheToken } from './token-cache';

const mockMintToken = vi.hoisted(() => vi.fn());
vi.mock('./token-minting-service.js', async importOriginal => {
  const original = await importOriginal<typeof TokenMintingModule>();
  return { ...original, getTokenMintingService: () => ({ mintToken: mockMintToken }) };
});

function makeConfig(overrides: Record<string, unknown> = {}): TriggerConfig {
  return {
    triggerId: 'trigger-1',
    namespace: 'user/user-1',
    userId: 'user-1',
    orgId: null,
    executionUserId: null,
    ...overrides,
  } as unknown as TriggerConfig;
}

function makeBinding() {
  return {
    get: vi.fn(async (_key: string): Promise<string | null> => null),
    put: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
  };
}

function makeEnv(binding: ReturnType<typeof makeBinding>): Env {
  return { WEBHOOK_TOKEN_CACHE: binding } as unknown as Env;
}

describe('webhook token cache', () => {
  beforeEach(() => {
    mockMintToken.mockReset();
    mockMintToken.mockImplementation(async () => ({
      token: `minted-${mockMintToken.mock.calls.length}`,
      userId: 'user-1',
      isBot: false,
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reuses a locally cached token without hitting KV or minting again', async () => {
    const binding = makeBinding();
    const env = makeEnv(binding);
    const config = makeConfig();

    const first = await getOrMintToken(env, config);
    const second = await getOrMintToken(env, config);

    expect(first).toEqual({ token: 'minted-1', cached: false });
    expect(second).toEqual({ token: 'minted-1', cached: true });
    expect(binding.get).toHaveBeenCalledTimes(1);
    expect(binding.put).toHaveBeenCalledTimes(1);
    expect(mockMintToken).toHaveBeenCalledTimes(1);
  });

  it('expires local entries after the short local TTL anchored to operation start', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const binding = makeBinding();
    const env = makeEnv(binding);
    const config = makeConfig();

    await getOrMintToken(env, config);
    vi.advanceTimersByTime(60_000);
    await getOrMintToken(env, config);

    expect(binding.get).toHaveBeenCalledTimes(2);
    expect(mockMintToken).toHaveBeenCalledTimes(2);
  });

  it('bounds local entries and evicts the least recently used key', async () => {
    const binding = makeBinding();
    binding.get.mockImplementation(async key => `kv-${key}`);
    const env = makeEnv(binding);

    for (let i = 0; i < 512; i++) {
      await getCachedToken(env, makeConfig({ userId: `user-${i}` }));
    }
    // Promote user-0, then overflow the cache with one more user.
    await getCachedToken(env, makeConfig({ userId: 'user-0' }));
    await getCachedToken(env, makeConfig({ userId: 'user-512' }));
    expect(binding.get).toHaveBeenCalledTimes(513);

    await getCachedToken(env, makeConfig({ userId: 'user-0' }));
    expect(binding.get).toHaveBeenCalledTimes(513);

    await getCachedToken(env, makeConfig({ userId: 'user-1' }));
    expect(binding.get).toHaveBeenCalledTimes(514);
  });

  it('coalesces concurrent getOrMintToken misses into one lookup, mint, and write', async () => {
    const binding = makeBinding();
    const lookup = Promise.withResolvers<string | null>();
    binding.get.mockReturnValueOnce(lookup.promise);
    const mint = Promise.withResolvers<{ token: string; userId: string; isBot: boolean }>();
    mockMintToken.mockReturnValueOnce(mint.promise);
    const env = makeEnv(binding);
    const config = makeConfig();

    const calls = [
      getOrMintToken(env, config),
      getCachedToken(env, config),
      getOrMintToken(env, config),
      mintAndCacheToken(env, config),
    ];
    expect(binding.get).toHaveBeenCalledTimes(1);
    lookup.resolve(null);
    await vi.waitFor(() => expect(mockMintToken).toHaveBeenCalledTimes(1));
    mint.resolve({ token: 'shared-token', userId: 'user-1', isBot: false });

    const results = await Promise.all(calls);
    expect(results[0]).toEqual({ token: 'shared-token', cached: true });
    expect(results[1]).toBe('shared-token');
    expect(results[2]).toEqual({ token: 'shared-token', cached: true });
    expect(results[3]).toEqual({ token: 'shared-token', cached: false });
    expect(binding.get).toHaveBeenCalledTimes(1);
    expect(mockMintToken).toHaveBeenCalledTimes(1);
    expect(binding.put).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent reads and mints for the same key', async () => {
    const readBinding = makeBinding();
    const lookup = Promise.withResolvers<string | null>();
    readBinding.get.mockReturnValueOnce(lookup.promise);
    const readEnv = makeEnv(readBinding);
    const config = makeConfig();

    const reads = [getCachedToken(readEnv, config), getCachedToken(readEnv, config)];
    lookup.resolve('read-token');
    expect(await Promise.all(reads)).toEqual(['read-token', 'read-token']);
    expect(readBinding.get).toHaveBeenCalledTimes(1);

    const mintBinding = makeBinding();
    const mint = Promise.withResolvers<{ token: string; userId: string; isBot: boolean }>();
    mockMintToken.mockReturnValueOnce(mint.promise);
    const mintEnv = makeEnv(mintBinding);
    const mints = [mintAndCacheToken(mintEnv, config), mintAndCacheToken(mintEnv, config)];
    mint.resolve({ token: 'one-token', userId: 'user-1', isBot: false });
    expect(await Promise.all(mints)).toEqual([
      { token: 'one-token', cached: false },
      { token: 'one-token', cached: false },
    ]);
    expect(mockMintToken).toHaveBeenCalledTimes(1);
    expect(mintBinding.put).toHaveBeenCalledTimes(1);
  });

  it('does not cache errors or null misses between calls', async () => {
    const binding = makeBinding();
    const env = makeEnv(binding);
    const config = makeConfig();

    expect(await getCachedToken(env, config)).toBeNull();
    expect(await getCachedToken(env, config)).toBeNull();
    expect(binding.get).toHaveBeenCalledTimes(2);

    mockMintToken.mockRejectedValueOnce(new Error('mint failed'));
    await expect(mintAndCacheToken(env, config)).rejects.toThrow('mint failed');
    await expect(mintAndCacheToken(env, config)).resolves.toEqual({
      token: 'minted-2',
      cached: false,
    });
    expect(mockMintToken).toHaveBeenCalledTimes(2);
    expect(binding.put).toHaveBeenCalledTimes(1);
  });

  it('prevents pre-eviction in-flight reads from repopulating the local cache', async () => {
    const binding = makeBinding();
    const lookup = Promise.withResolvers<string | null>();
    binding.get.mockReturnValueOnce(lookup.promise).mockResolvedValueOnce('fresh-token');
    const env = makeEnv(binding);
    const config = makeConfig();

    const pendingRead = getCachedToken(env, config);
    await evictCachedToken(env, config);
    lookup.resolve('stale-token');
    expect(await pendingRead).toBe('stale-token');

    expect(await getCachedToken(env, config)).toBe('fresh-token');
    expect(binding.get).toHaveBeenCalledTimes(2);
  });

  it('waits for a pending eviction delete before reading or caching from KV', async () => {
    const binding = makeBinding();
    let kvValue: string | null = 'stale-token';
    binding.get.mockImplementation(async () => kvValue);
    const deleteGate = Promise.withResolvers<void>();
    binding.delete.mockImplementationOnce(async () => {
      await deleteGate.promise;
      kvValue = null;
      return undefined;
    });
    const env = makeEnv(binding);
    const config = makeConfig();

    expect(await getCachedToken(env, config)).toBe('stale-token');
    binding.get.mockClear();

    const eviction = evictCachedToken(env, config);
    expect(binding.delete).toHaveBeenCalledTimes(1);
    const lookup = getCachedToken(env, config);
    await Promise.resolve();
    expect(binding.get).not.toHaveBeenCalled();

    deleteGate.resolve();
    await eviction;
    expect(await lookup).toBeNull();
    expect(binding.get).toHaveBeenCalledTimes(1);

    kvValue = 'fresh-token';
    expect(await getCachedToken(env, config)).toBe('fresh-token');
    expect(binding.get).toHaveBeenCalledTimes(2);
  });

  it('waits for a pending eviction delete before caching a newly minted token', async () => {
    const binding = makeBinding();
    const deleteGate = Promise.withResolvers<void>();
    binding.delete.mockImplementationOnce(async () => {
      await deleteGate.promise;
      return undefined;
    });
    const env = makeEnv(binding);
    const config = makeConfig();
    const mint = Promise.withResolvers<{ token: string; userId: string; isBot: boolean }>();
    mockMintToken.mockReturnValueOnce(mint.promise);

    const eviction = evictCachedToken(env, config);
    const minted = mintAndCacheToken(env, config);
    mint.resolve({ token: 'fresh-token', userId: 'user-1', isBot: false });
    await vi.waitFor(() => expect(mockMintToken).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(binding.put).not.toHaveBeenCalled();

    deleteGate.resolve();
    await eviction;
    expect(await minted).toEqual({ token: 'fresh-token', cached: false });
    expect(binding.put).toHaveBeenCalledWith('webhook-token:modern:user-1', 'fresh-token', {
      expirationTtl: 30 * 60,
    });
    expect(await getOrMintToken(env, config)).toEqual({ token: 'fresh-token', cached: true });
    expect(mockMintToken).toHaveBeenCalledTimes(1);
  });

  it('does not cache stale KV data when a pending eviction delete rejects', async () => {
    const binding = makeBinding();
    binding.get.mockResolvedValue('stale-token');
    binding.delete.mockRejectedValueOnce(new Error('delete failed'));
    const env = makeEnv(binding);
    const config = makeConfig();

    const eviction = evictCachedToken(env, config).catch(() => undefined);
    expect(await getCachedToken(env, config)).toBeNull();
    expect(binding.get).not.toHaveBeenCalled();
    await eviction;

    expect(await mintAndCacheToken(env, config)).toEqual({ token: 'minted-1', cached: false });
    expect(binding.put).toHaveBeenCalledWith('webhook-token:modern:user-1', 'minted-1', {
      expirationTtl: 30 * 60,
    });
  });

  it('returns a freshly minted token when a pending eviction delete rejects', async () => {
    const binding = makeBinding();
    const deleteGate = Promise.withResolvers<void>();
    binding.delete.mockImplementationOnce(async () => {
      await deleteGate.promise;
      throw new Error('delete failed');
    });
    const env = makeEnv(binding);
    const config = makeConfig();

    const eviction = evictCachedToken(env, config).catch(() => undefined);
    const minted = mintAndCacheToken(env, config);
    deleteGate.resolve();

    expect(await minted).toEqual({ token: 'minted-1', cached: false });
    expect(binding.put).toHaveBeenCalledWith('webhook-token:modern:user-1', 'minted-1', {
      expirationTtl: 30 * 60,
    });
    await eviction;
    expect(await getOrMintToken(env, config)).toEqual({ token: 'minted-1', cached: true });
    expect(mockMintToken).toHaveBeenCalledTimes(1);
  });

  it('prevents pre-eviction in-flight mints from repopulating local cache or KV', async () => {
    const binding = makeBinding();
    const mint = Promise.withResolvers<{ token: string; userId: string; isBot: boolean }>();
    mockMintToken.mockReturnValueOnce(mint.promise);
    const env = makeEnv(binding);
    const config = makeConfig();

    const pendingMint = mintAndCacheToken(env, config);
    await evictCachedToken(env, config);
    mint.resolve({ token: 'stale-token', userId: 'user-1', isBot: false });
    expect(await pendingMint).toEqual({ token: 'stale-token', cached: false });
    expect(binding.put).not.toHaveBeenCalled();

    binding.get.mockResolvedValueOnce('fresh-token');
    expect(await getCachedToken(env, config)).toBe('fresh-token');
    expect(binding.get).toHaveBeenCalledTimes(1);
  });

  it('isolates caches per KV binding and bypasses caching for creator execution', async () => {
    const firstBinding = makeBinding();
    const secondBinding = makeBinding();
    const firstEnv = makeEnv(firstBinding);
    const secondEnv = makeEnv(secondBinding);
    const config = makeConfig();

    await getOrMintToken(firstEnv, config);
    await getOrMintToken(secondEnv, config);
    expect(firstBinding.get).toHaveBeenCalledTimes(1);
    expect(secondBinding.get).toHaveBeenCalledTimes(1);
    expect(mockMintToken).toHaveBeenCalledTimes(2);

    const creatorConfig = makeConfig({
      userId: null,
      orgId: 'org-1',
      executionUserId: 'oauth/creator',
    });
    const creatorBinding = makeBinding();
    const creatorEnv = makeEnv(creatorBinding);
    await getOrMintToken(creatorEnv, creatorConfig);
    await getOrMintToken(creatorEnv, creatorConfig);
    expect(creatorBinding.get).not.toHaveBeenCalled();
    expect(creatorBinding.put).not.toHaveBeenCalled();
    expect(mockMintToken).toHaveBeenCalledTimes(4);
  });
});
