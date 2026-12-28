import {
  FEED_HEAD_TYPE as CanonicalFeedHeadType,
  FEED_INLINE_LIST_MAX_BYTES as CanonicalFeedInlineListMaxBytes,
  FEED_SHARD_COUNT as CanonicalFeedShardCount,
} from '@kilocode/sts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FEED_FETCH_TIMEOUT_MS,
  FEED_HEAD_TYPE,
  FEED_MAX_HEAD_AGE_MS,
  FEED_MAX_FETCHED_HEAD_AGE_MS,
  FEED_MAX_FUTURE_MS,
  FEED_MAX_RETRY_MS,
  FEED_REFRESH_AFTER_MS,
  FEED_RETRY_MS,
  FEED_SHARD_COUNT,
  FEED_WAIT_AFTER_MS,
  createVerifier,
  orgMembershipRevocationKey,
  type VerifyResult,
} from '../src/index';
import { MAX_WAITERS_PER_DEPENDENCY, newCallScope } from '../src/flight';
import { importKeySet } from '../src/jwks';
import {
  FEED_INLINE_LIST_MAX_BYTES,
  createRevocationFeed,
  FeedHeadPayloadSchema,
  RevocationListWireSchema,
} from '../src/revocation';
import {
  SCOPE,
  UTS_FEED_KID,
  UTS_ISSUER,
  UTS_TOKEN_KID,
  bearer,
  createIssuer,
  drain,
  emptyList,
  encodeList,
  fakeFeed,
  freezeHeartbeats,
  gate,
  harness,
  listHash,
  nowSeconds,
  sign,
  utsClaims,
  type Harness,
} from './helpers';

// Design 5.6 and 7: request-driven revalidation of the revocation feed, the head and list checks,
// and the head-age limits.

let h: Harness;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-25T12:00:00Z'));
  h = await harness();
});

afterEach(() => {
  vi.useRealTimers();
});

function advance(ms: number): void {
  vi.setSystemTime(Date.now() + ms);
}

/**
 * Waits for the feed's async work without touching the fake Date clock: `vi.waitFor` advances
 * fake timers by its poll interval, which would blur the exact head-age boundary under test.
 */
