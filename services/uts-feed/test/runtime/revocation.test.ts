import { createExecutionContext, env as poolEnv, waitOnExecutionContext } from 'cloudflare:test';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { WorkloadNameSchema } from '@kilocode/sts-contracts/service-names';
import {
  decodeBase64Url,
  encodeBase64Url,
  FEED_LISTS_MAX_TOTAL_BYTES,
  FEED_READS_LIST_MAX_LENGTH,
  feedKid,
  feedListHash,
  feedReaderSources,
  FeedReaderBootstrapSchema,
  FeedReaderHeadSchema,
  FeedReaderJwksSchema,
  UTS_FEED_HEAD_MAX_SERVED_AGE_MS,
  UTS_FEED_LIST_BODY_LIMIT,
  UTS_FEED_READ_SCOPE,
  UTS_FEED_RPC_PRODUCTION_VERIFIER_ONLY_CALLERS,
  UTS_FEED_RPC_READERS,
  UTS_FEED_WIDGET_SCOPE,
  UTS_JWKS_INCOMPLETE_SIGNERS_HEADER,
  UtsBootstrapWireSchema,
  verifyFeedRpcProof,
  type FeedReaderBinding,
  type FeedRpcOperation,
  type FeedReadsBinding,
  type SignerKeysBinding,
  type WidgetGrantReadsBinding,
} from '@kilocode/uts-contracts';
import { FEED_FETCH_TIMEOUT_MS, MAX_AUTHORIZATION_LENGTH } from '@kilocode/verify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serveBootstrap } from '../../src/bootstrap';
import { readConfig, type Env } from '../../src/env';
import { handleRequest } from '../../src/http';
import { resetFeedVerifier } from '../../src/https-auth';
import { resetIsolate } from '../../src/jwks';
import { CallerPropsSchema, FeedReader, WIDGET_READ_GUARD_MS, readerJwks } from '../../src/reader';
import {
  FEED_FAILED_OBJECT_MS,
  FEED_HEAD_HEDGE_DELAY_MS,
  FEED_HEAD_MAX_SERVED_AGE_MS,
  FEED_HEAD_TIMEOUT_MS,
  FEED_OBJECT_TIMEOUT_MS,
  feedCacheKey,
  getHeldList,
  hasHeldList,
  inlineHeldListBytes,
  HTTPS_MAX_HELD_LIST_BYTES,
  resetFeedFailures,
  serveHead,
  serveList,
  serveLists,
  type HeadRead,
} from '../../src/revocation';
import { TEST_STS_ISSUER, serveStsKeySet, stsToken } from './sts';

// The pool's env carries the two FeedReader bindings `wrangler.test.jsonc` declares.
const readers = poolEnv as unknown as {
  READER: FeedReaderBinding;
  PROPLESS_READER: FeedReaderBinding;
};

const LIST =
  '{"revoked_before":{},"revoked_sids":["g-1"],"revoked_kids":[],"revoked_pat_ids":[],"blocked_accounts":[]}';
let listHash: string;
/** The byte the spied `crypto.getRandomValues` fills for the isolate start-feed choice. */
let randomByte = 2;

/** Clears isolate state; a random byte of 2 or 3 selects feed 0 or 1 in the selector. */
function freshIsolateAt(feed: 0 | 1): void {
  randomByte = feed === 0 ? 2 : 3;
  resetFeedFailures();
}

/** Feed object `feed`'s two keys: without them a key set verifies no head. */
function feedKeysOf(feed: number) {
  return [0, 1].map(slot => {
    const x = `${String(feed)}${String(slot)}${'D'.repeat(41)}`;
    return { kty: 'OKP', crv: 'Ed25519', x, kid: feedKid(feed, x), alg: 'EdDSA', use: 'sig' };
  });
}

type Answer = (options?: { list?: boolean }) => Promise<unknown>;

/** A FeedReads binding whose objects answer as `heads` and `lists` say, counting each call. */
function feedReads(heads: Answer[], lists: Array<(hash: string) => Promise<unknown>> = []) {
  const calls: string[] = [];
  const binding: FeedReadsBinding = {
    head: async (feed, options) => {
      calls.push(`head ${feed}`);
      const answer = heads[feed];
      if (answer === undefined) throw new Error(`no feed ${feed}`);
      return await answer(options);
    },
    list: async (feed, hash) => {
      calls.push(`list ${feed}`);
      const answer = lists[feed];
      if (answer === undefined) throw new Error(`no feed ${feed}`);
      return await answer(hash);
    },
    lists: async (feed, hashes) => {
      calls.push(`lists ${feed}`);
      const answer = lists[feed];
      if (answer === undefined) throw new Error(`no feed ${feed}`);
      const entries: Array<{ status: 'ok'; list: string } | { status: 'not_found' }> = [];
      for (const hash of hashes) {
        const entry = await answer(hash);
        if (
          typeof entry !== 'object' ||
          entry === null ||
          !('status' in entry) ||
          (entry.status !== 'ok' && entry.status !== 'not_found')
        ) {
          return entry;
        }
        entries.push(
          entry.status === 'ok' && 'list' in entry && typeof entry.list === 'string'
            ? { status: 'ok', list: entry.list }
            : { status: 'not_found' }
        );
      }
      return { status: 'ok', lists: entries };
    },
  };
  return { binding, calls };
}

/** A FeedReads binding whose `lists` objects answer as the given batch functions, counting calls. */
function batchReads(feeds: Array<(hashes: readonly string[]) => Promise<unknown>>) {
  const calls: string[] = [];
  const batchCalls: Array<{ feed: number; hashes: string[] }> = [];
  const listCalls: Array<{ feed: number; hash: string }> = [];
  const binding: FeedReadsBinding = {
    head: async () => ({ status: 'unavailable' }),
    list: async (feed, hash) => {
      calls.push(`list ${feed}`);
      listCalls.push({ feed, hash });
      const answer = feeds[feed];
      if (answer === undefined) throw new Error(`no feed ${feed}`);
      const batch = (await answer([hash])) as
        | { status: 'ok'; lists: Array<{ status: 'ok'; list: string } | { status: 'not_found' }> }
        | { status: 'unavailable' | 'misconfigured' | 'refused' };
      if (batch.status !== 'ok') return batch;
      return batch.lists[0] ?? { status: 'not_found' as const };
    },
    lists: async (feed, hashes) => {
      calls.push(`lists ${feed}`);
      batchCalls.push({ feed, hashes: [...hashes] });
      const answer = feeds[feed];
      if (answer === undefined) throw new Error(`no feed ${feed}`);
      return await answer(hashes);
    },
  };
  return { binding, calls, batchCalls, listCalls };
}

const nowSeconds = () => Math.floor(Date.now() / 1000);
/** A compact JWS shape whose payload states `iat` and the list hash; `name` is its last part. */
const jws = (name: string, issuedAt: number) =>
  [
    encodeBase64Url(new TextEncoder().encode('{"alg":"EdDSA"}')),
    encodeBase64Url(
      new TextEncoder().encode(JSON.stringify({ iat: issuedAt, list_hash: listHash }))
    ),
    name,
  ].join('.');
/** Matches a head built by `jws` with this last part. */
const named = (name: string) => expect.stringMatching(new RegExp(`\\.${name}$`));
const okHead =
  (name = 'headoffeed', issuedAt = nowSeconds()): Answer =>
  async () => ({
    status: 'ok',
    head: jws(name, issuedAt),
    listHash,
    issuedAt,
  });
const failing: Answer = async () => {
  throw new Error('Durable Object overloaded');
};
const unavailable: Answer = async () => ({ status: 'unavailable' });
const misconfigured: Answer = async () => ({ status: 'misconfigured' });
const okList = async (hash: string) =>
  hash === listHash ? { status: 'ok', list: LIST } : { status: 'not_found' };
/** A head that sends the list it covers only when the caller asks for it (`{ list: true }`). */
const okHeadWithList =
  (name = 'headoffeed', issuedAt = nowSeconds(), list: string = LIST): Answer =>
  async options => ({
    status: 'ok',
    head: jws(name, issuedAt),
    listHash,
    issuedAt,
    ...(options?.list === true ? { list } : {}),
  });

const VERSION = { id: 'test-version-0001', tag: '', timestamp: '' };
const config = readConfig({
  UTS_ENVIRONMENT: 'development',
  UTS_MINT: { signerKeys: async () => null },
  UTS_FEED_READS: feedReads([]).binding,
  CF_VERSION_METADATA: VERSION,
});

async function head(reads: FeedReadsBinding) {
  const ctx = createExecutionContext();
  const read = await serveHead(reads, config, ctx);
  await waitOnExecutionContext(ctx);
  return read;
}

async function list(reads: FeedReadsBinding, hash: string) {
  const ctx = createExecutionContext();
  const read = await serveList(reads, config, hash, ctx);
  await waitOnExecutionContext(ctx);
  return read;
}

async function lists(reads: FeedReadsBinding, hashes: readonly string[]) {
  const ctx = createExecutionContext();
  const read = await serveLists(reads, config, hashes, ctx);
  await waitOnExecutionContext(ctx);
  return read;
}

/** One list text and its hash, distinct per `name`. */
async function listEntry(name: string, sid = `g-${name}`) {
  const text = JSON.stringify({
    revoked_before: {},
    revoked_sids: [sid],
    revoked_kids: [],
    revoked_pat_ids: [],
    blocked_accounts: [],
  });
  return { text, hash: await feedListHash(new Uint8Array(new TextEncoder().encode(text))) };
}

