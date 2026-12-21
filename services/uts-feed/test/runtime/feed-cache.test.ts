import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FEED_LISTS_MAX_TOTAL_BYTES,
  UTS_ENDPOINTS,
  UTS_FEED_LIST_BODY_LIMIT,
  encodeBase64Url,
  feedKid,
  feedListHash,
  type FeedReadsBinding,
} from '@kilocode/uts-contracts';
import { serveBootstrap } from '../../src/bootstrap';
import type { Env, FeedConfig } from '../../src/env';
import {
  HTTPS_MAX_HELD_LIST_BYTES,
  MAX_LIST_SLOTS_PER_WORKLOAD,
  encodedListForHash,
  feedCacheKey,
  getHeldList,
  resetFeedFailures,
  serveList,
  serveLists,
} from '../../src/revocation';

const config: FeedConfig = {
  environment: 'production',
  endpoints: UTS_ENDPOINTS.production,
  cacheSegment: 'version-secret-segment',
  https: { status: 'unconfigured' },
  feedRpcKey: { status: 'absent' },
};

beforeEach(() => {
  vi.spyOn(crypto, 'getRandomValues').mockImplementation(array => {
    if (array instanceof Uint8Array) array.fill(2);
    return array;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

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

  it('returns oversized encodings without caching them or evicting existing entries', () => {
    resetFeedFailures();
    const smallHash = 's'.repeat(64);
    const small = encodedListForHash(smallHash, new Uint8Array([1]));
    const hugeBytes = new Uint8Array(Math.ceil((HTTPS_MAX_HELD_LIST_BYTES * 3) / 4) + 3);
    const hugeHash = 'h'.repeat(64);
    const first = encodedListForHash(hugeHash, hugeBytes);
    expect(first.length).toBeGreaterThan(HTTPS_MAX_HELD_LIST_BYTES);
    expect(encodedListForHash(smallHash, new Uint8Array([2]))).toBe(small);
    const otherHuge = new Uint8Array(hugeBytes.length).fill(7);
    expect(encodedListForHash(hugeHash, otherHuge)).not.toBe(first);
    expect(encodedListForHash(smallHash, new Uint8Array([3]))).toBe(small);
  });

  it('evicts oldest encodings under byte pressure', () => {
    resetFeedFailures();
    const bytesA = new Uint8Array(300_000).fill(1);
    const bytesB = new Uint8Array(300_000).fill(2);
    const hashA = 'a'.repeat(64);
    const hashB = 'b'.repeat(64);
    const encA = encodedListForHash(hashA, bytesA);
    const encB = encodedListForHash(hashB, bytesB);
    expect(encA.length + encB.length).toBeGreaterThan(HTTPS_MAX_HELD_LIST_BYTES);
    expect(encodedListForHash(hashB, new Uint8Array([9]))).toBe(encB);
    expect(encodedListForHash(hashA, new Uint8Array([9]))).not.toBe(encA);
  });
});

describe('serveBootstrap encoding', () => {
  const VERSION = { id: 'test-version-0001', tag: '', timestamp: '' };
  function feedKeysOf(feed: number) {
    return [0, 1].map(slot => {
      const x = `${String(feed)}${String(slot)}${'D'.repeat(41)}`;
      return { kty: 'OKP', crv: 'Ed25519', x, kid: feedKid(feed, x), alg: 'EdDSA', use: 'sig' };
    });
  }
  function keySetAnswer() {
    const kid = `uts-token-00-${'A'.repeat(43)}`;
    const keys = [{ kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(43), kid, alg: 'EdDSA', use: 'sig' }];
    return {
      status: 'answered',
      answer: {
        signers: Array.from({ length: 16 }, (_, index) =>
          index === 0
            ? { signer: 0, status: 'ok', readAt: Date.now(), keys }
            : { signer: index, status: 'unavailable' }
        ),
        feeds: [
          { feed: 0, status: 'ok', readAt: Date.now(), keys: feedKeysOf(0) },
          { feed: 1, status: 'unavailable' },
        ],
      },
    };
  }
  function headFor(listHash: string, issuedAt: number) {
    return [
      encodeBase64Url(new TextEncoder().encode('{"alg":"EdDSA"}')),
      encodeBase64Url(
        new TextEncoder().encode(JSON.stringify({ iat: issuedAt, list_hash: listHash }))
      ),
      'bootstrap-head',
    ].join('.');
  }

  it('does not encode or cache the list on an RPC bootstrap read', async () => {
    resetFeedFailures();
    const priorBytes = new Uint8Array([1]);
    const cached = ['a', 'b', 'c', 'd'].map(label => {
      const hash = label.repeat(64);
      return { hash, encoded: encodedListForHash(hash, priorBytes) };
    });
    const text = JSON.stringify({ v: 1, entries: [] });
    const listHash = await feedListHash(new Uint8Array(new TextEncoder().encode(text)));
    const issuedAt = Math.floor(Date.now() / 1000);
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext;
    const env: Env = {
      UTS_ENVIRONMENT: 'development',
      UTS_MINT: { signerKeys: async () => keySetAnswer() },
      UTS_FEED_READS: {
        head: async () => ({
          status: 'ok',
          head: headFor(listHash, issuedAt),
          listHash,
          issuedAt,
        }),
        list: async (_feed: number, hash: string) =>
          hash === listHash ? { status: 'ok', list: text } : { status: 'not_found' },
      } as unknown as FeedReadsBinding,
      CF_VERSION_METADATA: VERSION,
    };
    const read = await serveBootstrap(env, config, ctx);
    await Promise.all(pending);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') throw new Error(read.status);
    expect(read.listHash).toBe(listHash);
    expect(new TextDecoder().decode(read.list)).toBe(text);
    // The RPC bootstrap returned raw bytes and must not have filled the encoding cache, which
    // would have evicted the oldest of the four cached entries.
    expect(encodedListForHash(cached[0]!.hash, new Uint8Array([9]))).toBe(cached[0]!.encoded);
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

  it('admits a full 16-shard refresh plus whole-list fallback concurrently and keeps all 17 in L1', async () => {
    resetFeedFailures();
    const entries = await Promise.all(
      Array.from({ length: 17 }, async (_, index) => {
        const text = JSON.stringify({ v: 1, entries: [`item-${index}`] });
        const hash = await feedListHash(new Uint8Array(new TextEncoder().encode(text)));
        return { text, hash };
      })
    );
    const byHash = new Map(entries.map(entry => [entry.hash, entry.text]));

    const { promise: releaseGate, resolve: releaseReads } = Promise.withResolvers<void>();
    let startedReads = 0;
    const { promise: allStarted, resolve: markAllStarted } = Promise.withResolvers<void>();
    const matchSpy = vi.spyOn(caches.default, 'match').mockResolvedValue(undefined);
    const putSpy = vi.spyOn(caches.default, 'put').mockResolvedValue(undefined);
    const reads = {
      head: vi.fn(),
      list: vi.fn(async (_feed: number, hash: string) => {
        startedReads += 1;
        if (startedReads === entries.length) markAllStarted();
        await releaseGate;
        const text = byHash.get(hash);
        return text === undefined ? { status: 'not_found' } : { status: 'ok', list: text };
      }),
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
      const inflight = entries.map(entry =>
        serveList(reads, config, entry.hash, ctx, undefined, 'git-token-service')
      );
      await allStarted;
      releaseReads();
      const results = await Promise.all(inflight);
      await Promise.all(pending);

      expect(results.every(result => result.status === 'ok')).toBe(true);
      expect(reads.list).toHaveBeenCalledTimes(entries.length);

      // All 17 entries (16 shards + whole list) must stay resident in L1 itself (checked via
      // `getHeldList`, which reads only L1 and cannot mask eviction behind the 1 s slot cache).
      for (const entry of entries) {
        const held = getHeldList(config, entry.hash);
        expect(held).not.toBeNull();
        expect(new TextDecoder().decode(held!)).toBe(entry.text);
      }
      expect(reads.list).toHaveBeenCalledTimes(entries.length);
    } finally {
      releaseReads();
      matchSpy.mockRestore();
      putSpy.mockRestore();
    }
  });

  it('still enforces MAX_LIST_SLOTS_PER_WORKLOAD while admitting peer workloads', async () => {
    resetFeedFailures();
    const total = MAX_LIST_SLOTS_PER_WORKLOAD + 2;
    const entries = await Promise.all(
      Array.from({ length: total }, async (_, index) => {
        const text = JSON.stringify({ v: 1, entries: [`slot-${index}`] });
        const hash = await feedListHash(new Uint8Array(new TextEncoder().encode(text)));
        return { text, hash };
      })
    );
    const byHash = new Map(entries.map(entry => [entry.hash, entry.text]));

    const { promise: releaseGate, resolve: releaseReads } = Promise.withResolvers<void>();
    let started = 0;
    const { promise: capFilled, resolve: markCapFilled } = Promise.withResolvers<void>();
    const matchSpy = vi.spyOn(caches.default, 'match').mockResolvedValue(undefined);
    const putSpy = vi.spyOn(caches.default, 'put').mockResolvedValue(undefined);
    const reads = {
      head: vi.fn(),
      list: vi.fn(async (_feed: number, hash: string) => {
        started += 1;
        if (started === MAX_LIST_SLOTS_PER_WORKLOAD) markCapFilled();
        await releaseGate;
        const text = byHash.get(hash);
        return text === undefined ? { status: 'not_found' } : { status: 'ok', list: text };
      }),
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
      const active = entries
        .slice(0, MAX_LIST_SLOTS_PER_WORKLOAD)
        .map(entry => serveList(reads, config, entry.hash, ctx, undefined, 'git-token-service'));
      await capFilled;

      const overflow = await serveList(
        reads,
        config,
        entries[MAX_LIST_SLOTS_PER_WORKLOAD]!.hash,
        ctx,
        undefined,
        'git-token-service'
      );
      expect(overflow).toEqual({ status: 'unavailable', retryAfterSeconds: 10 });

      // A different workload still gets admitted from the shared pool.
      const peerEntry = entries[MAX_LIST_SLOTS_PER_WORKLOAD + 1]!;
      const peerPromise = serveList(
        reads,
        config,
        peerEntry.hash,
        ctx,
        undefined,
        'session-ingest'
      );
      releaseReads();
      const [peerResult, ...activeResults] = await Promise.all([peerPromise, ...active]);
      await Promise.all(pending);

      expect(peerResult.status).toBe('ok');
      expect(activeResults.every(result => result.status === 'ok')).toBe(true);
    } finally {
      releaseReads();
      matchSpy.mockRestore();
      putSpy.mockRestore();
    }
  });

  it('charges one HTTPS fill per batched list miss and none for cached hashes', async () => {
    resetFeedFailures();
    const entries = await Promise.all(
      ['a', 'b', 'c'].map(async name => {
        const text = JSON.stringify({ v: 1, entries: [name] });
        return { text, hash: await feedListHash(new Uint8Array(new TextEncoder().encode(text))) };
      })
    );
    const cached = entries[0]!;
    const missing = entries.slice(1);
    const matchSpy = vi.spyOn(caches.default, 'match').mockImplementation(async req => {
      const url = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
      return url.endsWith(`/list/${cached.hash}`)
        ? new Response(new Uint8Array(new TextEncoder().encode(cached.text)), { status: 200 })
        : undefined;
    });
    const putSpy = vi.spyOn(caches.default, 'put').mockResolvedValue(undefined);
    const upstreamLimiter = { limit: vi.fn(async () => ({ success: true })) };
    const lists = vi.fn(async (_feed: number, hashes: readonly string[]) => ({
      status: 'ok',
      lists: hashes.map(hash => {
        const entry = entries.find(item => item.hash === hash);
        return entry === undefined ? { status: 'not_found' } : { status: 'ok', list: entry.text };
      }),
    }));
    const reads = {
      head: vi.fn(),
      list: vi.fn(),
      lists,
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
      const result = await serveLists(
        reads,
        config,
        entries.map(entry => entry.hash),
        ctx,
        https
      );
      await Promise.all(pending);
      expect(result.status).toBe('ok');
      // One upstream fill for the batch, and none for the zone-cache hit.
      expect(upstreamLimiter.limit).toHaveBeenCalledTimes(1);
      expect(upstreamLimiter.limit).toHaveBeenCalledWith({ key: 'ai-gateway:list' });
      // Only the two hashes absent from the zone cache went to the object, in one batched call.
      expect(lists).toHaveBeenCalledTimes(1);
      expect(lists).toHaveBeenCalledWith(
        0,
        missing.map(entry => entry.hash)
      );
    } finally {
      matchSpy.mockRestore();
      putSpy.mockRestore();
    }
  });

  it('evicts oldest completed results when byte pressure exceeds HTTPS_MAX_HELD_LIST_BYTES while preserving a joined waiter', async () => {
    resetFeedFailures();
    const sixtyPctPayload = 'x'.repeat(Math.floor(HTTPS_MAX_HELD_LIST_BYTES * 0.6));
    const listA = JSON.stringify({ v: 1, pad: `a-${sixtyPctPayload}` });
    const listB = JSON.stringify({ v: 1, pad: `b-${sixtyPctPayload}` });
    const hashA = await feedListHash(new Uint8Array(new TextEncoder().encode(listA)));
    const hashB = await feedListHash(new Uint8Array(new TextEncoder().encode(listB)));

    const { promise: startedA, resolve: markStartedA } = Promise.withResolvers<void>();
    const { promise: gateA, resolve: releaseA } = Promise.withResolvers<void>();
    const { promise: startedB, resolve: markStartedB } = Promise.withResolvers<void>();
    const { promise: gateB, resolve: releaseB } = Promise.withResolvers<void>();
    const matchSpy = vi.spyOn(caches.default, 'match').mockResolvedValue(undefined);
    const putSpy = vi.spyOn(caches.default, 'put').mockResolvedValue(undefined);
    const reads = {
      head: vi.fn(),
      list: vi.fn(async (_feed: number, hash: string) => {
        if (hash === hashA) {
          markStartedA();
          await gateA;
          return { status: 'ok', list: listA };
        }
        markStartedB();
        await gateB;
        return { status: 'ok', list: listB };
      }),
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
      const ownerA = serveList(reads, config, hashA, ctx, undefined, 'git-token-service');
      await startedA;
      // Join the in-flight slot for hashA before it completes, and start hashB concurrently.
      const waiterA = serveList(reads, config, hashA, ctx, undefined, 'session-ingest');
      const ownerB = serveList(reads, config, hashB, ctx, undefined, 'git-token-service');
      await startedB;

      // Complete A, then immediately complete B so byte-pressure eviction removes A's slot
      // from the map while waiterA is still polling its direct slot reference.
      releaseA();
      const resA = await ownerA;
      releaseB();
      const [resB, joinedA] = await Promise.all([ownerB, waiterA]);
      await Promise.all(pending);

      expect(resA.status).toBe('ok');
      expect(resB.status).toBe('ok');
      expect(joinedA.status).toBe('ok');
      if (joinedA.status === 'ok') {
        expect(new TextDecoder().decode(joinedA.bytes)).toBe(listA);
      }
      expect(reads.list).toHaveBeenCalledTimes(2);
      expect(getHeldList(config, hashA)).toBeNull();
      expect(getHeldList(config, hashB)).not.toBeNull();

      // A subsequent read of hashA must miss both L1 and the completed-slot map.
      const resAAgain = await serveList(reads, config, hashA, ctx, undefined, 'git-token-service');
      await Promise.all(pending);
      expect(resAAgain.status).toBe('ok');
      expect(reads.list).toHaveBeenCalledTimes(3);
    } finally {
      releaseA();
      releaseB();
      matchSpy.mockRestore();
      putSpy.mockRestore();
    }
  });

  it('evicts the earlier-completed slot when fills finish out of start order', async () => {
    resetFeedFailures();
    const sixtyPctPayload = 'y'.repeat(Math.floor(HTTPS_MAX_HELD_LIST_BYTES * 0.6));
    const listA = JSON.stringify({ v: 1, pad: `a-${sixtyPctPayload}` });
    const listB = JSON.stringify({ v: 1, pad: `b-${sixtyPctPayload}` });
    const hashA = await feedListHash(new Uint8Array(new TextEncoder().encode(listA)));
    const hashB = await feedListHash(new Uint8Array(new TextEncoder().encode(listB)));

    const { promise: startedA, resolve: markStartedA } = Promise.withResolvers<void>();
    const { promise: gateA, resolve: releaseA } = Promise.withResolvers<void>();
    const { promise: startedB, resolve: markStartedB } = Promise.withResolvers<void>();
    const { promise: gateB, resolve: releaseB } = Promise.withResolvers<void>();
    const matchSpy = vi.spyOn(caches.default, 'match').mockResolvedValue(undefined);
    const putSpy = vi.spyOn(caches.default, 'put').mockResolvedValue(undefined);
    const reads = {
      head: vi.fn(),
      list: vi.fn(async (_feed: number, hash: string) => {
        if (hash === hashA) {
          markStartedA();
          await gateA;
          return { status: 'ok', list: listA };
        }
        markStartedB();
        await gateB;
        return { status: 'ok', list: listB };
      }),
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
      // A starts before B, but B finishes first and A finishes second.
      const ownerA = serveList(reads, config, hashA, ctx, undefined, 'git-token-service');
      await startedA;
      const ownerB = serveList(reads, config, hashB, ctx, undefined, 'git-token-service');
      await startedB;

      releaseB();
      const resB = await ownerB;
      releaseA();
      const resA = await ownerA;
      await Promise.all(pending);

      expect(resA.status).toBe('ok');
      expect(resB.status).toBe('ok');
      expect(reads.list).toHaveBeenCalledTimes(2);
      expect(getHeldList(config, hashB)).toBeNull();
      expect(getHeldList(config, hashA)).not.toBeNull();

      // B completed first, so byte-pressure eviction must have removed B from completed slots
      // rather than the newly completed A.
      const resBAgain = await serveList(reads, config, hashB, ctx, undefined, 'git-token-service');
      await Promise.all(pending);
      expect(resBAgain.status).toBe('ok');
      expect(reads.list).toHaveBeenCalledTimes(3);
    } finally {
      releaseA();
      releaseB();
      matchSpy.mockRestore();
      putSpy.mockRestore();
    }
  });

  it('probes batch zone-cache headers with bounded parallelism and buffers bodies serially in order', async () => {
    resetFeedFailures();
    const entries = await Promise.all(
      Array.from({ length: 6 }, async (_, index) => {
        const text = JSON.stringify({ v: 1, entries: [`parallel-${index}`] });
        const bytes = new Uint8Array(new TextEncoder().encode(text));
        return { text, bytes, hash: await feedListHash(bytes) };
      })
    );
    let activeMatches = 0;
    let peakMatches = 0;
    let activeBodies = 0;
    let peakBodies = 0;
    const bodyOrder: string[] = [];
    const matchSpy = vi.spyOn(caches.default, 'match').mockImplementation(async req => {
      const url = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
      const entry = entries.find(item => url.endsWith(`/list/${item.hash}`));
      activeMatches += 1;
      peakMatches = Math.max(peakMatches, activeMatches);
      // Resolve later lookups before earlier ones so the body-order assertion below observes
      // completion order rather than request order.
      const index = entry === undefined ? -1 : entries.indexOf(entry);
      const ticks = index === -1 ? 0 : entries.length - index;
      for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
      activeMatches -= 1;
      if (entry === undefined) return undefined;
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              activeBodies += 1;
              peakBodies = Math.max(peakBodies, activeBodies);
              bodyOrder.push(entry.hash);
              try {
                await Promise.resolve();
                controller.enqueue(entry.bytes.slice());
                controller.close();
              } finally {
                activeBodies -= 1;
              }
            },
          },
          { highWaterMark: 0 }
        ),
        { status: 200 }
      );
    });
    const putSpy = vi.spyOn(caches.default, 'put').mockResolvedValue(undefined);
    const reads = {
      head: vi.fn(),
      list: vi.fn(),
      lists: vi.fn(),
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
      const result = await serveLists(
        reads,
        config,
        entries.map(entry => entry.hash),
        ctx
      );
      await Promise.all(pending);
      expect(result.status).toBe('ok');
      if (result.status !== 'ok') throw new Error(result.status);
      expect(result.lists.every(entry => entry.status === 'ok')).toBe(true);
      expect(matchSpy).toHaveBeenCalledTimes(entries.length);
      expect(peakMatches).toBeGreaterThan(1);
      expect(peakMatches).toBeLessThanOrEqual(4);
      expect(peakBodies).toBe(1);
      expect(bodyOrder).toEqual(entries.map(entry => entry.hash));
      expect(reads.lists).not.toHaveBeenCalled();
    } finally {
      matchSpy.mockRestore();
      putSpy.mockRestore();
    }
  });

  it('cancels stalled and late-resolving zone-cache bodies when the batch probe times out', async () => {
    resetFeedFailures();
    const entries = await Promise.all(
      ['timeout-a', 'timeout-b'].map(async name => {
        const text = JSON.stringify({ v: 1, entries: [name] });
        const bytes = new Uint8Array(new TextEncoder().encode(text));
        return { text, hash: await feedListHash(bytes) };
      })
    );
    const first = entries[0]!;
    const second = entries[1]!;
    let firstCancelled = false;
    let secondCancelled = false;
    const { promise: firstCancelledDone, resolve: markFirstCancelled } =
      Promise.withResolvers<void>();
    const { promise: secondCancelledDone, resolve: markSecondCancelled } =
      Promise.withResolvers<void>();
    const stalledFirst = new Response(
      new ReadableStream<Uint8Array>({
        pull() {
          return new Promise(() => undefined);
        },
        cancel() {
          firstCancelled = true;
          markFirstCancelled();
        },
      }),
      { status: 200 }
    );
    const { promise: secondMatch, resolve: resolveSecondMatch } = Promise.withResolvers<Response>();
    const matchSpy = vi.spyOn(caches.default, 'match').mockImplementation(async req => {
      const url = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
      return url.endsWith(`/list/${first.hash}`) ? stalledFirst : secondMatch;
    });
    const putSpy = vi.spyOn(caches.default, 'put').mockResolvedValue(undefined);
    const byHash = new Map([
      [first.hash, first.text],
      [second.hash, second.text],
    ]);
    const reads = {
      head: vi.fn(),
      list: vi.fn(),
      lists: vi.fn(async (_feed: number, hashes: readonly string[]) => ({
        status: 'ok',
        lists: hashes.map(hash => ({
          status: 'ok' as const,
          list: byHash.get(hash) ?? '',
        })),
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
    vi.useFakeTimers({ now: Date.now() });
    try {
      const pendingResult = serveLists(reads, config, [first.hash, second.hash], ctx);
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await pendingResult;
      await Promise.all(pending);
      expect(result.status).toBe('ok');
      if (result.status !== 'ok') throw new Error(result.status);
      expect(
        result.lists.map(entry =>
          entry.status === 'ok' ? new TextDecoder().decode(entry.bytes) : entry.status
        )
      ).toEqual([first.text, second.text]);
      await firstCancelledDone;
      expect(firstCancelled).toBe(true);
      expect(secondCancelled).toBe(false);

      const lateSecond = new Response(
        new ReadableStream<Uint8Array>({
          pull() {
            return new Promise(() => undefined);
          },
          cancel() {
            secondCancelled = true;
            markSecondCancelled();
          },
        }),
        { status: 200 }
      );
      resolveSecondMatch(lateSecond);
      await secondCancelledDone;
      expect(secondCancelled).toBe(true);
    } finally {
      matchSpy.mockRestore();
      putSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('holds the unverified zone-cache slot until an abandoned verification settles', async () => {
    resetFeedFailures();
    const entries = await Promise.all(
      ['abandoned-a', 'concurrent-b', 'after-release-c'].map(async name => {
        const text = JSON.stringify({ v: 1, entries: [name] });
        const bytes = new Uint8Array(new TextEncoder().encode(text));
        return { text, bytes, hash: await feedListHash(bytes) };
      })
    );
    const abandonedEntry = entries[0]!;
    const concurrentEntry = entries[1]!;
    const afterEntry = entries[2]!;
    const { promise: digestStarted, resolve: markDigestStarted } = Promise.withResolvers<void>();
    const { promise: releaseDigest, resolve: resolveDigest } = Promise.withResolvers<void>();
    const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
    let intercepted = false;
    let passThroughDigest: Promise<ArrayBuffer> | undefined;
    const digestSpy = vi
      .spyOn(crypto.subtle, 'digest')
      .mockImplementation(async (algorithm, data) => {
        if (!intercepted) {
          intercepted = true;
          markDigestStarted();
          await releaseDigest;
          const digest = originalDigest(algorithm, data);
          passThroughDigest = digest;
          return await digest;
        }
        return await originalDigest(algorithm, data);
      });
    const settleDigest = async (): Promise<void> => {
      resolveDigest();
      await releaseDigest;
      if (passThroughDigest !== undefined) await passThroughDigest;
      // The verification's result and its slot-release `.finally` are microtasks queued after
      // the digest settles; a macrotask runs only once the microtask queue has drained.
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    };
    const matchSpy = vi.spyOn(caches.default, 'match').mockImplementation(async req => {
      const url = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
      const entry = entries.find(item => url.endsWith(`/list/${item.hash}`));
      return entry === undefined ? undefined : new Response(entry.bytes.slice(), { status: 200 });
    });
    const putSpy = vi.spyOn(caches.default, 'put').mockResolvedValue(undefined);
    const byHash = new Map(entries.map(entry => [entry.hash, entry.text]));
    const reads = {
      head: vi.fn(),
      list: vi.fn(async (_feed: number, hash: string) => ({
        status: 'ok',
        list: byHash.get(hash) ?? '',
      })),
      lists: vi.fn(),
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
      const batchRead = serveLists(reads, config, [abandonedEntry.hash], ctx);
      await digestStarted;
      const batch = await batchRead;
      expect(batch.status).toBe('ok');
      const matchesAfterBatch = matchSpy.mock.calls.length;
      expect(matchesAfterBatch).toBe(1);

      const concurrent = await serveList(reads, config, concurrentEntry.hash, ctx);
      expect(concurrent.status).toBe('ok');
      expect(matchSpy.mock.calls.length).toBe(matchesAfterBatch);
      expect(reads.list).toHaveBeenCalledWith(0, concurrentEntry.hash);

      await settleDigest();

      const after = await serveList(reads, config, afterEntry.hash, ctx);
      await Promise.all(pending);
      expect(after.status).toBe('ok');
      expect(matchSpy.mock.calls.length).toBe(matchesAfterBatch + 1);
    } finally {
      await settleDigest();
      digestSpy.mockRestore();
      matchSpy.mockRestore();
      putSpy.mockRestore();
    }
  });

  it('cancels an oversize zone-cache body after the batch budget is exhausted and falls back to objects', async () => {
    resetFeedFailures();
    const bigBytes = new Uint8Array(UTS_FEED_LIST_BODY_LIMIT);
    bigBytes.fill(7);
    const bigHash = await feedListHash(bigBytes);
    const smallText = JSON.stringify({ v: 1, entries: ['after-budget'] });
    const smallHash = await feedListHash(new Uint8Array(new TextEncoder().encode(smallText)));
    const remaining = FEED_LISTS_MAX_TOTAL_BYTES - bigBytes.byteLength;
    expect(remaining).toBeLessThan(UTS_FEED_LIST_BODY_LIMIT);
    let cancelled = false;
    let chunksServed = 0;
    const chunk = new Uint8Array(1024 * 1024);
    const matchSpy = vi.spyOn(caches.default, 'match').mockImplementation(async req => {
      const url = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
      if (url.endsWith(`/list/${bigHash}`)) return new Response(bigBytes, { status: 200 });
      if (url.endsWith(`/list/${smallHash}`)) {
        return new Response(
          new ReadableStream<Uint8Array>(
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
          ),
          { status: 200 }
        );
      }
      return undefined;
    });
    const putSpy = vi.spyOn(caches.default, 'put').mockResolvedValue(undefined);
    const reads = {
      head: vi.fn(),
      list: vi.fn(async (_feed: number, hash: string) =>
        hash === smallHash ? { status: 'ok', list: smallText } : { status: 'not_found' }
      ),
      lists: vi.fn(),
    } as unknown as FeedReadsBinding;
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext;
    vi.useFakeTimers({ now: Date.now() });
    try {
      const result = await serveLists(reads, config, [bigHash, smallHash], ctx);
      await Promise.all(pending);
      expect(result.status).toBe('ok');
      if (result.status !== 'ok') throw new Error(result.status);
      const [first, second] = result.lists;
      if (first?.status !== 'ok' || second?.status !== 'ok') throw new Error('missing lists');
      expect(first.bytes.byteLength).toBe(bigBytes.byteLength);
      expect(new TextDecoder().decode(second.bytes)).toBe(smallText);
      expect(cancelled).toBe(true);
      expect(chunksServed).toBeLessThanOrEqual(Math.floor(remaining / chunk.byteLength) + 1);
      expect(reads.list).toHaveBeenCalledTimes(1);
      expect(reads.list).toHaveBeenCalledWith(0, smallHash);
    } finally {
      matchSpy.mockRestore();
      putSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('holds the single unverified zone-cache probe slot across a concurrent batch', async () => {
    resetFeedFailures();
    const entries = await Promise.all(
      ['batch-a', 'batch-b', 'single-c'].map(async name => {
        const text = JSON.stringify({ v: 1, entries: [name] });
        const bytes = new Uint8Array(new TextEncoder().encode(text));
        return { text, bytes, hash: await feedListHash(bytes) };
      })
    );
    const batchA = entries[0]!;
    const batchB = entries[1]!;
    const singleC = entries[2]!;
    const { promise: matchesStarted, resolve: markStarted } = Promise.withResolvers<void>();
    const { promise: releaseMatches, resolve: release } = Promise.withResolvers<void>();
    let started = 0;
    const matchSpy = vi.spyOn(caches.default, 'match').mockImplementation(async req => {
      started += 1;
      if (started === 2) markStarted();
      await releaseMatches;
      const url = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
      const entry = entries.find(item => url.endsWith(`/list/${item.hash}`));
      return entry === undefined ? undefined : new Response(entry.bytes.slice(), { status: 200 });
    });
    const putSpy = vi.spyOn(caches.default, 'put').mockResolvedValue(undefined);
    const byHash = new Map(entries.map(entry => [entry.hash, entry.text]));
    const reads = {
      head: vi.fn(),
      list: vi.fn(async (_feed: number, hash: string) => ({
        status: 'ok',
        list: byHash.get(hash) ?? '',
      })),
      lists: vi.fn(async (_feed: number, hashes: readonly string[]) => ({
        status: 'ok',
        lists: hashes.map(hash => ({ status: 'ok' as const, list: byHash.get(hash) ?? '' })),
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
      const batchRead = serveLists(reads, config, [batchA.hash, batchB.hash], ctx);
      await matchesStarted;
      const single = await serveList(reads, config, singleC.hash, ctx);
      expect(single.status).toBe('ok');
      if (single.status === 'ok') {
        expect(new TextDecoder().decode(single.bytes)).toBe(singleC.text);
      }
      expect(matchSpy).toHaveBeenCalledTimes(2);
      expect(reads.list).toHaveBeenCalledTimes(1);
      expect(reads.list).toHaveBeenCalledWith(0, singleC.hash);

      release();
      const batch = await batchRead;
      await Promise.all(pending);
      expect(batch.status).toBe('ok');
      expect(reads.lists).not.toHaveBeenCalled();
      expect(reads.list).toHaveBeenCalledTimes(1);
    } finally {
      release();
      matchSpy.mockRestore();
      putSpy.mockRestore();
    }
  });
});