async function waitForFeedCalls(expected: number): Promise<void> {
  for (let attempt = 0; attempt < 1_000 && h.feed.calls < expected; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  expect(h.feed.calls).toBe(expected);
}

/** A UTS access token living `lifetimeSeconds`, issued now. */
async function verify(lifetimeSeconds = 600): Promise<VerifyResult> {
  const token = await sign(h.uts, utsClaims({ exp: nowSeconds() + lifetimeSeconds }));
  return await h.verifier.verify(bearer(token), { issuer: 'uts', scope: SCOPE }, h.ctx);
}

const unavailable = {
  ok: false,
  status: 503,
  error: 'temporarily_unavailable',
  reason: 'feed_unavailable',
};

describe('request-driven revalidation', () => {
  // `waits`: whether the request waits for the fetch it starts (held open by a gate) or answers
  // from its copy while the fetch runs in the background under its waitUntil.
  it.each([
    ['a request inside 10 s of the last fetch uses the copy', FEED_REFRESH_AFTER_MS - 1, 1, false],
    [
      'a request 10 s after the last fetch answers at once and refreshes in the background',
      FEED_REFRESH_AFTER_MS,
      2,
      false,
    ],
    ['a request with a head at 30 s old waits for the refresh', FEED_WAIT_AFTER_MS, 2, true],
    ['a request with a head over 30 s old waits for the refresh', FEED_WAIT_AFTER_MS + 1, 2, true],
  ])('%s', async (_name, after, fetches, waits) => {
    expect(await verify()).toMatchObject({ ok: true });
    expect(h.feed.calls).toBe(1);
    advance(after);
    const held = gate();
    h.feed.gate = held;
    let settled = false;
    const pending = verify().then(result => {
      settled = true;
      return result;
    });
    if (waits) {
      await waitForFeedCalls(fetches);
      expect(settled).toBe(false);
      held.release();
      expect(await pending).toMatchObject({ ok: true });
    } else {
      expect(await pending).toMatchObject({ ok: true });
      expect(h.background).toHaveLength(fetches - 1);
      held.release();
    }
    await drain(h.background);
    expect(h.feed.calls).toBe(fetches);
  });

  it('fetches the list only when the head names a new hash, and applies it', async () => {
    await verify();
    advance(FEED_REFRESH_AFTER_MS);
    await verify();
    await drain(h.background);
    expect(h.feed.listsSent).toBe(1);

    h.feed.list = { ...emptyList(), revokedSids: new Set(['grant-1']) };
    advance(FEED_REFRESH_AFTER_MS);
    await verify();
    await drain(h.background);
    expect(h.feed.listsSent).toBe(2);
    expect(await verify()).toMatchObject({ ok: false, status: 401, reason: 'revoked_session' });
  });

  it('rejects an issued child as soon as its distinct workflow root is revoked', async () => {
    const root = '96e54677-4ce1-448f-9bdd-d6fed6443364';
    const token = await sign(h.uts, {
      ...utsClaims({ exp: nowSeconds() + 300, sid: 'child-1' }),
      workflow_grant: true,
      workflow_root: root,
    });
    const use = () => h.verifier.verify(bearer(token), { issuer: 'uts', scope: SCOPE }, h.ctx);
    expect(await use()).toMatchObject({ ok: true });
    h.feed.list = { ...emptyList(), revokedSids: new Set([root]) };
    advance(FEED_WAIT_AFTER_MS + 1);
    expect(await use()).toMatchObject({ ok: false, status: 401, reason: 'revoked_session' });
  });

  it('preserves the signed bot purpose and provider for the inference receiver', async () => {
    const scope = 'kilo-gateway:inference';
    const sid = '60223b50-29a9-491c-aa4e-22e9921874bf';
    const signed = await sign(
      h.uts,
      utsClaims({
        aud: 'kilo-gateway',
        scope,
        sid,
        exp: nowSeconds() + 300,
        workflow_grant: true,
        workflow_root: '96e54677-4ce1-448f-9bdd-d6fed6443364',
        target: `workspace_${sid}`,
        bot_purpose: 'discord-bot',
        bot_provider: 'discord',
      })
    );
    const verifier = createVerifier({
      audience: 'kilo-gateway',
      environment: 'production',
      resourceMetadataUrl: 'https://example.test/resource',
      uts: {
        issuer: UTS_ISSUER,
        jwks: h.utsJwks.source,
        scopeRegistry: () => ({ requiresSession: true, patEligible: false }),
        revocation: h.feed.source,
      },
    });
    expect(await verifier.verify(bearer(signed), { issuer: 'uts', scope }, h.ctx)).toMatchObject({
      ok: true,
      claims: { bot_purpose: 'discord-bot', bot_provider: 'discord' },
    });
  });

  it('re-checks the token time after a wait for the feed, so a token past its skew never passes', async () => {
    const now = nowSeconds();
    // Valid by 1 s when the request starts (the 60 s skew), expired after the 2 s wait below.
    const token = await sign(h.uts, utsClaims({ iat: now - 300, exp: now - 59 }));
    h.feed.gate = gate();
    const pending = h.verifier.verify(bearer(token), { issuer: 'uts', scope: SCOPE }, h.ctx);
    await vi.waitFor(() => expect(h.feed.calls).toBe(1));
    advance(2_000);
    h.feed.gate.release();
    expect(await pending).toMatchObject({ ok: false, status: 401, reason: 'expired' });
  });

  it('merges concurrent cold reads into one fetch', async () => {
    h.feed.gate = gate();
    const pending = Array.from({ length: 10 }, () => verify());
    await vi.waitFor(() => expect(h.feed.calls).toBe(1));
    h.feed.gate.release();
    const results = await Promise.all(pending);
    expect(results.every(result => result.ok)).toBe(true);
    expect(h.feed.calls).toBe(1);
    expect(h.utsJwks.calls).toBe(1);
  });
});

describe('heads and lists that do not count', () => {
  it('counts a fetched head over 30 s old as a failed fetch', async () => {
    h.feed.headAgeMs = FEED_MAX_FETCHED_HEAD_AGE_MS + 1_000;
    expect(await verify()).toMatchObject(unavailable);
  });

  it('refuses a head older than the one it holds', async () => {
    const firstHeadAt = Date.now();
    await verify();
    advance(FEED_REFRESH_AFTER_MS);
    h.feed.headIssuedAt = firstHeadAt - 1_000;
    h.feed.list = { ...emptyList(), revokedSids: new Set(['grant-1']) };
    await verify();
    await drain(h.background);
    // The replayed head was dropped, so its list never applied.
    expect(await verify()).toMatchObject({ ok: true });
  });

  it('keeps the held list when a head of the same second covers another list', async () => {
    h.feed.headIssuedAt = Date.now();
    h.feed.list = { ...emptyList(), revokedSids: new Set(['grant-1']) };
    expect(await verify()).toMatchObject({ ok: false, reason: 'revoked_session' });
    // The other feed object signed, in the same second, a list without that revocation.
    h.feed.list = emptyList();
    advance(FEED_REFRESH_AFTER_MS);
    await verify();
    await drain(h.background);
    expect(h.feed.listsSent).toBe(2);
    expect(await verify()).toMatchObject({ ok: false, reason: 'revoked_session' });
    // A head of a later second decides, after the retry wait.
    h.feed.headIssuedAt = null;
    advance(FEED_RETRY_MS);
    await verify();
    await drain(h.background);
    expect(await verify()).toMatchObject({ ok: true });
  });

  it('answers 503 once a hung first fetch passes its timeout', async () => {
    h.feed.mode = 'hang';
    const pending = verify();
    await vi.waitFor(() => expect(h.feed.calls).toBe(1));
    advance(FEED_FETCH_TIMEOUT_MS);
    expect(await pending).toMatchObject(unavailable);
  });

  it('outlasts the feed Worker fail-over, so a head after the first object’s timeout counts', async () => {
    // The feed Worker hedges to its second head object after 0.3 s with 1.4 s per object (1.7 s)
    // and caps sequential fallback onto a skipped object at 2.0 s; a shorter verifier budget would
    // turn that normal fail-over into 503. Advance the fake clock past 2.0 s before resolving the
    // stubbed head fetch to prove the 2.5 s fetch deadline stays open.
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const head = h.feed.source.head.bind(h.feed.source);
    vi.spyOn(h.feed.source, 'head').mockImplementation(async signal => {
      entered.resolve();
      await gate.promise;
      return await head(signal);
    });
    const pending = verify();
    await entered.promise;
    advance(2_100);
    gate.resolve();
    expect(await pending).toMatchObject({ ok: true });
  });

  it('gives a changed-list fetch its own timeout budget so the waiting caller gets the fresh list', async () => {
    // Seed a warm feed first, age past FEED_WAIT_AFTER_MS so the next request waits on refresh,
    // then publish a changed list whose head and list fetches each take 1.3 s (2.6 s combined >
    // one 2.5 s head budget). The attempt extends its deadline when the list stage starts, so the
    // original waiting request itself returns the new revocation instead of 503.
    expect(await verify()).toMatchObject({ ok: true });
    h.feed.list = { ...emptyList(), revokedSids: new Set(['grant-1']) };
    const headEntered = Promise.withResolvers<void>();
    const headGate = Promise.withResolvers<void>();
    const listEntered = Promise.withResolvers<void>();
    const listGate = Promise.withResolvers<void>();
    const head = h.feed.source.head.bind(h.feed.source);
    const list = h.feed.source.list.bind(h.feed.source);
    vi.spyOn(h.feed.source, 'head').mockImplementation(async signal => {
      headEntered.resolve();
      await headGate.promise;
      return await head(signal);
    });
    vi.spyOn(h.feed.source, 'list').mockImplementation(async (hash, signal) => {
      listEntered.resolve();
      await listGate.promise;
      return await list(hash, signal);
    });
    advance(61_000);
    const pending = verify();
    await headEntered.promise;
    advance(1_300);
    headGate.resolve();
    await listEntered.promise;
    advance(1_300);
    // Let the real 25 ms waiter tick past the original 2.5 s head deadline while the list is still
    // gated so the test proves the extended list deadline keeps the caller waiting instead of 503.
    const waiterTick = Promise.withResolvers<void>();
    setTimeout(() => waiterTick.resolve(), 40);
    await waiterTick.promise;
    listGate.resolve();
    expect(await pending).toMatchObject({ ok: false, reason: 'revoked_session' });
  });

  it.each<[string, (h: Harness) => Promise<void> | void]>([
    [
      'a head signed by a key the UTS key set does not hold',
      async h => {
        h.feed.signer = await createIssuer(UTS_ISSUER, UTS_FEED_KID);
      },
    ],
    [
      'a head signed by a UTS token key',
      h => {
        h.feed.signer = h.uts;
      },
    ],
    [
      'a head under a feed kid but signed by another key',
      async h => {
        h.feed.signer = { ...(await createIssuer(UTS_ISSUER)), kid: h.feedSigner.kid };
      },
    ],
    [
      'a head with a crit header',
      h => {
        h.feed.header = { crit: ['exp'] };
      },
    ],
    [
      'a head of another JWS type',
      h => {
        h.feed.header = { typ: 'at+jwt' };
      },
    ],
    [
      'list bytes that do not match the head hash',
      h => {
        h.feed.tamperList = true;
      },
    ],
  ])('counts %s as a failed fetch', async (_name, setup) => {
    await setup(h);
    expect(await verify()).toMatchObject(unavailable);
    expect(h.feed.calls).toBe(1);
  });
});

describe('heads from the future (design 5.6 clock skew)', () => {
  it('counts a head more than 5 s in the future as a failed fetch', async () => {
    // The design 5.6 clock skew is 5 s.
    expect(FEED_MAX_FUTURE_MS).toBe(5_000);
    h.feed.headIssuedAt = Date.now() + 6_000;
    expect(await verify()).toMatchObject(unavailable);
  });

  it('takes a head up to 5 s in the future, but ages it from its fetch time', async () => {
    h.feed.headIssuedAt = Date.now() + 5_000;
    expect(await verify(3600)).toMatchObject({ ok: true });
    h.feed.mode = 'fail';
    // A 1-hour token refuses 60 s after the fetch, not 65 s.
    advance(FEED_MAX_HEAD_AGE_MS + 1);
    expect(await verify(3600)).toMatchObject(unavailable);
  });
});

describe('head-age limits while the feed is down', () => {
  it.each(['workflow_grant', 'sandbox_grant'])(
    'fails closed for %s after an unseen revocation, as every credential class does',
    async marker => {
      const token = await sign(h.uts, {
        ...utsClaims({ exp: nowSeconds() + 300, client_id: 'kilo-web', sid: 'durable-grant-1' }),
        [marker]: true,
        act: { sub: 'web' },
        req: 'web',
      });
      const use = () => h.verifier.verify(bearer(token), { issuer: 'uts', scope: SCOPE }, h.ctx);
      expect(await use()).toMatchObject({ ok: true });
      h.feed.list = { ...emptyList(), revokedSids: new Set(['durable-grant-1']) };
      h.feed.mode = 'fail';
      advance(FEED_MAX_HEAD_AGE_MS + 1);
      expect(await use()).toMatchObject(unavailable);
      // One ceiling for every credential: a direct short bearer refuses the same head.
      expect(await verify(300)).toMatchObject(unavailable);
      h.feed.mode = 'ok';
      advance(FEED_MAX_RETRY_MS + 1);
      expect(await use()).toMatchObject({ ok: false, status: 401, reason: 'revoked_session' });
    }
  );

  it.each([
    ['a 10-minute token accepts a head at its ceiling', 600, FEED_MAX_HEAD_AGE_MS, { ok: true }],
    [
      'a 10-minute token refuses a head past its ceiling',
      600,
      FEED_MAX_HEAD_AGE_MS + 1,
      unavailable,
    ],
    ['a 1-hour CI token accepts a head at its ceiling', 3600, FEED_MAX_HEAD_AGE_MS, { ok: true }],
    [
      'a 1-hour CI token refuses a head past its ceiling',
      3600,
      FEED_MAX_HEAD_AGE_MS + 1,
      unavailable,
    ],
  ])('%s', async (_name, lifetime, headAge, expected) => {
    await verify(lifetime);
    h.feed.mode = 'fail';
    advance(headAge);
    expect(await verify(lifetime)).toMatchObject(expected);
  });

  it('refuses a long-lived credential past its ceiling even when the copy was just checked', async () => {
    await verify(3600);
    h.feed.mode = 'fail';
    advance(FEED_MAX_HEAD_AGE_MS - 1);
    expect(await verify(3600)).toMatchObject({ ok: true });
    advance(2);
    expect(await verify(3600)).toMatchObject(unavailable);
  });

  it('sends Retry-After until the next fetch and does not retry inside the backoff', async () => {
    await verify(3600);
    h.feed.mode = 'fail';
    advance(FEED_MAX_HEAD_AGE_MS + 1);
    const refused = await verify(3600);
    if (refused.ok) throw new Error('expected a failure');
    expect(refused.headers['retry-after']).toBe(String(FEED_RETRY_MS / 1000));
    const calls = h.feed.calls;
    await verify(3600);
    expect(h.feed.calls).toBe(calls);
  });

  it('extends the warm feed retry interval when the HTTPS source is throttled', async () => {
    await verify(3600);
    const head = vi.spyOn(h.feed.source, 'head');
    head.mockRejectedValueOnce(
      Object.assign(new Error('feed answered HTTP 503'), { retryAfterSeconds: 10 })
    );
    advance(FEED_MAX_HEAD_AGE_MS + 1);
    expect(await verify(3600)).toMatchObject({ ...unavailable, headers: { 'retry-after': '10' } });
    advance(FEED_RETRY_MS);
    expect(await verify(3600)).toMatchObject({ ...unavailable, headers: { 'retry-after': '5' } });
    expect(head).toHaveBeenCalledTimes(1);
    advance(5_000);
    expect(await verify(3600)).toMatchObject({ ok: true });
    expect(head).toHaveBeenCalledTimes(2);
  });

  it('doubles the retry wait per failure, clamped so a probe runs before the ceiling', async () => {
    await verify();
    h.feed.mode = 'fail';
    advance(FEED_WAIT_AFTER_MS + 1);
    const waits: number[] = [];
    // Two doublings fit inside the held copy's lifetime: 5 s, then 10 s.
    for (const wait of [5_000, 10_000]) {
      const calls = h.feed.calls;
      expect(await verify()).toMatchObject({ ok: true });
      expect(h.feed.calls).toBe(calls + 1);
      advance(wait - 1);
      expect(await verify()).toMatchObject({ ok: true });
      expect(h.feed.calls).toBe(calls + 1);
      advance(1);
      waits.push(wait);
    }
    expect(waits).toEqual([5_000, 10_000]);
    // At 46 s the next pause would double to 20 s and pass the ceiling, so it is clamped to the
    // 9 s the held copy has left: the probe runs at the ceiling instead of being suppressed past
    // it. A pause that is not clamped would answer the 53 s request from the copy with no fetch.
    const calls = h.feed.calls;
    expect(await verify()).toMatchObject({ ok: true });
    expect(h.feed.calls).toBe(calls + 1);
    advance(7_000);
    expect(await verify()).toMatchObject({ ok: true });
    expect(h.feed.calls).toBe(calls + 1);
    // At 56 s a 20-second pause would still hold; the clamped 9-second one has expired, so the
    // probe runs. Past the ceiling every credential refuses, on the cold 5-second retry floor.
    advance(3_000);
    const closed = await verify();
    expect(h.feed.calls).toBe(calls + 2);
    if (closed.ok) throw new Error('expected a failure');
    expect(closed).toMatchObject(unavailable);
    expect(closed.headers['retry-after']).toBe('5');
  });
});

describe('a list carried inline beside the head', () => {
  /**
   * A feed over the scripted signer whose head answers plain, with the valid changed list
   * inline, or with bytes that do not hash to the head, recording every held hash it is
   * asked with and every separate list fetch.
   */
  async function inlineFeed() {
    const tokenSigner = await createIssuer(UTS_ISSUER, UTS_TOKEN_KID);
    const signer = await createIssuer(UTS_ISSUER, UTS_FEED_KID);
    const keys = await importKeySet({ keys: [tokenSigner.jwk, signer.jwk] }, 'uts');
    const feed = fakeFeed(signer);
    const state = {
      mode: 'plain' as 'plain' | 'inline' | 'corrupt',
      heldHashes: [] as Array<string | undefined>,
      listCalls: 0,
    };
    async function head(_signal: AbortSignal): Promise<string>;
    async function head(
      _signal: AbortSignal,
      heldListHash?: string
    ): Promise<string | { head: string; list?: Uint8Array<ArrayBuffer> }>;
    async function head(_signal: AbortSignal, heldListHash?: string) {
      state.heldHashes.push(heldListHash);
      const { head: signed, list } = await feed.current();
      if (state.mode === 'plain') return signed;
      if (state.mode === 'inline') return { head: signed, list };
      return {
        head: signed,
        list: encodeList({ ...emptyList(), revokedSids: new Set(['corrupt']) }),
      };
    }
    const revocation = createRevocationFeed(
      {
        head,
        async list(hash, signal) {
          state.listCalls += 1;
          return await feed.source.list(hash, signal);
        },
        async lists(hashes, signal) {
          return await Promise.all(hashes.map(hash => feed.source.list(hash, signal)));
        },
      },
      kid => keys.feedKeys.get(kid) ?? null
    );
    return { feed, revocation, state };
  }

  /** Installs the empty list plainly, then advances past the first head's second. */
  async function installedEmpty() {
    const setup = await inlineFeed();
    expect(await setup.revocation.read(newCallScope(), true)).toMatchObject({ status: 'ok' });
    expect(setup.state.listCalls).toBe(1);
    expect(setup.state.heldHashes).toEqual([undefined]);
    advance(2_000);
    return setup;
  }

  it('adopts a valid inline list with no list fetch, passing the held hash', async () => {
    const { feed, revocation, state } = await installedEmpty();
    const firstHash = await listHash(encodeList(emptyList()));
    feed.list = { ...emptyList(), revokedSids: new Set(['grant-1']) };
    state.mode = 'inline';
    const read = await revocation.read(newCallScope(), true);
    if (read.status !== 'ok') throw new Error(read.status);
    expect(read.list.revokedSids.has('grant-1')).toBe(true);
    expect(state.listCalls).toBe(1);
    expect(state.heldHashes).toEqual([undefined, firstHash]);
  });

  it('falls back to a list fetch when the inline bytes do not match the head hash', async () => {
    const { feed, revocation, state } = await installedEmpty();
    const firstHash = await listHash(encodeList(emptyList()));
    feed.list = { ...emptyList(), revokedSids: new Set(['grant-1']) };
    state.mode = 'corrupt';
    const read = await revocation.read(newCallScope(), true);
    if (read.status !== 'ok') throw new Error(read.status);
    expect(read.list.revokedSids.has('grant-1')).toBe(true);
    expect(state.listCalls).toBe(2);
    expect(state.heldHashes).toEqual([undefined, firstHash]);
  });

  it('falls back to a list fetch when the head answers alone', async () => {
    const { feed, revocation, state } = await installedEmpty();
    const firstHash = await listHash(encodeList(emptyList()));
    feed.list = { ...emptyList(), revokedSids: new Set(['grant-1']) };
    const read = await revocation.read(newCallScope(), true);
    if (read.status !== 'ok') throw new Error(read.status);
    expect(read.list.revokedSids.has('grant-1')).toBe(true);
    expect(state.listCalls).toBe(2);
    expect(state.heldHashes).toEqual([undefined, firstHash]);
  });

  it('reuses the held list when the head is unchanged, whatever rides inline', async () => {
    const { revocation, state } = await installedEmpty();
    state.mode = 'corrupt';
    const read = await revocation.read(newCallScope(), true);
    if (read.status !== 'ok') throw new Error(read.status);
    expect(read.list.revokedSids.size).toBe(0);
    expect(state.listCalls).toBe(1);
  });

  it('ignores an oversized inline list (> 512 KiB) and falls back to source.list', async () => {
    const tokenSigner = await createIssuer(UTS_ISSUER, UTS_TOKEN_KID);
    const signer = await createIssuer(UTS_ISSUER, UTS_FEED_KID);
    const keys = await importKeySet({ keys: [tokenSigner.jwk, signer.jwk] }, 'uts');
    const feed = fakeFeed(signer);
    let listCalls = 0;
    const oversized = new Uint8Array(512 * 1024 + 1);
    const revocation = createRevocationFeed(
      {
        async head() {
          const { head } = await feed.current();
          return { head, list: oversized };
        },
        async list() {
          listCalls += 1;
          return (await feed.current()).list;
        },
        async lists(hashes) {
          return await Promise.all(hashes.map(async () => (await feed.current()).list));
        },
      },
      kid => keys.feedKeys.get(kid) ?? null
    );
    const digest = vi.spyOn(crypto.subtle, 'digest');
    try {
      const read = await revocation.read(newCallScope(), true);
      if (read.status !== 'ok') throw new Error(read.status);
      expect(listCalls).toBe(1);
      // The oversized inline buffer is dropped before SHA-256 hashing.
      expect(digest).not.toHaveBeenCalledWith('SHA-256', oversized);
    } finally {
      digest.mockRestore();
    }
  });
});

describe('signed feed revision (rev)', () => {
  async function revFeed() {
    const tokenSigner = await createIssuer(UTS_ISSUER, UTS_TOKEN_KID);
    const signer = await createIssuer(UTS_ISSUER, UTS_FEED_KID);
    const keys = await importKeySet({ keys: [tokenSigner.jwk, signer.jwk] }, 'uts');
    const feed = fakeFeed(signer);
    const revocation = createRevocationFeed(feed.source, kid => keys.feedKeys.get(kid) ?? null);
    return { feed, revocation };
  }

  it('refuses a fresher-iat head at a lower rev and keeps the rev-10 list', async () => {
    const { feed, revocation } = await revFeed();
    feed.rev = 10;
    feed.list = { ...emptyList(), revokedSids: new Set(['grant-1']) };
    const first = await revocation.read(newCallScope(), true);
    if (first.status !== 'ok') throw new Error(first.status);
    expect(first.list.revokedSids.has('grant-1')).toBe(true);
    // A lagging replica fails over and signs a later head over the older, emptier list.
    advance(2_000);
    feed.rev = 9;
    feed.list = emptyList();
    expect(await revocation.read(newCallScope(), true)).toMatchObject({
      status: 'unavailable',
    });
    const held = revocation.held();
    if (held.status !== 'ok') throw new Error(held.status);
    expect(held.list.revokedSids.has('grant-1')).toBe(true);
  });

  it('refuses a fresher rev-less head while a rev head is held, never downgrading to it', async () => {
    const { feed, revocation } = await revFeed();
    feed.rev = 10;
    feed.list = { ...emptyList(), revokedSids: new Set(['grant-1']) };
    expect(await revocation.read(newCallScope(), true)).toMatchObject({ status: 'ok' });
    advance(2_000);
    feed.rev = null;
    feed.list = emptyList();
    expect(await revocation.read(newCallScope(), true)).toMatchObject({
      status: 'unavailable',
    });
    const held = revocation.held();
    if (held.status !== 'ok') throw new Error(held.status);
    expect(held.list.revokedSids.has('grant-1')).toBe(true);
  });

  it('refuses a rev-less candidate installed over a rev-bearing head', () => {
    const revocation = createRevocationFeed(h.feed.source, () => null);
    const at = Date.now();
    const issuedAt = Math.floor(at / 1000);
    const heldList = { ...emptyList(), revokedSids: new Set(['grant-1']) };
    expect(
      revocation.install(
        { head: { issuedAt, listHash: 'A'.repeat(43), rev: 10 }, list: heldList },
        at
      )
    ).toBe(true);
    expect(
      revocation.install(
        { head: { issuedAt: issuedAt + 5, listHash: 'B'.repeat(43) }, list: emptyList() },
        at + 5_000
      )
    ).toBe(false);
    const held = revocation.held();
    if (held.status !== 'ok') throw new Error(held.status);
    expect(held.list.revokedSids.has('grant-1')).toBe(true);
  });

  it('refuses a signed head whose rev exceeds Number.MAX_SAFE_INTEGER', async () => {
    expect(
      FeedHeadPayloadSchema.safeParse({
        iat: 1,
        list_hash: 'A'.repeat(43),
        rev: Number.MAX_SAFE_INTEGER + 1,
      }).success
    ).toBe(false);
    expect(
      FeedHeadPayloadSchema.safeParse({
        iat: 1,
        list_hash: 'A'.repeat(43),
        rev: Number.MAX_SAFE_INTEGER,
      }).success
    ).toBe(true);
    const { feed, revocation } = await revFeed();
    feed.rev = Number.MAX_SAFE_INTEGER + 1;
    feed.list = { ...emptyList(), revokedSids: new Set(['grant-1']) };
    expect(await revocation.read(newCallScope(), true)).toMatchObject({
      status: 'unavailable',
    });
    expect(revocation.cold()).toBe(true);
  });

  it('at equal rev accepts only the same list or a strictly later iat', () => {
    const revocation = createRevocationFeed(h.feed.source, () => null);
    const at = Date.now();
    const issuedAt = Math.floor(at / 1000);
    const heldList = { ...emptyList(), revokedSids: new Set(['grant-1']) };
    expect(
      revocation.install(
        { head: { issuedAt, listHash: 'A'.repeat(43), rev: 10 }, list: heldList },
        at
      )
    ).toBe(true);
    expect(
      revocation.install(
        { head: { issuedAt, listHash: 'B'.repeat(43), rev: 10 }, list: emptyList() },
        at
      )
    ).toBe(false);
    expect(
      revocation.install(
        { head: { issuedAt: issuedAt + 1, listHash: 'B'.repeat(43), rev: 10 }, list: emptyList() },
        at + 1000
      )
    ).toBe(true);
  });

  it('at equal rev over the same list accepts only an iat at least the held iat', () => {
    const revocation = createRevocationFeed(h.feed.source, () => null);
    const at = Date.now();
    const issuedAt = Math.floor(at / 1000);
    const heldList = { ...emptyList(), revokedSids: new Set(['grant-1']) };
    expect(
      revocation.install(
        { head: { issuedAt, listHash: 'A'.repeat(43), rev: 10 }, list: heldList },
        at
      )
    ).toBe(true);
    // Same rev, same list, older iat: adopting it would regress `headAt`.
    expect(
      revocation.install(
        { head: { issuedAt: issuedAt - 1, listHash: 'A'.repeat(43), rev: 10 }, list: heldList },
        at
      )
    ).toBe(false);
    expect(revocation.held()).toMatchObject({ status: 'ok', headAt: issuedAt * 1000 });
    // Same rev, same list, equal iat refreshes; a later iat refreshes too.
    expect(
      revocation.install(
        { head: { issuedAt, listHash: 'A'.repeat(43), rev: 10 }, list: heldList },
        at
      )
    ).toBe(true);
    expect(
      revocation.install(
        { head: { issuedAt: issuedAt + 1, listHash: 'A'.repeat(43), rev: 10 }, list: heldList },
        at + 1000
      )
    ).toBe(true);
    expect(revocation.held()).toMatchObject({
      status: 'ok',
      headAt: (issuedAt + 1) * 1000,
    });
  });
});

describe('sharded heads', () => {
  async function shardFeed() {
    const tokenSigner = await createIssuer(UTS_ISSUER, UTS_TOKEN_KID);
    const signer = await createIssuer(UTS_ISSUER, UTS_FEED_KID);
    const keys = await importKeySet({ keys: [tokenSigner.jwk, signer.jwk] }, 'uts');
    const feed = fakeFeed(signer);
    const revocation = createRevocationFeed(feed.source, kid => keys.feedKeys.get(kid) ?? null);
    return { feed, revocation };
  }

  it('accepts exactly FEED_SHARD_COUNT shard hashes in the head payload and no other count', () => {
    expect(FEED_SHARD_COUNT).toBe(16);
    const hash = 'A'.repeat(43);
    const shards = Array.from({ length: FEED_SHARD_COUNT }, () => hash);
    expect(FeedHeadPayloadSchema.safeParse({ iat: 1, list_hash: hash, shards }).success).toBe(true);
    expect(
      FeedHeadPayloadSchema.safeParse({ iat: 1, list_hash: hash, shards: shards.slice(1) }).success
    ).toBe(false);
    expect(FeedHeadPayloadSchema.safeParse({ iat: 1, list_hash: hash }).success).toBe(true);
  });

  it('fetches each distinct shard once, then at most one shard for a one-entry update', async () => {
    const { feed, revocation } = await shardFeed();
    feed.sharded = true;
    feed.rev = 1;
    feed.list = {
      ...emptyList(),
      revokedBefore: new Map([
        ['subject-1', 100],
        ['subject-2', 200],
      ]),
      revokedSids: new Set(['grant-1', 'grant-2', 'grant-3']),
      revokedKids: new Set(['kid-1', 'kid-2']),
      revokedPatIds: new Set(['pat-1', 'pat-2']),
      blockedAccounts: new Set(['account-1', 'account-2']),
    };
    const first = await revocation.read(newCallScope(), true);
    if (first.status !== 'ok') throw new Error(first.status);
    // Every field survives the shard union, including each subject's largest time.
    expect(first.list.revokedBefore.get('subject-1')).toBe(100);
    expect(first.list.revokedBefore.get('subject-2')).toBe(200);
    expect(first.list.revokedSids.has('grant-1')).toBe(true);
    expect(first.list.revokedSids.has('grant-2')).toBe(true);
    expect(first.list.revokedSids.has('grant-3')).toBe(true);
    expect(first.list.revokedKids.has('kid-1')).toBe(true);
    expect(first.list.revokedKids.has('kid-2')).toBe(true);
    expect(first.list.revokedPatIds.has('pat-1')).toBe(true);
    expect(first.list.revokedPatIds.has('pat-2')).toBe(true);
    expect(first.list.blockedAccounts.has('account-1')).toBe(true);
    expect(first.list.blockedAccounts.has('account-2')).toBe(true);
    expect(feed.shardHashes).toHaveLength(FEED_SHARD_COUNT);
    // Multiple non-empty shards + shared empty shards (each distinct hash fetched once, never wholeHash).
    expect(new Set(feed.shardHashes).size).toBeGreaterThanOrEqual(3);
    expect(new Set(feed.shardHashes).size).toBeLessThan(FEED_SHARD_COUNT);
    expect(feed.listFetches).toHaveLength(new Set(feed.shardHashes).size);
    expect(new Set(feed.listFetches)).toEqual(new Set(feed.shardHashes));
    expect(feed.listFetches).not.toContain(feed.wholeHash);
    // One batched list read for the whole refresh, never one single-list call per shard.
    expect(feed.listBatches).toEqual([[...new Set(feed.shardHashes)]]);
    expect(feed.listsSent).toBe(0);

    feed.listFetches.length = 0;
    feed.rev = 2;
    feed.list = {
      ...emptyList(),
      revokedBefore: new Map([
        ['subject-1', 100],
        ['subject-2', 200],
      ]),
      revokedSids: new Set(['grant-1', 'grant-2', 'grant-3', 'grant-4']),
      revokedKids: new Set(['kid-1', 'kid-2']),
      revokedPatIds: new Set(['pat-1', 'pat-2']),
      blockedAccounts: new Set(['account-1', 'account-2']),
    };
    advance(2_000);
    const second = await revocation.read(newCallScope(), true);
    if (second.status !== 'ok') throw new Error(second.status);
    expect(second.list.revokedSids.has('grant-1')).toBe(true);
    expect(second.list.revokedSids.has('grant-4')).toBe(true);
    expect(second.list.revokedBefore.get('subject-2')).toBe(200);
    expect(second.list.revokedKids.has('kid-1')).toBe(true);
    expect(second.list.revokedPatIds.has('pat-2')).toBe(true);
    expect(second.list.blockedAccounts.has('account-1')).toBe(true);
    expect(feed.listFetches.length).toBeLessThanOrEqual(1);
    expect(feed.listFetches.every(hash => feed.shardHashes.includes(hash))).toBe(true);
    expect(feed.listFetches).not.toContain(feed.wholeHash);
    expect(feed.listBatches).toHaveLength(2);
    expect(feed.listBatches[1]).toEqual([...feed.listFetches]);
    expect(feed.listsSent).toBe(0);

    // A removal leaves the union: dropping one entry per field drops it from the held list.
    feed.rev = 3;
    feed.list = {
      ...emptyList(),
      revokedBefore: new Map([['subject-1', 100]]),
      revokedSids: new Set(['grant-2', 'grant-3', 'grant-4']),
      revokedKids: new Set(['kid-2']),
      revokedPatIds: new Set(['pat-2']),
      blockedAccounts: new Set(['account-2']),
    };
    advance(2_000);
    const third = await revocation.read(newCallScope(), true);
    if (third.status !== 'ok') throw new Error(third.status);
    expect(third.list.revokedBefore.has('subject-2')).toBe(false);
    expect(third.list.revokedSids.has('grant-1')).toBe(false);
    expect(third.list.revokedKids.has('kid-1')).toBe(false);
    expect(third.list.revokedPatIds.has('pat-1')).toBe(false);
    expect(third.list.blockedAccounts.has('account-1')).toBe(false);
    expect(third.list.revokedSids.has('grant-4')).toBe(true);
  });

  it('refuses a tampered shard body and keeps the held list when whole-list fallback also fails', async () => {
    const { feed, revocation } = await shardFeed();
    feed.sharded = true;
    feed.rev = 1;
    feed.list = { ...emptyList(), revokedSids: new Set(['grant-1']) };
    expect(await revocation.read(newCallScope(), true)).toMatchObject({ status: 'ok' });
    const originalList = feed.source.list.bind(feed.source);
    feed.tamperShard = true;
    feed.source.list = async (hash, signal) => {
      if (hash === feed.wholeHash) throw new Error('whole list unavailable');
      return await originalList(hash, signal);
    };
    feed.rev = 2;
    feed.list = { ...emptyList(), revokedSids: new Set(['grant-1', 'grant-3']) };
    advance(2_000);
    expect(await revocation.read(newCallScope(), true)).toMatchObject({ status: 'unavailable' });
    const held = revocation.held();
    if (held.status !== 'ok') throw new Error(held.status);
    expect(held.list.revokedSids.has('grant-1')).toBe(true);
    expect(held.list.revokedSids.has('grant-3')).toBe(false);
  });

  it('fetches all missing shards in one batched read under one shared stage deadline', async () => {
    const { feed, revocation } = await shardFeed();
    feed.sharded = true;
    feed.rev = 1;
    feed.list = {
      ...emptyList(),
      revokedSids: new Set(Array.from({ length: 200 }, (_, index) => `grant-${index}`)),
    };
    feed.listDelayMs = 200;
    const startedAt = performance.now();
    const first = await revocation.read(newCallScope(), true);
    const elapsedMs = performance.now() - startedAt;
    if (first.status !== 'ok') throw new Error(first.status);
    const distinct = new Set(feed.shardHashes).size;
    expect(distinct).toBeGreaterThanOrEqual(8);
    expect(feed.listFetches).toHaveLength(distinct);
    expect(feed.listBatches).toHaveLength(1);
    // One batched read: ~one 200 ms delay, not one per distinct shard (16 x 200 ms sequential).
    expect(elapsedMs).toBeLessThan(1_200);
    expect(elapsedMs).toBeLessThan(FEED_FETCH_TIMEOUT_MS);
  });

  it('keeps a whole-list copy when a sharded head names the same listHash', async () => {
    const { feed, revocation } = await shardFeed();
    feed.rev = 1;
    feed.list = { ...emptyList(), revokedSids: new Set(['grant-1']) };
    expect(await revocation.read(newCallScope(), true)).toMatchObject({ status: 'ok' });
    expect(feed.listFetches).toEqual([feed.wholeHash]);

    // The producer starts signing shards for the unchanged list: no shard is fetched, because
    // the held list already hash-verified under this same listHash.
    feed.listFetches.length = 0;
    feed.sharded = true;
    advance(2_000);
    const sharded = await revocation.read(newCallScope(), true);
    if (sharded.status !== 'ok') throw new Error(sharded.status);
    expect(sharded.list.revokedSids.has('grant-1')).toBe(true);
    expect(feed.listFetches).toEqual([]);
  });

  it('keeps hash-verified shards across a failed attempt and refetches only the tampered one', async () => {
    const { feed, revocation } = await shardFeed();
    feed.sharded = true;
    feed.rev = 1;
    feed.list = {
      ...emptyList(),
      revokedSids: new Set(Array.from({ length: 200 }, (_, index) => `grant-${index}`)),
    };
    const originalLists = feed.source.lists.bind(feed.source);
    const originalList = feed.source.list.bind(feed.source);
    const batches: string[][] = [];
    let attempt = 0;
    let tamperedHash: string | null = null;
    feed.source.lists = async (hashes, signal) => {
      batches.push([...hashes]);
      attempt += 1;
      const lists = await originalLists(hashes, signal);
      if (attempt > 1) return lists;
      // One shard of the batch answers tampered bytes: every other shard still verifies and
      // stays in the retained cache, while the tampered hash fails its own verification.
      tamperedHash = hashes[2] ?? null;
      return lists.map((bytes, index) =>
        hashes[index] === tamperedHash
          ? encodeList({ ...emptyList(), revokedSids: new Set(['x']) })
          : bytes
      );
    };
    feed.source.list = async (hash, signal) => {
      if (hash === feed.wholeHash) throw new Error('whole list unavailable');
      return await originalList(hash, signal);
    };
    expect(await revocation.read(newCallScope(), true)).toMatchObject({ status: 'unavailable' });
    expect(tamperedHash).not.toBeNull();
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(new Set(feed.shardHashes).size);

    // The retry fetches only the tampered shard: every verified shard was retained.
    advance(FEED_RETRY_MS + 1_000);
    const retried = await revocation.read(newCallScope(), true);
    if (retried.status !== 'ok') throw new Error(retried.status);
    expect(batches).toHaveLength(2);
    expect(batches[1]).toEqual([tamperedHash]);
    expect(retried.list.revokedSids.has('grant-0')).toBe(true);
    expect(retried.list.revokedSids.has('grant-199')).toBe(true);
  });

  it('fetches all missing shards in one batched read after a whole-list bootstrap', async () => {
    const { feed, revocation } = await shardFeed();
    feed.rev = 1;
    feed.list = { ...emptyList(), revokedSids: new Set(['bootstrap-grant']) };
    // Simulate a cold bootstrap installing a whole-list copy (no parsed shards yet).
    const initial = await revocation.read(newCallScope(), true);
    if (initial.status !== 'ok') throw new Error(initial.status);
    expect(feed.listFetches).toEqual([feed.wholeHash]);

    // First changed sharded head misses all 16 distinct shards.
    feed.sharded = true;
    feed.rev = 2;
    feed.list = {
      ...emptyList(),
      revokedSids: new Set(Array.from({ length: 200 }, (_, index) => `grant-${index}`)),
    };
    feed.listBatches.length = 0;
    feed.listFetches.length = 0;
    advance(2_000);
    const refreshed = await revocation.read(newCallScope(), true);
    if (refreshed.status !== 'ok') throw new Error(refreshed.status);
    const distinct = new Set(feed.shardHashes);
    expect(distinct.size).toBe(FEED_SHARD_COUNT);
    expect(feed.listBatches).toHaveLength(1);
    expect(new Set(feed.listBatches[0])).toEqual(distinct);
    expect(feed.listFetches).toHaveLength(FEED_SHARD_COUNT);
    expect(feed.listFetches).not.toContain(feed.wholeHash);
    // The only single-list read was the initial bootstrap; the sharded refresh used the batch.
    expect(feed.listsSent).toBe(1);
    expect(refreshed.list.revokedSids.has('grant-0')).toBe(true);
    expect(refreshed.list.revokedSids.has('grant-199')).toBe(true);
  });

  it('falls back to the hash-verified whole list when the batched shard read rejects', async () => {
    const { feed, revocation } = await shardFeed();
    feed.sharded = true;
    feed.rev = 1;
    feed.list = { ...emptyList(), revokedSids: new Set(['grant-1', 'grant-2']) };
    let batchCalls = 0;
    feed.source.lists = async () => {
      batchCalls += 1;
      throw new Error('shard batch unavailable');
    };
    const answer = await revocation.read(newCallScope(), true);
    if (answer.status !== 'ok') throw new Error(answer.status);
    expect(batchCalls).toBe(1);
    expect(feed.listFetches).toEqual([feed.wholeHash]);
    expect(answer.list.revokedSids.has('grant-1')).toBe(true);
    expect(answer.list.revokedSids.has('grant-2')).toBe(true);
  });

  it('reserves heartbeat budget for the whole-list fallback after a slow head and a hanging shard batch', async () => {
    const { feed, revocation } = await shardFeed();
    feed.sharded = true;
    feed.rev = 1;
    feed.list = {
      ...emptyList(),
      revokedSids: new Set(Array.from({ length: 200 }, (_, index) => `grant-${index}`)),
    };
    const originalHead = feed.source.head.bind(feed.source);
    const originalList = feed.source.list.bind(feed.source);
    const attemptStart = Date.now();
    // Simulate a slow head read (2.1 s) followed by a stalled shard batch: the shard stage must
    // time out early enough to reserve >= 1.5 s inside the 5 s heartbeat for the whole-list
    // fallback.
    feed.source.head = async (signal, heldListHash) => {
      advance(2_100);
      return await originalHead(signal, heldListHash);
    };
    let shardStageStartMs: number | null = null;
    let shardElapsedMs = 0;
    const shardSignals: AbortSignal[] = [];
    let wholeListRemainingBudgetMs = 0;
    let wholeListFetched = false;
    feed.source.lists = async (_hashes, signal) => {
      shardSignals.push(signal);
      if (shardStageStartMs === null) shardStageStartMs = performance.now();
      return await new Promise<never>((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            if (shardElapsedMs === 0 && shardStageStartMs !== null) {
              shardElapsedMs = performance.now() - shardStageStartMs;
              advance(Math.ceil(shardElapsedMs));
            }
            reject(signal.reason ?? new Error('aborted'));
          },
          { once: true }
        );
      });
    };
    feed.source.list = async (hash, signal) => {
      if (hash === feed.wholeHash) {
        wholeListFetched = true;
        wholeListRemainingBudgetMs = attemptStart + FEED_FETCH_TIMEOUT_MS * 2 - Date.now();
      }
      return await originalList(hash, signal);
    };

    const answer = await revocation.read(newCallScope(), true);
    if (answer.status !== 'ok') throw new Error(answer.status);
    expect(wholeListFetched).toBe(true);
    expect(shardSignals[0]?.aborted).toBe(true);
    // Without the fallback reserve, the shard stage would run the full 2.5 s timeout (~2500 ms)
    // and leave only ~400 ms of heartbeat budget for the whole-list fallback.
    expect(shardElapsedMs).toBeLessThan(1_800);
    expect(wholeListRemainingBudgetMs).toBeGreaterThanOrEqual(1_000);
    expect(answer.list.revokedSids.has('grant-0')).toBe(true);
    expect(answer.list.revokedSids.has('grant-199')).toBe(true);
  });

  it('still reserves whole-list fallback budget when head carries a mismatched inline list', async () => {
    const { feed, revocation } = await shardFeed();
    feed.sharded = true;
    feed.rev = 1;
    feed.list = {
      ...emptyList(),
      revokedSids: new Set(Array.from({ length: 200 }, (_, index) => `grant-${index}`)),
    };
    const originalHead = feed.source.head.bind(feed.source);
    const originalList = feed.source.list.bind(feed.source);
    const attemptStart = Date.now();
    // Simulate a slow head (2.45 s) carrying an in-cap inline list whose bytes do not match
    // head.listHash: without an unconditional fallback reserve, the shard stage would consume
    // the full 2.5 s timeout and exhaust the 5 s heartbeat before the whole-list read can run.
    feed.source.head = async (signal, heldListHash) => {
      advance(2_450);
      const answer = await originalHead(signal, heldListHash);
      const head = typeof answer === 'string' ? answer : answer.head;
      return { head, list: new Uint8Array([1, 2, 3]) };
    };
    let shardStageStartMs: number | null = null;
    let shardElapsedMs = 0;
    let wholeListRemainingBudgetMs = 0;
    let wholeListFetched = false;
    feed.source.lists = async (_hashes, signal) => {
      if (shardStageStartMs === null) shardStageStartMs = performance.now();
      return await new Promise<never>((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            if (shardElapsedMs === 0 && shardStageStartMs !== null) {
              shardElapsedMs = performance.now() - shardStageStartMs;
              advance(Math.ceil(shardElapsedMs));
            }
            reject(signal.reason ?? new Error('aborted'));
          },
          { once: true }
        );
      });
    };
    feed.source.list = async (hash, signal) => {
      if (hash === feed.wholeHash) {
        wholeListFetched = true;
        wholeListRemainingBudgetMs = attemptStart + FEED_FETCH_TIMEOUT_MS * 2 - Date.now();
      }
      return await originalList(hash, signal);
    };

    const answer = await revocation.read(newCallScope(), true);
    if (answer.status !== 'ok') throw new Error(answer.status);
    expect(wholeListFetched).toBe(true);
    expect(shardElapsedMs).toBeLessThan(1_500);
    expect(wholeListRemainingBudgetMs).toBeGreaterThanOrEqual(1_000);
    expect(answer.list.revokedSids.has('grant-0')).toBe(true);
    expect(answer.list.revokedSids.has('grant-199')).toBe(true);
  });

  it('uses the whole-list path for a head without shards, before and after a sharded head', async () => {
    const { feed, revocation } = await shardFeed();
    feed.rev = 1;
    feed.list = { ...emptyList(), revokedSids: new Set(['grant-1']) };
    expect(await revocation.read(newCallScope(), true)).toMatchObject({ status: 'ok' });
    expect(feed.listFetches).toEqual([feed.wholeHash]);

    feed.listFetches.length = 0;
    feed.sharded = true;
    feed.rev = 2;
    feed.list = { ...emptyList(), revokedSids: new Set(['grant-1', 'grant-2']) };
    advance(2_000);
    const sharded = await revocation.read(newCallScope(), true);
    if (sharded.status !== 'ok') throw new Error(sharded.status);
    expect(sharded.list.revokedSids.has('grant-2')).toBe(true);
    expect(feed.listFetches.every(hash => feed.shardHashes.includes(hash))).toBe(true);
    expect(feed.listFetches).not.toContain(feed.wholeHash);

    feed.listFetches.length = 0;
    feed.sharded = false;
    feed.rev = 3;
    feed.list = { ...emptyList(), revokedSids: new Set(['grant-1', 'grant-2', 'grant-3']) };
    advance(2_000);
    const legacy = await revocation.read(newCallScope(), true);
    if (legacy.status !== 'ok') throw new Error(legacy.status);
    expect(legacy.list.revokedSids.has('grant-3')).toBe(true);
    expect(feed.listFetches).toEqual([feed.wholeHash]);
  });
});

