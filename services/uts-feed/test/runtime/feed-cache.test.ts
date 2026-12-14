import { describe, expect, it, vi } from 'vitest';
import {
  UTS_ENDPOINTS,
  UTS_FEED_LIST_BODY_LIMIT,
  feedListHash,
  type FeedReadsBinding,
} from '@kilocode/uts-contracts';
import type { FeedConfig } from '../../src/env';
import {
  encodedListForHash,
  feedCacheKey,
  resetFeedFailures,
  serveList,
} from '../../src/revocation';

const config: FeedConfig = {
  environment: 'production',
  endpoints: UTS_ENDPOINTS.production,
  cacheSegment: 'version-secret-segment',
  https: { status: 'unconfigured' },
};

describe('feed zone cache keys', () => {
  it('keys lists by content hash without the deployment segment', () => {
    const key = feedCacheKey(config, 'list/abc123');
    expect(key.url).toContain('/content/list/abc123');
    expect(key.url).not.toContain('version-secret-segment');
  });
});

describe('encodedListForHash', () => {
  it('reuses the encoding cached by verified hash instead of re-encoding', () => {
    resetFeedFailures();
    const hash = 'a'.repeat(64);
    const first = encodedListForHash(hash, new Uint8Array(new TextEncoder().encode('{"v":1}')));
    const second = encodedListForHash(hash, new Uint8Array(new TextEncoder().encode('{"v":1}')));
    expect(second).toBe(first);
  });
});