beforeEach(async () => {
  listHash = await feedListHash(new Uint8Array(new TextEncoder().encode(LIST)));
  vi.spyOn(crypto, 'getRandomValues').mockImplementation(array => {
    if (array instanceof Uint8Array) array.fill(randomByte);
    return array;
  });
  freshIsolateAt(0);
  resetIsolate();
  await caches.default.delete(feedCacheKey(config, 'head'));
  await caches.default.delete(feedCacheKey(config, `list/${listHash}`));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('head', () => {
  it('keeps the Worker-local head age bound as an alias of the shared contract', () => {
    expect(FEED_HEAD_MAX_SERVED_AGE_MS).toBe(UTS_FEED_HEAD_MAX_SERVED_AGE_MS);
  });

  it('reads feed 0 and serves the cached head without another read', async () => {
    const reads = feedReads([okHead('head-0'), okHead('head-1')]);
    expect(await head(reads.binding)).toMatchObject({
      status: 'ok',
      head: named('head-0'),
      listHash,
    });
    expect(await head(reads.binding)).toMatchObject({ status: 'ok', head: named('head-0') });
    expect(reads.calls).toEqual(['head 0']);
  });

  it('reads feed 1 when feed 0 fails, is unavailable, or answers a stale head', async () => {
    const stale = okHead('stale', nowSeconds() - UTS_FEED_HEAD_MAX_SERVED_AGE_MS / 1000 - 2);
    for (const first of [failing, unavailable, stale]) {
      resetFeedFailures();
      await caches.default.delete(feedCacheKey(config, 'head'));
      const reads = feedReads([first, okHead('head-1')]);
      expect(await head(reads.binding)).toMatchObject({ status: 'ok', head: named('head-1') });
      expect(reads.calls).toEqual(['head 0', 'head 1']);
    }
  });

  it('logs one bounded structured event when a single head fill throws unexpectedly', async () => {
    const reads = feedReads([okHeadWithList('head-fill-fail')]);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        if (pending.length > 0) throw new Error('waitUntil failed');
        pending.push(promise);
      },
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext;
    const result = await serveHead(reads.binding, config, ctx, undefined, { list: true });
    expect(result).toEqual({ status: 'unavailable' });
    expect(reads.calls).toEqual(['head 0']);
    const logged = errorSpy.mock.calls.map(call => String(call[0]));
    const failures = logged.filter(line => line.includes('uts_feed.head.fill_failed'));
    expect(failures).toHaveLength(1);
    const parsed = JSON.parse(failures[0]!) as Record<string, unknown>;
    expect(parsed).toEqual({ event: 'uts_feed.head.fill_failed', error: 'Error' });
  });

  it('selects the start feed from random bytes once per isolate state for head and list', async () => {
    for (const [byte, feed, changedByte] of [
      [2, 0, 3],
      [3, 1, 2],
    ] as const) {
      randomByte = byte;
      resetFeedFailures();
      await caches.default.delete(feedCacheKey(config, `list/${listHash}`));
      const reads = feedReads([okHead('head-0'), okHead('head-1')], [okList, okList]);
      expect(await head(reads.binding)).toMatchObject({
        status: 'ok',
        head: named(`head-${String(feed)}`),
      });
      // A later random byte must not change the choice of the existing isolate state.
      randomByte = changedByte;
      expect(await list(reads.binding, listHash)).toMatchObject({ status: 'ok' });
      expect(reads.calls).toEqual([`head ${String(feed)}`, `list ${String(feed)}`]);
    }
  });

  it('reads feed 1 first when the isolate starts at feed 1, and fails over to feed 0', async () => {
    freshIsolateAt(1);
    const reads = feedReads([okHead('head-0'), okHead('head-1')]);
    expect(await head(reads.binding)).toMatchObject({ status: 'ok', head: named('head-1') });
    expect(await head(reads.binding)).toMatchObject({ status: 'ok', head: named('head-1') });
    expect(reads.calls).toEqual(['head 1']);

    const stale = okHead('stale', nowSeconds() - UTS_FEED_HEAD_MAX_SERVED_AGE_MS / 1000 - 2);
    for (const first of [failing, unavailable, stale]) {
      freshIsolateAt(1);
      const failedOver = feedReads([okHead('head-0'), first]);
      expect(await head(failedOver.binding)).toMatchObject({
        status: 'ok',
        head: named('head-0'),
      });
      expect(failedOver.calls).toEqual(['head 1', 'head 0']);
    }
  });

  it('skips a failed start feed for 30 seconds, then starts at it again', async () => {
    const t0 = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(t0);
    freshIsolateAt(1);
    const reads = feedReads([okHead('head-0', Math.floor(t0 / 1000)), failing]);
    expect(await head(reads.binding)).toMatchObject({ status: 'ok', head: named('head-0') });
    expect(reads.calls).toEqual(['head 1', 'head 0']);

    clock.mockReturnValue(t0 + FEED_FAILED_OBJECT_MS - 1);
    const skippedAt = t0 + FEED_FAILED_OBJECT_MS - 1;
    const again = feedReads([
      okHead('head-0', Math.floor(skippedAt / 1000)),
      okHead('head-1', Math.floor(skippedAt / 1000)),
    ]);
    expect(await head(again.binding)).toMatchObject({ status: 'ok', head: named('head-0') });
    expect(again.calls).toEqual(['head 0']);

    // Past both the 30s failed-object backoff and the 5s L1 head TTL of the read above.
    const retryAt = t0 + FEED_FAILED_OBJECT_MS + 5_000;
    clock.mockReturnValue(retryAt);
    const retried = feedReads([
      okHead('head-0', Math.floor(retryAt / 1000)),
      okHead('head-1', Math.floor(retryAt / 1000)),
    ]);
    expect(await head(retried.binding)).toMatchObject({ status: 'ok', head: named('head-1') });
    expect(retried.calls).toEqual(['head 1']);
  });

  it('cancels the hedge timer when feed 0 answers before the hedge delay', async () => {
    vi.useFakeTimers({ now: Date.now() });
    try {
      const reads = feedReads([okHead('head-0-fast'), okHead('head-1-unused')]);
      const ctx = createExecutionContext();
      expect(await serveHead(reads.binding, config, ctx)).toMatchObject({
        status: 'ok',
        head: named('head-0-fast'),
      });
      await vi.advanceTimersByTimeAsync(FEED_HEAD_HEDGE_DELAY_MS + FEED_HEAD_TIMEOUT_MS);
      await waitOnExecutionContext(ctx);
      expect(reads.calls).toEqual(['head 0']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('hedges to feed 1 after a short delay while feed 0 still stalls', async () => {
    vi.useFakeTimers({ now: Date.now() });
    try {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const reads = feedReads([() => new Promise(() => undefined), okHead('head-1')]);
      const ctx = createExecutionContext();
      const pending = serveHead(reads.binding, config, ctx);
      await vi.advanceTimersByTimeAsync(FEED_HEAD_HEDGE_DELAY_MS - 1);
      expect(reads.calls).toEqual(['head 0']);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toMatchObject({ status: 'ok', head: named('head-1') });
      expect(reads.calls).toEqual(['head 0', 'head 1']);
      await vi.advanceTimersByTimeAsync(FEED_HEAD_TIMEOUT_MS);
      await waitOnExecutionContext(ctx);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not hedge into a feed object still inside its 30-second failure skip', async () => {
    vi.useFakeTimers({ now: Date.now() });
    try {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const initial = feedReads([failing, okHead('head-1', Math.floor(Date.now() / 1000))]);
      expect(await head(initial.binding)).toMatchObject({ status: 'ok', head: named('head-1') });
      await caches.default.delete(feedCacheKey(config, 'head'));
      // Advance past the 5 s L1 head TTL while feed 0 is still inside its 30 s failure skip.
      await vi.advanceTimersByTimeAsync(6_000);
      const slowReply = Promise.withResolvers<unknown>();
      const slowHealthy = feedReads([failing, () => slowReply.promise]);
      const ctx = createExecutionContext();
      const pending = serveHead(slowHealthy.binding, config, ctx);
      await vi.advanceTimersByTimeAsync(FEED_HEAD_HEDGE_DELAY_MS + 100);
      expect(slowHealthy.calls).toEqual(['head 1']);
      slowReply.resolve(await okHead('head-1-slow', Math.floor(Date.now() / 1000))());
      expect(await pending).toMatchObject({ status: 'ok', head: named('head-1-slow') });
      expect(slowHealthy.calls).toEqual(['head 1']);
      await waitOnExecutionContext(ctx);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still falls back to a skipped feed object when the healthy object times out', async () => {
    vi.useFakeTimers({ now: Date.now() });
    try {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const initial = feedReads([failing, okHead('head-1', Math.floor(Date.now() / 1000))]);
      expect(await head(initial.binding)).toMatchObject({ status: 'ok', head: named('head-1') });
      await caches.default.delete(feedCacheKey(config, 'head'));
      // Advance past the 5 s L1 head TTL while feed 0 is still inside its 30 s failure skip.
      await vi.advanceTimersByTimeAsync(6_000);
      const fallback = feedReads([
        () => okHead('head-0-recovered', Math.floor(Date.now() / 1000))(),
        () => new Promise(() => undefined),
      ]);
      const ctx = createExecutionContext();
      const pending = serveHead(fallback.binding, config, ctx);
      await vi.advanceTimersByTimeAsync(FEED_HEAD_TIMEOUT_MS);
      expect(await pending).toMatchObject({ status: 'ok', head: named('head-0-recovered') });
      expect(fallback.calls).toEqual(['head 1', 'head 0']);
      await waitOnExecutionContext(ctx);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps a stalled skipped-object fallback to keep the 500 ms response margin', async () => {
    vi.useFakeTimers({ now: Date.now() });
    try {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const initial = feedReads([failing, okHead('head-1', Math.floor(Date.now() / 1000))]);
      expect(await head(initial.binding)).toMatchObject({ status: 'ok', head: named('head-1') });
      await caches.default.delete(feedCacheKey(config, 'head'));
      await vi.advanceTimersByTimeAsync(6_000);
      const bothStall = feedReads([
        () => new Promise(() => undefined),
        () => new Promise(() => undefined),
      ]);
      const ctx = createExecutionContext();
      const startedAt = Date.now();
      const pending = serveHead(bothStall.binding, config, ctx);
      await vi.advanceTimersByTimeAsync(FEED_HEAD_TIMEOUT_MS - 1);
      expect(bothStall.calls).toEqual(['head 1']);
      await vi.advanceTimersByTimeAsync(1);
      expect(bothStall.calls).toEqual(['head 1', 'head 0']);
      await vi.advanceTimersByTimeAsync(600);
      expect(await pending).toMatchObject({ status: 'unavailable' });
      expect(Date.now() - startedAt).toBe(2_000);
      expect(bothStall.calls).toEqual(['head 1', 'head 0']);
      await waitOnExecutionContext(ctx);
    } finally {
      vi.useRealTimers();
    }
  });

  it('serves and caches a valid primary head arriving at 1,500 ms while the hedge stalls', async () => {
    vi.useFakeTimers({ now: Date.now() });
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const late = Promise.withResolvers<unknown>();
      const reads = feedReads([() => late.promise, () => new Promise(() => undefined)]);
      const ctx = createExecutionContext();
      const pending = serveHead(reads.binding, config, ctx);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(reads.calls).toEqual(['head 0', 'head 1']);
      expect(warn).not.toHaveBeenCalled();
      const issuedAt = nowSeconds();
      const lateAnswer = { status: 'ok', head: jws('late-primary', issuedAt), listHash, issuedAt };
      late.resolve(lateAnswer);
      await expect(pending).resolves.toMatchObject({
        status: 'ok',
        head: named('late-primary'),
      });
      await vi.advanceTimersByTimeAsync(200);
      await waitOnExecutionContext(ctx);
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({ event: 'uts_feed.head.timed_out', feed: 1 })
      );
      expect(warn).toHaveBeenCalledTimes(1);
      expect(error).not.toHaveBeenCalled();
      const cached = await head(reads.binding);
      expect(cached).toMatchObject({ status: 'ok', head: named('late-primary') });
      expect(reads.calls).toEqual(['head 0', 'head 1']);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [
      'stale',
      () => {
        const issuedAt = nowSeconds() - Math.ceil(UTS_FEED_HEAD_MAX_SERVED_AGE_MS / 1000) - 2;
        return { status: 'ok', head: jws('stale-late', issuedAt), listHash, issuedAt };
      },
    ],
    [
      'future',
      () => {
        const issuedAt = nowSeconds() + 10;
        return { status: 'ok', head: jws('future-late', issuedAt), listHash, issuedAt };
      },
    ],
    ['invalid', () => ({ status: 'bogus' })],
  ])('never adopts a late primary %s answer', async (_label, makeAnswer) => {
    vi.useFakeTimers({ now: Date.now() });
    try {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const late = Promise.withResolvers<unknown>();
      const reads = feedReads([() => late.promise, () => new Promise(() => undefined)]);
      const pending = head(reads.binding);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(reads.calls).toEqual(['head 0', 'head 1']);
      late.resolve(makeAnswer());
      await vi.advanceTimersByTimeAsync(200);
      await expect(pending).resolves.toEqual({ status: 'unavailable' });
      const fresh = feedReads([okHead('fresh-after')]);
      expect(await head(fresh.binding)).toMatchObject({
        status: 'ok',
        head: named('fresh-after'),
      });
      expect(fresh.calls).toEqual(['head 0']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns a fast hedge winner without waiting for the primary and ignores its late answer', async () => {
    const loserEntry = await listEntry('late-loser', 'g-late-loser');
    vi.useFakeTimers({ now: Date.now() });
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const late = Promise.withResolvers<unknown>();
      const hedge = Promise.withResolvers<unknown>();
      const reads = feedReads([() => late.promise, () => hedge.promise]);
      const ctx = createExecutionContext();
      const pending = serveHead(reads.binding, config, ctx, undefined, { list: true });
      await vi.advanceTimersByTimeAsync(FEED_HEAD_HEDGE_DELAY_MS);
      expect(reads.calls).toEqual(['head 0', 'head 1']);
      const winAt = nowSeconds();
      hedge.resolve({
        status: 'ok',
        head: jws('winner', winAt),
        listHash,
        issuedAt: winAt,
        list: LIST,
      });
      const won = await pending;
      if (won.status !== 'ok' || won.listBytes === undefined) {
        throw new Error(`expected winning head with list, got ${won.status}`);
      }
      expect(won).toMatchObject({ head: named('winner') });
      expect(new TextDecoder().decode(won.listBytes)).toBe(LIST);
      expect(reads.calls).toEqual(['head 0', 'head 1']);
      await vi.advanceTimersByTimeAsync(1_200);
      const loseAt = nowSeconds();
      const loserHead = [
        encodeBase64Url(new TextEncoder().encode('{"alg":"EdDSA"}')),
        encodeBase64Url(
          new TextEncoder().encode(JSON.stringify({ iat: loseAt, list_hash: loserEntry.hash }))
        ),
        'loser',
      ].join('.');
      late.resolve({
        status: 'ok',
        head: loserHead,
        listHash: loserEntry.hash,
        issuedAt: loseAt,
        list: loserEntry.text,
      });
      await vi.advanceTimersByTimeAsync(1);
      await waitOnExecutionContext(ctx);
      expect(getHeldList(config, loserEntry.hash)).toBeNull();
      const held = getHeldList(config, listHash);
      expect(held).not.toBeNull();
      expect(new TextDecoder().decode(held ?? new Uint8Array())).toBe(LIST);
      const stillWinning = await head(reads.binding);
      expect(stillWinning).toMatchObject({ status: 'ok', head: named('winner') });
      expect(reads.calls).toEqual(['head 0', 'head 1']);
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the hedged head failover inside the verifier stage budget', () => {
    // The verifier gives a whole head fetch FEED_FETCH_TIMEOUT_MS (packages/verify).
    expect(FEED_HEAD_HEDGE_DELAY_MS + FEED_HEAD_TIMEOUT_MS).toBeLessThanOrEqual(
      FEED_FETCH_TIMEOUT_MS
    );
  });

  it('skips a failed object for 30 seconds, unless every object failed', async () => {
    const t0 = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(t0);
    const reads = feedReads([failing, okHead('head-1', Math.floor(t0 / 1000))]);
    await head(reads.binding);
    await caches.default.delete(feedCacheKey(config, 'head'));
    clock.mockReturnValue(t0 + FEED_FAILED_OBJECT_MS - 1);
    const again = feedReads([
      failing,
      okHead('head-1', Math.floor((t0 + FEED_FAILED_OBJECT_MS - 1) / 1000)),
    ]);
    await head(again.binding);
    expect(reads.calls).toEqual(['head 0', 'head 1']);
    expect(again.calls).toEqual(['head 1']);
    await caches.default.delete(feedCacheKey(config, 'head'));
    // Advance past both the 30s failed-object backoff and the 5s L1 head TTL of the t0+29.999s read.
    const retryAt = t0 + FEED_FAILED_OBJECT_MS + 5_000;
    clock.mockReturnValue(retryAt);
    const retried = feedReads([okHead('head-0', Math.floor(retryAt / 1000))]);
    expect(await head(retried.binding)).toMatchObject({ head: named('head-0') });
    expect(retried.calls).toEqual(['head 0']);
  });

  it('answers unavailable when both objects fail and misconfigured when both refuse', async () => {
    expect(await head(feedReads([failing, unavailable]).binding)).toEqual({
      status: 'unavailable',
    });
    resetFeedFailures();
    expect(await head(feedReads([misconfigured, misconfigured]).binding)).toEqual({
      status: 'misconfigured',
    });
  });

  it('reads the objects again when the cached head is past its age', async () => {
    await caches.default.put(
      feedCacheKey(config, 'head'),
      new Response(jws('old', nowSeconds() - 60), { headers: { 'Cache-Control': 'max-age=5' } })
    );
    const reads = feedReads([okHead('fresh')]);
    expect(await head(reads.binding)).toMatchObject({ head: named('fresh') });
  });
});

describe('list', () => {
  it('serves the bytes that match the hash and keeps them in the cache', async () => {
    const reads = feedReads([], [okList, okList]);
    const first = await list(reads.binding, listHash);
    if (first.status !== 'ok') throw new Error(first.status);
    expect(new TextDecoder().decode(first.bytes)).toBe(LIST);
    const second = await list(reads.binding, listHash);
    if (second.status !== 'ok') throw new Error(second.status);
    expect(new TextDecoder().decode(second.bytes)).toBe(LIST);
    expect(reads.calls).toEqual(['list 0']);
  });

  it('serves and keeps the same bytes object, with no copy between the isolate cache and the caller', async () => {
    const reads = feedReads([], [okList, okList]);
    const first = await list(reads.binding, listHash);
    if (first.status !== 'ok') throw new Error(first.status);
    const second = await list(reads.binding, listHash);
    if (second.status !== 'ok') throw new Error(second.status);
    expect(second.bytes).toBe(first.bytes);
    expect(reads.calls).toEqual(['list 0']);
    // The Cache API path keeps the same object too: bytes read from the cache are stored in
    // the isolate cache and served as-is, so a second read returns the identical bytes.
    resetFeedFailures();
    await caches.default.put(
      feedCacheKey(config, `list/${listHash}`),
      new Response(LIST, { headers: { 'Cache-Control': 'max-age=60' } })
    );
    const cached = feedReads([], [okList, okList]);
    const fromCache = await list(cached.binding, listHash);
    if (fromCache.status !== 'ok') throw new Error(fromCache.status);
    const again = await list(cached.binding, listHash);
    if (again.status !== 'ok') throw new Error(again.status);
    expect(again.bytes).toBe(fromCache.bytes);
    expect(cached.calls).toEqual([]);
  });

  it('refuses bytes that do not match the hash and reads the other object', async () => {
    const wrong = async () => ({ status: 'ok', list: '{"other":true}' });
    const reads = feedReads([], [wrong, okList]);
    expect(await list(reads.binding, listHash)).toMatchObject({ status: 'ok' });
    expect(reads.calls).toEqual(['list 0', 'list 1']);
  });

  it('reads feed 1 first when the isolate starts at feed 1, and fails over to feed 0', async () => {
    freshIsolateAt(1);
    const reads = feedReads([], [okList, okList]);
    expect(await list(reads.binding, listHash)).toMatchObject({ status: 'ok' });
    expect(reads.calls).toEqual(['list 1']);

    const wrong = async () => ({ status: 'ok', list: '{"other":true}' });
    const unavailableList = async () => ({ status: 'unavailable' });
    for (const first of [wrong, unavailableList]) {
      freshIsolateAt(1);
      await caches.default.delete(feedCacheKey(config, `list/${listHash}`));
      const failedOver = feedReads([], [okList, first]);
      expect(await list(failedOver.binding, listHash)).toMatchObject({ status: 'ok' });
      expect(failedOver.calls).toEqual(['list 1', 'list 0']);
    }
  });

  it('answers not_found only when both objects hold no such list, and nothing for a bad hash', async () => {
    const reads = feedReads([], [okList, okList]);
    expect(await list(reads.binding, 'B'.repeat(43))).toEqual({ status: 'not_found' });
    expect(await list(reads.binding, 'not-a-hash')).toEqual({ status: 'not_found' });
    const broken = feedReads([], [async () => failing(), okList]);
    expect(await list(broken.binding, 'B'.repeat(43))).toEqual({ status: 'unavailable' });
  });

  it('rejects an over-limit list answer as invalid instead of encoding and hashing it', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const oversized = 'x'.repeat(FEED_READS_LIST_MAX_LENGTH + 1);
      const tooLarge = async () => ({ status: 'ok', list: oversized });
      const reads = feedReads([], [tooLarge, tooLarge]);
      expect(await list(reads.binding, listHash)).toEqual({ status: 'unavailable' });
      expect(reads.calls).toEqual(['list 0', 'list 1']);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('uts_feed.list.invalid_answer')
      );
      expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('hash_mismatch'));
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('reads a skipped object before it answers not_found, since the list it holds can differ', async () => {
    const t0 = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(t0);
    // Feed 0 failed a head read, so this isolate skips it for 30 seconds.
    await head(feedReads([failing, okHead('head-1', Math.floor(t0 / 1000))]).binding);
    clock.mockReturnValue(t0 + 1000);
    const notOnFeed1 = async () => ({ status: 'not_found' });
    const reads = feedReads([], [okList, notOnFeed1]);
    expect(await list(reads.binding, listHash)).toMatchObject({ status: 'ok' });
    expect(reads.calls).toEqual(['list 1', 'list 0']);
  });
});

describe('lists', () => {
  it('serves a full 16-shard batch in one feed-object RPC, verifying and caching every list', async () => {
    const entries = await Promise.all(
      Array.from({ length: 16 }, (_, index) => listEntry(String(index)))
    );
    const served = new Map(entries.map(entry => [entry.hash, entry.text]));
    const reads = batchReads([
      async hashes => ({
        status: 'ok',
        lists: hashes.map(hash => ({ status: 'ok', list: served.get(hash) ?? '' })),
      }),
    ]);
    const hashes = entries.map(entry => entry.hash);
    const first = await lists(reads.binding, hashes);
    if (first.status !== 'ok') throw new Error(first.status);
    expect(first.lists).toHaveLength(16);
    first.lists.forEach((entry, index) => {
      if (entry.status !== 'ok') throw new Error(entry.status);
      expect(new TextDecoder().decode(entry.bytes)).toBe(entries[index]?.text);
    });
    // One batched object RPC for all 16 hashes instead of one single-list call per shard.
    expect(reads.calls).toEqual(['lists 0']);
    expect(reads.batchCalls).toEqual([{ feed: 0, hashes }]);
    // Every verified list is cached in the isolate: the same batch read makes no object call.
    expect(await lists(reads.binding, hashes)).toMatchObject({ status: 'ok' });
    expect(reads.calls).toEqual(['lists 0']);
  });

  it('issues at most two object RPCs for a refresh batch when the first object fails', async () => {
    const entries = await Promise.all(
      Array.from({ length: 16 }, (_, index) =>
        listEntry(`fallback-${index}`, `g-fallback-${index}`)
      )
    );
    const served = new Map(entries.map(entry => [entry.hash, entry.text]));
    const reads = batchReads([
      async () => ({ status: 'unavailable' }),
      async hashes => ({
        status: 'ok',
        lists: hashes.map(hash => ({ status: 'ok', list: served.get(hash) ?? '' })),
      }),
    ]);
    const result = await lists(
      reads.binding,
      entries.map(entry => entry.hash)
    );
    if (result.status !== 'ok') throw new Error(result.status);
    expect(result.lists).toHaveLength(16);
    expect(reads.calls).toEqual(['lists 0', 'lists 1']);
  });

  it('retries a mismatched shard batch on the other object and refuses unverified bytes', async () => {
    const entries = await Promise.all([
      listEntry('mismatch-0', 'g-mismatch-0'),
      listEntry('mismatch-1', 'g-mismatch-1'),
      listEntry('mismatch-2', 'g-mismatch-2'),
      listEntry('mismatch-3', 'g-mismatch-3'),
    ]);
    const served = new Map(entries.map(entry => [entry.hash, entry.text]));
    const hashes = entries.map(entry => entry.hash);
    const wrongHash = hashes[1] ?? '';
    const reads = batchReads([
      async requested => ({
        status: 'ok',
        lists: requested.map(hash => ({
          status: 'ok',
          list:
            hash === wrongHash
              ? JSON.stringify({ v: 1, entries: ['tampered'] })
              : (served.get(hash) ?? ''),
        })),
      }),
      async requested => ({
        status: 'ok',
        lists: requested.map(hash => ({ status: 'ok', list: served.get(hash) ?? '' })),
      }),
    ]);
    const result = await lists(reads.binding, hashes);
    if (result.status !== 'ok') throw new Error(result.status);
    // The three verified lists came from feed 0; the mismatched hash alone was retried on feed 1.
    expect(reads.calls).toEqual(['lists 0', 'list 1']);
    expect(reads.batchCalls).toEqual([{ feed: 0, hashes }]);
    expect(reads.listCalls).toEqual([{ feed: 1, hash: wrongHash }]);
    const retried = result.lists[1];
    if (retried?.status !== 'ok') throw new Error('mismatched hash not served');
    expect(new TextDecoder().decode(retried.bytes)).toBe(served.get(wrongHash));
    // Hashes tampered on both objects are never served.
    resetFeedFailures();
    const tampered = batchReads([
      async requested => ({
        status: 'ok',
        lists: requested.map(() => ({
          status: 'ok',
          list: JSON.stringify({ v: 1, entries: ['tampered'] }),
        })),
      }),
      async requested => ({
        status: 'ok',
        lists: requested.map(() => ({
          status: 'ok',
          list: JSON.stringify({ v: 1, entries: ['tampered'] }),
        })),
      }),
    ]);
    const fresh = [
      await listEntry('tampered-only-0', 'g-tampered-only-0'),
      await listEntry('tampered-only-1', 'g-tampered-only-1'),
    ];
    expect(
      await lists(
        tampered.binding,
        fresh.map(entry => entry.hash)
      )
    ).toEqual({
      status: 'unavailable',
    });
    expect(tampered.calls).toEqual(['lists 0', 'lists 1']);
  });

  it('answers not_found per hash only when every object lacks that list', async () => {
    const known = await listEntry('known-batch', 'g-known-batch');
    const missingHash = 'B'.repeat(43);
    const reads = batchReads([
      async hashes => ({
        status: 'ok',
        lists: hashes.map(hash =>
          hash === known.hash ? { status: 'ok', list: known.text } : { status: 'not_found' }
        ),
      }),
      async hashes => ({
        status: 'ok',
        lists: hashes.map(() => ({ status: 'not_found' })),
      }),
    ]);
    const result = await lists(reads.binding, [known.hash, missingHash]);
    if (result.status !== 'ok') throw new Error(result.status);
    expect(result.lists[0]?.status).toBe('ok');
    expect(result.lists[1]).toEqual({ status: 'not_found' });
    expect(reads.calls).toEqual(['lists 0', 'list 1']);
    // Feed 1 is asked only for the hash feed 0 did not hold.
    expect(reads.listCalls).toEqual([{ feed: 1, hash: missingHash }]);

    resetFeedFailures();
    const broken = batchReads([
      async () => ({ status: 'unavailable' }),
      async hashes => ({
        status: 'ok',
        lists: hashes.map(() => ({ status: 'not_found' })),
      }),
    ]);
    // One object failed while the other answered not_found: not_found is not proven, so unavailable.
    expect(await lists(broken.binding, [missingHash])).toEqual({ status: 'unavailable' });

    resetFeedFailures();
    const misconfigured = batchReads([
      async () => ({ status: 'misconfigured' }),
      async () => ({ status: 'misconfigured' }),
    ]);
    expect(await lists(misconfigured.binding, [missingHash])).toEqual({
      status: 'misconfigured',
    });

    // An invalid hash answers not_found without reading an object.
    const unused = batchReads([]);
    expect(await lists(unused.binding, ['not-a-hash'])).toEqual({
      status: 'ok',
      lists: [{ status: 'not_found' }],
    });
    expect(unused.calls).toEqual([]);
  });

  it('shares one object fill between concurrent batch and single list misses', async () => {
    const first = await listEntry('shared-batch-0', 'g-shared-batch-0');
    const second = await listEntry('shared-batch-1', 'g-shared-batch-1');
    const served = new Map([
      [first.hash, first.text],
      [second.hash, second.text],
    ]);
    const { promise: started, resolve: markStarted } = Promise.withResolvers<void>();
    const { promise: release, resolve: unblock } = Promise.withResolvers<void>();
    const calls: string[] = [];
    const binding: FeedReadsBinding = {
      head: async () => ({ status: 'unavailable' }),
      list: async () => {
        calls.push('list');
        return { status: 'not_found' };
      },
      lists: async (_feed, hashes) => {
        calls.push(`lists ${hashes.length}`);
        markStarted();
        await release;
        return {
          status: 'ok',
          lists: hashes.map(hash => {
            const text = served.get(hash);
            return text === undefined
              ? { status: 'not_found' as const }
              : { status: 'ok' as const, list: text };
          }),
        };
      },
    };
    const ctxA = createExecutionContext();
    const batch = serveLists(binding, config, [first.hash, second.hash], ctxA);
    await started;
    const ctxB = createExecutionContext();
    const single = serveList(binding, config, first.hash, ctxB);
    unblock();
    const [batchRead, singleRead] = await Promise.all([batch, single]);
    await Promise.all([waitOnExecutionContext(ctxA), waitOnExecutionContext(ctxB)]);
    expect(batchRead.status).toBe('ok');
    expect(singleRead).toMatchObject({ status: 'ok' });
    expect(calls).toEqual(['lists 2']);
  });

  it('serves a large valid batch through the RPC transport and refuses over-budget reads', async () => {
    const bigText = (pad: string) =>
      JSON.stringify({
        revoked_before: {},
        revoked_sids: [pad],
        revoked_kids: [],
        revoked_pat_ids: [],
        blocked_accounts: [],
      });
    const eightAndHalfMiB = Math.ceil(8.5 * 1024 * 1024);
    const largeTexts = [bigText('a'.repeat(eightAndHalfMiB)), bigText('b'.repeat(eightAndHalfMiB))];
    const largeHashes = await Promise.all(
      largeTexts.map(
        async text => await feedListHash(new Uint8Array(new TextEncoder().encode(text)))
      )
    );
    const largeServed = new Map(largeTexts.map((text, index) => [largeHashes[index]!, text]));
    const large = batchReads([
      async hashes => ({
        status: 'ok',
        lists: hashes.map(hash => ({ status: 'ok', list: largeServed.get(hash) ?? '' })),
      }),
    ]);
    const readerCtx = Object.assign(createExecutionContext(), {
      props: { caller: 'session-ingest' },
    });
    const reader = new FeedReader(readerCtx, {
      UTS_ENVIRONMENT: 'development',
      UTS_MINT: { signerKeys: async () => null },
      UTS_FEED_READS: large.binding,
      CF_VERSION_METADATA: VERSION,
    });
    const rpc: FeedReaderBinding = {
      head: (options, auth) => reader.head(options, auth),
      list: (hash, auth) => reader.list(hash, auth),
      lists: (hashes, auth) => reader.lists(hashes, auth),
      bootstrap: (options, auth) => reader.bootstrap(options, auth),
      jwks: (options, auth) => reader.jwks(options, auth),
    };
    const valid = await feedReaderSources(rpc).feed.lists(
      largeHashes,
      new AbortController().signal
    );
    await waitOnExecutionContext(readerCtx);
    const total = valid.reduce((sum, bytes) => sum + bytes.byteLength, 0);
    // Two 8.5 MiB lists: each is under the single-list bound, and the batch is over the old
    // single-list body cap but within the RPC batch budget.
    expect(total).toBeGreaterThan(UTS_FEED_LIST_BODY_LIMIT);
    expect(total).toBeLessThanOrEqual(FEED_LISTS_MAX_TOTAL_BYTES);
    expect(large.calls).toEqual(['lists 0']);

    resetFeedFailures();
    const repeatedText = bigText('c'.repeat(3 * 1024 * 1024));
    const repeatedHash = await feedListHash(new Uint8Array(new TextEncoder().encode(repeatedText)));
    const repeated = batchReads([
      async hashes => ({
        status: 'ok',
        lists: hashes.map(() => ({ status: 'ok' as const, list: repeatedText })),
      }),
    ]);
    const oversized = await lists(
      repeated.binding,
      Array.from({ length: 16 }, () => repeatedHash)
    );
    expect(oversized).toEqual({ status: 'too_large' });
    // The repeated hash was read once from the object and never assembled sixteen times.
    expect(repeated.calls).toEqual(['list 0']);
    expect(repeated.listCalls).toEqual([{ feed: 0, hash: repeatedHash }]);
  });

  it('bounds stalled zone-cache bodies and keeps the secondary feed after a primary timeout', async () => {
    const entries = [
      await listEntry('stalled', 'g-stalled'),
      await listEntry('secondary', 'g-secondary'),
    ];
    const hashes = entries.map(entry => entry.hash);
    const served = new Map(entries.map(entry => [entry.hash, entry.text]));
    vi.useFakeTimers({ now: Date.now() });
    const matchSpy = vi.spyOn(caches.default, 'match').mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull() {
              return new Promise(() => undefined);
            },
          })
        )
    );
    const reads = batchReads([
      () => new Promise(() => undefined),
      async requested => ({
        status: 'ok',
        lists: requested.map(hash => ({ status: 'ok' as const, list: served.get(hash) ?? '' })),
      }),
    ]);
    try {
      const pending = lists(reads.binding, hashes);
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await pending;
      expect(result.status).toBe('ok');
      if (result.status !== 'ok') throw new Error(result.status);
      expect(
        result.lists.map(entry =>
          entry.status === 'ok' ? new TextDecoder().decode(entry.bytes) : entry.status
        )
      ).toEqual([entries[0]?.text, entries[1]?.text]);
      // Both hashes in the initial bounded-parallel lookup window were probed before the
      // stalled first body timed out.
      expect(matchSpy).toHaveBeenCalledTimes(2);
      expect(reads.calls).toEqual(['lists 0', 'lists 1']);
    } finally {
      matchSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('falls back to authoritative reads when a cache exception occurs under a reduced budget', async () => {
    const padLength = UTS_FEED_LIST_BODY_LIMIT - 256;
    const bigText = JSON.stringify({
      revoked_before: {},
      revoked_sids: ['x'.repeat(padLength)],
      revoked_kids: [],
      revoked_pat_ids: [],
      blocked_accounts: [],
    });
    const bigBytes = new Uint8Array(new TextEncoder().encode(bigText));
    const bigHash = await feedListHash(bigBytes);
    const smallText = JSON.stringify({ v: 1, entries: ['small-d'] });
    const smallHash = await feedListHash(new Uint8Array(new TextEncoder().encode(smallText)));
    expect(bigBytes.byteLength).toBeLessThanOrEqual(UTS_FEED_LIST_BODY_LIMIT);
    expect(FEED_LISTS_MAX_TOTAL_BYTES - bigBytes.byteLength).toBeLessThan(UTS_FEED_LIST_BODY_LIMIT);
    vi.useFakeTimers({ now: Date.now() });
    const matchSpy = vi.spyOn(caches.default, 'match').mockImplementation(async req => {
      const url = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
      if (url.endsWith(`/list/${bigHash}`)) return new Response(bigText);
      if (url.endsWith(`/list/${smallHash}`)) throw new Error('cache unavailable');
      return undefined;
    });
    const reads = batchReads([
      async hashes => ({
        status: 'ok',
        lists: hashes.map(hash =>
          hash === smallHash
            ? { status: 'ok' as const, list: smallText }
            : { status: 'ok' as const, list: bigText }
        ),
      }),
    ]);
    try {
      const result = await lists(reads.binding, [bigHash, smallHash]);
      expect(result.status).toBe('ok');
      if (result.status !== 'ok') throw new Error(result.status);
      const [first, second] = result.lists;
      if (first?.status !== 'ok' || second?.status !== 'ok') throw new Error('missing lists');
      expect(first.bytes.byteLength).toBe(bigBytes.byteLength);
      expect(new TextDecoder().decode(second.bytes)).toBe(smallText);
      expect(matchSpy).toHaveBeenCalledTimes(2);
      expect(reads.calls).toEqual(['list 0']);
      expect(reads.listCalls).toEqual([{ feed: 0, hash: smallHash }]);
    } finally {
      matchSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('still refuses an oversized batch of distinct zone-cache hits after authoritative fallback', async () => {
    const padLength = Math.floor(FEED_LISTS_MAX_TOTAL_BYTES / 4) + 1024;
    const textFor = (char: string) =>
      JSON.stringify({
        revoked_before: {},
        revoked_sids: [char.repeat(padLength)],
        revoked_kids: [],
        revoked_pat_ids: [],
        blocked_accounts: [],
      });
    const entries: Array<{ char: string; hash: string; text: string }> = [];
    for (const char of ['a', 'b', 'c', 'd']) {
      const text = textFor(char);
      entries.push({
        char,
        hash: await feedListHash(new Uint8Array(new TextEncoder().encode(text))),
        text,
      });
    }
    vi.useFakeTimers({ now: Date.now() });
    const matchSpy = vi.spyOn(caches.default, 'match').mockImplementation(async req => {
      const url = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
      const entry = entries.find(item => url.endsWith(`/list/${item.hash}`));
      return entry === undefined ? undefined : new Response(entry.text);
    });
    const reads = batchReads([
      async hashes => ({
        status: 'ok',
        lists: hashes.map(hash => ({
          status: 'ok' as const,
          list: entries.find(entry => entry.hash === hash)?.text ?? '',
        })),
      }),
    ]);
    try {
      expect(
        await lists(
          reads.binding,
          entries.map(entry => entry.hash)
        )
      ).toEqual({
        status: 'too_large',
      });
      expect(reads.calls).toEqual(['list 0']);
      expect(reads.listCalls).toEqual([{ feed: 0, hash: entries[3]?.hash }]);
    } finally {
      matchSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('logs one structured event when a batch fill throws unexpectedly', async () => {
    const entries = [
      await listEntry('fill-fail-0', 'g-fill-fail-0'),
      await listEntry('fill-fail-1', 'g-fill-fail-1'),
    ];
    const served = new Map(entries.map(entry => [entry.hash, entry.text]));
    const reads = batchReads([
      async hashes => ({
        status: 'ok',
        lists: hashes.map(hash => ({ status: 'ok', list: served.get(hash) ?? '' })),
      }),
    ]);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        if (pending.length > 0) throw new Error('waitUntil failed');
        pending.push(promise);
      },
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext;
    const hashes = entries.map(entry => entry.hash);
    expect(await serveLists(reads.binding, config, hashes, ctx)).toEqual({
      status: 'unavailable',
    });
    const logged = errorSpy.mock.calls.map(call => String(call[0]));
    expect(logged.filter(line => line.includes('uts_feed.lists.fill_failed'))).toHaveLength(1);
    expect(logged.join('\n')).not.toContain(hashes[0]!);
    expect(logged.join('\n')).not.toContain(hashes[1]!);
  });
});

describe('combined head and list', () => {
  it('asks for the list beside the head on a miss, verifies it, and caches it for serveList', async () => {
    const reads = feedReads([okHeadWithList('head-0')], [okList]);
    const ctx = createExecutionContext();
    const read = await serveHead(reads.binding, config, ctx, undefined, { list: true });
    await waitOnExecutionContext(ctx);
    if (read.status !== 'ok') throw new Error(read.status);
    expect(read.listHash).toBe(listHash);
    if (read.listBytes === undefined) throw new Error('no combined list');
    expect(new TextDecoder().decode(read.listBytes)).toBe(LIST);
    expect(reads.calls).toEqual(['head 0']);
    // The verified list was cached in the isolate: reading it by hash needs no list call.
    expect(await list(reads.binding, listHash)).toMatchObject({ status: 'ok' });
    expect(reads.calls).toEqual(['head 0']);
  });

  it('drops a combined list whose bytes do not hash to the head, and reads the list separately', async () => {
    const reads = feedReads([okHeadWithList('head-0', nowSeconds(), '{"other":true}')], [okList]);
    const ctx = createExecutionContext();
    const read = await serveHead(reads.binding, config, ctx, undefined, { list: true });
    await waitOnExecutionContext(ctx);
    if (read.status !== 'ok') throw new Error(read.status);
    expect(read.listBytes).toBeUndefined();
    const served = await list(reads.binding, listHash);
    if (served.status !== 'ok') throw new Error(served.status);
    expect(new TextDecoder().decode(served.bytes)).toBe(LIST);
    expect(reads.calls).toEqual(['head 0', 'list 0']);
  });

  /** A key-set answer with signer 0 and feed 0 read now, as the bootstrap route tests build. */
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

  async function bootstrap(reads: FeedReadsBinding) {
    const ctx = createExecutionContext();
    const env: Env = {
      UTS_ENVIRONMENT: 'development',
      UTS_MINT: { signerKeys: async () => keySetAnswer() },
      UTS_FEED_READS: reads,
      CF_VERSION_METADATA: VERSION,
    };
    const read = await serveBootstrap(env, config, ctx);
    await waitOnExecutionContext(ctx);
    return read;
  }

  const rpcKey = '0123456789abcdef0123456789abcdef';
  const sid = '00000000-0000-4000-8000-000000000001';

  function pairwiseRpcFixture(key?: string) {
    const signerKeys = vi.fn<SignerKeysBinding['signerKeys']>(async () => keySetAnswer());
    const head = vi.fn<FeedReadsBinding['head']>(async () => okHead('proof-head')());
    const list = vi.fn<FeedReadsBinding['list']>(async (_feed, hash) => okList(hash));
    const lists = vi.fn<FeedReadsBinding['lists']>(async (_feed, hashes) => ({
      status: 'ok',
      lists: hashes.map(hash =>
        hash === listHash ? { status: 'ok' as const, list: LIST } : { status: 'not_found' as const }
      ),
    }));
    const status = vi.fn<WidgetGrantReadsBinding['status']>(async () => ({
      status: 'ok',
      revoked: [sid],
    }));
    const env: Env = {
      UTS_ENVIRONMENT: 'development',
      ...(key === undefined ? {} : { UTS_FEED_RPC_HMAC_KEY: key }),
      UTS_MINT: { signerKeys },
      UTS_FEED_READS: { head, list, lists },
      UTS_WIDGET_GRANTS: { status },
      CF_VERSION_METADATA: VERSION,
    };
    const ctx = Object.assign(createExecutionContext(), { props: { caller: 'notifications' } });
    return { env, ctx, reader: new FeedReader(ctx, env), signerKeys, head, list, lists, status };
  }

  it.each(['configured', 'absent'])(
    'preserves the bootstrap and widget reads with a %s feed RPC key',
    async mode => {
      const key = mode === 'configured' ? rpcKey : undefined;
      const fixture = pairwiseRpcFixture(key);
      const read = await serveBootstrap(fixture.env, readConfig(fixture.env), fixture.ctx);
      if (read.status !== 'ok') throw new Error(read.status);
      expect(new TextDecoder().decode(read.list)).toBe(LIST);
      expect(await fixture.reader.widgetRevocations([sid], { held: true })).toEqual({
        status: 'ok',
        revoked: [sid],
      });
      await waitOnExecutionContext(fixture.ctx);

      async function check(
        operation: FeedRpcOperation,
        calls: readonly unknown[][],
        legacyArgs: readonly unknown[]
      ) {
        if (key === undefined) {
          expect(calls).toEqual([legacyArgs]);
        } else {
          expect(calls).toHaveLength(1);
          const args = calls[0] ?? [];
          expect(args.slice(0, -1)).toEqual(legacyArgs);
          expect(
            await verifyFeedRpcProof(
              [key],
              {
                ...operation,
                environment: 'development',
                caller: 'uts-feed-local',
              },
              args.at(-1)
            )
          ).toBe(true);
        }
      }

      await check({ entrypoint: 'SignerKeys', method: 'jwks' }, fixture.signerKeys.mock.calls, [
        { feeds: true, oidcAlgs: true },
      ]);
      await check({ entrypoint: 'FeedReads', method: 'head' }, fixture.head.mock.calls, [
        0,
        { list: true },
      ]);
      await check({ entrypoint: 'FeedReads', method: 'list' }, fixture.list.mock.calls, [
        0,
        listHash,
      ]);
      await check({ entrypoint: 'WidgetGrantReads', method: 'status' }, fixture.status.mock.calls, [
        [sid],
        { held: true },
      ]);
    }
  );

  it('mints another proof when a later widget read crosses the acceptance window', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(210_000);
    const fixture = pairwiseRpcFixture(rpcKey);
    const target = {
      entrypoint: 'WidgetGrantReads',
      method: 'status',
      environment: 'development',
      caller: 'uts-feed-local',
    } as const;
    expect(await fixture.reader.widgetRevocations([sid])).toEqual({ status: 'ok', revoked: [sid] });
    const first = fixture.status.mock.calls[0]?.[2];
    clock.mockReturnValue(270_000);
    expect(await fixture.reader.widgetRevocations([sid])).toEqual({ status: 'ok', revoked: [sid] });
    const next = fixture.status.mock.calls[1]?.[2];
    expect(await verifyFeedRpcProof([rpcKey], target, first)).toBe(false);
    expect(await verifyFeedRpcProof([rpcKey], target, first, 210_000)).toBe(true);
    expect(await verifyFeedRpcProof([rpcKey], target, next)).toBe(true);
    await waitOnExecutionContext(fixture.ctx);
  });

  it('answers unavailable without contacting the mint Worker when the feed RPC key is malformed', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const badValue = 'fixture-bad-key';
    const fixture = pairwiseRpcFixture(badValue);
    const config = readConfig(fixture.env);
    expect(await fixture.reader.jwks()).toMatchObject({ status: 'unavailable' });
    expect(await serveHead(fixture.env.UTS_FEED_READS, config, fixture.ctx)).toEqual({
      status: 'unavailable',
    });
    expect(await serveList(fixture.env.UTS_FEED_READS, config, listHash, fixture.ctx)).toEqual({
      status: 'unavailable',
    });
    expect(await fixture.reader.widgetRevocations([sid])).toMatchObject({
      status: 'unavailable',
    });
    expect(fixture.signerKeys).not.toHaveBeenCalled();
    expect(fixture.head).not.toHaveBeenCalled();
    expect(fixture.list).not.toHaveBeenCalled();
    expect(fixture.status).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'uts_feed.feed_rpc.misconfigured_key',
        name: 'UTS_FEED_RPC_HMAC_KEY',
        length: badValue.length,
      })
    );
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining(badValue));
    await waitOnExecutionContext(fixture.ctx);
  });

  it('answers a cold bootstrap from the combined head and list, with no list round trip', async () => {
    const reads = feedReads([okHeadWithList('head-0')], [okList]);
    const read = await bootstrap(reads.binding);
    if (read.status !== 'ok') throw new Error(read.status);
    expect(new TextDecoder().decode(read.list)).toBe(LIST);
    expect(reads.calls).toEqual(['head 0']);
  });

  it('falls back to a separate list read when the head carries no list (an older mint Worker)', async () => {
    const reads = feedReads([okHead('head-0')], [okList]);
    const read = await bootstrap(reads.binding);
    if (read.status !== 'ok') throw new Error(read.status);
    expect(new TextDecoder().decode(read.list)).toBe(LIST);
    expect(reads.calls).toEqual(['head 0', 'list 0']);
  });

  it('falls back to a separate list read when the combined list does not match the head hash', async () => {
    const reads = feedReads([okHeadWithList('head-0', nowSeconds(), '{"other":true}')], [okList]);
    const read = await bootstrap(reads.binding);
    if (read.status !== 'ok') throw new Error(read.status);
    expect(new TextDecoder().decode(read.list)).toBe(LIST);
    expect(reads.calls).toEqual(['head 0', 'list 0']);
  });

  it('answers a warm bootstrap head-only and reuses the held list, with no combined list request', async () => {
    // Prime the isolate list cache through a separate list read; the head cache stays cold.
    const prime = feedReads([], [okList]);
    expect(await list(prime.binding, listHash)).toMatchObject({ status: 'ok' });
    expect(hasHeldList()).toBe(true);
    const asked: Array<{ list?: boolean } | undefined> = [];
    const recording: Answer = async options => {
      asked.push(options);
      return {
        status: 'ok',
        head: jws('head-0', nowSeconds()),
        listHash,
        issuedAt: nowSeconds(),
        ...(options?.list === true ? { list: LIST } : {}),
      };
    };
    const reads = feedReads([recording], [okList]);
    const read = await bootstrap(reads.binding);
    if (read.status !== 'ok') throw new Error(read.status);
    expect(new TextDecoder().decode(read.list)).toBe(LIST);
    // Warm: no `{ list: true }` reaches the feed object, and no list call is made at all.
    expect(asked).toEqual([undefined]);
    expect(reads.calls).toEqual(['head 0']);
  });

  it('drops an oversized combined list by bytes (not chars) and falls back to serveList without pinning it', async () => {
    // 300,000 two-byte characters: under a 512 KiB char cap, over the 512 KiB byte cap.
    const oversized = 'é'.repeat(300_000);
    const oversizedHash = await feedListHash(new Uint8Array(new TextEncoder().encode(oversized)));
    const previousHash = listHash;
    listHash = oversizedHash;
    try {
      const bigHead: Answer = async options => ({
        status: 'ok',
        head: jws('head-0', nowSeconds()),
        listHash: oversizedHash,
        issuedAt: nowSeconds(),
        ...(options?.list === true ? { list: oversized } : {}),
      });
      const bigList = async (hash: string) =>
        hash === oversizedHash ? { status: 'ok', list: oversized } : { status: 'not_found' };
      const reads = feedReads([bigHead], [bigList]);
      const ctx = createExecutionContext();
      const read = await serveHead(reads.binding, config, ctx, undefined, { list: true });
      await waitOnExecutionContext(ctx);
      if (read.status !== 'ok') throw new Error(read.status);
      expect(read.listBytes).toBeUndefined();
      const served = await list(reads.binding, oversizedHash);
      if (served.status !== 'ok') throw new Error(served.status);
      expect(served.bytes.byteLength).toBeGreaterThan(512 * 1024);
      expect(new TextDecoder().decode(served.bytes)).toBe(oversized);
      expect(reads.calls).toEqual(['head 0', 'list 0']);
      // The oversized bytes were never pinned in the isolate list cache.
      expect(hasHeldList()).toBe(false);
    } finally {
      listHash = previousHash;
    }
  });
});

describe('inline held list beside a FeedReader head', () => {
  const OTHER_HASH = 'A'.repeat(43);

  function reader(reads: FeedReadsBinding) {
    const ctx = Object.assign(createExecutionContext(), { props: { caller: 'kilo-mcp' } });
    const feed = new FeedReader(ctx, {
      UTS_ENVIRONMENT: 'development',
      UTS_MINT: { signerKeys: async () => null },
      UTS_FEED_READS: reads,
      CF_VERSION_METADATA: VERSION,
    });
    return { ctx, feed };
  }

  it('answers the exact legacy head-only shape when no held hash is asked', async () => {
    const reads = feedReads([okHead()], [okList]);
    const { ctx, feed } = reader(reads.binding);
    const answer = await readerHead(feed);
    expect(Object.keys(answer).sort()).toEqual(['head', 'status']);
    expect(reads.calls).toEqual(['head 0']);
    await waitOnExecutionContext(ctx);
  });

  async function readerHead(feed: FeedReader) {
    const answer = await feed.head();
    if (answer.status !== 'ok') throw new Error(answer.status);
    return answer;
  }

  it('carries the L1 list inline when the held hash differs, with no list read', async () => {
    const reads = feedReads([okHead()], [okList]);
    const { ctx, feed } = reader(reads.binding);
    // Priming through a list read is what puts the verified bytes in the isolate L1.
    expect(await feed.list(listHash)).toMatchObject({ status: 'ok' });
    const answer = await feed.head({ heldListHash: OTHER_HASH });
    if (answer.status !== 'ok') throw new Error(answer.status);
    if (answer.list === undefined) throw new Error('no inline list');
    expect(new TextDecoder().decode(answer.list)).toBe(LIST);
    expect(reads.calls).toEqual(['list 0', 'head 0']);
    await waitOnExecutionContext(ctx);
  });

  it('omits the inline list when the held hash is the head list hash', async () => {
    const reads = feedReads([okHead()], [okList]);
    const { ctx, feed } = reader(reads.binding);
    expect(await feed.list(listHash)).toMatchObject({ status: 'ok' });
    const answer = await feed.head({ heldListHash: listHash });
    if (answer.status !== 'ok') throw new Error(answer.status);
    expect(Object.keys(answer).sort()).toEqual(['head', 'status']);
    expect(reads.calls).toEqual(['list 0', 'head 0']);
    await waitOnExecutionContext(ctx);
  });

  it('omits the inline list and reads no list when the list is not held locally', async () => {
    const reads = feedReads([okHead()], [okList]);
    const { ctx, feed } = reader(reads.binding);
    const answer = await feed.head({ heldListHash: OTHER_HASH });
    if (answer.status !== 'ok') throw new Error(answer.status);
    expect(Object.keys(answer).sort()).toEqual(['head', 'status']);
    expect(reads.calls).toEqual(['head 0']);
    await waitOnExecutionContext(ctx);
  });

  it('answers head-only for a malformed held hash even when the list is held', async () => {
    const reads = feedReads([okHead()], [okList]);
    const { ctx, feed } = reader(reads.binding);
    expect(await feed.list(listHash)).toMatchObject({ status: 'ok' });
    const answer = await feed.head({ heldListHash: 'not-a-hash' });
    if (answer.status !== 'ok') throw new Error(answer.status);
    expect(Object.keys(answer).sort()).toEqual(['head', 'status']);
    await waitOnExecutionContext(ctx);
  });

  it('selects inline bytes from the head read, the L1, and never past the cap', async () => {
    const headRead = (listBytes: Uint8Array<ArrayBuffer>): HeadRead => ({
      status: 'ok',
      head: 'a.b.c',
      listHash,
      issuedAt: nowSeconds(),
      listBytes,
    });
    const atCap = new Uint8Array(HTTPS_MAX_HELD_LIST_BYTES);
    const overCap = new Uint8Array(HTTPS_MAX_HELD_LIST_BYTES + 1);
    // Bytes the head read brought ride along when the held hash differs, at the cap exactly.
    expect(inlineHeldListBytes(config, headRead(atCap), OTHER_HASH)).toBe(atCap);
    // Nothing rides when nothing was asked, the hash matches, or the bytes pass the cap.
    expect(inlineHeldListBytes(config, headRead(atCap), undefined)).toBeUndefined();
    expect(inlineHeldListBytes(config, headRead(atCap), listHash)).toBeUndefined();
    expect(inlineHeldListBytes(config, headRead(overCap), OTHER_HASH)).toBeUndefined();
    expect(inlineHeldListBytes(config, { status: 'unavailable' }, OTHER_HASH)).toBeUndefined();
    // Without head-read bytes the L1 copy answers, and an unknown hash answers nothing.
    expect(getHeldList(config, listHash)).toBeNull();
    const reads = feedReads([], [okList]);
    expect(await list(reads.binding, listHash)).toMatchObject({ status: 'ok' });
    const held = getHeldList(config, listHash);
    if (held === null) throw new Error('no held list');
    expect(new TextDecoder().decode(held)).toBe(LIST);
    expect(inlineHeldListBytes(config, headRead(overCap), OTHER_HASH)).toBeUndefined();
    const headOnly: HeadRead = {
      status: 'ok',
      head: 'a.b.c',
      listHash,
      issuedAt: nowSeconds(),
    };
    expect(inlineHeldListBytes(config, headOnly, OTHER_HASH)).toBe(held);
    expect(getHeldList(config, OTHER_HASH)).toBeNull();
  });
});

describe('routes', () => {
  const signerKeys: SignerKeysBinding = { signerKeys: async () => null };
  /** The HTTPS feed on, with the stand-in STS of `./sts` as its issuer. */
  const HTTPS_ON = { STS_URL: TEST_STS_ISSUER };

  beforeEach(async () => {
    resetFeedVerifier();
    await serveStsKeySet();
  });

  /** A GET with a valid STS token of the web app, the first workload the feed admits. */
  async function send(path: string, env: Env) {
    const ctx = createExecutionContext();
    const request = new Request(`http://localhost:8801${path}`, {
      headers: { Authorization: `Bearer ${await stsToken()}` },
    });
    const response = await handleRequest(request, env, ctx);
    await waitOnExecutionContext(ctx);
    return response;
  }

  async function get(path: string, reads: FeedReadsBinding, environment = 'development') {
    return await send(path, {
      UTS_ENVIRONMENT: environment,
      UTS_MINT: signerKeys,
      UTS_FEED_READS: reads,
      CF_VERSION_METADATA: VERSION,
      ...(environment === 'development' ? HTTPS_ON : {}),
    });
  }

  it('serve the head and the list over HTTPS in development', async () => {
    const reads = feedReads([okHead('abc')], [okList]).binding;
    const headResponse = await get('/revocation/head', reads);
    expect(headResponse.status).toBe(200);
    expect(headResponse.headers.get('Content-Type')).toBe('application/jwt');
    expect(await headResponse.text()).toEqual(named('abc'));
    const listResponse = await get(`/revocation/list/${listHash}`, reads);
    expect(listResponse.status).toBe(200);
    expect(await listResponse.text()).toBe(LIST);
    expect((await get('/revocation/list/x', reads)).status).toBe(404);
  });

  it('serve a batched list read over HTTPS as NDJSON with one line per hash', async () => {
    const reads = feedReads([okHead()], [okList, okList]);
    const missing = 'B'.repeat(43);
    const response = await get(`/revocation/lists?hashes=${listHash},${missing}`, reads.binding);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('application/x-ndjson');
    expect(await response.text()).toBe(`${LIST}\nnull`);
    // Both hashes are resolved together, feed 0 answering the known list and not holding the other.
    expect(reads.calls).toContain('lists 0');
    expect((await get('/revocation/lists?hashes=not-a-hash', reads.binding)).status).toBe(404);
    expect((await get('/revocation/lists', reads.binding)).status).toBe(404);
    const down = await get(
      `/revocation/lists?hashes=${'C'.repeat(43)}`,
      feedReads([failing, failing]).binding
    );
    expect(down.status).toBe(503);
    expect(down.headers.get('Retry-After')).toBe('5');
  });

  it('refuses an oversized batched list response with 413 before building it', async () => {
    const bigText = JSON.stringify({
      revoked_before: {},
      revoked_sids: ['route-overflow-'.repeat(200_000)],
      revoked_kids: [],
      revoked_pat_ids: [],
      blocked_accounts: [],
    });
    const bigHash = await feedListHash(new Uint8Array(new TextEncoder().encode(bigText)));
    const calls: string[] = [];
    const reads: FeedReadsBinding = {
      head: async () => ({ status: 'unavailable' }),
      list: async (feed, hash) => {
        calls.push(`list ${feed}`);
        return hash === bigHash ? { status: 'ok', list: bigText } : { status: 'not_found' };
      },
      lists: async () => {
        throw new Error('single repeated hash uses the single-list RPC');
      },
    };
    const hashes = Array.from({ length: 16 }, () => bigHash).join(',');
    const response = await get(`/revocation/lists?hashes=${hashes}`, reads);
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'payload_too_large' });
    expect(calls).toEqual(['list 0']);
  });

  it('answer 503 with a 5-second wait when no object answers', async () => {
    const response = await get('/revocation/head', feedReads([failing, failing]).binding);
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('5');
  });

  it('answer 503 with Retry-After in production, where no STS issuer is set', async () => {
    const reads = feedReads([okHead()], [okList]);
    for (const path of [
      '/revocation/head',
      `/revocation/list/${listHash}`,
      `/revocation/lists?hashes=${listHash}`,
      '/revocation/bootstrap',
    ]) {
      const response = await get(path, reads.binding, 'production');
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('60');
    }
    expect(reads.calls).toEqual([]);
  });

  it('answer the bootstrap with the key set, the head and the list it covers', async () => {
    const signer = { signer: 0, status: 'ok', readAt: Date.now() };
    const kid = `uts-token-00-${'A'.repeat(43)}`;
    const keys = [{ kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(43), kid, alg: 'EdDSA', use: 'sig' }];
    const feedKeys = feedKeysOf(0);
    const answer = {
      status: 'answered',
      answer: {
        signers: Array.from({ length: 16 }, (_, index) =>
          index === 0 ? { ...signer, keys } : { signer: index, status: 'unavailable' }
        ),
        feeds: [
          { feed: 0, status: 'ok', readAt: Date.now(), keys: feedKeys },
          { feed: 1, status: 'unavailable' },
        ],
      },
    };
    const response = await send('/revocation/bootstrap', {
      UTS_ENVIRONMENT: 'development',
      UTS_MINT: { signerKeys: async () => answer },
      UTS_FEED_READS: feedReads([okHead('abc')], [okList]).binding,
      CF_VERSION_METADATA: VERSION,
      ...HTTPS_ON,
    });
    expect(response.status).toBe(200);
    const raw: unknown = await response.json();
    // The strict shape the earlier reader releases parse; the incomplete signers travel in the
    // response header alone, where every reader counts them.
    const body = UtsBootstrapWireSchema.parse(raw);
    expect(raw).not.toHaveProperty('incomplete_signers');
    expect(response.headers.get(UTS_JWKS_INCOMPLETE_SIGNERS_HEADER)).toBe(
      Array.from({ length: 15 }, (_, index) => index + 1).join(',')
    );
    expect(body.head).toEqual(named('abc'));
    expect(body.jwks).toEqual({ keys: [...keys, ...feedKeys] });
    // Signer 0 and feed 0 were read now and no other object has keys: both ages are 0.
    expect(body.key_ages).toEqual({ newest: 0, oldest: 0 });
    expect(response.headers.get('Age')).toBe('0');
    expect(response.headers.get('Kilo-Key-Set-Oldest-Age')).toBe('0');
    expect(await feedListHash(decodeBase64Url(body.list))).toBe(listHash);
  });

  it("keeps a held signer's oldest age in a bootstrap during that signer's outage", async () => {
    const now = Date.now();
    const keysOf = (signer: number) => {
      const x = `${String(signer).padStart(2, '0')}${'C'.repeat(41)}`;
      const kid = `uts-token-${String(signer).padStart(2, '0')}-${x}`;
      return [{ kty: 'OKP', crv: 'Ed25519', x, kid, alg: 'EdDSA', use: 'sig' }];
    };
    // Signer 3's object stopped answering an hour ago; its last good keys stand in.
    const answer = {
      status: 'answered',
      answer: {
        signers: Array.from({ length: 16 }, (_, signer) => ({
          signer,
          status: 'ok',
          keys: keysOf(signer),
          readAt: signer === 3 ? now - 3_600_000 : now,
        })),
        feeds: [
          { feed: 0, status: 'ok', readAt: now, keys: feedKeysOf(0) },
          { feed: 1, status: 'unavailable' },
        ],
      },
    };
    const response = await send('/revocation/bootstrap', {
      UTS_ENVIRONMENT: 'development',
      UTS_MINT: { signerKeys: async () => answer },
      UTS_FEED_READS: feedReads([okHead('abc')], [okList]).binding,
      CF_VERSION_METADATA: VERSION,
      ...HTTPS_ON,
    });
    const body = UtsBootstrapWireSchema.parse(await response.json());
    expect(body.key_ages.newest).toBeLessThanOrEqual(1);
    expect(body.key_ages.oldest).toBeGreaterThanOrEqual(3600);
    expect(body.key_ages.oldest).toBeLessThanOrEqual(3601);
    expect(response.headers.get('Kilo-Key-Set-Oldest-Age')).toBe(String(body.key_ages.oldest));
  });
});

/** A `FeedReader` for `caller` whose STS issuer is the stand-in in `./sts`. */
function stsReader(
  caller: string,
  id: string,
  widgetStatus?: (sids: readonly string[], options?: { held?: boolean }) => Promise<unknown>
) {
  const ctx = Object.assign(createExecutionContext(), { props: { caller } });
  const reader = new FeedReader(ctx, {
    UTS_ENVIRONMENT: 'development',
    STS_URL: TEST_STS_ISSUER,
    UTS_MINT: { signerKeys: async () => null },
    UTS_FEED_READS: feedReads([okHead()], [okList]).binding,
    ...(widgetStatus === undefined ? {} : { UTS_WIDGET_GRANTS: { status: widgetStatus } }),
    CF_VERSION_METADATA: { ...VERSION, id },
  });
  return { ctx, reader };
}

/**
 * Production `FeedReader` auth for `caller`: the env vars naming the production STS issuer and
 * a token of that issuer for `scope`, its key set served by the stand-in in `./sts`.
 */
async function productionAuth(caller: string, scope: string = UTS_FEED_READ_SCOPE) {
  const issuer = STS_ISSUERS.production;
  resetFeedVerifier();
  await serveStsKeySet({ issuer });
  const token = await stsToken({ workload: caller, scope, issuer, environment: 'production' });
  return { vars: { STS_URL: issuer }, token };
}

describe('FeedReader entrypoint', () => {
  const allowed = [...UTS_FEED_RPC_READERS, ...UTS_FEED_RPC_PRODUCTION_VERIFIER_ONLY_CALLERS];

  it.each([
    ...allowed.map(caller => ({ environment: 'production', caller })),
    { environment: 'development', caller: 'o11y' },
  ])('serves a well-formed $caller in $environment', async ({ environment, caller }) => {
    // Production requires the caller's STS token; development still admits a tokenless call.
    const auth = environment === 'production' ? await productionAuth(caller) : undefined;
    const ctx = Object.assign(createExecutionContext(), { props: { caller } });
    const reader = new FeedReader(ctx, {
      UTS_ENVIRONMENT: environment,
      ...auth?.vars,
      UTS_MINT: { signerKeys: async () => null },
      UTS_FEED_READS: feedReads([okHead()], [okList]).binding,
      CF_VERSION_METADATA: { ...VERSION, id: `reader-${environment}-${caller}` },
    });
    const head = await reader.head(undefined, auth?.token);
    expect(head).toMatchObject({ status: 'ok', head: named('headoffeed') });
    expect(await reader.list(listHash, auth?.token)).toMatchObject({ status: 'ok' });
    expect(await reader.lists([listHash], auth?.token)).toMatchObject({ status: 'ok' });
    await waitOnExecutionContext(ctx);
  });

  it('parses ctx.props once per admitted call and reuses the caller', async () => {
    let reads = 0;
    const props: { caller?: string } = {};
    Object.defineProperty(props, 'caller', {
      enumerable: true,
      get() {
        reads += 1;
        return 'session-ingest';
      },
    });
    const ctx = Object.assign(createExecutionContext(), { props });
    const reader = new FeedReader(ctx, {
      UTS_ENVIRONMENT: 'development',
      UTS_MINT: { signerKeys: async () => null },
      UTS_FEED_READS: feedReads([okHead()], [okList]).binding,
      CF_VERSION_METADATA: VERSION,
    });
    expect(await reader.head()).toMatchObject({ status: 'ok' });
    expect(reads).toBe(1);
    await waitOnExecutionContext(ctx);
  });

  it('answers lists() with one entry per requested hash and refuses a malformed batch', async () => {
    const reads = feedReads([okHead()], [okList, okList]);
    const ctx = Object.assign(createExecutionContext(), { props: { caller: 'session-ingest' } });
    const reader = new FeedReader(ctx, {
      UTS_ENVIRONMENT: 'development',
      UTS_MINT: { signerKeys: async () => null },
      UTS_FEED_READS: reads.binding,
      CF_VERSION_METADATA: VERSION,
    });
    const answer = await reader.lists([listHash, 'B'.repeat(43), 'not-a-hash']);
    if (answer.status !== 'ok') throw new Error(answer.status);
    expect(answer.lists).toHaveLength(3);
    const first = answer.lists[0];
    if (first?.status !== 'ok') throw new Error('known list not served');
    expect(new TextDecoder().decode(first.list)).toBe(LIST);
    expect(answer.lists[1]).toEqual({ status: 'not_found' });
    expect(answer.lists[2]).toEqual({ status: 'not_found' });
    expect(await reader.lists([])).toEqual({ status: 'refused' });
    expect(await reader.lists(Array.from({ length: 17 }, () => listHash))).toEqual({
      status: 'refused',
    });
    await waitOnExecutionContext(ctx);
  });

  it.each([
    { environment: 'production', caller: 'kilo-ai-attribution' },
    { environment: 'production', caller: 'sts' },
    { environment: 'development', caller: 'sts-local' },
    { environment: 'production', caller: 'internal-read-proxy' },
    { environment: 'development', caller: 'internal-read-proxy-local' },
  ])(
    'serves $caller its verifier methods in $environment but refuses widgetRevocations',
    async ({ environment, caller }) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const auth = environment === 'production' ? await productionAuth(caller) : undefined;
      const ctx = Object.assign(createExecutionContext(), { props: { caller } });
      const reader = new FeedReader(ctx, {
        UTS_ENVIRONMENT: environment,
        ...auth?.vars,
        UTS_MINT: { signerKeys: async () => null },
        UTS_FEED_READS: feedReads([okHead()], [okList]).binding,
        CF_VERSION_METADATA: { ...VERSION, id: `reader-limited-${environment}-${caller}` },
      });
      expect(await reader.head(undefined, auth?.token)).toMatchObject({ status: 'ok' });
      expect(await reader.lists([listHash], auth?.token)).toMatchObject({ status: 'ok' });
      expect(
        await reader.widgetRevocations(
          ['00000000-0000-4000-8000-000000000001'],
          undefined,
          auth?.token
        )
      ).toEqual({
        status: 'refused',
      });
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'uts_feed.reader.refused',
          method: 'widgetRevocations',
          caller,
        })
      );
      await waitOnExecutionContext(ctx);
    }
  );

  it('refuses internal-read-proxy in development', async () => {
    const ctx = Object.assign(createExecutionContext(), {
      props: { caller: 'internal-read-proxy' },
    });
    const reader = new FeedReader(ctx, {
      UTS_ENVIRONMENT: 'development',
      UTS_MINT: { signerKeys: async () => null },
      UTS_FEED_READS: feedReads([okHead()], [okList]).binding,
      CF_VERSION_METADATA: { ...VERSION, id: 'reader-irp-refused-development' },
    });
    expect(await reader.head()).toEqual({ status: 'refused' });
    await waitOnExecutionContext(ctx);
  });

  it('asks the widget-grant store for held grants only when its caller does', async () => {
    const status = vi.fn(async (_sids: readonly string[], options?: { held?: boolean }) => ({
      status: 'ok',
      revoked: [],
      ...(options?.held === true ? { held: ['00000000-0000-4000-8000-000000000002'] } : {}),
    }));
    const ctx = Object.assign(createExecutionContext(), { props: { caller: 'notifications' } });
    const reader = new FeedReader(ctx, {
      UTS_ENVIRONMENT: 'development',
      UTS_MINT: { signerKeys: async () => null },
      UTS_FEED_READS: feedReads([okHead()], [okList]).binding,
      UTS_WIDGET_GRANTS: { status },
      CF_VERSION_METADATA: VERSION,
    });
    const sid = '00000000-0000-4000-8000-000000000001';
    expect(await reader.widgetRevocations([sid])).toEqual({ status: 'ok', revoked: [] });
    expect(status).toHaveBeenLastCalledWith([sid], undefined);
    expect(await reader.widgetRevocations([sid], { held: true })).toEqual({
      status: 'ok',
      revoked: [],
      held: ['00000000-0000-4000-8000-000000000002'],
    });
    expect(status).toHaveBeenLastCalledWith([sid], { held: true });
    await waitOnExecutionContext(ctx);
  });

  it('disposes the widget-grant result once it holds the validated copy', async () => {
    const dispose = vi.fn();
    const status = vi.fn(async () => ({
      status: 'ok',
      revoked: [],
      [Symbol.dispose]: dispose,
    }));
    const ctx = Object.assign(createExecutionContext(), { props: { caller: 'notifications' } });
    const reader = new FeedReader(ctx, {
      UTS_ENVIRONMENT: 'development',
      UTS_MINT: { signerKeys: async () => null },
      UTS_FEED_READS: feedReads([okHead()], [okList]).binding,
      UTS_WIDGET_GRANTS: { status },
      CF_VERSION_METADATA: VERSION,
    });
    expect(await reader.widgetRevocations(['00000000-0000-4000-8000-000000000001'])).toEqual({
      status: 'ok',
      revoked: [],
    });
    expect(dispose).toHaveBeenCalledOnce();
    await waitOnExecutionContext(ctx);
  });

  it('disposes a malformed widget-grant result and answers unavailable', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const dispose = vi.fn();
    const status = vi.fn(async () => ({
      status: 'ok',
      revoked: 'not-an-array',
      [Symbol.dispose]: dispose,
    }));
    const ctx = Object.assign(createExecutionContext(), { props: { caller: 'notifications' } });
    const reader = new FeedReader(ctx, {
      UTS_ENVIRONMENT: 'development',
      UTS_MINT: { signerKeys: async () => null },
      UTS_FEED_READS: feedReads([okHead()], [okList]).binding,
      UTS_WIDGET_GRANTS: { status },
      CF_VERSION_METADATA: VERSION,
    });
    expect(await reader.widgetRevocations(['00000000-0000-4000-8000-000000000001'])).toEqual({
      status: 'unavailable',
      retryAfterSeconds: 5,
    });
    expect(dispose).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledWith(
      JSON.stringify({ event: 'uts_feed.widget_revocations.invalid_answer' })
    );
    await waitOnExecutionContext(ctx);
  });

  it('normalizes the mint plain unavailable without logging an invalid answer', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const dispose = vi.fn();
    const status = vi.fn(async () => ({
      status: 'unavailable',
      [Symbol.dispose]: dispose,
    }));
    const ctx = Object.assign(createExecutionContext(), { props: { caller: 'notifications' } });
    const reader = new FeedReader(ctx, {
      UTS_ENVIRONMENT: 'development',
      UTS_MINT: { signerKeys: async () => null },
      UTS_FEED_READS: feedReads([okHead()], [okList]).binding,
      UTS_WIDGET_GRANTS: { status },
      CF_VERSION_METADATA: VERSION,
    });
    expect(await reader.widgetRevocations(['00000000-0000-4000-8000-000000000001'])).toEqual({
      status: 'unavailable',
      retryAfterSeconds: 5,
    });
    expect(dispose).toHaveBeenCalledOnce();
    expect(error).not.toHaveBeenCalledWith(
      JSON.stringify({ event: 'uts_feed.widget_revocations.invalid_answer' })
    );
    expect(error).not.toHaveBeenCalled();
    await waitOnExecutionContext(ctx);
  });

  it('gives up a stalled widget-grant read after the guard and disposes a late result', async () => {
    vi.useFakeTimers({ now: Date.now() });
    try {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const late = Promise.withResolvers<unknown>();
      const dispose = vi.fn();
      const status = vi.fn(async () => await late.promise);
      const ctx = Object.assign(createExecutionContext(), {
        props: { caller: 'notifications' },
      });
      const reader = new FeedReader(ctx, {
        UTS_ENVIRONMENT: 'development',
        UTS_MINT: { signerKeys: async () => null },
        UTS_FEED_READS: feedReads([okHead()], [okList]).binding,
        UTS_WIDGET_GRANTS: { status },
        CF_VERSION_METADATA: VERSION,
      });
      const pending = reader.widgetRevocations(['00000000-0000-4000-8000-000000000001']);
      await vi.advanceTimersByTimeAsync(WIDGET_READ_GUARD_MS);
      expect(await pending).toEqual({ status: 'unavailable', retryAfterSeconds: 5 });
      expect(error).toHaveBeenCalledWith(
        JSON.stringify({ event: 'uts_feed.widget_revocations.timed_out' })
      );
      late.resolve({ status: 'ok', revoked: [], [Symbol.dispose]: dispose });
      await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { caller: 'notifications', answer: { status: 'ok', revoked: [] } },
    { caller: 'session-sync', answer: { status: 'refused' } },
  ])('serves production widgetRevocations to $caller only if it reads them', async args => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const auth = await productionAuth(args.caller, UTS_FEED_WIDGET_SCOPE);
    const status = vi.fn(async () => ({ status: 'ok', revoked: [] }));
    const ctx = Object.assign(createExecutionContext(), { props: { caller: args.caller } });
    const reader = new FeedReader(ctx, {
      UTS_ENVIRONMENT: 'production',
      ...auth.vars,
      UTS_MINT: { signerKeys: async () => null },
      UTS_FEED_READS: feedReads([okHead()], [okList]).binding,
      UTS_WIDGET_GRANTS: { status },
      CF_VERSION_METADATA: { ...VERSION, id: `reader-widget-${args.caller}` },
    });
    expect(
      await reader.widgetRevocations(
        ['00000000-0000-4000-8000-000000000001'],
        undefined,
        auth.token
      )
    ).toEqual(args.answer);
    expect(status).toHaveBeenCalledTimes(args.answer.status === 'ok' ? 1 : 0);
    await waitOnExecutionContext(ctx);
  });

  it.each([
    'o11y',
    'web',
    'ai-gateway',
    'ai-attribution',
    'session-sync-local',
    'sts-local',
    'internal-read-proxy-local',
    'constructor',
  ])('refuses production caller %s on every method before reading', async caller => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const objects = feedReads([okHead()], [okList]);
    const signerKeys = vi.fn(async () => null);
    const ctx = Object.assign(createExecutionContext(), { props: { caller } });
    const reader = new FeedReader(ctx, {
      UTS_ENVIRONMENT: 'production',
      UTS_MINT: { signerKeys },
      UTS_FEED_READS: objects.binding,
      CF_VERSION_METADATA: { ...VERSION, id: `reader-refused-${caller}` },
    });
    for (const method of ['jwks', 'head', 'list', 'lists', 'bootstrap'] as const) {
      const answer =
        method === 'list'
          ? await reader.list(listHash)
          : method === 'lists'
            ? await reader.lists([listHash])
            : await reader[method]();
      expect(answer).toEqual({ status: 'refused' });
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({ event: 'uts_feed.reader.refused', method, caller })
      );
    }
    expect(signerKeys).not.toHaveBeenCalled();
    expect(objects.calls).toEqual([]);
    await waitOnExecutionContext(ctx);
  });

  it('admits a valid STS token whose workload matches the caller, per required scope', async () => {
    resetFeedVerifier();
    await serveStsKeySet();
    const status = vi.fn(async () => ({ status: 'ok', revoked: [] }));
    const { ctx, reader } = stsReader('notifications', 'reader-sts-valid', status);
    const readToken = await stsToken({ workload: 'notifications', scope: UTS_FEED_READ_SCOPE });
    expect(await reader.head(undefined, readToken)).toMatchObject({ status: 'ok' });
    const widgetToken = await stsToken({
      workload: 'notifications',
      scope: UTS_FEED_WIDGET_SCOPE,
    });
    expect(
      await reader.widgetRevocations(
        ['00000000-0000-4000-8000-000000000001'],
        undefined,
        widgetToken
      )
    ).toEqual({ status: 'ok', revoked: [] });
    expect(status).toHaveBeenCalledOnce();
    await waitOnExecutionContext(ctx);
  });

  it('refuses a valid STS token whose workload differs from props.caller', async () => {
    resetFeedVerifier();
    await serveStsKeySet();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { ctx, reader } = stsReader('notifications', 'reader-sts-mismatch');
    const token = await stsToken({ workload: 'web', scope: UTS_FEED_READ_SCOPE });
    expect(await reader.head(undefined, token)).toEqual({ status: 'refused' });
    await waitOnExecutionContext(ctx);
  });

  it('refuses widgetRevocations for a token missing the widget scope', async () => {
    resetFeedVerifier();
    await serveStsKeySet();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const status = vi.fn(async () => ({ status: 'ok', revoked: [] }));
    const { ctx, reader } = stsReader('notifications', 'reader-sts-widget-scope', status);
    const token = await stsToken({ workload: 'notifications', scope: UTS_FEED_READ_SCOPE });
    expect(
      await reader.widgetRevocations(['00000000-0000-4000-8000-000000000001'], undefined, token)
    ).toEqual({ status: 'refused' });
    expect(status).not.toHaveBeenCalled();
    await waitOnExecutionContext(ctx);
  });

  it('refuses a tokenless call in production on every method before reading', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const objects = feedReads([okHead()], [okList]);
    const signerKeys = vi.fn(async () => null);
    const widgetStatus = vi.fn(async () => ({ status: 'ok' as const, revoked: [] }));
    const ctx = Object.assign(createExecutionContext(), { props: { caller: 'notifications' } });
    const reader = new FeedReader(ctx, {
      UTS_ENVIRONMENT: 'production',
      STS_URL: STS_ISSUERS.production,
      UTS_MINT: { signerKeys },
      UTS_FEED_READS: objects.binding,
      UTS_WIDGET_GRANTS: { status: widgetStatus },
      CF_VERSION_METADATA: { ...VERSION, id: 'reader-tokenless-production' },
    });
    expect(await reader.jwks()).toEqual({ status: 'refused' });
    expect(await reader.head()).toEqual({ status: 'refused' });
    expect(await reader.list(listHash)).toEqual({ status: 'refused' });
    expect(await reader.lists([listHash])).toEqual({ status: 'refused' });
    expect(await reader.bootstrap()).toEqual({ status: 'refused' });
    expect(await reader.widgetRevocations(['00000000-0000-4000-8000-000000000001'])).toEqual({
      status: 'refused',
    });
    for (const method of ['jwks', 'head', 'list', 'lists', 'bootstrap', 'widgetRevocations']) {
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'uts_feed.reader.auth_refused',
          method,
          caller: 'notifications',
          reason: 'missing_token',
        })
      );
    }
    expect(signerKeys).not.toHaveBeenCalled();
    expect(objects.calls).toEqual([]);
    expect(widgetStatus).not.toHaveBeenCalled();
    await waitOnExecutionContext(ctx);
  });

  it('admits a production sts self-minted token for its verifier reads', async () => {
    const auth = await productionAuth('sts');
    const ctx = Object.assign(createExecutionContext(), { props: { caller: 'sts' } });
    const reader = new FeedReader(ctx, {
      UTS_ENVIRONMENT: 'production',
      ...auth.vars,
      UTS_MINT: { signerKeys: async () => null },
      UTS_FEED_READS: feedReads([okHead()], [okList]).binding,
      CF_VERSION_METADATA: { ...VERSION, id: 'reader-sts-production' },
    });
    expect(await reader.head(undefined, auth.token)).toMatchObject({ status: 'ok' });
    expect(await reader.list(listHash, auth.token)).toMatchObject({ status: 'ok' });
    await waitOnExecutionContext(ctx);
  });

  it('still admits a tokenless call outside production', async () => {
    const { ctx, reader } = stsReader('notifications', 'reader-sts-dev-tokenless');
    expect(await reader.head()).toMatchObject({ status: 'ok' });
    await waitOnExecutionContext(ctx);
  });

  /** A `FeedReader` for `caller` holding one answered signer key set, its mocks exposed. */
  function authedReader(caller: string, id: string) {
    const now = Date.now();
    const x = 'D'.repeat(43);
    const keys = [
      { kty: 'OKP', crv: 'Ed25519', x, kid: `uts-token-00-${x}`, alg: 'EdDSA', use: 'sig' },
    ];
    const answer = {
      status: 'answered',
      answer: {
        signers: Array.from({ length: 16 }, (_, signer) =>
          signer === 0
            ? { signer, status: 'ok', keys, readAt: now - 120_000 }
            : { signer, status: 'unavailable' }
        ),
        feeds: [
          { feed: 0, status: 'ok', readAt: now - 120_000, keys: feedKeysOf(0) },
          { feed: 1, status: 'unavailable' },
        ],
      },
    };
    const signerKeys = vi.fn(async () => answer);
    const objects = feedReads([okHead()], [okList]);
    const ctx = Object.assign(createExecutionContext(), { props: { caller } });
    const reader = new FeedReader(ctx, {
      UTS_ENVIRONMENT: 'development',
      STS_URL: TEST_STS_ISSUER,
      UTS_MINT: { signerKeys },
      UTS_FEED_READS: objects.binding,
      CF_VERSION_METADATA: { ...VERSION, id },
    });
    return { ctx, reader, signerKeys, objects };
  }

  it('admits a valid STS token on list, bootstrap and jwks as well as head', async () => {
    resetFeedVerifier();
    await serveStsKeySet();
    const { ctx, reader } = authedReader('notifications', 'reader-sts-valid-all');
    const token = await stsToken({ workload: 'notifications', scope: UTS_FEED_READ_SCOPE });
    expect(await reader.head(undefined, token)).toMatchObject({ status: 'ok' });
    expect(await reader.list(listHash, token)).toMatchObject({ status: 'ok' });
    expect(FeedReaderJwksSchema.parse(await reader.jwks(undefined, token))).toMatchObject({
      status: 'ok',
    });
    expect(FeedReaderBootstrapSchema.parse(await reader.bootstrap(undefined, token))).toMatchObject(
      { status: 'ok' }
    );
    await waitOnExecutionContext(ctx);
  });

  it('admits a valid STS token longer than the previous 8,192-character ceiling on every method', async () => {
    resetFeedVerifier();
    await serveStsKeySet();
    const { ctx, reader } = authedReader('notifications', 'reader-sts-long');
    const token = await stsToken({
      workload: 'notifications',
      scope: UTS_FEED_READ_SCOPE,
      padding: 8_000,
    });
    expect(token.length).toBeGreaterThan(8_192);
    expect(token.length).toBeLessThanOrEqual(MAX_AUTHORIZATION_LENGTH - 'Bearer '.length);
    expect(await reader.head(undefined, token)).toMatchObject({ status: 'ok' });
    expect(await reader.list(listHash, token)).toMatchObject({ status: 'ok' });
    expect(FeedReaderJwksSchema.parse(await reader.jwks(undefined, token))).toMatchObject({
      status: 'ok',
    });
    expect(FeedReaderBootstrapSchema.parse(await reader.bootstrap(undefined, token))).toMatchObject(
      { status: 'ok' }
    );
    await waitOnExecutionContext(ctx);
  });

  it('refuses an auth token one character above the STS length ceiling before any read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { ctx, reader, signerKeys, objects } = authedReader(
      'notifications',
      'reader-sts-over-ceiling'
    );
    const auth = 'x'.repeat(MAX_AUTHORIZATION_LENGTH - 'Bearer '.length + 1);
    expect(await reader.head(undefined, auth)).toEqual({ status: 'refused' });
    expect(await reader.list(listHash, auth)).toEqual({ status: 'refused' });
    expect(await reader.bootstrap(undefined, auth)).toEqual({ status: 'refused' });
    expect(await reader.jwks(undefined, auth)).toEqual({ status: 'refused' });
    for (const method of ['head', 'list', 'bootstrap', 'jwks']) {
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'uts_feed.reader.auth_refused',
          method,
          caller: 'notifications',
          reason: 'malformed_auth',
        })
      );
    }
    expect(signerKeys).not.toHaveBeenCalled();
    expect(objects.calls).toEqual([]);
    await waitOnExecutionContext(ctx);
  });

  it('refuses malformed auth (non-string and oversized) on every method and logs auth_refused', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { ctx, reader, signerKeys, objects } = authedReader(
      'notifications',
      'reader-sts-malformed'
    );
    for (const auth of [12_345, 'x'.repeat(MAX_AUTHORIZATION_LENGTH)] as const) {
      expect(await reader.head(undefined, auth)).toEqual({ status: 'refused' });
      expect(await reader.list(listHash, auth)).toEqual({ status: 'refused' });
      expect(await reader.bootstrap(undefined, auth)).toEqual({ status: 'refused' });
      expect(await reader.jwks(undefined, auth)).toEqual({ status: 'refused' });
    }
    for (const method of ['head', 'list', 'bootstrap', 'jwks']) {
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'uts_feed.reader.auth_refused',
          method,
          caller: 'notifications',
          reason: 'malformed_auth',
        })
      );
    }
    expect(signerKeys).not.toHaveBeenCalled();
    expect(objects.calls).toEqual([]);
    await waitOnExecutionContext(ctx);
  });

  it('refuses a token whose workload differs from props.caller on every method and logs workload_mismatch', async () => {
    resetFeedVerifier();
    await serveStsKeySet();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { ctx, reader, signerKeys, objects } = authedReader(
      'notifications',
      'reader-sts-mismatch-all'
    );
    const token = await stsToken({ workload: 'web', scope: UTS_FEED_READ_SCOPE });
    expect(await reader.head(undefined, token)).toEqual({ status: 'refused' });
    expect(await reader.list(listHash, token)).toEqual({ status: 'refused' });
    expect(await reader.bootstrap(undefined, token)).toEqual({ status: 'refused' });
    expect(await reader.jwks(undefined, token)).toEqual({ status: 'refused' });
    for (const method of ['head', 'list', 'bootstrap', 'jwks']) {
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'uts_feed.reader.auth_refused',
          method,
          caller: 'notifications',
          reason: 'workload_mismatch',
        })
      );
    }
    expect(signerKeys).not.toHaveBeenCalled();
    expect(objects.calls).toEqual([]);
    await waitOnExecutionContext(ctx);
  });

  it('refuses a token without the required scope on every method and logs token_refused', async () => {
    resetFeedVerifier();
    await serveStsKeySet();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { ctx, reader, signerKeys, objects } = authedReader(
      'notifications',
      'reader-sts-wrong-scope'
    );
    const token = await stsToken({
      workload: 'notifications',
      scope: UTS_FEED_WIDGET_SCOPE,
    });
    expect(await reader.head(undefined, token)).toEqual({ status: 'refused' });
    expect(await reader.list(listHash, token)).toEqual({ status: 'refused' });
    expect(await reader.bootstrap(undefined, token)).toEqual({ status: 'refused' });
    expect(await reader.jwks(undefined, token)).toEqual({ status: 'refused' });
    for (const method of ['head', 'list', 'bootstrap', 'jwks']) {
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'uts_feed.reader.auth_refused',
          method,
          caller: 'notifications',
          reason: 'token_refused',
        })
      );
    }
    expect(signerKeys).not.toHaveBeenCalled();
    expect(objects.calls).toEqual([]);
    await waitOnExecutionContext(ctx);
  });

  it('maps verifier unavailability (503-class, here no STS issuer) to retryable UNAVAILABLE on every method', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const signerKeys = vi.fn(async () => null);
    const objects = feedReads([okHead()], [okList]);
    const ctx = Object.assign(createExecutionContext(), { props: { caller: 'notifications' } });
    const reader = new FeedReader(ctx, {
      UTS_ENVIRONMENT: 'development',
      UTS_MINT: { signerKeys },
      UTS_FEED_READS: objects.binding,
      CF_VERSION_METADATA: { ...VERSION, id: 'reader-sts-unavailable' },
    });
    const unavailable = { status: 'unavailable', retryAfterSeconds: 5 };
    expect(await reader.head(undefined, 'well-formed-token')).toEqual(unavailable);
    expect(await reader.list(listHash, 'well-formed-token')).toEqual(unavailable);
    expect(await reader.bootstrap(undefined, 'well-formed-token')).toEqual(unavailable);
    expect(await reader.jwks(undefined, 'well-formed-token')).toEqual(unavailable);
    // Unavailability is not a refusal: no auth_refused line, and nothing was read.
    expect(JSON.stringify(warn.mock.calls)).not.toContain('uts_feed.reader.auth_refused');
    expect(signerKeys).not.toHaveBeenCalled();
    expect(objects.calls).toEqual([]);
    await waitOnExecutionContext(ctx);
  });

  it.each(['Session-Sync', 'session_sync', ' session-sync', 'a'.repeat(64)])(
    'refuses malformed caller %j on every method before reading',
    async caller => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const objects = feedReads([okHead()], [okList]);
      const signerKeys = vi.fn(async () => null);
      const ctx = Object.assign(createExecutionContext(), { props: { caller } });
      const reader = new FeedReader(ctx, {
        UTS_ENVIRONMENT: 'development',
        UTS_MINT: { signerKeys },
        UTS_FEED_READS: objects.binding,
        CF_VERSION_METADATA: { ...VERSION, id: `reader-malformed-${caller}` },
      });
      for (const method of ['jwks', 'head', 'list', 'lists', 'bootstrap'] as const) {
        const answer =
          method === 'list'
            ? await reader.list(listHash)
            : method === 'lists'
              ? await reader.lists([listHash])
              : await reader[method]();
        expect(answer).toEqual({ status: 'refused' });
        expect(warn).toHaveBeenCalledWith(
          JSON.stringify({ event: 'uts_feed.reader.refused', method })
        );
      }
      expect(signerKeys).not.toHaveBeenCalled();
      expect(objects.calls).toEqual([]);
      await waitOnExecutionContext(ctx);
    }
  );

  it('validates caller props with the canonical workload-name schema', () => {
    expect(CallerPropsSchema.shape.caller).toBe(WorkloadNameSchema);
  });

  it('refuses a binding without a caller', async () => {
    expect(await readers.PROPLESS_READER.head()).toEqual({ status: 'refused' });
    expect(await readers.PROPLESS_READER.bootstrap()).toEqual({ status: 'refused' });
    expect(await readers.PROPLESS_READER.list(listHash)).toEqual({ status: 'refused' });
    expect(await readers.PROPLESS_READER.jwks()).toEqual({ status: 'refused' });
  });

  it('answers a named caller, and unavailable with the 5-second wait when the feed cannot be read', async () => {
    expect(FeedReaderHeadSchema.parse(await readers.READER.head())).toEqual({
      status: 'unavailable',
      retryAfterSeconds: 5,
    });
    expect(FeedReaderBootstrapSchema.parse(await readers.READER.bootstrap())).toMatchObject({
      status: 'unavailable',
    });
    // The pool's feed Worker holds no signer keys, so its key set answers unavailable.
    expect(FeedReaderJwksSchema.parse(await readers.READER.jwks())).toEqual({
      status: 'unavailable',
      retryAfterSeconds: 10,
    });
  });

  it('answers jwks() with the held key set and its ages, and reads no feed object', async () => {
    const now = Date.now();
    const x = 'D'.repeat(43);
    const keys = [
      { kty: 'OKP', crv: 'Ed25519', x, kid: `uts-token-00-${x}`, alg: 'EdDSA', use: 'sig' },
    ];
    const feedKeys = feedKeysOf(0);
    const answer = {
      status: 'answered',
      answer: {
        signers: Array.from({ length: 16 }, (_, signer) =>
          signer === 0
            ? { signer, status: 'ok', keys, readAt: now - 120_000 }
            : { signer, status: 'unavailable' }
        ),
        feeds: [
          { feed: 0, status: 'ok', readAt: now - 120_000, keys: feedKeys },
          { feed: 1, status: 'unavailable' },
        ],
      },
    };
    const objects = feedReads([], []);
    const env: Env = {
      UTS_ENVIRONMENT: 'development',
      UTS_MINT: { signerKeys: async () => answer },
      UTS_FEED_READS: objects.binding,
      CF_VERSION_METADATA: VERSION,
    };
    const ctx = Object.assign(createExecutionContext(), { props: { caller: 'notifications' } });
    const reader = new FeedReader(ctx, env);
    const held = {
      status: 'ok',
      jwks: { keys: [...keys, ...feedKeys] },
      keyAges: { newest: 120, oldest: 120 },
    };
    // Called with no options, the answer keeps the pre-PR strict shape: signers 1–15 answered no
    // keys, and a verifier of the earlier release still parses it.
    const withoutOptions = FeedReaderJwksSchema.parse(await reader.jwks());
    expect(withoutOptions).toEqual(held);
    expect(Object.hasOwn(withoutOptions, 'incompleteSigners')).toBe(false);
    // Only a caller that asks for them is told which signers cannot be judged from this set.
    expect(FeedReaderJwksSchema.parse(await reader.jwks({ incompleteSigners: true }))).toEqual({
      ...held,
      incompleteSigners: Array.from({ length: 15 }, (_, signer) => signer + 1),
    });
    expect(objects.calls).toEqual([]);
    await waitOnExecutionContext(ctx);
  });

  it('answers bootstrap() with the incomplete signers only when its caller asks', async () => {
    const now = Date.now();
    const x = 'A'.repeat(43);
    const keys = [
      { kty: 'OKP', crv: 'Ed25519', x, kid: `uts-token-00-${x}`, alg: 'EdDSA', use: 'sig' },
    ];
    const answer = {
      status: 'answered',
      answer: {
        signers: Array.from({ length: 16 }, (_, signer) =>
          signer === 0
            ? { signer, status: 'ok', keys, readAt: now }
            : { signer, status: 'unavailable' }
        ),
        feeds: [
          { feed: 0, status: 'ok', readAt: now, keys: feedKeysOf(0) },
          { feed: 1, status: 'unavailable' },
        ],
      },
    };
    const env: Env = {
      UTS_ENVIRONMENT: 'development',
      UTS_MINT: { signerKeys: async () => answer },
      UTS_FEED_READS: feedReads([okHead('abc')], [okList]).binding,
      CF_VERSION_METADATA: VERSION,
    };
    const ctx = Object.assign(createExecutionContext(), { props: { caller: 'notifications' } });
    const reader = new FeedReader(ctx, env);
    const withoutOptions = FeedReaderBootstrapSchema.parse(await reader.bootstrap());
    expect(withoutOptions.status).toBe('ok');
    expect(Object.hasOwn(withoutOptions, 'incompleteSigners')).toBe(false);
    expect(
      FeedReaderBootstrapSchema.parse(await reader.bootstrap({ incompleteSigners: true }))
    ).toMatchObject({
      status: 'ok',
      incompleteSigners: Array.from({ length: 15 }, (_, signer) => signer + 1),
    });
    await waitOnExecutionContext(ctx);
  });

  it('answers jwks() unavailable, not a feed-keys-only set, when no signer key is held', async () => {
    const answer = {
      status: 'answered',
      answer: {
        signers: Array.from({ length: 16 }, (_, signer) => ({ signer, status: 'unavailable' })),
      },
    };
    const env: Env = {
      UTS_ENVIRONMENT: 'development',
      UTS_MINT: { signerKeys: async () => answer },
      UTS_FEED_READS: feedReads([], []).binding,
      CF_VERSION_METADATA: VERSION,
    };
    const ctx = createExecutionContext();
    expect(await readerJwks(env, ctx)).toEqual({ status: 'unavailable', retryAfterSeconds: 10 });
    await waitOnExecutionContext(ctx);
  });
});

