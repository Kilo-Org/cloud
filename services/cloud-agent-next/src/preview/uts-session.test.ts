import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { Env } from '../types.js';
import * as utsLocalCredentials from '../uts-local-credentials.js';
import { matchPreviewHost, type PreviewHostMatch } from './host.js';
import {
  UTS_PREVIEW_SESSION_VERIFY_INFLIGHT_TTL_MS,
  UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES,
  UTS_PREVIEW_SESSION_VERIFY_TTL_MS,
  invalidateUtsPreviewSessionCache,
  verifyUtsPreviewSession,
} from './uts-session.js';

const SESSION_ID = 'workspace_11111111-1111-4111-8111-111111111111';
const HEX = '11111111111141118111111111111111';
const PORT = 5173;
const SUFFIX = 'preview.test';
const HOST = `p${PORT}-${HEX}.${SUFFIX}`;
const MATCH = matchPreviewHost(HOST, SUFFIX)!;
const env = { ENVIRONMENT: 'production' } as unknown as Env;

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

function okPayload(userId: string, expiresAt: number) {
  return {
    status: 'ok' as const,
    body: {
      provider: 'cloudflare-containers',
      logicalSandboxId: 'workspace-container',
      allocationRef: 'allocation-ref',
      userId,
      targetId: SESSION_ID,
      host: HOST,
      port: PORT,
      expiresAt,
    },
  };
}

function mockVerify() {
  return vi.spyOn(utsLocalCredentials, 'requestUtsLocalCredential');
}

function secretsContext(): SecretsExecutionContext {
  return { waitUntil: () => {} };
}

