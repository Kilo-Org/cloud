import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DO_RPC_AUTH_KEY_CACHE_MAX_ENTRIES,
  DO_RPC_AUTH_KEY_CACHE_TTL_MS,
  UTS_FEED_DO_CLASS,
  feedRpcIdentity,
  invalidateDoRpcAuthCache,
  mintDoRpcAuth,
  verifyDoRpcAuth,
  type DoRpcAuthConfig,
  type DoRpcTarget,
} from '../../src/dos/rpc-auth';

const config: DoRpcAuthConfig = { environment: 'development', jurisdiction: 'none' };
const KEY = 'do-rpc-hmac-cache-fixture-key-0001';
const target: DoRpcTarget = {
  class: UTS_FEED_DO_CLASS,
  method: 'head',
  object: feedRpcIdentity(config, 0),
};
const secret = (index: number) => `do-rpc-hmac-cache-fixture-key-${String(index).padStart(4, '0')}`;

function workSpies() {
  const digest = vi.spyOn(crypto.subtle, 'digest');
  const importKey = vi.spyOn(crypto.subtle, 'importKey');
  const prepCalls = () => digest.mock.calls.length + importKey.mock.calls.length;
  return { digest, importKey, prepCalls };
}

afterEach(() => {
  vi.restoreAllMocks();
  invalidateDoRpcAuthCache();
});

describe('DO RPC auth key cache', () => {
  it('memoizes imported HMAC keys across repeated mint and verify work', async () => {
    invalidateDoRpcAuthCache();
    const { digest, importKey } = workSpies();
    const env = { UTS_DO_RPC_HMAC_KEY: KEY };
    const nowMs = 1_800_000_000_000;

    const minted = await mintDoRpcAuth(env, config, undefined, target, { nowMs });
    if (minted.status !== 'token') throw new Error(`mint answered ${minted.status}`);
    expect(await verifyDoRpcAuth(env, config, undefined, target, minted.token, nowMs)).toEqual({
      mode: 'verified',
    });
    const warmDigest = digest.mock.calls.length;
    const warmImport = importKey.mock.calls.length;
    expect(warmImport).toBe(1);

    for (let index = 0; index < 6; index += 1) {
      const next = await mintDoRpcAuth(env, config, undefined, target, { nowMs });
      if (next.status !== 'token') throw new Error(`mint answered ${next.status}`);
      expect(await verifyDoRpcAuth(env, config, undefined, target, next.token, nowMs)).toEqual({
        mode: 'verified',
      });
    }

    // Repeated auth over the same secret performs only per-call HMAC signs: no new CryptoKey
    // import. Each call still hashes the secret to fingerprint the cache, keeping plaintext
    // secrets out of the isolate heap.
    expect(importKey.mock.calls.length).toBe(warmImport);
    expect(digest.mock.calls.length).toBeGreaterThan(warmDigest);
  });

  it('never caches malformed secrets and logs each misconfiguration attempt', async () => {
    invalidateDoRpcAuthCache();
    const { importKey, prepCalls } = workSpies();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const env = { UTS_DO_RPC_HMAC_KEY: 'too-short' };

    expect(await mintDoRpcAuth(env, config, undefined, target)).toEqual({
      status: 'misconfigured',
    });
    expect(await mintDoRpcAuth(env, config, undefined, target)).toEqual({
      status: 'misconfigured',
    });

    expect(error).toHaveBeenCalledTimes(2);
    expect(importKey).not.toHaveBeenCalled();
    expect(prepCalls()).toBe(0);
  });

  it('expires cached keys after the finite TTL', async () => {
    const startedAt = 1_800_000_000_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
    invalidateDoRpcAuthCache();
    const { importKey } = workSpies();
    const env = { UTS_DO_RPC_HMAC_KEY: KEY };

    await mintDoRpcAuth(env, config, undefined, target);
    expect(importKey).toHaveBeenCalledTimes(1);
    await mintDoRpcAuth(env, config, undefined, target);
    expect(importKey).toHaveBeenCalledTimes(1);

    now.mockReturnValue(startedAt + DO_RPC_AUTH_KEY_CACHE_TTL_MS + 1);
    await mintDoRpcAuth(env, config, undefined, target);
    expect(importKey).toHaveBeenCalledTimes(2);
  });

  it('bounds the cache with LRU eviction', async () => {
    invalidateDoRpcAuthCache();
    const { importKey } = workSpies();
    const secrets = Array.from({ length: DO_RPC_AUTH_KEY_CACHE_MAX_ENTRIES + 1 }, (_, index) =>
      secret(index)
    );

    for (const value of secrets.slice(0, DO_RPC_AUTH_KEY_CACHE_MAX_ENTRIES)) {
      await mintDoRpcAuth({ UTS_DO_RPC_HMAC_KEY: value }, config, undefined, target);
    }
    expect(importKey).toHaveBeenCalledTimes(DO_RPC_AUTH_KEY_CACHE_MAX_ENTRIES);

    // Touch the oldest entry so it becomes most-recently-used before the overflow.
    await mintDoRpcAuth({ UTS_DO_RPC_HMAC_KEY: secrets[0] }, config, undefined, target);
    expect(importKey).toHaveBeenCalledTimes(DO_RPC_AUTH_KEY_CACHE_MAX_ENTRIES);

    await mintDoRpcAuth(
      { UTS_DO_RPC_HMAC_KEY: secrets[DO_RPC_AUTH_KEY_CACHE_MAX_ENTRIES] },
      config,
      undefined,
      target
    );
    expect(importKey).toHaveBeenCalledTimes(DO_RPC_AUTH_KEY_CACHE_MAX_ENTRIES + 1);

    // secrets[0] survived; secrets[1] was the least-recently-used entry and was evicted.
    const before = importKey.mock.calls.length;
    await mintDoRpcAuth({ UTS_DO_RPC_HMAC_KEY: secrets[0] }, config, undefined, target);
    expect(importKey).toHaveBeenCalledTimes(before);
    await mintDoRpcAuth({ UTS_DO_RPC_HMAC_KEY: secrets[1] }, config, undefined, target);
    expect(importKey).toHaveBeenCalledTimes(before + 1);
  });

  it('evicts a rejected CryptoKey import promise instead of poisoning the cache', async () => {
    invalidateDoRpcAuthCache();
    const { importKey } = workSpies();
    importKey.mockRejectedValueOnce(new Error('import failed'));
    const env = { UTS_DO_RPC_HMAC_KEY: KEY };

    await expect(mintDoRpcAuth(env, config, undefined, target)).rejects.toThrow('import failed');
    const retried = await mintDoRpcAuth(env, config, undefined, target);
    expect(retried.status).toBe('token');
    expect(importKey).toHaveBeenCalledTimes(2);
  });

  it('clears both caches through the explicit invalidation function', async () => {
    invalidateDoRpcAuthCache();
    const { importKey } = workSpies();
    const env = { UTS_DO_RPC_HMAC_KEY: KEY };

    await mintDoRpcAuth(env, config, undefined, target);
    expect(importKey).toHaveBeenCalledTimes(1);
    invalidateDoRpcAuthCache();
    await mintDoRpcAuth(env, config, undefined, target);
    expect(importKey).toHaveBeenCalledTimes(2);
  });
});
