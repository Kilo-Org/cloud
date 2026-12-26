import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import {
  encodeBase64Url,
  feedKid,
  feedListHash,
  oidcKid,
  tokenKid,
  UTS_FEED_READ_SCOPE,
  UTS_SIGNER_COUNT,
  UTS_SIGNER_KEYS_HOLD_MS,
  UtsJwksSchema,
  type FeedKeysEntry,
  type FeedReadsBinding,
  type SignerKeysBinding,
  type SignerKeysEntry,
} from '@kilocode/uts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readConfig, type Env } from '../../src/env';
import { handleRequest } from '../../src/http';
import { admitFeedRequest, resetFeedVerifier, verifyFeedToken } from '../../src/https-auth';
import {
  KEY_SET_FRESH_MS,
  KEY_SET_MAX_SERVED_AGE_MS,
  KEY_SET_MAX_WAITERS,
  KEY_SET_READ_GUARD_MS,
  resetIsolate,
  serveKeySet,
} from '../../src/jwks';
import { FeedReader } from '../../src/reader';
import { resetFeedFailures } from '../../src/revocation';
import { TEST_STS_ISSUER, serveStsKeySet, stsToken } from './sts';

const T0 = 1_000_000_000_000;

/** A synthetic base64url value of 32 bytes; the feed Worker checks shape, not curve points. */
function base64Url32(seed: number): string {
  return `${String(seed).padStart(4, '0')}${'A'.repeat(39)}`;
}

/** A synthetic `ES384` OIDC key of signer 3. */
const OIDC_KEY = {
  kty: 'EC' as const,
  crv: 'P-384' as const,
  x: 'X'.repeat(64),
  y: 'Y'.repeat(64),
  kid: oidcKid(3, base64Url32(3)),
  alg: 'ES384' as const,
  use: 'sig' as const,
};

type OkEntry = Extract<SignerKeysEntry, { status: 'ok' }>;

/** Signer `signer`'s two keys of `generation`, as its object answered at `readAt`. */
function signerEntry(signer: number, generation = 0, readAt = Date.now()): OkEntry {
  return {
    signer,
    status: 'ok',
    keys: [0, 1].map(slot => {
      const x = base64Url32(generation * 1000 + signer * 10 + slot);
      return { kty: 'OKP', crv: 'Ed25519', x, kid: tokenKid(signer, x), alg: 'EdDSA', use: 'sig' };
    }),
    readAt,
  };
}

const allSigners = (generation = 0, readAt = Date.now()): SignerKeysEntry[] =>
  Array.from({ length: UTS_SIGNER_COUNT }, (_, signer) => signerEntry(signer, generation, readAt));

/** Feed object `feed`'s two keys of `generation`, as its object answered at `readAt`. */
function feedEntry(
  feed: number,
  generation = 0,
  readAt = Date.now()
): Extract<FeedKeysEntry, { status: 'ok' }> {
  return {
    feed,
    status: 'ok',
    keys: [0, 1].map(slot => {
      const x = base64Url32(5000 + generation * 1000 + feed * 10 + slot);
      return { kty: 'OKP', crv: 'Ed25519', x, kid: feedKid(feed, x), alg: 'EdDSA', use: 'sig' };
    }),
    readAt,
  };
}

/** Whatever a `signerKeys()` call resolves to; the feed Worker validates it. */
type MintResult = unknown;

/** The read time of the first signer answered with keys, so default feed keys age alongside. */
function readAtOf(signers: unknown[]): number {
  for (const signer of signers) {
    if (typeof signer === 'object' && signer !== null && 'readAt' in signer) {
      if (typeof signer.readAt === 'number') return signer.readAt;
    }
  }
  return Date.now();
}

/**
 * A `signerKeys()` result that carries `signers` as the mint's answer, with both feed objects
 * answering keys read when the first signer's were, unless the test names the feed entries.
 */
const answered = (
  signers: unknown[],
  feeds: unknown[] = [0, 1].map(feed => feedEntry(feed, 0, readAtOf(signers)))
): Record<string, unknown> => ({
  status: 'answered',
  answer: { signers, feeds },
});

const okAnswer = (generation = 0, readAt = Date.now()) => answered(allSigners(generation, readAt));

/**
 * Every signer failed with `status`, as the mint answers when it holds no signer keys. The feed
 * objects answer their keys, so the test shows feed keys alone never make a key set.
 */
const failedAnswer = (status: 'misconfigured' | 'unavailable') =>
  answered(Array.from({ length: UTS_SIGNER_COUNT }, (_, signer) => ({ signer, status })));

/** A mint Worker binding whose `signerKeys()` answers `answer`, counting its calls. */
function mintBinding(
  answer: () => Promise<MintResult>
): SignerKeysBinding & { calls: number; requests: unknown[] } {
  const fake = {
    calls: 0,
    requests: [] as unknown[],
    signerKeys: async (request?: unknown): Promise<MintResult> => {
      fake.calls += 1;
      fake.requests.push(request);
      return await answer();
    },
  };
  return fake;
}

/** The development feed Worker, with the mint binding the test supplies. */
function envWith(mint: SignerKeysBinding, environment = 'development'): Env {
  return {
    UTS_ENVIRONMENT: environment,
    UTS_MINT: mint,
    UTS_FEED_READS: unusedFeedReads,
    CF_VERSION_METADATA: { id: 'test-version-0001', tag: '', timestamp: '' },
  };
}