describe('bounded feed waiters', () => {
  it('bounds non-owner waiters on one in-flight refresh and refuses the excess', async () => {
    const tokenSigner = await createIssuer(UTS_ISSUER, UTS_TOKEN_KID);
    const signer = await createIssuer(UTS_ISSUER, UTS_FEED_KID);
    const keys = await importKeySet({ keys: [tokenSigner.jwk, signer.jwk] }, 'uts');
    const feed = fakeFeed(signer);
    const hold = gate();
    feed.gate = hold;
    const revocation = createRevocationFeed(feed.source, kid => keys.feedKeys.get(kid) ?? null);
    const owner = revocation.read(newCallScope());
    await vi.waitFor(() => expect(feed.calls).toBe(1));
    const waiters = Array.from({ length: MAX_WAITERS_PER_DEPENDENCY + 2 }, () =>
      revocation.read(newCallScope())
    );
    for (const pendingExcess of waiters.slice(MAX_WAITERS_PER_DEPENDENCY)) {
      expect(await pendingExcess).toEqual({ status: 'unavailable', retryAfterSeconds: 1 });
    }
    hold.release();
    expect(await owner).toMatchObject({ status: 'ok' });
    const admitted = await Promise.all(waiters.slice(0, MAX_WAITERS_PER_DEPENDENCY));
    expect(admitted.every(answer => answer.status === 'ok')).toBe(true);
    expect(feed.calls).toBe(1);
  });
});

