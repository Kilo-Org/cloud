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
    const oversizedBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksServed += 1;
        controller.enqueue(chunk);
        if (chunksServed > 32) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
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
});