/** The key-set tests read no feed object; any call fails the test. */
const unusedFeedReads = {
  head: async () => {
    throw new Error('unexpected feed head read');
  },
  list: async () => {
    throw new Error('unexpected feed list read');
  },
  lists: async () => {
    throw new Error('unexpected feed lists read');
  },
};

const jwksRequest = (init?: RequestInit) =>
  new Request('http://localhost:8801/.well-known/jwks.json', init);

/** One key-set request, with its background work finished, as if the clock read `at`. */
async function get(mint: SignerKeysBinding, at?: number, environment?: string): Promise<Response> {
  const clock = at === undefined ? null : vi.spyOn(Date, 'now').mockReturnValue(at);
  try {
    const ctx = createExecutionContext();
    const response = await handleRequest(jwksRequest(), envWith(mint, environment), ctx);
    await waitOnExecutionContext(ctx);
    return response;
  } finally {
    clock?.mockRestore();
  }
}

const keysOf = async (response: Response) => UtsJwksSchema.parse(await response.json()).keys;

/** The `x` of each key the response lists for `signer`. */
async function xsOf(response: Response, signer: number): Promise<string[]> {
  const prefix = `uts-token-${String(signer).padStart(2, '0')}-`;
  return (await keysOf(response))
    .filter(key => key.kid.startsWith(prefix))
    .map(key => (key.kty === 'AKP' ? key.pub : key.x));
}

const xs = (signer: number, generation: number) =>
  signerEntry(signer, generation, T0).keys.map(key => (key.kty === 'AKP' ? key.pub : key.x));

/**
 * `Age` from the newest keys, the oldest keys' age beside it, and the cache limits. `max-age` is
 * at most 300 and `stale-if-error` at most 86400, and `max-age` minus `Age` plus `stale-if-error`
 * never passes the hold left, 86400 minus the oldest age: no window outlasts the oldest keys.
 */
function expectKeySetHeaders(
  response: Response,
  age: string,
  oldestAge: string,
  cacheControl: string
): void {
  expect(response.headers.get('Cache-Control')).toBe(cacheControl);
  expect(response.headers.get('Age')).toBe(age);
  expect(response.headers.get('Kilo-Key-Set-Oldest-Age')).toBe(oldestAge);
  // The absolute oldest read time is the one header a cache cannot make younger: whole
  // epoch seconds, never in the future.
  const readAt = response.headers.get('Kilo-Key-Set-Oldest-Read-At');
  expect(readAt).toMatch(/^[0-9]+$/);
  expect(Number(readAt)).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
}

/** The limits while the oldest keys are as old as the newest: 300 - Age + 86100 + Age = 86400. */
const SAME_AGE_LIMITS = 'max-age=300, stale-if-error=86100';