describe('canonical revocation feed wire constants', () => {
  it('reuses the sts-contracts feed constants by identity', () => {
    expect(FEED_HEAD_TYPE).toBe(CanonicalFeedHeadType);
    expect(FEED_SHARD_COUNT).toBe(CanonicalFeedShardCount);
    expect(FEED_INLINE_LIST_MAX_BYTES).toBe(CanonicalFeedInlineListMaxBytes);
  });

  it('reads canonical shapes loosely while keeping every canonical constraint', () => {
    const hash = 'A'.repeat(43);
    expect(FeedHeadPayloadSchema.safeParse({ iat: 1, list_hash: hash, future: true }).success).toBe(
      true
    );
    expect(FeedHeadPayloadSchema.safeParse({ iat: 1, list_hash: 'A'.repeat(42) }).success).toBe(
      false
    );
    const list = {
      revoked_before: { 'user-a': 1_800_000_000 },
      revoked_sids: ['grant-1'],
      revoked_kids: [],
      revoked_pat_ids: [],
      blocked_accounts: [],
    };
    expect(RevocationListWireSchema.safeParse({ ...list, future: true }).success).toBe(true);
    expect(RevocationListWireSchema.safeParse({ ...list, revoked_sids: [''] }).success).toBe(false);
  });
});