describe('shard timeout logging', () => {
  it('logs a recovered head failover timeout at warn with the feed shard id', async () => {
    vi.useFakeTimers({ now: Date.now() });
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const reads = feedReads([() => new Promise(() => undefined), okHead('head-1')]);
      const pending = head(reads.binding);
      await vi.advanceTimersByTimeAsync(FEED_HEAD_HEDGE_DELAY_MS + FEED_HEAD_TIMEOUT_MS);
      expect(await pending).toMatchObject({ status: 'ok', head: named('head-1') });
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({ event: 'uts_feed.head.timed_out', feed: 0 })
      );
      expect(error).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs an unrecovered head timeout at error with the feed shard id for every failed shard', async () => {
    vi.useFakeTimers({ now: Date.now() });
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const stalled = () => new Promise(() => undefined);
      const reads = feedReads([stalled, stalled]);
      const pending = head(reads.binding);
      await vi.advanceTimersByTimeAsync(FEED_HEAD_HEDGE_DELAY_MS + FEED_HEAD_TIMEOUT_MS);
      expect(await pending).toEqual({ status: 'unavailable' });
      expect(warn).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(
        JSON.stringify({ event: 'uts_feed.head.timed_out', feed: 0 })
      );
      expect(error).toHaveBeenCalledWith(
        JSON.stringify({ event: 'uts_feed.head.timed_out', feed: 1 })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs a recovered single-list failover timeout at warn with the feed shard id', async () => {
    vi.useFakeTimers({ now: Date.now() });
    const matchSpy = vi.spyOn(caches.default, 'match').mockImplementation(async () => undefined);
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const reads = feedReads([], [() => new Promise(() => undefined), okList]);
      const pending = list(reads.binding, listHash);
      await vi.advanceTimersByTimeAsync(FEED_OBJECT_TIMEOUT_MS);
      expect(await pending).toMatchObject({ status: 'ok' });
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({ event: 'uts_feed.list.timed_out', feed: 0 })
      );
      expect(error).not.toHaveBeenCalled();
    } finally {
      matchSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('logs an unrecovered single-list timeout at error and failed shard reads with their feed shard id', async () => {
    vi.useFakeTimers({ now: Date.now() });
    const matchSpy = vi.spyOn(caches.default, 'match').mockImplementation(async () => undefined);
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const reads = feedReads([], [() => new Promise(() => undefined), () => failing()]);
      const pending = list(reads.binding, listHash);
      await vi.advanceTimersByTimeAsync(FEED_OBJECT_TIMEOUT_MS);
      expect(await pending).toEqual({ status: 'unavailable' });
      expect(warn).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'uts_feed.list.failed',
          error: 'Error: Durable Object overloaded',
          feed: 1,
        })
      );
      expect(error).toHaveBeenCalledWith(
        JSON.stringify({ event: 'uts_feed.list.timed_out', feed: 0 })
      );
    } finally {
      matchSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('includes the feed shard id on invalid_answer logs', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reads = feedReads([], [async () => ({ status: 'bogus' }), okList]);
    expect(await list(reads.binding, listHash)).toMatchObject({ status: 'ok' });
    expect(error).toHaveBeenCalledWith(
      JSON.stringify({ event: 'uts_feed.list.invalid_answer', feed: 0 })
    );
  });

  it('logs a recovered batched-list failover timeout at warn with the feed shard id', async () => {
    const entries = [
      await listEntry('batch-stalled', 'g-batch-stalled'),
      await listEntry('batch-secondary', 'g-batch-secondary'),
    ];
    const served = new Map(entries.map(entry => [entry.hash, entry.text]));
    vi.useFakeTimers({ now: Date.now() });
    const matchSpy = vi.spyOn(caches.default, 'match').mockImplementation(async () => undefined);
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const reads = batchReads([
        () => new Promise(() => undefined),
        async requested => ({
          status: 'ok',
          lists: requested.map(hash => ({
            status: 'ok' as const,
            list: served.get(hash) ?? '',
          })),
        }),
      ]);
      const pending = lists(
        reads.binding,
        entries.map(entry => entry.hash)
      );
      await vi.advanceTimersByTimeAsync(FEED_OBJECT_TIMEOUT_MS);
      expect(await pending).toMatchObject({ status: 'ok' });
      expect(reads.calls).toEqual(['lists 0', 'lists 1']);
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({ event: 'uts_feed.list.timed_out', feed: 0 })
      );
      expect(error).not.toHaveBeenCalled();
    } finally {
      matchSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('logs an unrecovered batched-list timeout at error with the feed shard id', async () => {
    const entries = [
      await listEntry('batch-lost-0', 'g-batch-lost-0'),
      await listEntry('batch-lost-1', 'g-batch-lost-1'),
    ];
    vi.useFakeTimers({ now: Date.now() });
    const matchSpy = vi.spyOn(caches.default, 'match').mockImplementation(async () => undefined);
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const stalled = () => new Promise(() => undefined);
      const reads = batchReads([stalled, stalled]);
      const pending = lists(
        reads.binding,
        entries.map(entry => entry.hash)
      );
      await vi.advanceTimersByTimeAsync(FEED_OBJECT_TIMEOUT_MS * 2);
      expect(await pending).toEqual({ status: 'unavailable' });
      expect(warn).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(
        JSON.stringify({ event: 'uts_feed.list.timed_out', feed: 0 })
      );
      expect(error).toHaveBeenCalledWith(
        JSON.stringify({ event: 'uts_feed.list.timed_out', feed: 1 })
      );
    } finally {
      matchSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