beforeEach(() => {
  resetIsolate();
  resetFeedFailures();
  resetFeedVerifier();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('key set endpoint', () => {
  it('serves the 32 token keys of the 16 signers and the 4 keys of the 2 feed objects, with the key-set cache header and both ages at 0', async () => {
    const response = await get(
      mintBinding(async () => okAnswer()),
      T0
    );
    expect(response.status).toBe(200);
    expectKeySetHeaders(response, '0', '0', SAME_AGE_LIMITS);
    // Keys read at T0 and served at T0: the absolute read time is T0 in epoch seconds.
    expect(response.headers.get('Kilo-Key-Set-Oldest-Read-At')).toBe(String(T0 / 1000));
    expect(response.headers.get('Content-Type')).toBe('application/json');
    const keys = await keysOf(response);
    expect(keys).toHaveLength(36);
    expect(keys.filter(key => key.kid.startsWith('uts-token-'))).toHaveLength(32);
    expect(keys.filter(key => key.kid.startsWith('uts-feed-')).map(key => key.kid)).toEqual([
      ...feedEntry(0).keys.map(key => key.kid),
      ...feedEntry(1).keys.map(key => key.kid),
    ]);
  });

  it("asks the mint Worker for the feed objects' and the OIDC keys, which a mint Worker of an earlier release leaves out", async () => {
    const mint = mintBinding(async () => okAnswer());
    expect((await get(mint, T0)).status).toBe(200);
    expect(mint.requests).toEqual([{ feeds: true, oidcAlgs: true }]);
  });

  it("publishes a signer's ES384 OIDC keys beside its token keys", async () => {
    const signers = allSigners(0, T0);
    const entry = signerEntry(3, 0, T0);
    signers[3] = { ...entry, keys: [...entry.keys, OIDC_KEY] };
    const response = await get(
      mintBinding(async () => answered(signers)),
      T0
    );
    expect(response.status).toBe(200);
    const keys = await keysOf(response);
    expect(keys).toHaveLength(37);
    expect(keys.filter(key => key.kty === 'EC')).toEqual([OIDC_KEY]);
  });

  it.each([
    ['the same read as', T0],
    ['an older read than', T0 - 60_000],
  ])(
    'drops an evicted OIDC key from a warm isolate while its signer fails, from %s its own',
    async (_name, heldReadAt) => {
      const signers = allSigners(0, T0);
      const entry = signerEntry(3, 0, T0);
      signers[3] = { ...entry, keys: [...entry.keys, OIDC_KEY] };
      const warm = await get(
        mintBinding(async () => answered(signers)),
        T0
      );
      expect((await keysOf(warm)).map(key => key.kid)).toContain(OIDC_KEY.kid);

      // The signer now fails, so the shard stands in its held keys, without the evicted one.
      const at = T0 + KEY_SET_MAX_SERVED_AGE_MS;
      const later = allSigners(0, at);
      later[3] = signerEntry(3, 0, heldReadAt);
      const response = await get(
        mintBinding(async () => ({
          status: 'answered',
          answer: {
            signers: later,
            heldSigners: [3],
            incompleteSigners: [3],
            evictedOidcKids: [OIDC_KEY.kid],
            feeds: [feedEntry(0, 0, at), feedEntry(1, 0, at)],
          },
        })),
        at
      );
      const kids = (await keysOf(response)).map(key => key.kid);
      expect(kids).not.toContain(OIDC_KEY.kid);
      expect(kids).toEqual(expect.arrayContaining(entry.keys.map(key => key.kid)));

      // Another shard held the same key from a newer pre-removal read, but has not evicted it.
      const staleAt = at + KEY_SET_MAX_SERVED_AGE_MS;
      const stale = allSigners(0, staleAt);
      stale[3] = { ...entry, readAt: T0 + 1, keys: [...entry.keys, OIDC_KEY] };
      const peer = await get(
        mintBinding(async () => answered(stale)),
        staleAt
      );
      expect((await keysOf(peer)).map(key => key.kid)).not.toContain(OIDC_KEY.kid);
    }
  );

  it('answers 404 to other paths and 405 to other methods without a read', async () => {
    const mint = mintBinding(async () => okAnswer());
    const ctx = createExecutionContext();
    const other = await handleRequest(new Request('http://localhost:8801/'), envWith(mint), ctx);
    expect(other.status).toBe(404);
    const post = await handleRequest(jwksRequest({ method: 'POST' }), envWith(mint), ctx);
    expect(post.status).toBe(405);
    expect(post.headers.get('Allow')).toBe('GET, OPTIONS');
    expect(post.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(mint.calls).toBe(0);
  });
});

describe('reads', () => {
  it('makes one mint read for concurrent cold requests in an isolate', async () => {
    const { promise: release, resolve } = Promise.withResolvers<void>();
    const mint = mintBinding(async () => {
      await release;
      return okAnswer();
    });
    const pending = Array.from({ length: 10 }, async () => {
      const ctx = createExecutionContext();
      const response = await handleRequest(jwksRequest(), envWith(mint), ctx);
      await waitOnExecutionContext(ctx);
      return response.status;
    });
    resolve();
    expect(await Promise.all(pending)).toEqual(Array.from({ length: 10 }, () => 200));
    expect(mint.calls).toBe(1);
  });

  it('gives up a mint read after the read guard, and disposes a result that lands later', async () => {
    vi.useFakeTimers({ now: T0 });
    try {
      const late = Promise.withResolvers<MintResult>();
      const mint = mintBinding(async () => await late.promise);
      const pending = get(mint);
      await vi.advanceTimersByTimeAsync(KEY_SET_READ_GUARD_MS);
      expect((await pending).status).toBe(503);
      const dispose = vi.fn();
      late.resolve({ ...okAnswer(), [Symbol.dispose]: dispose });
      await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
    } finally {
      vi.useRealTimers();
    }
  });

  it('disposes each mint result once it holds the validated copy', async () => {
    const dispose = vi.fn();
    const mint = mintBinding(async () => ({ ...okAnswer(), [Symbol.dispose]: dispose }));
    const response = await get(mint, T0);
    expect(dispose).toHaveBeenCalledOnce();
    expect(await keysOf(response)).toHaveLength(36);
  });

  it('shares no copy between isolates: a new isolate makes its own read', async () => {
    const mint = mintBinding(async () => okAnswer());
    expect((await get(mint, T0)).status).toBe(200);
    resetIsolate();
    expect((await get(mint, T0 + 1)).status).toBe(200);
    expect(mint.calls).toBe(2);
  });

  it('serves the held set without a read inside the fresh window', async () => {
    const mint = mintBinding(async () => okAnswer());
    await get(mint, T0);
    await get(mint, T0 + KEY_SET_FRESH_MS - 1);
    expect(mint.calls).toBe(1);
  });

  it('after the fresh window serves the held set with its Age and refreshes it once in the background', async () => {
    let generation = 0;
    const mint = mintBinding(async () => okAnswer(generation));
    await get(mint, T0);
    generation = 1;
    const stale = await get(mint, T0 + KEY_SET_FRESH_MS);
    expect(await xsOf(stale, 0)).toEqual(xs(0, 0));
    expectKeySetHeaders(stale, '10', '10', SAME_AGE_LIMITS);
    expect(mint.calls).toBe(2);
    const refreshed = await get(mint, T0 + KEY_SET_FRESH_MS + 1);
    expect(await xsOf(refreshed, 0)).toEqual(xs(0, 1));
    // 1 ms after the read: the hold left rounds down to 86399 seconds.
    expectKeySetHeaders(refreshed, '0', '0', 'max-age=300, stale-if-error=86099');
    expect(mint.calls).toBe(2);
  });

  it('waits for the read once the newest keys are 17 seconds old, so it never serves older ones', async () => {
    let generation = 0;
    const mint = mintBinding(async () => okAnswer(generation));
    await get(mint, T0);
    generation = 1;
    const response = await get(mint, T0 + KEY_SET_MAX_SERVED_AGE_MS);
    expect(await xsOf(response, 0)).toEqual(xs(0, 1));
  });

  it('counts the age from the signer read behind a mint Worker copy, and still reads once per guard window', async () => {
    const mint = mintBinding(async () => okAnswer(0, Date.now() - 2000));
    await get(mint, T0);
    await get(mint, T0 + KEY_SET_FRESH_MS - 2000);
    expect(mint.calls).toBe(1);
    const response = await get(mint, T0 + KEY_SET_READ_GUARD_MS);
    expectKeySetHeaders(response, '12', '12', SAME_AGE_LIMITS);
    expect(mint.calls).toBe(2);
  });

  it('counts a read time from a clock ahead of its own as the arrival time', async () => {
    const mint = mintBinding(async () => okAnswer(0, Date.now() + 60_000));
    await get(mint, T0);
    await get(mint, T0 + KEY_SET_FRESH_MS);
    expect(mint.calls).toBe(2);
  });

  it('never serves one environment the key set read for another', async () => {
    const mint = mintBinding(async () => okAnswer());
    await get(mint, T0, 'development');
    await get(mint, T0 + 1, 'production');
    expect(mint.calls).toBe(2);
  });

  it('keeps the newer keys when an older read finishes late', async () => {
    const { promise: oldAnswer, resolve: releaseOld } = Promise.withResolvers<void>();
    let call = 0;
    const mint = mintBinding(async () => {
      call += 1;
      if (call === 1) {
        await oldAnswer;
        return okAnswer(0, T0);
      }
      return okAnswer(1);
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(T0);
    const lateCtx = createExecutionContext();
    const late = handleRequest(jwksRequest(), envWith(mint), lateCtx);
    clock.mockReturnValue(T0 + KEY_SET_READ_GUARD_MS);
    const newer = await handleRequest(jwksRequest(), envWith(mint), createExecutionContext());
    expect(await xsOf(newer, 0)).toEqual(xs(0, 1));
    releaseOld();
    await late;
    await waitOnExecutionContext(lateCtx);
    clock.mockReturnValue(T0 + KEY_SET_READ_GUARD_MS + 1);
    const held = await handleRequest(jwksRequest(), envWith(mint), createExecutionContext());
    expect(await xsOf(held, 0)).toEqual(xs(0, 1));
    expect(mint.calls).toBe(2);
  });

  it('lets a waiting request take the result of a read that replaced a hung one', async () => {
    const hung = Promise.withResolvers<MintResult>();
    let call = 0;
    const mint = mintBinding(async () => {
      call += 1;
      if (call === 1) return await hung.promise;
      return okAnswer();
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(T0);
    const abandonedCtx = createExecutionContext();
    const abandoned = handleRequest(jwksRequest(), envWith(mint), abandonedCtx);
    clock.mockReturnValue(T0 + 1);
    const waiter = handleRequest(jwksRequest(), envWith(mint), createExecutionContext());
    await scheduler.wait(50);
    clock.mockReturnValue(T0 + KEY_SET_READ_GUARD_MS);
    const starter = await handleRequest(jwksRequest(), envWith(mint), createExecutionContext());
    expect(starter.status).toBe(200);
    expect((await waiter).status).toBe(200);
    expect(mint.calls).toBe(2);
    hung.resolve(okAnswer());
    await abandoned;
    await waitOnExecutionContext(abandonedCtx);
  });
});

describe('waiter pools', () => {
  it('isolates public waiters from authenticated bootstrap and FeedReader RPCs through their entrypoints', async () => {
    await serveStsKeySet();
    const stall = Promise.withResolvers<MintResult>();
    const headGate = Promise.withResolvers<void>();
    let httpsHeadCalls = 0;
    let rpcHeadCalls = 0;
    // Release both heads as soon as each entrypoint reaches its own read, so the test's own
    // scheduling cannot race the production head timeout held by the gate.
    const noteHead = (kind: 'https' | 'rpc'): void => {
      if (kind === 'https') httpsHeadCalls += 1;
      else rpcHeadCalls += 1;
      if (httpsHeadCalls >= 1 && rpcHeadCalls >= 1) headGate.resolve();
    };
    const mint = mintBinding(async () => await stall.promise);
    const list =
      '{"revoked_before":{},"revoked_sids":["g-1"],"revoked_kids":[],"revoked_pat_ids":[],"blocked_accounts":[]}';
    const listHash = await feedListHash(new Uint8Array(new TextEncoder().encode(list)));
    const issuedAt = Math.floor(Date.now() / 1000) - 3;
    const head = [
      encodeBase64Url(new TextEncoder().encode('{"alg":"EdDSA"}')),
      encodeBase64Url(
        new TextEncoder().encode(JSON.stringify({ iat: issuedAt, list_hash: listHash }))
      ),
      'signature',
    ].join('.');
    const readsFor = (onHead: () => void): FeedReadsBinding => ({
      head: async () => {
        onHead();
        await headGate.promise;
        return { status: 'ok', head, listHash, issuedAt };
      },
      list: async (_feed, hash) =>
        hash === listHash ? { status: 'ok', list } : { status: 'not_found' },
      lists: async (_feed, hashes) => ({
        status: 'ok',
        lists: hashes.map(hash =>
          hash === listHash ? { status: 'ok' as const, list } : { status: 'not_found' as const }
        ),
      }),
    });
    const baseEnv = { ...envWith(mint), STS_URL: TEST_STS_ISSUER };
    const httpsEnv: Env = {
      ...baseEnv,
      UTS_FEED_READS: readsFor(() => {
        noteHead('https');
      }),
    };
    const rpcEnv: Env = {
      ...baseEnv,
      UTS_FEED_READS: readsFor(() => {
        noteHead('rpc');
      }),
    };
    try {
      // Sign both tokens and warm both verifier surfaces before the head reads start, so first
      // signing, key-set fetch and key import cannot spend the head's deadline.
      const webToken = await stsToken({ workload: 'web' });
      const readerToken = await stsToken({ workload: 'session-sync' });
      const warmHttpsCtx = createExecutionContext();
      const warmRpcCtx = createExecutionContext();
      expect(
        (
          await admitFeedRequest(
            new Request('https://example.test/revocation/bootstrap', {
              headers: { Authorization: `Bearer ${webToken}` },
            }),
            readConfig(httpsEnv),
            warmHttpsCtx
          )
        ).status
      ).toBe('admitted');
      expect(
        await verifyFeedToken(readerToken, readConfig(rpcEnv), warmRpcCtx, UTS_FEED_READ_SCOPE)
      ).toEqual({ ok: true, workload: 'session-sync' });
      await waitOnExecutionContext(warmHttpsCtx);
      await waitOnExecutionContext(warmRpcCtx);
      const publicWaiters = Array.from({ length: KEY_SET_MAX_WAITERS }, async () => {
        const ctx = createExecutionContext();
        const response = await handleRequest(jwksRequest(), baseEnv, ctx);
        await waitOnExecutionContext(ctx);
        return response;
      });
      const excess = await handleRequest(jwksRequest(), baseEnv, createExecutionContext());
      expect(excess.status).toBe(503);
      expect(await excess.json()).toEqual({ error: 'temporarily_unavailable' });

      const httpsCtx = createExecutionContext();
      const httpsBootstrap = handleRequest(
        new Request('https://example.test/revocation/bootstrap', {
          headers: { Authorization: `Bearer ${webToken}` },
        }),
        httpsEnv,
        httpsCtx
      );
      const readerCtx = Object.assign(createExecutionContext(), {
        props: { caller: 'session-sync' },
      });
      const reader = new FeedReader(readerCtx, rpcEnv);
      const readerBootstrap = reader.bootstrap(undefined, readerToken);
      // Each entrypoint must reach its own head read while the public pool is full and the
      // shared mint fill is still stalled; one entrypoint's hedge alone must not satisfy this.
      await vi.waitFor(() => {
        expect(httpsHeadCalls).toBeGreaterThanOrEqual(1);
        expect(rpcHeadCalls).toBeGreaterThanOrEqual(1);
      });

      stall.resolve(okAnswer());
      headGate.resolve();
      const [httpsResponse, readerResult] = await Promise.all([httpsBootstrap, readerBootstrap]);
      await waitOnExecutionContext(httpsCtx);
      await waitOnExecutionContext(readerCtx);
      expect(httpsResponse.status).toBe(200);
      expect(await httpsResponse.json()).toMatchObject({ head });
      expect(readerResult).toMatchObject({ status: 'ok', head });
      expect((await Promise.all(publicWaiters)).map(response => response.status)).toEqual(
        Array.from({ length: KEY_SET_MAX_WAITERS }, () => 200)
      );
    } finally {
      headGate.resolve();
      stall.resolve(okAnswer());
    }
  });

  it('reclaims expired waiter slots whose requests never reach their finally', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(T0);
    try {
      const stall = Promise.withResolvers<MintResult>();
      let calls = 0;
      const mint = mintBinding(async () => {
        calls += 1;
        if (calls === 1) return await stall.promise;
        return okAnswer();
      });
      const config = readConfig(envWith(mint));
      const abandoned = Array.from({ length: KEY_SET_MAX_WAITERS }, () =>
        serveKeySet(mint, config, createExecutionContext(), 'public')
      );
      // Move past the waiter deadlines without letting the abandoned requests finish.
      clock.mockReturnValue(T0 + KEY_SET_READ_GUARD_MS);
      const recovered = await serveKeySet(mint, config, createExecutionContext(), 'public');
      expect(recovered.status).toBe('ok');
      stall.resolve(okAnswer());
      await Promise.allSettled(abandoned);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('signers', () => {
  it("takes a healthy signer's new keys while another signer fails, and keeps the failed signer's keys", async () => {
    let failing = false;
    const mint = mintBinding(async () => {
      if (!failing) return okAnswer(0);
      const signers = allSigners(0);
      signers[3] = signerEntry(3, 1);
      signers[7] = { signer: 7, status: 'unavailable' };
      return answered(signers);
    });
    await get(mint, T0);
    failing = true;
    const response = await get(mint, T0 + 20_000);
    expect(response.status).toBe(200);
    expect(await xsOf(response.clone(), 3)).toEqual(xs(3, 1));
    expect(await xsOf(response.clone(), 7)).toEqual(xs(7, 0));
    expect(await keysOf(response.clone())).toHaveLength(36);
    expectKeySetHeaders(response, '0', '20', 'max-age=300, stale-if-error=86080');
  });

  it('keeps Age from the healthy signers past the 5-minute lifetime while one signer fails, and its oldest age grows', async () => {
    let failing = false;
    const mint = mintBinding(async () => {
      if (!failing) return okAnswer(0);
      const signers = allSigners(0);
      signers[7] = { signer: 7, status: 'unavailable' };
      return answered(signers);
    });
    await get(mint, T0);
    failing = true;
    expectKeySetHeaders(
      await get(mint, T0 + 20_000),
      '0',
      '20',
      'max-age=300, stale-if-error=86080'
    );
    const late = await get(mint, T0 + 400_000);
    expectKeySetHeaders(late, '0', '400', 'max-age=300, stale-if-error=85700');
    expect(await xsOf(late, 7)).toEqual(xs(7, 0));
    expect(mint.calls).toBe(3);
    const held = await get(mint, T0 + 405_000);
    expectKeySetHeaders(held, '5', '405', 'max-age=300, stale-if-error=85700');
    expect(mint.calls).toBe(3);
  });

  it('takes keys the mint Worker held for a failed signer, with their own read time', async () => {
    const mint = mintBinding(async () => {
      const signers = allSigners(0);
      signers[7] = signerEntry(7, 0, Date.now() - 3600 * 1000);
      return answered(signers);
    });
    const response = await get(mint, T0);
    expect(await xsOf(response.clone(), 7)).toEqual(xs(7, 0));
    expectKeySetHeaders(response, '0', '3600', 'max-age=300, stale-if-error=82500');
  });

  it("ends both HTTP cache windows when the oldest keys' 24-hour hold ends", async () => {
    for (const [heldFor, cacheControl] of [
      [86_100, 'max-age=300, stale-if-error=0'],
      [86_300, 'max-age=100, stale-if-error=0'],
      [86_399, 'max-age=1, stale-if-error=0'],
    ] as const) {
      resetIsolate();
      const mint = mintBinding(async () => {
        const signers = allSigners(0);
        signers[7] = signerEntry(7, 0, Date.now() - heldFor * 1000);
        return answered(signers);
      });
      const response = await get(mint, T0);
      expect(await xsOf(response.clone(), 7)).toEqual(xs(7, 0));
      expectKeySetHeaders(response, '0', String(heldFor), cacheControl);
    }
  });

  it("keeps its own newer keys for a signer over the mint Worker's older held ones", async () => {
    let olderHeld = false;
    const mint = mintBinding(async () => {
      const signers = allSigners(0);
      if (olderHeld) signers[7] = signerEntry(7, 2, T0 - 1000);
      return answered(signers);
    });
    await get(mint, T0);
    olderHeld = true;
    const response = await get(mint, T0 + KEY_SET_MAX_SERVED_AGE_MS);
    expect(await xsOf(response, 7)).toEqual(xs(7, 0));
  });

  it('drops a signer whose keys are 24 hours old and serves the other signers', async () => {
    let failing = false;
    const mint = mintBinding(async () => {
      if (!failing) return okAnswer(0);
      const signers = allSigners(0);
      signers[7] = { signer: 7, status: 'unavailable' };
      return answered(signers);
    });
    await get(mint, T0);
    failing = true;
    const response = await get(mint, T0 + UTS_SIGNER_KEYS_HOLD_MS);
    expect(response.status).toBe(200);
    expect(await xsOf(response.clone(), 7)).toEqual([]);
    expect(await keysOf(response)).toHaveLength(34);
  });

  it("keeps a failing feed object's keys and drops them 24 hours after its last good read", async () => {
    let failing = false;
    const mint = mintBinding(async () => {
      if (!failing) return okAnswer(0, T0);
      const later = Date.now();
      return answered(allSigners(0, later), [
        { feed: 0, status: 'unavailable' },
        feedEntry(1, 0, later),
      ]);
    });
    await get(mint, T0);
    failing = true;
    const held = await get(mint, T0 + KEY_SET_MAX_SERVED_AGE_MS);
    const heldKids = (await keysOf(held.clone())).map(key => key.kid);
    expect(heldKids).toEqual(expect.arrayContaining(feedEntry(0).keys.map(key => key.kid)));
    expect(held.headers.get('Kilo-Key-Set-Oldest-Age')).toBe(
      String(KEY_SET_MAX_SERVED_AGE_MS / 1000)
    );
    const dropped = await get(mint, T0 + UTS_SIGNER_KEYS_HOLD_MS);
    const kids = (await keysOf(dropped)).map(key => key.kid);
    expect(kids.filter(kid => kid.startsWith('uts-feed-0-'))).toEqual([]);
    expect(kids.filter(kid => kid.startsWith('uts-feed-1-'))).toHaveLength(2);
  });
});

describe('failures', () => {
  it('keeps serving the held set while reads fail, with its Age, for up to 24 hours', async () => {
    let fail = false;
    const mint = mintBinding(async () => {
      if (fail) throw new Error('network connection lost');
      return okAnswer();
    });
    await get(mint, T0);
    fail = true;
    const held = await get(mint, T0 + 60_000);
    expect(held.status).toBe(200);
    expectKeySetHeaders(held, '60', '60', SAME_AGE_LIMITS);
    const last = await get(mint, T0 + UTS_SIGNER_KEYS_HOLD_MS - 1000);
    expect(last.status).toBe(200);
    expectKeySetHeaders(last, '86399', '86399', SAME_AGE_LIMITS);
    const expired = await get(mint, T0 + UTS_SIGNER_KEYS_HOLD_MS + KEY_SET_READ_GUARD_MS);
    expect(expired.status).toBe(503);
  });

  it('keeps serving the held set after any failed read: a refused caller or an invalid answer', async () => {
    for (const failure of [() => ({ status: 'refused' }), () => answered([])]) {
      resetIsolate();
      let fail = false;
      const mint = mintBinding(async () => (fail ? failure() : okAnswer()));
      await get(mint, T0);
      fail = true;
      expect((await get(mint, T0 + KEY_SET_MAX_SERVED_AGE_MS)).status).toBe(200);
      expect(mint.calls).toBe(2);
    }
  });

  it('marks every signer incomplete after a failed whole-keyset read, and a later successful read clears it', async () => {
    let fail = false;
    const mint = mintBinding(async () => {
      if (fail) throw new Error('network connection lost');
      return okAnswer();
    });
    const fresh = await get(mint, T0);
    expect(fresh.status).toBe(200);
    expect(fresh.headers.get('Kilo-Key-Set-Incomplete-Signers')).toBeNull();
    fail = true;
    const held = await get(mint, T0 + KEY_SET_MAX_SERVED_AGE_MS);
    expect(held.status).toBe(200);
    expect(held.headers.get('Kilo-Key-Set-Incomplete-Signers')).toBe(
      '0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15'
    );
    fail = false;
    const cleared = await get(mint, T0 + KEY_SET_MAX_SERVED_AGE_MS + KEY_SET_READ_GUARD_MS);
    expect(cleared.status).toBe(200);
    expect(cleared.headers.get('Kilo-Key-Set-Incomplete-Signers')).toBeNull();
  });

  it('answers 503 with Retry-After when it holds nothing, and reads at most once per guard window', async () => {
    let fail = true;
    const mint = mintBinding(async () => {
      if (fail) throw new Error('network connection lost');
      return okAnswer();
    });
    const failed = await get(mint, T0);
    expect(failed.status).toBe(503);
    expect(failed.headers.get('Retry-After')).toBe('10');
    expect(failed.headers.get('Cache-Control')).toBe('no-store');
    expect(await failed.json()).toEqual({ error: 'temporarily_unavailable' });
    expect((await get(mint, T0 + KEY_SET_READ_GUARD_MS - 1)).status).toBe(503);
    expect(mint.calls).toBe(1);
    fail = false;
    expect((await get(mint, T0 + KEY_SET_READ_GUARD_MS)).status).toBe(200);
    expect(mint.calls).toBe(2);
  });

  it('keeps no keys from a result that is not a signer-keys read, null and undefined included', async () => {
    const results = [
      { status: 'answered' },
      { signers: allSigners() },
      { status: 'other' },
      null,
      undefined,
    ];
    for (const result of results) {
      resetIsolate();
      expect((await get(mintBinding(async () => result))).status).toBe(500);
    }
  });

  it('answers 500 when the key-set shard refused to load', async () => {
    const response = await get(mintBinding(async () => ({ status: 'misconfigured' })));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'server_error' });
  });

  it('answers 503 when the mint Worker has keys for no signer, even with both feed objects keyed', async () => {
    expect((await get(mintBinding(async () => failedAnswer('unavailable')))).status).toBe(503);
  });

  it('answers 503, not a feed-keys-only set, to an isolate that holds no signer keys', async () => {
    let failing = false;
    const mint = mintBinding(async () => (failing ? failedAnswer('unavailable') : okAnswer(0, T0)));
    await get(mint, T0);
    failing = true;
    const response = await get(mint, T0 + UTS_SIGNER_KEYS_HOLD_MS);
    expect(response.status).toBe(503);
  });

  it("counts Age from the signers' held read time, not from fresh feed-object keys", async () => {
    // Every signer answers only the keys its shard held from a read 120 s ago; the feed objects
    // were read now.
    const held = T0 - 120_000;
    const answer = answered(allSigners(0, held), [feedEntry(0, 0, T0), feedEntry(1, 0, T0)]);
    const response = await get(
      mintBinding(async () => answer),
      T0
    );
    expect(response.status).toBe(200);
    expectKeySetHeaders(response, '120', '120', SAME_AGE_LIMITS);
  });

  it('answers 503 to an answer without the feed objects, from a mint Worker of the previous release', async () => {
    const response = await get(
      mintBinding(async () => ({ status: 'answered', answer: { signers: allSigners() } }))
    );
    expect(response.status).toBe(503);
  });

  it('answers 500 when the mint Worker refuses this caller or a signer object is misconfigured', async () => {
    for (const answer of [() => ({ status: 'refused' }), () => failedAnswer('misconfigured')]) {
      resetIsolate();
      const response = await get(mintBinding(async () => answer()));
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'server_error' });
    }
  });

  it('answers 500 for an answer without every signer, with a private key part, or with a duplicate kid', async () => {
    const missing = { signers: allSigners().slice(1) };
    const withPrivate = allSigners();
    const first = signerEntry(0);
    withPrivate[0] = { ...first, keys: first.keys.map(key => ({ ...key, d: base64Url32(1) })) };
    const duplicated = allSigners();
    const third = signerEntry(3);
    duplicated[3] = { ...third, keys: [...third.keys, ...third.keys] };
    for (const body of [missing, { signers: withPrivate }, { signers: duplicated }]) {
      resetIsolate();
      expect((await get(mintBinding(async () => answered(body.signers)))).status).toBe(500);
    }
  });
});

describe('incomplete signers and missing feed keys', () => {
  it('answers 503 when both feed objects have no keys, so a verifier keeps its last good set', async () => {
    const answer = answered(allSigners(), [
      { feed: 0, status: 'unavailable' },
      { feed: 1, status: 'unavailable' },
    ]);
    const response = await get(
      mintBinding(async () => answer),
      T0
    );
    expect(response.status).toBe(503);
  });

  it('keeps the held feed keys when a later answer carries none', async () => {
    let degraded = false;
    const mint = mintBinding(async () =>
      degraded
        ? answered(allSigners(1), [
            { feed: 0, status: 'unavailable' },
            { feed: 1, status: 'unavailable' },
          ])
        : okAnswer(0, T0)
    );
    expect((await get(mint, T0)).status).toBe(200);
    degraded = true;
    const response = await get(mint, T0 + KEY_SET_FRESH_MS);
    expect(response.status).toBe(200);
    expect((await keysOf(response)).map(key => key.kid)).toEqual(
      expect.arrayContaining(feedEntry(0, 0).keys.map(key => key.kid))
    );
  });

  it('names every signer that answered no keys in the key-set header', async () => {
    const signers = allSigners(0, T0);
    signers[4] = { signer: 4, status: 'unavailable' };
    signers[9] = { signer: 9, status: 'misconfigured' };
    const response = await get(
      mintBinding(async () => answered(signers)),
      T0
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Kilo-Key-Set-Incomplete-Signers')).toBe('4,9');
  });

  it('marks an explicit failure of a rolled-back mint answer incomplete without being told', async () => {
    let rolledBack = false;
    const mint = mintBinding(async () => {
      if (!rolledBack) return okAnswer(0, T0);
      const signers = allSigners(0, T0);
      signers[11] = { signer: 11, status: 'unavailable' };
      // A mint Worker of the base release names no incomplete and no held signers at all.
      return {
        status: 'answered',
        answer: { signers, feeds: [feedEntry(0, 0, T0), feedEntry(1, 0, T0)] },
      };
    });
    const complete = await get(mint, T0);
    expect(complete.status).toBe(200);
    expect(complete.headers.get('Kilo-Key-Set-Incomplete-Signers')).toBeNull();
    rolledBack = true;
    const degraded = await get(mint, T0 + 20_000);
    expect(degraded.status).toBe(200);
    // Its held keys still verify, and a verifier counts signer 11 as retryable rather than unknown.
    expect(degraded.headers.get('Kilo-Key-Set-Incomplete-Signers')).toBe('11');
    expect(await xsOf(degraded, 11)).toEqual(xs(11, 0));
  });

  it('names a signer whose keys the mint held, and omits the header when every signer answered', async () => {
    let failing = false;
    const mint = mintBinding(async () => {
      if (!failing) return okAnswer(0, T0);
      const signers = allSigners(0, T0);
      signers[7] = { signer: 7, status: 'unavailable' };
      return {
        status: 'answered',
        answer: {
          signers,
          feeds: [feedEntry(0, 0, T0), feedEntry(1, 0, T0)],
          heldSigners: [7],
          incompleteSigners: [7],
        },
      };
    });
    const complete = await get(mint, T0);
    expect(complete.status).toBe(200);
    expect(complete.headers.get('Kilo-Key-Set-Incomplete-Signers')).toBeNull();
    failing = true;
    const held = await get(mint, T0 + 20_000);
    expect(held.status).toBe(200);
    expect(held.headers.get('Kilo-Key-Set-Incomplete-Signers')).toBe('7');
  });

  it('classifies misconfigured only from the key group that prevented serving', async () => {
    const transientSignersWithOneMisconfiguredFeed = mintBinding(async () => ({
      status: 'answered',
      answer: {
        signers: Array.from({ length: UTS_SIGNER_COUNT }, (_, signer) => ({
          signer,
          status: 'unavailable' as const,
        })),
        feeds: [feedEntry(0, 0, T0), { feed: 1, status: 'misconfigured' }],
      },
    }));
    const retryable = await get(transientSignersWithOneMisconfiguredFeed, T0);
    expect(retryable.status).toBe(503);

    resetIsolate();
    const allFeedsMisconfigured = mintBinding(async () => ({
      status: 'answered',
      answer: {
        signers: allSigners(0, T0),
        feeds: [
          { feed: 0, status: 'misconfigured' },
          { feed: 1, status: 'misconfigured' },
        ],
      },
    }));
    const deployError = await get(allFeedsMisconfigured, T0);
    expect(deployError.status).toBe(500);
    expect(deployError.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  it('serves wildcard CORS and OPTIONS preflight on JWKS, and never on internal feed routes', async () => {
    const mint = mintBinding(async () => okAnswer(0, T0));
    const ok = await get(mint, T0);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const exposed = ok.headers.get('Access-Control-Expose-Headers') ?? '';
    expect(exposed).toContain('Age');
    expect(exposed).toContain('Kilo-Key-Set-Oldest-Age');
    expect(exposed).toContain('Kilo-Key-Set-Oldest-Read-At');
    expect(exposed).toContain('Kilo-Key-Set-Incomplete-Signers');
    expect(exposed).toContain('Retry-After');

    const preflight = await handleRequest(
      jwksRequest({ method: 'OPTIONS' }),
      envWith(mint),
      createExecutionContext()
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toBe('GET, OPTIONS');

    const feedPreflight = await handleRequest(
      new Request('http://localhost:8801/revocation/head', { method: 'OPTIONS' }),
      envWith(mint),
      createExecutionContext()
    );
    expect(feedPreflight.status).toBe(405);
    expect(feedPreflight.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
});
