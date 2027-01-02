import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from './logger.js';
import {
  cacheSet,
  clearRuntimeProxyOriginCaches,
  isLocalRuntimeProxyFacade,
  parseRuntimeProxyOriginProof,
  runtimeProxyOriginProof,
  withRuntimeProxyOrigin,
} from './runtime-credential-proxy-origin.js';
import {
  isLocalFacadeUrl,
  runtimeCredentialProxyFacadeBaseUrl,
} from './runtime-credential-proxy.js';
import type * as RuntimeCredentialProxyModule from './runtime-credential-proxy.js';

vi.mock('./runtime-credential-proxy.js', async importOriginal => {
  const actual = await importOriginal<typeof RuntimeCredentialProxyModule>();
  return {
    ...actual,
    isLocalFacadeUrl: vi.fn(actual.isLocalFacadeUrl),
    runtimeCredentialProxyFacadeBaseUrl: vi.fn(actual.runtimeCredentialProxyFacadeBaseUrl),
  };
});

const facadeUrlMock = vi.mocked(runtimeCredentialProxyFacadeBaseUrl);
const localFacadeUrlMock = vi.mocked(isLocalFacadeUrl);

beforeEach(() => {
  clearRuntimeProxyOriginCaches();
  facadeUrlMock.mockClear();
  localFacadeUrlMock.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('parseRuntimeProxyOriginProof', () => {
  it('accepts exactly one platform proof', async () => {
    const proof = await runtimeProxyOriginProof({ NEXTAUTH_SECRET: 'secret' }, 'sandbox-1');
    expect(proof).not.toBeNull();
    expect(parseRuntimeProxyOriginProof(proof)).toBe(proof);
  });

  it('treats a joined duplicate, a wrong length, or a missing value as absent', async () => {
    const proof = await runtimeProxyOriginProof({ NEXTAUTH_SECRET: 'secret' }, 'sandbox-1');
    expect(parseRuntimeProxyOriginProof(`forged, ${proof}`)).toBeUndefined();
    expect(parseRuntimeProxyOriginProof(`${proof}A`)).toBeUndefined();
    expect(parseRuntimeProxyOriginProof('')).toBeUndefined();
    expect(parseRuntimeProxyOriginProof(undefined)).toBeUndefined();
  });
});

describe('runtimeProxyOriginProof', () => {
  function captureFailures() {
    const failures: Array<{ secretReason?: unknown; retryable?: unknown }> = [];
    vi.spyOn(logger, 'withFields').mockImplementation(fields => {
      failures.push(fields as { secretReason?: unknown; retryable?: unknown });
      return logger;
    });
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    return failures;
  }

  it('reports a missing secret binding distinctly from an unclassified read failure', async () => {
    const failures = captureFailures();
    expect(await runtimeProxyOriginProof({}, 'sandbox-1')).toBeNull();
    const failing = {
      get: () => Promise.reject(new Error('secret store unavailable')),
    };
    expect(await runtimeProxyOriginProof({ NEXTAUTH_SECRET: failing }, 'sandbox-1')).toBeNull();
    expect(failures).toEqual([
      expect.objectContaining({ secretReason: 'not_configured', retryable: false }),
      expect.objectContaining({ secretReason: 'unclassified', retryable: false }),
    ]);
  });

  it('names the classified reason and retryability of a bundle read', async () => {
    const failures = captureFailures();
    const paused = {
      getBundle: () =>
        Promise.resolve({
          status: 'unavailable' as const,
          reason: 'internal' as const,
          retryAfterSeconds: 30,
        }),
    };
    expect(
      await runtimeProxyOriginProof(
        {
          SECRETS_SOURCE: 'sts',
          STS: paused,
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
        },
        'sandbox-1'
      )
    ).toBeNull();
    const denied = {
      getBundle: () =>
        Promise.resolve({ status: 'denied' as const, reason: 'identity_rejected' as const }),
    };
    expect(
      await runtimeProxyOriginProof(
        {
          SECRETS_SOURCE: 'sts',
          STS: denied,
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
        },
        'sandbox-1'
      )
    ).toBeNull();

    expect(failures).toEqual([
      expect.objectContaining({ secretReason: 'unavailable', retryable: true }),
      expect.objectContaining({ secretReason: 'denied', retryable: false }),
    ]);
  });
});

describe('runtime proxy origin caches', () => {
  it('reuses the imported HMAC key and computed proof for repeated proofs', async () => {
    const importKey = vi.spyOn(crypto.subtle, 'importKey');
    const sign = vi.spyOn(crypto.subtle, 'sign');
    const env = { NEXTAUTH_SECRET: 'secret' };

    const first = await runtimeProxyOriginProof(env, 'sandbox-1');
    const second = await runtimeProxyOriginProof(env, 'sandbox-1');
    const otherOutbound = await runtimeProxyOriginProof(env, 'sandbox-2');

    expect(second).toBe(first);
    expect(otherOutbound).not.toBe(first);
    expect(importKey).toHaveBeenCalledTimes(1);
    expect(sign).toHaveBeenCalledTimes(2);
  });

  it('never reuses a proof after the secret rotates', async () => {
    const importKey = vi.spyOn(crypto.subtle, 'importKey');
    const sign = vi.spyOn(crypto.subtle, 'sign');

    const before = await runtimeProxyOriginProof({ NEXTAUTH_SECRET: 'secret-a' }, 'sandbox-1');
    const after = await runtimeProxyOriginProof({ NEXTAUTH_SECRET: 'secret-b' }, 'sandbox-1');

    expect(after).not.toBe(before);
    expect(importKey).toHaveBeenCalledTimes(2);
    expect(sign).toHaveBeenCalledTimes(2);
  });

  it('reuses the secret fingerprint across outbound ids and rotates on secret change', async () => {
    const digest = vi.spyOn(crypto.subtle, 'digest');
    const env = { NEXTAUTH_SECRET: 'secret-a' };

    await runtimeProxyOriginProof(env, 'sandbox-1');
    await runtimeProxyOriginProof(env, 'sandbox-2');
    expect(digest).toHaveBeenCalledTimes(1);

    await runtimeProxyOriginProof({ NEXTAUTH_SECRET: 'secret-b' }, 'sandbox-1');
    expect(digest).toHaveBeenCalledTimes(2);
  });

  it('expires the cached secret fingerprint after its TTL', async () => {
    let now = 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const digest = vi.spyOn(crypto.subtle, 'digest');
    const env = { NEXTAUTH_SECRET: 'secret' };

    await runtimeProxyOriginProof(env, 'sandbox-1');
    await runtimeProxyOriginProof(env, 'sandbox-2');
    expect(digest).toHaveBeenCalledTimes(1);

    now += 6 * 60 * 1000;
    await runtimeProxyOriginProof(env, 'sandbox-3');
    expect(digest).toHaveBeenCalledTimes(2);
  });

  it('evicts the least recently used secret fingerprint at the bound', async () => {
    const digest = vi.spyOn(crypto.subtle, 'digest');
    const proofFor = (n: number) =>
      runtimeProxyOriginProof({ NEXTAUTH_SECRET: `secret-${n}` }, 'sandbox-1');

    for (let n = 0; n < 16; n++) await proofFor(n);
    expect(digest).toHaveBeenCalledTimes(16);

    // Touch secret-0 so secret-1 becomes least recently used, then add secret-16.
    await proofFor(0);
    expect(digest).toHaveBeenCalledTimes(16);
    await proofFor(16);
    expect(digest).toHaveBeenCalledTimes(17);

    await proofFor(0);
    expect(digest).toHaveBeenCalledTimes(17);
    await proofFor(1);
    expect(digest).toHaveBeenCalledTimes(18);
  });

  it('sweeps expired entries when inserting into a cache', () => {
    const cache = new Map<string, { value: string; expiresAt: number }>();
    cacheSet(cache, 'expired', 'a', 16, 100, 0);
    cacheSet(cache, 'live', 'b', 16, 100, 50);
    expect([...cache.keys()]).toEqual(['expired', 'live']);

    cacheSet(cache, 'new', 'c', 16, 100, 100);
    expect([...cache.keys()]).toEqual(['live', 'new']);
  });

  it('does not cache rejected secret fingerprints', async () => {
    const env = { NEXTAUTH_SECRET: 'secret' };
    const digest = vi
      .spyOn(crypto.subtle, 'digest')
      .mockRejectedValueOnce(new Error('digest unavailable'));

    await expect(runtimeProxyOriginProof(env, 'sandbox-1')).rejects.toThrow('digest unavailable');
    expect(digest).toHaveBeenCalledTimes(1);

    await expect(runtimeProxyOriginProof(env, 'sandbox-1')).resolves.not.toBeNull();
    expect(digest).toHaveBeenCalledTimes(2);
  });

  it('reuses the cached facade descriptor for local facade checks', async () => {
    expect(isLocalRuntimeProxyFacade(undefined)).toBe(false);
    expect(facadeUrlMock).not.toHaveBeenCalled();

    const httpFacade = 'http://example.test:8794';
    const httpsFacade = 'https://example.test:8794';
    facadeUrlMock.mockImplementationOnce(url => url);
    localFacadeUrlMock.mockImplementationOnce(() => true);
    expect(isLocalRuntimeProxyFacade(httpFacade)).toBe(true);
    expect(facadeUrlMock).toHaveBeenCalledTimes(1);

    facadeUrlMock.mockImplementationOnce(() => httpsFacade);
    expect(isLocalRuntimeProxyFacade(httpsFacade)).toBe(false);
    expect(localFacadeUrlMock).toHaveBeenCalledTimes(1);

    expect(isLocalRuntimeProxyFacade(httpFacade)).toBe(true);
    expect(facadeUrlMock).toHaveBeenCalledTimes(2);

    expect(isLocalRuntimeProxyFacade('not a url')).toBe(false);
    expect(facadeUrlMock).toHaveBeenCalledTimes(3);

    clearRuntimeProxyOriginCaches();
    facadeUrlMock.mockImplementationOnce(url => url);
    localFacadeUrlMock.mockImplementationOnce(() => true);
    expect(isLocalRuntimeProxyFacade(httpFacade)).toBe(true);
    expect(facadeUrlMock).toHaveBeenCalledTimes(4);
  });

  it('caches the parsed facade descriptor across outbound requests', async () => {
    const importKey = vi.spyOn(crypto.subtle, 'importKey');
    const sign = vi.spyOn(crypto.subtle, 'sign');
    const env = { NEXTAUTH_SECRET: 'secret', WORKER_URL: 'https://worker.example/base' };
    const makeRequest = () => new Request('https://worker.example/base/api/runtime-proxy/foo?x=1');

    const first = await withRuntimeProxyOrigin(makeRequest(), env, 'sandbox-1');
    const second = await withRuntimeProxyOrigin(makeRequest(), env, 'sandbox-1');

    expect(facadeUrlMock).toHaveBeenCalledTimes(1);
    expect(importKey).toHaveBeenCalledTimes(1);
    expect(sign).toHaveBeenCalledTimes(1);
    const firstProof = first.headers.get('x-kilo-runtime-proxy-origin');
    const secondProof = second.headers.get('x-kilo-runtime-proxy-origin');
    expect(firstProof).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(secondProof).toBe(firstProof);
  });

  it('forces manual redirects whenever a proof is attached', async () => {
    const env = { NEXTAUTH_SECRET: 'secret', WORKER_URL: 'https://worker.example/base' };
    const facade = await withRuntimeProxyOrigin(
      new Request('https://worker.example/base/api/foo', { redirect: 'follow' }),
      env,
      'sandbox-1'
    );
    const sessionSync = await withRuntimeProxyOrigin(
      new Request('https://session-sync.kiloapps.io/v1/sessions/ses_synthetic', {
        redirect: 'follow',
      }),
      env,
      'sandbox-1'
    );
    expect(facade.redirect).toBe('manual');
    expect(facade.headers.has('x-kilo-runtime-proxy-origin')).toBe(true);
    expect(sessionSync.redirect).toBe('manual');
    expect(sessionSync.headers.has('x-kilo-runtime-proxy-origin')).toBe(true);
  });

  it('preserves redirect mode when no proof is attached', async () => {
    const env = { NEXTAUTH_SECRET: 'secret', WORKER_URL: 'https://worker.example/base' };
    const plain = new Request('https://example.com/start', { redirect: 'follow' });
    expect(await withRuntimeProxyOrigin(plain, env, 'sandbox-1')).toBe(plain);

    const forged = await withRuntimeProxyOrigin(
      new Request('https://example.com/start', {
        redirect: 'follow',
        headers: { 'x-kilo-runtime-proxy-origin': 'forged' },
      }),
      env,
      'sandbox-1'
    );
    expect(forged.redirect).toBe('follow');
    expect(forged.headers.has('x-kilo-runtime-proxy-origin')).toBe(false);

    const noProof = await withRuntimeProxyOrigin(
      new Request('https://worker.example/base/api/foo', {
        redirect: 'follow',
        headers: { 'x-kilo-runtime-proxy-origin': 'forged' },
      }),
      { WORKER_URL: 'https://worker.example/base' },
      'sandbox-1'
    );
    expect(noProof.redirect).toBe('follow');
    expect(noProof.headers.has('x-kilo-runtime-proxy-origin')).toBe(false);
  });

  it('keeps facade path matching limited to origin and /api/ prefix', async () => {
    const env = { NEXTAUTH_SECRET: 'secret', WORKER_URL: 'https://worker.example/base' };
    const otherOrigin = await withRuntimeProxyOrigin(
      new Request('https://other.example/base/api/runtime-proxy/foo'),
      env,
      'sandbox-1'
    );
    const wrongPath = await withRuntimeProxyOrigin(
      new Request('https://worker.example/base/api-other/foo'),
      env,
      'sandbox-1'
    );
    const facade = await withRuntimeProxyOrigin(
      new Request('https://worker.example/base/api/foo'),
      env,
      'sandbox-1'
    );

    expect(otherOrigin.headers.has('x-kilo-runtime-proxy-origin')).toBe(false);
    expect(wrongPath.headers.has('x-kilo-runtime-proxy-origin')).toBe(false);
    expect(facade.headers.has('x-kilo-runtime-proxy-origin')).toBe(true);
  });

  it('expires cached proofs and keys after their TTL', async () => {
    let now = 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const importKey = vi.spyOn(crypto.subtle, 'importKey');
    const sign = vi.spyOn(crypto.subtle, 'sign');
    const env = { NEXTAUTH_SECRET: 'secret' };

    await runtimeProxyOriginProof(env, 'sandbox-1');
    expect(await runtimeProxyOriginProof(env, 'sandbox-1')).not.toBeNull();
    expect(importKey).toHaveBeenCalledTimes(1);
    expect(sign).toHaveBeenCalledTimes(1);

    now += 6 * 60 * 1000;
    expect(await runtimeProxyOriginProof(env, 'sandbox-1')).not.toBeNull();
    expect(importKey).toHaveBeenCalledTimes(2);
    expect(sign).toHaveBeenCalledTimes(2);
  });

  it('evicts the least recently used facade descriptor at the bound', async () => {
    const envFor = (n: number) => ({
      NEXTAUTH_SECRET: 'secret',
      WORKER_URL: `https://worker.example/w${n}`,
    });
    const requestFor = (n: number) => new Request(`https://worker.example/w${n}/api/foo`);

    for (let n = 0; n < 16; n++) {
      await withRuntimeProxyOrigin(requestFor(n), envFor(n), 'sandbox-1');
    }
    expect(facadeUrlMock).toHaveBeenCalledTimes(16);

    // Touch w0 so w1 becomes least recently used, then add w16 to evict w1.
    await withRuntimeProxyOrigin(requestFor(0), envFor(0), 'sandbox-1');
    await withRuntimeProxyOrigin(requestFor(16), envFor(16), 'sandbox-1');
    expect(facadeUrlMock).toHaveBeenCalledTimes(17);

    await withRuntimeProxyOrigin(requestFor(0), envFor(0), 'sandbox-1');
    expect(facadeUrlMock).toHaveBeenCalledTimes(17);
    await withRuntimeProxyOrigin(requestFor(1), envFor(1), 'sandbox-1');
    expect(facadeUrlMock).toHaveBeenCalledTimes(18);
  });

  it('invalidates all cached descriptors, keys, and proofs explicitly', async () => {
    const importKey = vi.spyOn(crypto.subtle, 'importKey');
    const sign = vi.spyOn(crypto.subtle, 'sign');
    const env = { NEXTAUTH_SECRET: 'secret', WORKER_URL: 'https://worker.example' };
    const request = () => new Request('https://worker.example/api/foo');

    await withRuntimeProxyOrigin(request(), env, 'sandbox-1');
    await withRuntimeProxyOrigin(request(), env, 'sandbox-1');
    expect(facadeUrlMock).toHaveBeenCalledTimes(1);
    expect(importKey).toHaveBeenCalledTimes(1);
    expect(sign).toHaveBeenCalledTimes(1);

    clearRuntimeProxyOriginCaches();
    await withRuntimeProxyOrigin(request(), env, 'sandbox-1');
    expect(facadeUrlMock).toHaveBeenCalledTimes(2);
    expect(importKey).toHaveBeenCalledTimes(2);
    expect(sign).toHaveBeenCalledTimes(2);
  });

  it('does not cache failed secret reads or rejected WebCrypto operations', async () => {
    const warnings: unknown[] = [];
    vi.spyOn(logger, 'withFields').mockImplementation(fields => {
      warnings.push(fields);
      return logger;
    });
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const env: { NEXTAUTH_SECRET: string | { get: () => Promise<string> } } = {
      NEXTAUTH_SECRET: { get: () => Promise.reject(new Error('secret store unavailable')) },
    };
    expect(await runtimeProxyOriginProof(env, 'sandbox-1')).toBeNull();
    expect(warnings).toHaveLength(1);

    env.NEXTAUTH_SECRET = 'secret';
    const importKey = vi
      .spyOn(crypto.subtle, 'importKey')
      .mockRejectedValueOnce(new Error('crypto unavailable'));
    await expect(runtimeProxyOriginProof(env, 'sandbox-1')).rejects.toThrow('crypto unavailable');
    expect(importKey).toHaveBeenCalledTimes(1);

    const proof = await runtimeProxyOriginProof(env, 'sandbox-1');
    expect(proof).not.toBeNull();
    expect(importKey).toHaveBeenCalledTimes(2);
  });

  it('returns null when the secret read fails even if the proof is already cached', async () => {
    const warnings: unknown[] = [];
    vi.spyOn(logger, 'withFields').mockImplementation(fields => {
      warnings.push(fields);
      return logger;
    });
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const env: { NEXTAUTH_SECRET: string | { get: () => Promise<string> } } = {
      NEXTAUTH_SECRET: 'secret',
    };

    expect(await runtimeProxyOriginProof(env, 'sandbox-1')).not.toBeNull();
    expect(warnings).toHaveLength(0);

    env.NEXTAUTH_SECRET = { get: () => Promise.reject(new Error('secret store unavailable')) };
    expect(await runtimeProxyOriginProof(env, 'sandbox-1')).toBeNull();
    expect(warnings).toHaveLength(1);
  });
});
