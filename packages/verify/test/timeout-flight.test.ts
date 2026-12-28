import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BOOTSTRAP_FETCH_TIMEOUT_MS, createBootstrap } from '../src/bootstrap';
import { MAX_POLL_MS, POLL_MS, liveness, newCallScope, sleep, startOwned } from '../src/flight';
import {
  JWKS_FETCH_TIMEOUT_MS,
  JWKS_RETRY_MS,
  createKeySetCache,
  httpJwksSource,
  importKeySet,
} from '../src/jwks';
import {
  PAT_LOOKUP_TIMEOUT_MS,
  PatRecordSchema,
  createCredentialResolver,
  type CredentialLookupResult,
  type PatRecord,
} from '../src/pat';
import { FEED_FETCH_TIMEOUT_MS, createRevocationFeed } from '../src/revocation';
import { withTimeoutSignal } from '../src/timeout';
import {
  UTS_FEED_KID,
  UTS_ISSUER,
  UTS_TOKEN_KID,
  createIssuer,
  fakeAllTimers,
  fakeBootstrap,
  fakeFeed,
  fakeJwks,
  gate,
} from './helpers';

// Cancellable fetch timeouts and the flight owner's sleep: a settled dependency call must
// leave no timer behind in a hibernatable isolate, and an owner must not poll its own call.

beforeEach(() => {
  vi.spyOn(AbortSignal, 'timeout');
});