describe('a cancelled request', () => {
  it('cannot make the feed refetch sooner than its retry wait', async () => {
    await verify();
    freezeHeartbeats();
    h.feed.mode = 'hang';
    const token = await sign(h.uts, utsClaims());
    advance(FEED_REFRESH_AFTER_MS);
    // Each request starts or meets a background refresh that its cancelled owner never answers;
    // 1.5 s apart, past the 1 s abandonment mark, while the copy is under 30 s old.
    const windowMs = 18_000;
    const results: VerifyResult[] = [];
    for (let elapsed = 0; elapsed <= windowMs; elapsed += 1_500) {
      results.push(await h.verifier.verify(bearer(token), { issuer: 'uts', scope: SCOPE }, h.ctx));
      advance(1_500);
    }
    expect(results.every(result => result.ok)).toBe(true);
    // At most one fetch per retry wait: the cold fetch plus one per started 5 s.
    expect(h.feed.calls - 1).toBeLessThanOrEqual(Math.ceil(windowMs / FEED_RETRY_MS));
  });
});

describe('organization membership revocation cutoff', () => {
  it('revokes org-scoped tokens carrying a live personal sid without revoking personal or other-org tokens', async () => {
    const orgO = '11111111-1111-4111-8111-11111111111a';
    const orgP = '22222222-2222-4222-8222-222222222222';
    const personalSid = '33333333-3333-4333-8333-333333333333';
    const issuedAt = nowSeconds();

    const orgOToken = await sign(
      h.uts,
      utsClaims({ sub: 'user-1', org: orgO, sid: personalSid, iat: issuedAt })
    );
    const orgPToken = await sign(
      h.uts,
      utsClaims({ sub: 'user-1', org: orgP, sid: personalSid, iat: issuedAt })
    );
    const personalToken = await sign(
      h.uts,
      utsClaims({ sub: 'user-1', sid: personalSid, iat: issuedAt })
    );
    const otherUserOrgOToken = await sign(
      h.uts,
      utsClaims({
        sub: 'user-2',
        org: orgO,
        sid: '44444444-4444-4444-8444-444444444444',
        iat: issuedAt,
      })
    );

    // Populate the positive verification cache before membership removal.
    expect(
      await h.verifier.verify(bearer(orgOToken), { issuer: 'uts', scope: SCOPE, org: orgO }, h.ctx)
    ).toMatchObject({ ok: true });

    // Membership removal writes a `(user-1, orgO)` cutoff without revoking `personalSid`.
    const cutoff = issuedAt;
    const orgOKey = await orgMembershipRevocationKey('user-1', orgO.toUpperCase());
    h.feed.list = {
      ...emptyList(),
      revokedBefore: new Map([[orgOKey, cutoff]]),
    };
    advance(FEED_WAIT_AFTER_MS + 1);

    // Previously cached org-O token is evicted and refused.
    expect(
      await h.verifier.verify(bearer(orgOToken), { issuer: 'uts', scope: SCOPE, org: orgO }, h.ctx)
    ).toMatchObject({ ok: false, status: 401, reason: 'revoked_subject' });

    // Personal token, other-org token, and another user's org-O token remain valid.
    expect(
      await h.verifier.verify(bearer(personalToken), { issuer: 'uts', scope: SCOPE }, h.ctx)
    ).toMatchObject({ ok: true });
    expect(
      await h.verifier.verify(bearer(orgPToken), { issuer: 'uts', scope: SCOPE, org: orgP }, h.ctx)
    ).toMatchObject({ ok: true });
    expect(
      await h.verifier.verify(
        bearer(otherUserOrgOToken),
        { issuer: 'uts', scope: SCOPE, org: orgO },
        h.ctx
      )
    ).toMatchObject({ ok: true });

    // Re-added user minting a fresh org-O token strictly after the cutoff succeeds immediately.
    const readdedOrgOToken = await sign(
      h.uts,
      utsClaims({
        sub: 'user-1',
        org: orgO,
        sid: personalSid,
        iat: cutoff + 1,
        exp: cutoff + 601,
      })
    );
    expect(
      await h.verifier.verify(
        bearer(readdedOrgOToken),
        { issuer: 'uts', scope: SCOPE, org: orgO },
        h.ctx
      )
    ).toMatchObject({ ok: true });
  });

  it('bounds long subject keys within 255 characters and still enforces org cutoff', async () => {
    const orgO = '11111111-1111-4111-8111-111111111111';
    const longSubject = `user-${'a'.repeat(240)}`;
    const key = await orgMembershipRevocationKey(longSubject, orgO);
    expect(key.length).toBeLessThanOrEqual(255);

    const token = await sign(h.uts, utsClaims({ sub: longSubject, org: orgO }));
    h.feed.list = {
      ...emptyList(),
      revokedBefore: new Map([[key, nowSeconds()]]),
    };
    expect(
      await h.verifier.verify(bearer(token), { issuer: 'uts', scope: SCOPE, org: orgO }, h.ctx)
    ).toMatchObject({ ok: false, status: 401, reason: 'revoked_subject' });
  });

  it('enforces org membership cutoffs in checkUtsTokenRecord and checkBrowserSession', async () => {
    const orgO = '11111111-1111-4111-8111-111111111111';
    const orgP = '22222222-2222-4222-8222-222222222222';
    const sid = '33333333-3333-4333-8333-333333333333';
    const issuedAt = nowSeconds() - 10;
    const cutoff = issuedAt;
    const orgOKey = await orgMembershipRevocationKey('user-1', orgO);
    h.feed.list = {
      ...emptyList(),
      revokedBefore: new Map([[orgOKey, cutoff]]),
    };

    const tokenRecord = { sub: 'user-1', sid, issuedAt, kid: h.uts.kid };
    const sessionRecord = { sub: 'user-1', sid, issuedAt };

    // Records scoped to the removed org are rejected with revoked_session.
    expect(await h.verifier.checkUtsTokenRecord({ ...tokenRecord, org: orgO }, h.ctx)).toEqual({
      ok: false,
      status: 401,
      reason: 'revoked_session',
    });
    expect(await h.verifier.checkBrowserSession({ ...sessionRecord, org: orgO }, h.ctx)).toEqual({
      ok: false,
      status: 401,
      reason: 'revoked_session',
    });

    // Personal records, other-org records, and records issued after the cutoff stay live.
    expect(await h.verifier.checkUtsTokenRecord(tokenRecord, h.ctx)).toEqual({ ok: true });
    expect(await h.verifier.checkUtsTokenRecord({ ...tokenRecord, org: orgP }, h.ctx)).toEqual({
      ok: true,
    });
    expect(
      await h.verifier.checkUtsTokenRecord(
        { ...tokenRecord, org: orgO, issuedAt: cutoff + 1 },
        h.ctx
      )
    ).toEqual({ ok: true });
    expect(await h.verifier.checkBrowserSession(sessionRecord, h.ctx)).toEqual({ ok: true });
    expect(await h.verifier.checkBrowserSession({ ...sessionRecord, org: orgP }, h.ctx)).toEqual({
      ok: true,
    });
    expect(
      await h.verifier.checkBrowserSession(
        { ...sessionRecord, org: orgO, issuedAt: cutoff + 1 },
        h.ctx
      )
    ).toEqual({ ok: true });

    // Empty org string is refused fail-closed as malformed record.
    expect(await h.verifier.checkUtsTokenRecord({ ...tokenRecord, org: '' }, h.ctx)).toEqual({
      ok: false,
      status: 401,
      reason: 'invalid_record',
    });
    expect(await h.verifier.checkBrowserSession({ ...sessionRecord, org: '' }, h.ctx)).toEqual({
      ok: false,
      status: 401,
      reason: 'invalid_session_record',
    });
  });
});