describe('verifyUtsPreviewSession caching', () => {
  it('caches positive results and coalesces concurrent verifications', async () => {
    invalidateUtsPreviewSessionCache();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const verify = mockVerify().mockResolvedValue(okPayload('user-1', nowSeconds + 60));
    try {
      const first = await verifyUtsPreviewSession(env, 'cred-1', HOST, MATCH);
      const second = await verifyUtsPreviewSession(env, 'cred-1', HOST, MATCH);
      expect(first).toEqual(second);
      expect(verify).toHaveBeenCalledTimes(1);

      invalidateUtsPreviewSessionCache();
      const gate = deferred<void>();
      verify.mockImplementationOnce(async () => {
        await gate.promise;
        return okPayload('user-1', nowSeconds + 60);
      });
      const a = verifyUtsPreviewSession(env, 'cred-2', HOST, MATCH);
      const b = verifyUtsPreviewSession(env, 'cred-2', HOST, MATCH);
      await Promise.resolve();
      gate.resolve();
      const results = await Promise.all([a, b]);
      expect(results.map(result => result.status)).toEqual(['ok', 'ok']);
      expect(verify).toHaveBeenCalledTimes(2);
    } finally {
      verify.mockRestore();
      invalidateUtsPreviewSessionCache();
    }
  });

  it('never caches denied or unavailable results', async () => {
    invalidateUtsPreviewSessionCache();
    const verify = mockVerify()
      .mockResolvedValueOnce({ status: 'denied', error: null, description: null })
      .mockResolvedValueOnce({ status: 'unavailable' })
      .mockResolvedValueOnce(okPayload('user-1', Math.floor(Date.now() / 1000) + 60));
    try {
      expect((await verifyUtsPreviewSession(env, 'cred-1', HOST, MATCH)).status).toBe('denied');
      expect((await verifyUtsPreviewSession(env, 'cred-1', HOST, MATCH)).status).toBe(
        'unavailable'
      );
      expect((await verifyUtsPreviewSession(env, 'cred-1', HOST, MATCH)).status).toBe('ok');
      expect(verify).toHaveBeenCalledTimes(3);
    } finally {
      verify.mockRestore();
      invalidateUtsPreviewSessionCache();
    }
  });

  it('expires cached results at the TTL and never beyond credential expiry', async () => {
    invalidateUtsPreviewSessionCache();
    const start = 1_700_000_000_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const verify = mockVerify().mockResolvedValue(okPayload('user-1', start / 1000 + 60));
    try {
      expect((await verifyUtsPreviewSession(env, 'cred-ttl', HOST, MATCH)).status).toBe('ok');
      now.mockReturnValue(start + UTS_PREVIEW_SESSION_VERIFY_TTL_MS - 1);
      expect((await verifyUtsPreviewSession(env, 'cred-ttl', HOST, MATCH)).status).toBe('ok');
      expect(verify).toHaveBeenCalledTimes(1);
      now.mockReturnValue(start + UTS_PREVIEW_SESSION_VERIFY_TTL_MS);
      expect((await verifyUtsPreviewSession(env, 'cred-ttl', HOST, MATCH)).status).toBe('ok');
      expect(verify).toHaveBeenCalledTimes(2);

      verify.mockReset();
      verify.mockResolvedValueOnce(okPayload('user-1', start / 1000 + 1));
      verify.mockResolvedValueOnce({ status: 'denied', error: null, description: null });
      now.mockReturnValue(start);
      expect((await verifyUtsPreviewSession(env, 'cred-exp', HOST, MATCH)).status).toBe('ok');
      now.mockReturnValue(start + 1_000);
      expect((await verifyUtsPreviewSession(env, 'cred-exp', HOST, MATCH)).status).toBe('denied');
      expect(verify).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
      verify.mockRestore();
      invalidateUtsPreviewSessionCache();
    }
  });

  it('evicts the least recently used entry when the cache is full', async () => {
    invalidateUtsPreviewSessionCache();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const verify = mockVerify().mockImplementation(async () =>
      okPayload('user-1', Math.floor(Date.now() / 1000) + 60)
    );
    try {
      for (let i = 0; i < UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES; i += 1) {
        expect((await verifyUtsPreviewSession(env, `cred-${i}`, HOST, MATCH)).status).toBe('ok');
      }
      expect(verify).toHaveBeenCalledTimes(UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES);
      // Touch the oldest entry so the second entry becomes the LRU victim.
      expect((await verifyUtsPreviewSession(env, 'cred-0', HOST, MATCH)).status).toBe('ok');
      expect(verify).toHaveBeenCalledTimes(UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES);
      expect((await verifyUtsPreviewSession(env, 'cred-new', HOST, MATCH)).status).toBe('ok');
      expect(verify).toHaveBeenCalledTimes(UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES + 1);
      expect((await verifyUtsPreviewSession(env, 'cred-1', HOST, MATCH)).status).toBe('ok');
      expect(verify).toHaveBeenCalledTimes(UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES + 2);
      expect((await verifyUtsPreviewSession(env, 'cred-0', HOST, MATCH)).status).toBe('ok');
      expect(verify).toHaveBeenCalledTimes(UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES + 2);
    } finally {
      now.mockRestore();
      verify.mockRestore();
      invalidateUtsPreviewSessionCache();
    }
  });

  it('drops cached entries and blocks stale in-flight write-back on invalidation', async () => {
    invalidateUtsPreviewSessionCache();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const gate = deferred<void>();
    const started = deferred<void>();
    const verify = mockVerify()
      .mockImplementationOnce(async () => {
        started.resolve();
        await gate.promise;
        return okPayload('stale-user', nowSeconds + 60);
      })
      .mockResolvedValueOnce(okPayload('fresh-user', nowSeconds + 60))
      .mockResolvedValue(okPayload('fresh-user', nowSeconds + 60));
    try {
      const first = verifyUtsPreviewSession(env, 'cred-race', HOST, MATCH);
      await started.promise;
      invalidateUtsPreviewSessionCache(SESSION_ID);
      const second = await verifyUtsPreviewSession(env, 'cred-race', HOST, MATCH);
      expect(second.status === 'ok' && second.value.userId).toBe('fresh-user');
      gate.resolve();
      const stale = await first;
      expect(stale.status === 'ok' && stale.value.userId).toBe('stale-user');
      const third = await verifyUtsPreviewSession(env, 'cred-race', HOST, MATCH);
      expect(third.status === 'ok' && third.value.userId).toBe('fresh-user');
      expect(verify).toHaveBeenCalledTimes(2);

      invalidateUtsPreviewSessionCache(SESSION_ID);
      const fourth = await verifyUtsPreviewSession(env, 'cred-race', HOST, MATCH);
      expect(fourth.status).toBe('ok');
      expect(verify).toHaveBeenCalledTimes(3);
    } finally {
      verify.mockRestore();
      invalidateUtsPreviewSessionCache();
    }
  });

  it('coalesces concurrent live rechecks for the same key', async () => {
    invalidateUtsPreviewSessionCache();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const gate = deferred<void>();
    const started = deferred<void>();
    const verify = mockVerify().mockImplementation(async () => {
      started.resolve();
      await gate.promise;
      return okPayload('live-user', nowSeconds + 60);
    });
    try {
      const first = verifyUtsPreviewSession(env, 'cred-ws-concurrent', HOST, MATCH, undefined, {
        bypassCache: true,
      });
      await started.promise;
      const second = verifyUtsPreviewSession(env, 'cred-ws-concurrent', HOST, MATCH, undefined, {
        bypassCache: true,
      });
      gate.resolve();
      const results = await Promise.all([first, second]);
      expect(results[0]).toEqual(results[1]);
      expect(results[0]?.status).toBe('ok');
      expect(verify).toHaveBeenCalledTimes(1);
    } finally {
      verify.mockRestore();
      invalidateUtsPreviewSessionCache();
    }
  });

  it('bypasses both cache reads and writes for WebSocket upgrades', async () => {
    invalidateUtsPreviewSessionCache();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const verify = mockVerify().mockResolvedValue(okPayload('cached-user', nowSeconds + 60));
    try {
      expect((await verifyUtsPreviewSession(env, 'cred-ws', HOST, MATCH)).status).toBe('ok');
      expect(verify).toHaveBeenCalledTimes(1);
      verify.mockResolvedValue(okPayload('live-user', nowSeconds + 60));
      const live = await verifyUtsPreviewSession(env, 'cred-ws', HOST, MATCH, undefined, {
        bypassCache: true,
      });
      expect(live.status === 'ok' && live.value.userId).toBe('live-user');
      expect(verify).toHaveBeenCalledTimes(2);
      const cached = await verifyUtsPreviewSession(env, 'cred-ws', HOST, MATCH);
      expect(cached.status === 'ok' && cached.value.userId).toBe('cached-user');
      expect(verify).toHaveBeenCalledTimes(2);

      invalidateUtsPreviewSessionCache();
      const bypassFirst = await verifyUtsPreviewSession(env, 'cred-ws2', HOST, MATCH, undefined, {
        bypassCache: true,
      });
      expect(bypassFirst.status).toBe('ok');
      expect(verify).toHaveBeenCalledTimes(3);
      expect((await verifyUtsPreviewSession(env, 'cred-ws2', HOST, MATCH)).status).toBe('ok');
      expect(verify).toHaveBeenCalledTimes(4);
    } finally {
      verify.mockRestore();
      invalidateUtsPreviewSessionCache();
    }
  });

  it('evicts cached positive verification when a live bypass check is denied', async () => {
    invalidateUtsPreviewSessionCache();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const verify = mockVerify()
      .mockResolvedValueOnce(okPayload('cached-user', nowSeconds + 60))
      .mockResolvedValueOnce({ status: 'denied', error: null, description: null })
      .mockResolvedValueOnce(okPayload('fresh-user', nowSeconds + 60));
    try {
      expect((await verifyUtsPreviewSession(env, 'cred-ws-denied', HOST, MATCH)).status).toBe('ok');
      expect(verify).toHaveBeenCalledTimes(1);
      const live = await verifyUtsPreviewSession(env, 'cred-ws-denied', HOST, MATCH, undefined, {
        bypassCache: true,
      });
      expect(live.status).toBe('denied');
      expect(verify).toHaveBeenCalledTimes(2);
      const refreshed = await verifyUtsPreviewSession(env, 'cred-ws-denied', HOST, MATCH);
      expect(refreshed.status === 'ok' && refreshed.value.userId).toBe('fresh-user');
      expect(verify).toHaveBeenCalledTimes(3);
    } finally {
      verify.mockRestore();
      invalidateUtsPreviewSessionCache();
    }
  });

  it('blocks stale in-flight write-back when a live bypass verification is denied', async () => {
    invalidateUtsPreviewSessionCache();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const started = deferred<void>();
    const gate = deferred<void>();
    const verify = mockVerify()
      .mockImplementationOnce(async () => {
        started.resolve();
        await gate.promise;
        return okPayload('stale-user', nowSeconds + 60);
      })
      .mockResolvedValueOnce({ status: 'denied', error: null, description: null })
      .mockResolvedValueOnce({ status: 'denied', error: null, description: null });
    try {
      const inflight = verifyUtsPreviewSession(env, 'cred-race-denied', HOST, MATCH);
      await started.promise;
      const live = await verifyUtsPreviewSession(env, 'cred-race-denied', HOST, MATCH, undefined, {
        bypassCache: true,
      });
      expect(live.status).toBe('denied');
      gate.resolve();
      expect((await inflight).status).toBe('ok');
      expect((await verifyUtsPreviewSession(env, 'cred-race-denied', HOST, MATCH)).status).toBe(
        'denied'
      );
      expect(verify).toHaveBeenCalledTimes(3);
    } finally {
      verify.mockRestore();
      invalidateUtsPreviewSessionCache();
    }
  });

  it('invalidates untargeted in-flight verifications on targeted invalidation', async () => {
    invalidateUtsPreviewSessionCache();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const started = deferred<void>();
    const gate = deferred<void>();
    const verify = mockVerify().mockImplementation(async () => {
      started.resolve();
      await gate.promise;
      return okPayload('user-1', nowSeconds + 60);
    });
    const untargetedMatch = { label: `p${PORT}-${HEX}`, port: PORT } as PreviewHostMatch;
    try {
      const first = verifyUtsPreviewSession(env, 'cred-untargeted', HOST, untargetedMatch);
      await started.promise;
      invalidateUtsPreviewSessionCache(SESSION_ID);
      const second = verifyUtsPreviewSession(env, 'cred-untargeted', HOST, untargetedMatch);
      await Promise.resolve();
      expect(verify).toHaveBeenCalledTimes(2);
      gate.resolve();
      await Promise.all([first, second]);
    } finally {
      verify.mockRestore();
      invalidateUtsPreviewSessionCache();
    }
  });

  it('coalesces concurrent verifications within the same request context', async () => {
    invalidateUtsPreviewSessionCache();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const ctx = secretsContext();
    const gate = deferred<void>();
    const started = deferred<void>();
    const verify = mockVerify().mockImplementation(async () => {
      started.resolve();
      await gate.promise;
      return okPayload('user-1', nowSeconds + 60);
    });
    try {
      const first = verifyUtsPreviewSession(env, 'cred-same-ctx', HOST, MATCH, ctx);
      const second = verifyUtsPreviewSession(env, 'cred-same-ctx', HOST, MATCH, ctx);
      await started.promise;
      expect(verify).toHaveBeenCalledTimes(1);
      gate.resolve();
      const results = await Promise.all([first, second]);
      expect(results.map(result => result.status)).toEqual(['ok', 'ok']);
      expect(results[0]).toEqual(results[1]);
      expect(verify).toHaveBeenCalledTimes(1);
    } finally {
      gate.resolve();
      verify.mockRestore();
      invalidateUtsPreviewSessionCache();
    }
  });

  it('does not share in-flight verifications across distinct request contexts', async () => {
    invalidateUtsPreviewSessionCache();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const firstGate = deferred<void>();
    const secondGate = deferred<void>();
    let calls = 0;
    const verify = mockVerify().mockImplementation(async () => {
      const call = calls;
      calls += 1;
      if (call === 0) await firstGate.promise;
      if (call === 1) await secondGate.promise;
      return okPayload(`user-${call + 1}`, nowSeconds + 60);
    });
    try {
      const first = verifyUtsPreviewSession(
        env,
        'cred-distinct-ctx',
        HOST,
        MATCH,
        secretsContext()
      );
      const second = verifyUtsPreviewSession(
        env,
        'cred-distinct-ctx',
        HOST,
        MATCH,
        secretsContext()
      );
      expect(verify).toHaveBeenCalledTimes(2);
      firstGate.resolve();
      secondGate.resolve();
      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(firstResult.status === 'ok' && firstResult.value.userId).toBe('user-1');
      expect(secondResult.status === 'ok' && secondResult.value.userId).toBe('user-2');
      const cached = await verifyUtsPreviewSession(
        env,
        'cred-distinct-ctx',
        HOST,
        MATCH,
        secretsContext()
      );
      expect(cached.status).toBe('ok');
      expect(verify).toHaveBeenCalledTimes(2);
    } finally {
      firstGate.resolve();
      secondGate.resolve();
      verify.mockRestore();
      invalidateUtsPreviewSessionCache();
    }
  });

  it('isolates a seeded transient verification fault to its request context', async () => {
    invalidateUtsPreviewSessionCache();
    const nowSeconds = Math.floor(Date.now() / 1000);
    let calls = 0;
    const verify = mockVerify().mockImplementation(async () => {
      const call = calls;
      calls += 1;
      await Promise.resolve();
      if (call === 0) return { status: 'unavailable' as const };
      return okPayload('healthy-user', nowSeconds + 60);
    });
    try {
      const faulty = verifyUtsPreviewSession(
        env,
        'cred-seeded-fault',
        HOST,
        MATCH,
        secretsContext()
      );
      const healthy = verifyUtsPreviewSession(
        env,
        'cred-seeded-fault',
        HOST,
        MATCH,
        secretsContext()
      );
      const [faultyResult, healthyResult] = await Promise.all([faulty, healthy]);
      expect(verify).toHaveBeenCalledTimes(2);
      expect(faultyResult.status).toBe('unavailable');
      expect(healthyResult.status === 'ok' && healthyResult.value.userId).toBe('healthy-user');
      invalidateUtsPreviewSessionCache();
      const retried = await verifyUtsPreviewSession(
        env,
        'cred-seeded-fault',
        HOST,
        MATCH,
        secretsContext()
      );
      expect(retried.status).toBe('ok');
      expect(verify).toHaveBeenCalledTimes(3);
    } finally {
      verify.mockRestore();
      invalidateUtsPreviewSessionCache();
    }
  });

  it('invalidates in-flight verifications across request contexts', async () => {
    invalidateUtsPreviewSessionCache();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const firstGate = deferred<void>();
    const secondGate = deferred<void>();
    let calls = 0;
    const verify = mockVerify().mockImplementation(async () => {
      const call = calls;
      calls += 1;
      if (call === 0) {
        await firstGate.promise;
        return okPayload('stale-user-1', nowSeconds + 60);
      }
      if (call === 1) {
        await secondGate.promise;
        return okPayload('stale-user-2', nowSeconds + 60);
      }
      return okPayload('fresh-user', nowSeconds + 60);
    });
    try {
      const ctxA = secretsContext();
      const ctxB = secretsContext();
      const first = verifyUtsPreviewSession(env, 'cred-invalidate-ctx', HOST, MATCH, ctxA);
      const second = verifyUtsPreviewSession(env, 'cred-invalidate-ctx', HOST, MATCH, ctxB);
      expect(verify).toHaveBeenCalledTimes(2);
      invalidateUtsPreviewSessionCache(SESSION_ID);
      const fresh = await verifyUtsPreviewSession(env, 'cred-invalidate-ctx', HOST, MATCH, ctxA);
      expect(fresh.status === 'ok' && fresh.value.userId).toBe('fresh-user');
      expect(verify).toHaveBeenCalledTimes(3);
      firstGate.resolve();
      secondGate.resolve();
      const staleResults = await Promise.all([first, second]);
      expect(staleResults.map(result => result.status)).toEqual(['ok', 'ok']);
      const cached = await verifyUtsPreviewSession(env, 'cred-invalidate-ctx', HOST, MATCH, ctxB);
      expect(cached.status === 'ok' && cached.value.userId).toBe('fresh-user');
      expect(verify).toHaveBeenCalledTimes(3);
    } finally {
      firstGate.resolve();
      secondGate.resolve();
      verify.mockRestore();
      invalidateUtsPreviewSessionCache();
    }
  });

  it('invalidates in-flight verifications in every context on live bypass denial', async () => {
    invalidateUtsPreviewSessionCache();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const firstGate = deferred<void>();
    const secondGate = deferred<void>();
    let calls = 0;
    const verify = mockVerify().mockImplementation(async () => {
      const call = calls;
      calls += 1;
      if (call === 0) {
        await firstGate.promise;
        return okPayload('stale-user-1', nowSeconds + 60);
      }
      if (call === 1) {
        await secondGate.promise;
        return okPayload('stale-user-2', nowSeconds + 60);
      }
      if (call === 2) return { status: 'denied' as const, error: null, description: null };
      return okPayload('fresh-user', nowSeconds + 60);
    });
    try {
      const ctxA = secretsContext();
      const ctxB = secretsContext();
      const first = verifyUtsPreviewSession(env, 'cred-live-denied-ctx', HOST, MATCH, ctxA);
      const second = verifyUtsPreviewSession(env, 'cred-live-denied-ctx', HOST, MATCH, ctxB);
      expect(verify).toHaveBeenCalledTimes(2);
      const live = await verifyUtsPreviewSession(
        env,
        'cred-live-denied-ctx',
        HOST,
        MATCH,
        secretsContext(),
        { bypassCache: true }
      );
      expect(live.status).toBe('denied');
      expect(verify).toHaveBeenCalledTimes(3);
      firstGate.resolve();
      secondGate.resolve();
      const staleResults = await Promise.all([first, second]);
      expect(staleResults.map(result => result.status)).toEqual(['ok', 'ok']);
      const fresh = await verifyUtsPreviewSession(env, 'cred-live-denied-ctx', HOST, MATCH, ctxA);
      expect(fresh.status === 'ok' && fresh.value.userId).toBe('fresh-user');
      expect(verify).toHaveBeenCalledTimes(4);
    } finally {
      firstGate.resolve();
      secondGate.resolve();
      verify.mockRestore();
      invalidateUtsPreviewSessionCache();
    }
  });

  it('evicts expired in-flight verifications after the in-flight TTL', async () => {
    invalidateUtsPreviewSessionCache();
    const start = 1_700_000_000_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const ctx = secretsContext();
    const gate = deferred<void>();
    let calls = 0;
    const verify = mockVerify().mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        await gate.promise;
        return okPayload('hung-user', Math.floor(start / 1000) + 60);
      }
      return okPayload('fresh-user', Math.floor(start / 1000) + 60);
    });
    try {
      const first = verifyUtsPreviewSession(env, 'cred-hung', HOST, MATCH, ctx);
      now.mockReturnValue(start + UTS_PREVIEW_SESSION_VERIFY_INFLIGHT_TTL_MS);
      const second = verifyUtsPreviewSession(env, 'cred-hung', HOST, MATCH, ctx);
      gate.resolve();
      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(verify).toHaveBeenCalledTimes(2);
      expect(firstResult.status === 'ok' && firstResult.value.userId).toBe('hung-user');
      expect(secondResult.status === 'ok' && secondResult.value.userId).toBe('fresh-user');
      const third = await verifyUtsPreviewSession(env, 'cred-hung', HOST, MATCH, ctx);
      expect(third.status === 'ok' && third.value.userId).toBe('fresh-user');
      expect(verify).toHaveBeenCalledTimes(2);
    } finally {
      gate.resolve();
      now.mockRestore();
      verify.mockRestore();
      invalidateUtsPreviewSessionCache();
    }
  });

  it('bounds in-flight verifications in the default registry', async () => {
    invalidateUtsPreviewSessionCache();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const verify = mockVerify().mockImplementation(() => new Promise<never>(() => {}));
    try {
      for (let i = 0; i < UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES; i += 1) {
        void verifyUtsPreviewSession(env, `cred-inflight-${i}`, HOST, MATCH);
      }
      expect(verify).toHaveBeenCalledTimes(UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES);
      void verifyUtsPreviewSession(env, 'cred-inflight-overflow', HOST, MATCH);
      expect(verify).toHaveBeenCalledTimes(UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES + 1);
      void verifyUtsPreviewSession(env, 'cred-inflight-0', HOST, MATCH);
      expect(verify).toHaveBeenCalledTimes(UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES + 2);
      void verifyUtsPreviewSession(env, 'cred-inflight-overflow', HOST, MATCH);
      expect(verify).toHaveBeenCalledTimes(UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES + 2);
    } finally {
      now.mockRestore();
      verify.mockRestore();
      invalidateUtsPreviewSessionCache();
    }
  });

  it('bounds tracked request-context in-flight registries', async () => {
    invalidateUtsPreviewSessionCache();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const verify = mockVerify().mockImplementation(() => new Promise<never>(() => {}));
    try {
      const oldestContext = secretsContext();
      void verifyUtsPreviewSession(env, 'cred-contexts', HOST, MATCH, oldestContext);
      for (let i = 1; i < UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES; i += 1) {
        void verifyUtsPreviewSession(env, 'cred-contexts', HOST, MATCH, secretsContext());
      }
      expect(verify).toHaveBeenCalledTimes(UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES);
      const newestContext = secretsContext();
      void verifyUtsPreviewSession(env, 'cred-contexts', HOST, MATCH, newestContext);
      expect(verify).toHaveBeenCalledTimes(UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES + 1);
      void verifyUtsPreviewSession(env, 'cred-contexts', HOST, MATCH, oldestContext);
      expect(verify).toHaveBeenCalledTimes(UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES + 2);
      void verifyUtsPreviewSession(env, 'cred-contexts', HOST, MATCH, newestContext);
      expect(verify).toHaveBeenCalledTimes(UTS_PREVIEW_SESSION_VERIFY_MAX_ENTRIES + 2);
    } finally {
      now.mockRestore();
      verify.mockRestore();
      invalidateUtsPreviewSessionCache();
    }
  });
});