describe('serveList zone-cache streaming cap', () => {
  it('cancels an oversized planted zone-cache entry and falls through to authoritative feed objects', async () => {
    resetFeedFailures();
    const authoritativeList = JSON.stringify({ v: 1, entries: [] });
    const listBytes = new Uint8Array(new TextEncoder().encode(authoritativeList));
    const listHash = await feedListHash(listBytes);

    let chunksServed = 0;
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024); // 1 MiB
    const oversizedBody = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          chunksServed += 1;
          controller.enqueue(chunk);
          if (chunksServed > 32) controller.close();
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 }
    );
    const cachedResponse = new Response(oversizedBody, { status: 200 });
    const matchSpy = vi.spyOn(caches.default, 'match').mockResolvedValueOnce(cachedResponse);
    const putSpy = vi.spyOn(caches.default, 'put').mockResolvedValue(undefined);

    const reads = {
      head: vi.fn(),
      list: vi.fn(async () => ({ status: 'ok', list: authoritativeList })),
    } as unknown as FeedReadsBinding;
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext;

    try {
      const result = await serveList(reads, config, listHash, ctx);
      await Promise.all(pending);
      expect(result.status).toBe('ok');
      if (result.status === 'ok') {
        expect(new TextDecoder().decode(result.bytes)).toBe(authoritativeList);
      }
      expect(cancelled).toBe(true);
      expect(chunksServed).toBeLessThanOrEqual(
        Math.ceil(UTS_FEED_LIST_BODY_LIMIT / chunk.byteLength) + 1
      );
      expect(reads.list).toHaveBeenCalledTimes(1);
    } finally {
      matchSpy.mockRestore();
      putSpy.mockRestore();
    }
  });

  it('bounds concurrent unverified zone-cache list reads and falls through to authoritative feed objects', async () => {
    resetFeedFailures();
    const listA = JSON.stringify({ v: 1, entries: ['a'] });
    const listB = JSON.stringify({ v: 1, entries: ['b'] });
    const hashA = await feedListHash(new Uint8Array(new TextEncoder().encode(listA)));
    const hashB = await feedListHash(new Uint8Array(new TextEncoder().encode(listB)));

    const { promise: firstMatchStarted, resolve: releaseFirstMatch } =
      Promise.withResolvers<void>();
    const { promise: firstMatchGate, resolve: unblockFirstMatch } = Promise.withResolvers<void>();

    const matchSpy = vi.spyOn(caches.default, 'match').mockImplementation(async () => {
      releaseFirstMatch();
      await firstMatchGate;
      return new Response(new Uint8Array(new TextEncoder().encode(listA)), { status: 200 });
    });
    const putSpy = vi.spyOn(caches.default, 'put').mockResolvedValue(undefined);

    const reads = {
      head: vi.fn(),
      list: vi.fn(async (_feed: number, hash: string) => ({
        status: 'ok',
        list: hash === hashA ? listA : listB,
      })),
    } as unknown as FeedReadsBinding;
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext;

    try {
      const readA = serveList(reads, config, hashA, ctx);
      await firstMatchStarted;
      // While hashA holds the single unverified zone-cache slot, hashB skips the zone cache
      // and reads directly from the authoritative feed objects.
      const resultB = await serveList(reads, config, hashB, ctx);
      expect(resultB.status).toBe('ok');
      if (resultB.status === 'ok') {
        expect(new TextDecoder().decode(resultB.bytes)).toBe(listB);
      }
      expect(matchSpy).toHaveBeenCalledTimes(1);
      expect(reads.list).toHaveBeenCalledTimes(1);

      unblockFirstMatch();
      const resultA = await readA;
      await Promise.all(pending);
      expect(resultA.status).toBe('ok');
      if (resultA.status === 'ok') {
        expect(new TextDecoder().decode(resultA.bytes)).toBe(listA);
      }
    } finally {
      unblockFirstMatch();
      matchSpy.mockRestore();
      putSpy.mockRestore();
    }
  });

  it('serves a verified HTTPS zone-cache hit without charging upstream fill admission, while still failing closed on miss', async () => {
    resetFeedFailures();
    const cachedList = JSON.stringify({ v: 1, entries: ['cached'] });
    const cachedBytes = new Uint8Array(new TextEncoder().encode(cachedList));
    const cachedHash = await feedListHash(cachedBytes);
    const missingHash = await feedListHash(
      new Uint8Array(new TextEncoder().encode(JSON.stringify({ v: 1, entries: ['miss'] })))
    );

    const matchSpy = vi.spyOn(caches.default, 'match').mockImplementation(async req => {
      const url = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
      return url.endsWith(`/list/${cachedHash}`)
        ? new Response(cachedBytes.slice(), { status: 200 })
        : undefined;
    });
    const upstreamLimiter = { limit: vi.fn(async () => ({ success: false })) };
    const reads = {
      head: vi.fn(),
      list: vi.fn(async () => ({ status: 'ok', list: cachedList })),
    } as unknown as FeedReadsBinding;
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext;
    const https = { limiter: upstreamLimiter, workload: 'ai-gateway', route: 'list' as const };

    try {
      const hit = await serveList(reads, config, cachedHash, ctx, https);
      expect(hit.status).toBe('ok');
      if (hit.status === 'ok') {
        expect(new TextDecoder().decode(hit.bytes)).toBe(cachedList);
      }
      expect(upstreamLimiter.limit).not.toHaveBeenCalled();
      expect(reads.list).not.toHaveBeenCalled();

      const miss = await serveList(reads, config, missingHash, ctx, https);
      expect(miss).toEqual({ status: 'unavailable', retryAfterSeconds: 10 });
      expect(upstreamLimiter.limit).toHaveBeenCalledTimes(1);
      expect(reads.list).not.toHaveBeenCalled();
      await Promise.all(pending);
    } finally {
      matchSpy.mockRestore();
    }
  });

  it('abandons a quota-denied HTTPS fill so a concurrent waiter from another workload retries under its own quota', async () => {
    resetFeedFailures();
    const listText = JSON.stringify({ v: 1, entries: ['shared-miss'] });
    const listHash = await feedListHash(new Uint8Array(new TextEncoder().encode(listText)));

    const { promise: webStartedLimiter, resolve: releaseWebLimiter } =
      Promise.withResolvers<void>();
    const { promise: allowWebDeny, resolve: unblockWebDeny } = Promise.withResolvers<void>();
    const matchSpy = vi.spyOn(caches.default, 'match').mockResolvedValue(undefined);
    const putSpy = vi.spyOn(caches.default, 'put').mockResolvedValue(undefined);
    const upstreamLimiter = {
      limit: vi.fn(async ({ key }: { key: string }) => {
        if (key === 'web:list') {
          releaseWebLimiter();
          await allowWebDeny;
          return { success: false };
        }
        return { success: true };
      }),
    };
    const reads = {
      head: vi.fn(),
      list: vi.fn(async () => ({ status: 'ok', list: listText })),
    } as unknown as FeedReadsBinding;
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext;

    try {
      const webRead = serveList(reads, config, listHash, ctx, {
        limiter: upstreamLimiter,
        workload: 'web',
        route: 'list',
      });
      await webStartedLimiter;
      // ai-gateway joins the in-flight slot owned by web while web is about to be denied.
      const gatewayRead = serveList(reads, config, listHash, ctx, {
        limiter: upstreamLimiter,
        workload: 'ai-gateway',
        route: 'list',
      });
      unblockWebDeny();
      const [webResult, gatewayResult] = await Promise.all([webRead, gatewayRead]);
      await Promise.all(pending);

      expect(webResult).toEqual({ status: 'unavailable', retryAfterSeconds: 10 });
      expect(gatewayResult.status).toBe('ok');
      if (gatewayResult.status === 'ok') {
        expect(new TextDecoder().decode(gatewayResult.bytes)).toBe(listText);
      }
      expect(reads.list).toHaveBeenCalledTimes(1);
    } finally {
      unblockWebDeny();
      matchSpy.mockRestore();
      putSpy.mockRestore();
    }
  });
});