afterEach(() => {
  try {
    // Every dependency call (key set, feed, bootstrap, PAT) takes a cancellable timer, never
    // `AbortSignal.timeout`'s, which stays pinned for its whole bound after a fast answer.
    expect(AbortSignal.timeout).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

/** Lets queued continuations (settles, `finally` blocks) run without moving the fake clock. */
async function flush(times = 40): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

/** A call that answers only by aborting: it rejects with the signal's reason, like a fetch. */
function hanging<T>(signal: AbortSignal): Promise<T> {
  const { promise, reject } = Promise.withResolvers<T>();
  if (signal.aborted) reject(signal.reason);
  else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  return promise;
}

function expectNoTimersLeft(): void {
  expect(vi.getTimerCount()).toBe(0);
}

describe('withTimeoutSignal', () => {
  it('clears its timer when the call succeeds at once', async () => {
    fakeAllTimers();
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    await expect(withTimeoutSignal(1_000, async () => 42)).resolves.toBe(42);
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(setSpy.mock.calls[0]?.[1]).toBe(1_000);
    expect(clearSpy).toHaveBeenCalledWith(setSpy.mock.results[0]?.value);
    expectNoTimersLeft();
  });

  it('clears its timer when the call fails at once', async () => {
    fakeAllTimers();
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    await expect(
      withTimeoutSignal(1_000, async () => {
        throw new Error('network down');
      })
    ).rejects.toThrow('network down');
    expect(clearSpy).toHaveBeenCalledWith(setSpy.mock.results[0]?.value);
    expectNoTimersLeft();
  });

  it('clears its timer when the call throws synchronously', async () => {
    fakeAllTimers();
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    await expect(
      withTimeoutSignal(1_000, () => {
        throw new Error('sync boom');
      })
    ).rejects.toThrow('sync boom');
    expect(clearSpy).toHaveBeenCalledWith(setSpy.mock.results[0]?.value);
    expectNoTimersLeft();
  });

  it('aborts a slow call with a TimeoutError at the deadline, not before', async () => {
    fakeAllTimers();
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    let settled = false;
    const pending = withTimeoutSignal(1_000, signal => hanging<string>(signal)).then(
      () => {
        settled = true;
        return null;
      },
      (error: unknown) => {
        settled = true;
        return error;
      }
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await pending;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe('TimeoutError');
    expect(clearSpy).toHaveBeenCalledWith(setSpy.mock.results[0]?.value);
    expectNoTimersLeft();
  });

  it('does not abort a signal whose call already settled', async () => {
    fakeAllTimers();
    const seen: AbortSignal[] = [];
    await withTimeoutSignal(1_000, async signal => {
      seen.push(signal);
      return 'done';
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(seen[0]?.aborted).toBe(false);
    expectNoTimersLeft();
  });
});

describe('the key-set fetch timeout', () => {
  it('leaves no timer after a successful fetch', async () => {
    fakeAllTimers();
    const seen: AbortSignal[] = [];
    const cache = createKeySetCache(async signal => {
      seen.push(signal);
      return { body: { keys: [] }, age: 0, oldestAge: 0 };
    }, 'sts');
    await expect(cache.ready(newCallScope())).resolves.toEqual({ status: 'ready' });
    await flush();
    expect(seen[0]?.aborted).toBe(false);
    expectNoTimersLeft();
  });

  it('leaves no timer after a non-200 answer', async () => {
    fakeAllTimers();
    const source = httpJwksSource('https://sts.test', async (_url, init) => {
      expect(init.redirect).toBe('manual');
      return new Response('no', { status: 503 });
    });
    const cache = createKeySetCache(source, 'sts');
    await expect(cache.ready(newCallScope())).resolves.toMatchObject({ status: 'unavailable' });
    await flush();
    expectNoTimersLeft();
  });

  it('leaves no timer after a network failure', async () => {
    fakeAllTimers();
    const cache = createKeySetCache(async () => {
      throw new Error('connection refused');
    }, 'sts');
    await expect(cache.ready(newCallScope())).resolves.toMatchObject({ status: 'unavailable' });
    await flush();
    expectNoTimersLeft();
  });

  it('aborts a slow fetch at the key-set timeout', async () => {
    fakeAllTimers();
    const cache = createKeySetCache(signal => hanging(signal), 'sts');
    let settled = false;
    const pending = cache.ready(newCallScope()).then(result => {
      settled = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(JWKS_FETCH_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({ status: 'unavailable' });
    await flush();
    expectNoTimersLeft();
  });
});

describe('the key-set fetch failure log', () => {
  const FAILED = 'verify: key set fetch failed';

  it.each([
    [
      'a non-200 answer',
      () => new Response('upstream detail', { status: 503 }),
      { failure: 'http_status', status: 503 },
    ],
    [
      'a body that is not JSON',
      () => new Response('{', { status: 200 }),
      { failure: 'malformed', status: null },
    ],
    [
      'a body that is not UTF-8',
      () => new Response(new Uint8Array([0x7b, 0xff, 0x7d]), { status: 200 }),
      { failure: 'malformed', status: null },
    ],
    [
      'a malformed Age header',
      () => new Response('{"keys":[]}', { status: 200, headers: { age: 'soon' } }),
      { failure: 'malformed', status: null },
    ],
    [
      'a refused connection',
      () => {
        throw new TypeError('connect ECONNREFUSED');
      },
      { failure: 'network', status: null },
    ],
  ] as const)('names only the failure class of %s', async (_name, answer, expected) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cache = createKeySetCache(
      httpJwksSource('https://sts.test', async () => answer()),
      'sts'
    );
    await expect(cache.ready(newCallScope())).resolves.toMatchObject({ status: 'unavailable' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(FAILED, { kind: 'sts', ...expected, consecutive: 1 });
  });

  it('names a fetch that outlasts the key-set timeout', async () => {
    fakeAllTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cache = createKeySetCache(signal => hanging(signal), 'uts');
    const pending = cache.ready(newCallScope());
    await vi.advanceTimersByTimeAsync(JWKS_FETCH_TIMEOUT_MS);
    await expect(pending).resolves.toMatchObject({ status: 'unavailable' });
    await flush();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(FAILED, {
      kind: 'uts',
      failure: 'timeout',
      status: null,
      consecutive: 1,
    });
  });

  it('logs the 1st, 2nd, 4th and 8th consecutive failure only', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cache = createKeySetCache(async () => {
      throw new TypeError('fetch failed');
    }, 'sts');
    for (let attempt = 0; attempt < 8; attempt++) {
      await expect(cache.ready(newCallScope())).resolves.toMatchObject({ status: 'unavailable' });
      // Past the cold cache's jittered retry wait.
      vi.setSystemTime(Date.now() + 2 * JWKS_RETRY_MS);
    }
    expect(warn.mock.calls.map(([, fields]) => fields)).toEqual(
      [1, 2, 4, 8].map(consecutive => ({
        kind: 'sts',
        failure: 'network',
        status: null,
        consecutive,
      }))
    );
  });
});

describe('the revocation feed timeouts', () => {
  async function successFeed() {
    const tokenSigner = await createIssuer(UTS_ISSUER, UTS_TOKEN_KID);
    const signer = await createIssuer(UTS_ISSUER, UTS_FEED_KID);
    const keys = await importKeySet({ keys: [tokenSigner.jwk, signer.jwk] }, 'uts');
    const feed = fakeFeed(signer);
    return createRevocationFeed(feed.source, kid => keys.feedKeys.get(kid) ?? null);
  }

  it('leaves no timer after a successful head and list fetch', async () => {
    const revocation = await successFeed();
    fakeAllTimers();
    await expect(revocation.read(newCallScope(), true)).resolves.toMatchObject({ status: 'ok' });
    await flush();
    expectNoTimersLeft();
  });

  it('leaves no timer after the head fetch fails', async () => {
    fakeAllTimers();
    const revocation = createRevocationFeed(
      {
        head: async () => {
          throw new Error('feed unreachable');
        },
        list: async () => new Uint8Array(),
        lists: async hashes => hashes.map(() => new Uint8Array()),
      },
      () => null
    );
    await expect(revocation.read(newCallScope(), true)).resolves.toMatchObject({
      status: 'unavailable',
    });
    await flush();
    expectNoTimersLeft();
  });

  it('aborts a slow head at the feed timeout', async () => {
    fakeAllTimers();
    const revocation = createRevocationFeed(
      {
        head: signal => hanging(signal),
        list: async () => new Uint8Array(),
        lists: async hashes => hashes.map(() => new Uint8Array()),
      },
      () => null
    );
    let settled = false;
    const pending = revocation.read(newCallScope(), true).then(result => {
      settled = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(FEED_FETCH_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({ status: 'unavailable' });
    await flush();
    expectNoTimersLeft();
  });

  it('aborts a slow list on its own fresh feed timeout', async () => {
    const tokenSigner = await createIssuer(UTS_ISSUER, UTS_TOKEN_KID);
    const signer = await createIssuer(UTS_ISSUER, UTS_FEED_KID);
    const keys = await importKeySet({ keys: [tokenSigner.jwk, signer.jwk] }, 'uts');
    const feed = fakeFeed(signer);
    const head = (await feed.current()).head;
    fakeAllTimers();
    let listStarted = false;
    const revocation = createRevocationFeed(
      {
        head: async () => head,
        list: (_hash, signal) => {
          listStarted = true;
          return hanging(signal);
        },
        lists: async hashes => hashes.map(() => new Uint8Array()),
      },
      kid => keys.feedKeys.get(kid) ?? null
    );
    let settled = false;
    const pending = revocation.read(newCallScope(), true).then(result => {
      settled = true;
      return result;
    });
    // `interval: 0`: under fake timers each check advances the clock by its interval, which
    // would eat into the list's window measured below.
    await vi.waitFor(() => expect(listStarted).toBe(true), { interval: 0 });
    // The head answered and verified; its cleared timer must not shorten the list's own window.
    await vi.advanceTimersByTimeAsync(FEED_FETCH_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({ status: 'unavailable' });
    await flush();
    expectNoTimersLeft();
  });
});

describe('the bootstrap timeout', () => {
  async function bootstrapped() {
    const tokenSigner = await createIssuer(UTS_ISSUER, UTS_TOKEN_KID);
    const signer = await createIssuer(UTS_ISSUER, UTS_FEED_KID);
    const feed = fakeFeed(signer);
    const keySet = createKeySetCache(async () => {
      throw new Error('unused');
    }, 'uts');
    const revocation = createRevocationFeed(feed.source, () => null);
    return { tokenSigner, signer, feed, keySet, revocation };
  }

  it('leaves no timer after a successful bootstrap call', async () => {
    const { tokenSigner, signer, feed, keySet, revocation } = await bootstrapped();
    const source = fakeBootstrap(fakeJwks([tokenSigner.jwk, signer.jwk]), feed).source;
    const bootstrap = createBootstrap(source, keySet, revocation);
    fakeAllTimers();
    await expect(bootstrap.load(newCallScope())).resolves.toEqual({ status: 'ready' });
    await flush();
    expectNoTimersLeft();
  });

  it('leaves no timer after a failed bootstrap call', async () => {
    const { keySet, revocation } = await bootstrapped();
    const bootstrap = createBootstrap(
      async () => {
        throw new Error('bootstrap unreachable');
      },
      keySet,
      revocation
    );
    fakeAllTimers();
    await expect(bootstrap.load(newCallScope())).resolves.toMatchObject({
      status: 'unavailable',
    });
    await flush();
    expectNoTimersLeft();
  });

  it('aborts a slow bootstrap call at its timeout', async () => {
    const { keySet, revocation } = await bootstrapped();
    const bootstrap = createBootstrap(signal => hanging(signal), keySet, revocation);
    fakeAllTimers();
    let settled = false;
    const pending = bootstrap.load(newCallScope()).then(result => {
      settled = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_FETCH_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({ status: 'unavailable' });
    await flush();
    expectNoTimersLeft();
  });
});

describe('the PAT lookup timeout', () => {
  const request = (scope = newCallScope()) => ({
    clientAddress: '203.0.113.7',
    waitUntil: () => undefined,
    scope,
  });

  const resolver = (
    lookup: (hash: string, signal: AbortSignal) => Promise<CredentialLookupResult<PatRecord>>
  ) =>
    createCredentialResolver({
      lookup,
      parse: record => PatRecordSchema.parse(record),
      cacheFound: true,
      shared: null,
    });

  it.each([true, false])('bypasses shared positives (prefetch: %s)', async prefetch => {
    const pats = createCredentialResolver<string>({
      lookup: async () => ({ status: 'not_found' }),
      parse: String,
      cacheFound: false,
      shared: {
        read: async (_, now) => ({ kind: 'found', record: 'revoked', expiresAt: now + 1000 }),
        write: async () => undefined,
      },
    });
    const req = request();
    const cached = prefetch ? pats.prefetch('hash', req) : null;
    await expect(pats.resolve('hash', req, cached)).resolves.toEqual({ status: 'not_found' });
  });

  it('leaves no timer after a successful lookup', async () => {
    fakeAllTimers();
    const seen: AbortSignal[] = [];
    const pats = resolver(async (_hash, signal) => {
      seen.push(signal);
      return { status: 'not_found' };
    });
    await expect(pats.resolve('hash', request(), null)).resolves.toEqual({
      status: 'not_found',
    });
    await flush();
    expect(seen[0]?.aborted).toBe(false);
    expectNoTimersLeft();
  });

  it('leaves no timer after a failed lookup', async () => {
    fakeAllTimers();
    const pats = resolver(async () => {
      throw new Error('uts unreachable');
    });
    await expect(pats.resolve('hash', request(), null)).resolves.toMatchObject({
      status: 'unavailable',
    });
    await flush();
    expectNoTimersLeft();
  });

  it('aborts a slow lookup at the PAT timeout', async () => {
    fakeAllTimers();
    const pats = resolver((_hash, signal) => hanging(signal));
    let settled = false;
    const pending = pats.resolve('hash', request(), null).then(result => {
      settled = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(PAT_LOOKUP_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({ status: 'unavailable' });
    await flush();
    expectNoTimersLeft();
  });
});

describe('flight sleep cleanup', () => {
  it('wakes an owner immediately on answer and clears its poll timer', async () => {
    fakeAllTimers();
    const scope = newCallScope();
    const call = liveness(scope, Date.now());
    const held = gate();
    startOwned(scope, call, 5_000, async answered => {
      await held.promise;
      answered();
    });
    const sleeping = sleep(scope, Date.now() + 400);
    held.release();
    await sleeping;
    await flush();
    expectNoTimersLeft();
  });

  it('polls every POLL_MS so followers and superseded owners observe shared-state updates', async () => {
    fakeAllTimers();
    const scope = newCallScope();
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const sleeping = sleep(scope, Date.now() + 300);
    expect(setSpy.mock.calls.map(callArgs => callArgs[1])).toEqual([POLL_MS]);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    await sleeping;
    expectNoTimersLeft();
  });

  /** Starts one `sleep` and advances the fake clock by the delay it scheduled. */
  async function pollOnce(
    setSpy: { mock: { calls: readonly unknown[][] } },
    scope: ReturnType<typeof newCallScope>,
    deadline: number
  ): Promise<number> {
    const pending = sleep(scope, deadline);
    const delay = Number(setSpy.mock.calls[setSpy.mock.calls.length - 1]?.[1] ?? -1);
    await vi.advanceTimersByTimeAsync(delay);
    await pending;
    return delay;
  }

  it('backs off exponentially up to MAX_POLL_MS for consecutive polls of the same deadline', async () => {
    fakeAllTimers();
    const scope = newCallScope();
    const deadline = Date.now() + 1_000;
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) delays.push(await pollOnce(setSpy, scope, deadline));
    expect(delays).toEqual([
      POLL_MS,
      POLL_MS * 2,
      POLL_MS * 4,
      POLL_MS * 8,
      POLL_MS * 16,
      MAX_POLL_MS,
      MAX_POLL_MS,
    ]);
    expectNoTimersLeft();
  });

  it('resets the poll interval when the deadline changes', async () => {
    fakeAllTimers();
    const scope = newCallScope();
    const now = Date.now();
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const first = await pollOnce(setSpy, scope, now + 1_000);
    const second = await pollOnce(setSpy, scope, now + 1_000);
    const reset = await pollOnce(setSpy, scope, now + 2_000);
    expect([first, second, reset]).toEqual([POLL_MS, POLL_MS * 2, POLL_MS]);
    expectNoTimersLeft();
  });

  it('returns immediately without a timer when the deadline has passed', async () => {
    fakeAllTimers();
    const scope = newCallScope();
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    await sleep(scope, Date.now());
    await sleep(scope, Date.now() - 100);
    expect(setSpy).not.toHaveBeenCalled();
    expectNoTimersLeft();
  });

  it('bounds the number of polls over a slow dependency wait', async () => {
    fakeAllTimers();
    const scope = newCallScope();
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const deadline = Date.now() + 400;
    let polls = 0;
    while (Date.now() < deadline) {
      await pollOnce(setSpy, scope, deadline);
      polls++;
    }
    expect(polls).toBeGreaterThan(0);
    expect(polls).toBeLessThan(15);
    expect(setSpy.mock.calls.length).toBe(polls);
    expectNoTimersLeft();
  });
});
