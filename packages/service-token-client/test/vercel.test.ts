import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IdentityTokenSource, MintRequest } from '@kilocode/sts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { DENIED_RECHECK_MS } from '../src/client';
import { createHttpServiceTokens } from '../src/http';
import type { ServiceTokens } from '../src/types';
import {
  DEFAULT_SETTINGS,
  VERCEL_EXCHANGE_URL,
  getVercelRuntimeOidcToken,
  vercelExchange,
  vercelIdentity,
  type Exchange,
  type SharedCache,
} from '../src/vercel';

const STS = 'https://sts.test';

function unsignedJwt(claims: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}.signature`;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

const DEPLOYMENT = {
  owner: 'kilocode',
  iss: 'https://oidc.vercel.com/kilocode',
  aud: 'https://vercel.com/kilocode',
  owner_id: 'team_T1',
  project_id: 'prj_P1',
  environment: 'production',
  deployment_id: 'dpl_D1',
};

/** The `act` Vercel adds on an exchange: the base token's audience, the team default. */
const ACT = { iat: nowSeconds(), aud: 'https://vercel.com/kilocode' };

function memoryCache(): SharedCache {
  const entries = new Map<string, { value: unknown; expiresAt: number }>();
  return {
    async get(key) {
      const entry = entries.get(key);
      return entry !== undefined && entry.expiresAt > Date.now()
        ? structuredClone(entry.value)
        : null;
    },
    async set(key, value, { ttl }) {
      entries.set(key, { value: structuredClone(value), expiresAt: Date.now() + ttl * 1000 });
    },
    async delete(key) {
      entries.delete(key);
    },
  };
}

/** Exchanges for `aud`, keeping the base token's claims and `exp`, like Vercel. */
function exchangeLikeVercel(): { exchange: Exchange; calls: string[] } {
  const calls: string[] = [];
  const exchange: Exchange = async (baseToken, audience) => {
    calls.push(audience);
    const claims = JSON.parse(Buffer.from(baseToken.split('.')[1] ?? '', 'base64url').toString());
    return { kind: 'token', token: unsignedJwt({ ...claims, aud: audience, act: ACT }) };
  };
  return { exchange, calls };
}

describe('vercelIdentity', () => {
  it('reads the base token per call, never when it is created', async () => {
    const getBaseToken = vi.fn(async () =>
      unsignedJwt({ ...DEPLOYMENT, iat: nowSeconds(), exp: nowSeconds() + 7200 })
    );
    const { exchange } = exchangeLikeVercel();
    const identity = vercelIdentity({
      stsAudience: STS,
      cache: memoryCache(),
      getBaseToken,
      exchange,
    });
    expect(getBaseToken).not.toHaveBeenCalled();
    await identity();
    await identity();
    expect(getBaseToken).toHaveBeenCalledTimes(2);
  });

  it('keeps the exchanged token until 60 seconds before its exp, then exchanges again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.UTC(2026, 10, 26, 12, 0, 0));
      const exp = nowSeconds() + 900;
      const base = unsignedJwt({ ...DEPLOYMENT, iat: nowSeconds(), exp });
      const { exchange, calls } = exchangeLikeVercel();
      const identity = vercelIdentity({
        stsAudience: STS,
        cache: memoryCache(),
        getBaseToken: async () => base,
        exchange,
        settings: { jitterMs: 1, settleMs: 1 },
      });

      const first = await identity();
      expect(JSON.parse(Buffer.from(first.split('.')[1], 'base64url').toString())).toMatchObject({
        aud: STS,
        exp,
      });
      vi.setSystemTime((exp - 61) * 1000);
      expect(await identity()).toBe(first);
      expect(calls).toEqual([STS]);

      // Under 60 s left: the token is no longer used, and a base token this close to exp fails fast.
      vi.setSystemTime((exp - 59) * 1000);
      await expect(identity()).rejects.toThrow('the base token expires within 60 seconds');
      expect(calls).toEqual([STS]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares one cold acquisition between concurrent callers instead of exchanging twice', async () => {
    const exp = nowSeconds() + 7200;
    const exchanged = unsignedJwt({ ...DEPLOYMENT, aud: STS, act: ACT, iat: nowSeconds(), exp });
    const gate = Promise.withResolvers<void>();
    let exchanges = 0;
    const exchange: Exchange = async () => {
      exchanges += 1;
      await gate.promise;
      return { kind: 'token', token: exchanged };
    };
    const identity = vercelIdentity({
      stsAudience: STS,
      cache: memoryCache(),
      getBaseToken: async () =>
        unsignedJwt({ ...DEPLOYMENT, iat: nowSeconds(), exp: nowSeconds() + 7200 }),
      exchange,
      // Without claim arbitration both callers would exchange on their own: coalescing is what
      // brings the cold wave down to one exchange.
      settings: { claim: false, jitterMs: 1, settleMs: 1 },
    });

    const first = identity();
    const second = identity();
    await vi.waitFor(() => expect(exchanges).toBe(1));
    gate.resolve();
    expect(await first).toBe(exchanged);
    expect(await second).toBe(exchanged);
    expect(exchanges).toBe(1);
    // The pending entry cleared on settle: a later call reads memory and still exchanges never.
    expect(await identity()).toBe(exchanged);
    expect(exchanges).toBe(1);
  });

  it('stops sharing an acquisition once its identity is refused', async () => {
    const exp = nowSeconds() + 7200;
    const tokenFor = (n: number) =>
      unsignedJwt({ ...DEPLOYMENT, aud: STS, act: ACT, iat: 1_700_000_000, exp, n });
    const gate = Promise.withResolvers<void>();
    let exchanges = 0;
    const exchange: Exchange = async () => {
      exchanges += 1;
      const token = tokenFor(exchanges);
      if (exchanges === 1) await gate.promise;
      return { kind: 'token', token };
    };
    const identity = vercelIdentity({
      stsAudience: STS,
      cache: memoryCache(),
      getBaseToken: async () =>
        unsignedJwt({ ...DEPLOYMENT, iat: nowSeconds(), exp: nowSeconds() + 7200 }),
      exchange,
      settings: { claim: false, jitterMs: 1, settleMs: 1 },
    });

    const shared1 = identity();
    const shared2 = identity();
    await vi.waitFor(() => expect(exchanges).toBe(1));
    // STS refuses the identity the pending acquisition will produce: a caller after the refusal
    // must not join it, so it starts its own acquisition (a second exchange).
    await identity.invalidate?.(tokenFor(1));
    const afterRefusal = identity();
    await vi.waitFor(() => expect(exchanges).toBe(2));
    gate.resolve();
    expect(await shared1).toBe(tokenFor(1));
    expect(await shared2).toBe(tokenFor(1));
    expect(await afterRefusal).toBe(tokenFor(2));
    expect(exchanges).toBe(2);
  });

  it('probes for a held exchanged token without exchanging', async () => {
    const { exchange, calls } = exchangeLikeVercel();
    const identity = vercelIdentity({
      stsAudience: STS,
      cache: memoryCache(),
      getBaseToken: async () =>
        unsignedJwt({ ...DEPLOYMENT, iat: nowSeconds(), exp: nowSeconds() + 7200 }),
      exchange,
      settings: { claim: false, jitterMs: 1, settleMs: 1 },
    });

    expect(await identity.isExchangedTokenHeld()).toBe(false);
    expect(calls).toEqual([]);
    await identity();
    expect(calls).toEqual([STS]);
    expect(await identity.isExchangedTokenHeld()).toBe(true);
    // The probe read memory/the cache only: still exactly one exchange.
    expect(calls).toEqual([STS]);
  });

  it('fails the call with the algorithm detail, never a token', async () => {
    const identity = vercelIdentity({
      stsAudience: STS,
      cache: memoryCache(),
      getBaseToken: async () => unsignedJwt({ iat: nowSeconds(), exp: nowSeconds() + 7200 }),
      exchange: exchangeLikeVercel().exchange,
    });
    await expect(identity()).rejects.toThrow(
      'no Vercel token for the STS audience: the base token lacks a deployment claim'
    );
  });
});

describe('runtime OIDC base token source (env/file only)', () => {
  const REQ_CONTEXT_SYMBOL = Symbol.for('@vercel/request-context');

  async function withRuntimeOidcState(
    setup: {
      envToken?: string;
      tokenFile?: string;
      requestHeaderToken?: string;
    },
    run: () => Promise<void>
  ): Promise<void> {
    const prevToken = process.env.VERCEL_OIDC_TOKEN;
    const prevFile = process.env.VERCEL_OIDC_TOKEN_FILE;
    const globalRecord = globalThis as typeof globalThis & {
      [REQ_CONTEXT_SYMBOL]?: unknown;
    };
    const hadReqContext = REQ_CONTEXT_SYMBOL in globalRecord;
    const prevReqContext = globalRecord[REQ_CONTEXT_SYMBOL];

    if (setup.envToken === undefined) delete process.env.VERCEL_OIDC_TOKEN;
    else process.env.VERCEL_OIDC_TOKEN = setup.envToken;

    if (setup.tokenFile === undefined) delete process.env.VERCEL_OIDC_TOKEN_FILE;
    else process.env.VERCEL_OIDC_TOKEN_FILE = setup.tokenFile;

    if (setup.requestHeaderToken === undefined) {
      delete globalRecord[REQ_CONTEXT_SYMBOL];
    } else {
      const headerToken = setup.requestHeaderToken;
      globalRecord[REQ_CONTEXT_SYMBOL] = {
        get: () => ({ headers: { 'x-vercel-oidc-token': headerToken } }),
      };
    }

    try {
      await run();
    } finally {
      if (prevToken === undefined) delete process.env.VERCEL_OIDC_TOKEN;
      else process.env.VERCEL_OIDC_TOKEN = prevToken;

      if (prevFile === undefined) delete process.env.VERCEL_OIDC_TOKEN_FILE;
      else process.env.VERCEL_OIDC_TOKEN_FILE = prevFile;

      if (hadReqContext) globalRecord[REQ_CONTEXT_SYMBOL] = prevReqContext;
      else delete globalRecord[REQ_CONTEXT_SYMBOL];
    }
  }

  it('ignores inbound x-vercel-oidc-token request-context headers and uses VERCEL_OIDC_TOKEN instead of selecting a victim cache entry', async () => {
    const cache = memoryCache();
    const exp = nowSeconds() + 7200;
    const victimBase = unsignedJwt({
      ...DEPLOYMENT,
      deployment_id: 'dpl_VICTIM',
      iat: nowSeconds(),
      exp,
    });
    const ownBase = unsignedJwt({
      ...DEPLOYMENT,
      deployment_id: 'dpl_OWN',
      iat: nowSeconds(),
      exp,
    });

    // Seed the shared Runtime Cache with the victim deployment's exchanged STS token.
    const victimIdentity = vercelIdentity({
      stsAudience: STS,
      cache,
      getBaseToken: async () => victimBase,
      exchange: exchangeLikeVercel().exchange,
      settings: { jitterMs: 1, settleMs: 1 },
    });
    const victimExchanged = await victimIdentity();

    await withRuntimeOidcState({ envToken: ownBase, requestHeaderToken: victimBase }, async () => {
      const { exchange, calls } = exchangeLikeVercel();
      // Default getBaseToken: must read process.env.VERCEL_OIDC_TOKEN, never request headers.
      const identity = vercelIdentity({
        stsAudience: STS,
        cache,
        exchange,
        settings: { jitterMs: 1, settleMs: 1 },
      });

      // Probe must see dpl_OWN (cold), not dpl_VICTIM (warm in cache).
      expect(await identity.isExchangedTokenHeld()).toBe(false);

      const exchanged = await identity();
      expect(exchanged).not.toBe(victimExchanged);
      expect(calls).toEqual([STS]);
      expect(
        JSON.parse(Buffer.from(exchanged.split('.')[1] ?? '', 'base64url').toString('utf8'))
      ).toMatchObject({
        deployment_id: 'dpl_OWN',
        aud: STS,
      });
    });
  });

  it('reads VERCEL_OIDC_TOKEN_FILE on each call and prefers it over VERCEL_OIDC_TOKEN and request headers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vercel-oidc-file-'));
    const tokenFile = join(dir, 'oidc-token');
    const exp = nowSeconds() + 7200;
    const fileToken1 = unsignedJwt({
      ...DEPLOYMENT,
      deployment_id: 'dpl_FILE_1',
      iat: nowSeconds(),
      exp,
    });
    const fileToken2 = unsignedJwt({
      ...DEPLOYMENT,
      deployment_id: 'dpl_FILE_2',
      iat: nowSeconds() + 10,
      exp: exp + 10,
    });
    const envToken = unsignedJwt({
      ...DEPLOYMENT,
      deployment_id: 'dpl_ENV',
      iat: nowSeconds(),
      exp,
    });
    const headerToken = unsignedJwt({
      ...DEPLOYMENT,
      deployment_id: 'dpl_HEADER',
      iat: nowSeconds(),
      exp,
    });

    try {
      await writeFile(tokenFile, `${fileToken1}\n`, 'utf8');
      await withRuntimeOidcState(
        { tokenFile, envToken, requestHeaderToken: headerToken },
        async () => {
          expect(await getVercelRuntimeOidcToken()).toBe(fileToken1);

          const { exchange, calls } = exchangeLikeVercel();
          const identity = vercelIdentity({
            stsAudience: STS,
            cache: memoryCache(),
            exchange,
            settings: { jitterMs: 1, settleMs: 1 },
          });

          const first = await identity();
          expect(
            JSON.parse(Buffer.from(first.split('.')[1] ?? '', 'base64url').toString('utf8'))
          ).toMatchObject({ deployment_id: 'dpl_FILE_1', aud: STS });

          // Rotating the file on disk must be picked up on the next call.
          await writeFile(tokenFile, `  ${fileToken2}  \n`, 'utf8');
          const second = await identity();
          expect(
            JSON.parse(Buffer.from(second.split('.')[1] ?? '', 'base64url').toString('utf8'))
          ).toMatchObject({ deployment_id: 'dpl_FILE_2', aud: STS });
          expect(calls).toEqual([STS, STS]);
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when VERCEL_OIDC_TOKEN_FILE is empty or unreadable instead of falling back', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vercel-oidc-empty-'));
    const emptyFile = join(dir, 'empty-token');
    const missingFile = join(dir, 'missing-token');
    const fallbackBase = unsignedJwt({
      ...DEPLOYMENT,
      iat: nowSeconds(),
      exp: nowSeconds() + 7200,
    });

    try {
      await writeFile(emptyFile, '   \n', 'utf8');
      await withRuntimeOidcState(
        { tokenFile: emptyFile, envToken: fallbackBase, requestHeaderToken: fallbackBase },
        async () => {
          await expect(getVercelRuntimeOidcToken()).rejects.toThrow(
            'The Vercel OIDC token file is empty'
          );
        }
      );

      await withRuntimeOidcState(
        { tokenFile: missingFile, envToken: fallbackBase, requestHeaderToken: fallbackBase },
        async () => {
          await expect(getVercelRuntimeOidcToken()).rejects.toThrow();
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when neither VERCEL_OIDC_TOKEN_FILE nor VERCEL_OIDC_TOKEN is set even with x-vercel-oidc-token header', async () => {
    const headerBase = unsignedJwt({
      ...DEPLOYMENT,
      iat: nowSeconds(),
      exp: nowSeconds() + 7200,
    });

    await withRuntimeOidcState({ requestHeaderToken: headerBase }, async () => {
      const { exchange, calls } = exchangeLikeVercel();
      const identity = vercelIdentity({
        stsAudience: STS,
        cache: memoryCache(),
        exchange,
        settings: { jitterMs: 1, settleMs: 1 },
      });

      await expect(identity()).rejects.toThrow('Vercel OIDC base token is unavailable');
      expect(await identity.isExchangedTokenHeld()).toBe(false);
      expect(calls).toEqual([]);
    });
  });
});

describe('a shared-cache identity STS refuses (identity_rejected)', () => {
  const INGEST = { audience: 'usage-ingest', scope: 'usage-ingest:sts.canary' };

  /** A cache that answers `poisoned` for the token key until that key is deleted. */
  function poisonedCache(poisoned: string) {
    const inner = memoryCache();
    let entry: { token: string; exp: number } | null = {
      token: poisoned,
      exp: JSON.parse(Buffer.from(poisoned.split('.')[1], 'base64url').toString()).exp,
    };
    const marker = /:(claim|refused)$/;
    const cache: SharedCache = {
      get: async key => (!marker.test(key) && entry !== null ? entry : await inner.get(key)),
      set: async (key, value, options) => await inner.set(key, value, options),
      delete: async key => {
        if (!marker.test(key)) entry = null;
        await inner.delete(key);
      },
    };
    return cache;
  }

  /** STS stand-in: refuses the identity tokens `refuses` names, issues for every other one. */
  function sts(refuses: (identity: string) => boolean) {
    const presented: string[] = [];
    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
      const identity =
        new Headers(init?.headers).get('authorization')?.replace('Bearer ', '') ?? '';
      presented.push(identity);
      if (refuses(identity)) return Response.json({ status: 'identity_rejected' }, { status: 401 });
      const request = JSON.parse(init?.body as string) as MintRequest;
      return Response.json({
        status: 'ok',
        tokens: request.tokens.map(({ audience, scope }) => ({
          status: 'issued',
          audience,
          scope,
          token: `${scope}#${presented.length}`,
          jti: `jti-${presented.length}`,
          expiresAt: nowSeconds() + 300,
        })),
      });
    });
    return { fetchFn, presented };
  }

  function setup(refuses: (identity: string) => boolean) {
    const base = unsignedJwt({ ...DEPLOYMENT, iat: nowSeconds(), exp: nowSeconds() + 7200 });
    const poisoned = `${unsignedJwt({ ...DEPLOYMENT, aud: STS, act: ACT, iat: nowSeconds(), exp: nowSeconds() + 3600 }).slice(0, -'signature'.length)}forged`;
    const { exchange, calls } = exchangeLikeVercel();
    const { fetchFn, presented } = sts(identity => identity === poisoned || refuses(identity));
    const tokens = createHttpServiceTokens({
      stsUrl: STS,
      getIdentityToken: vercelIdentity({
        stsAudience: STS,
        cache: poisonedCache(poisoned),
        getBaseToken: async () => base,
        exchange,
        settings: { jitterMs: 1, settleMs: 1 },
      }),
      fetch: fetchFn as typeof fetch,
    });
    return { tokens, exchanges: calls, presented, poisoned };
  }

  // These tests fake only `Date` and let timers run for real: the shared cache hashes its key with
  // `crypto.subtle.digest`, which finishes on real time, so a fixed fake-timer advance could end
  // before it and leave the read's later timers unfired.
  async function settled<T>(promise: Promise<T>): Promise<T | unknown> {
    return await promise.catch((error: unknown) => error);
  }

  it('drops the poisoned entry and exchanges once more in the same attempt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { tokens, exchanges, presented, poisoned } = setup(() => false);
      expect(await settled(tokens.get(INGEST))).toBe('usage-ingest:sts.canary#2');
      expect(exchanges).toEqual([STS]);
      expect(presented).toHaveLength(2);
      expect(presented[0]).toBe(poisoned);
      expect(presented[1]).not.toBe(poisoned);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not loop: one re-exchange per refusal, then the denial holds until the recheck', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { tokens, exchanges, presented } = setup(() => true);
      expect(await settled(tokens.get(INGEST))).toMatchObject({
        reason: 'denied',
        deniedReason: 'identity_rejected',
      });
      expect(exchanges).toEqual([STS]);
      expect(presented).toHaveLength(2);

      // Within the recheck window: no STS call, no exchange.
      await settled(tokens.get(INGEST));
      expect(presented).toHaveLength(2);

      // The recheck presents the token this instance exchanged itself: refused, kept, not re-exchanged.
      vi.setSystemTime(Date.now() + DENIED_RECHECK_MS);
      expect(await settled(tokens.get(INGEST))).toMatchObject({ reason: 'denied' });
      expect(presented).toHaveLength(3);
      expect(exchanges).toEqual([STS]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a deployment STS refuses outright exchanges at most once per DENIED_RECHECK_MS across its instances', async () => {
    expect(DEFAULT_SETTINGS.refusedTtlSeconds * 1000).toBe(DENIED_RECHECK_MS);
    const realSetImmediate = globalThis.setImmediate;
    const realSetTimeout = globalThis.setTimeout;
    vi.useFakeTimers();
    let pendingAsync = 0;
    const track = (promise: Promise<unknown>): void => {
      pendingAsync += 1;
      void promise
        .catch(() => undefined)
        .finally(() => {
          pendingAsync -= 1;
        });
    };
    try {
      const base = unsignedJwt({ ...DEPLOYMENT, iat: nowSeconds(), exp: nowSeconds() + 7200 });
      const cache = memoryCache();
      const exchangedAt: number[] = [];
      // Like Vercel, but every exchange gives a distinct token.
      const exchange: Exchange = async (baseToken, audience) => {
        exchangedAt.push(Date.now());
        const claims = JSON.parse(
          Buffer.from(baseToken.split('.')[1] ?? '', 'base64url').toString()
        );
        return {
          kind: 'token',
          token: unsignedJwt({ ...claims, aud: audience, act: ACT, n: exchangedAt.length }),
        };
      };
      const { fetchFn, presented } = sts(() => true);
      const instances: ServiceTokens[] = [];

      // Vercel starts a new instance every 10 s for 5 minutes; each serves a request every 5 s.
      const durationMs = 300_000;
      for (let at = 0; at < durationMs; at += 5_000) {
        if (at % 10_000 === 0) {
          const identity = vercelIdentity({
            stsAudience: STS,
            cache,
            getBaseToken: async () => base,
            exchange,
            settings: { jitterMs: 1, settleMs: 1 },
          });
          const trackedIdentity: IdentityTokenSource = Object.assign(
            () => {
              const acquisition = Promise.resolve(identity());
              track(acquisition);
              return acquisition;
            },
            {
              invalidate: (token: string) => {
                const invalidation = Promise.resolve(identity.invalidate?.(token) ?? false);
                track(invalidation);
                return invalidation;
              },
            }
          );
          instances.push(
            createHttpServiceTokens({
              stsUrl: STS,
              getIdentityToken: trackedIdentity,
              fetch: fetchFn as typeof fetch,
            })
          );
        }
        for (const tokens of instances) {
          track(tokens.get(INGEST));
        }
        await vi.advanceTimersByTimeAsync(5_000);
      }

      // Every instance asked STS, and none got a token.
      expect(instances).toHaveLength(30);
      expect(presented.length).toBeGreaterThanOrEqual(30);
      // Without the refusal marker each new instance would drop the cached token and exchange.
      expect(exchangedAt.length).toBeGreaterThanOrEqual(1);
      expect(exchangedAt.length).toBeLessThanOrEqual(durationMs / DENIED_RECHECK_MS);
      for (let i = 1; i < exchangedAt.length; i += 1) {
        expect(exchangedAt[i] - exchangedAt[i - 1]).toBeGreaterThanOrEqual(DENIED_RECHECK_MS);
      }
    } finally {
      try {
        // Keep advancing fake time (and yielding real event-loop turns, then short real wall-clock
        // ticks when off-thread WebCrypto digests take >1ms on a busy runner) until every token
        // read and identity acquisition settles.
        let idleTurns = 0;
        for (let step = 0; step < 500 && pendingAsync > 0; step += 1) {
          if (vi.getTimerCount() > 0) {
            idleTurns = 0;
            await vi.advanceTimersByTimeAsync(1_000);
          } else {
            idleTurns += 1;
            const { promise, resolve } = Promise.withResolvers<void>();
            if (idleTurns <= 5) {
              realSetImmediate(resolve);
            } else {
              realSetTimeout(resolve, 10);
            }
            await promise;
          }
        }
        expect(pendingAsync).toBe(0);
      } finally {
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    }
  });
});

describe('vercelExchange', () => {
  const signal = new AbortController().signal;
  function answering(response: Response) {
    const requests: { url: string; body: unknown }[] = [];
    // The exchange posts a string URL and a JSON string body.
    const fetchFn = (async (url: string, init?: RequestInit) => {
      requests.push({ url, body: JSON.parse(init?.body as string) });
      return response;
    }) as typeof fetch;
    return { fetchFn, requests };
  }

  it('posts the base token and audience to the exchange and returns its token', async () => {
    const { fetchFn, requests } = answering(Response.json({ token: 'exchanged' }));
    expect(await vercelExchange(fetchFn)('base', STS, signal)).toEqual({
      kind: 'token',
      token: 'exchanged',
    });
    expect(requests).toEqual([{ url: VERCEL_EXCHANGE_URL, body: { token: 'base', aud: STS } }]);
  });

  it('tells a 429 from other failures and never returns the error body', async () => {
    expect(
      await vercelExchange(answering(new Response('slow down', { status: 429 })).fetchFn)(
        'b',
        STS,
        signal
      )
    ).toEqual({
      kind: 'rate_limited',
    });
    expect(
      await vercelExchange(
        answering(new Response('{"error":"base.payload.sig"}', { status: 401 })).fetchFn
      )('b', STS, signal)
    ).toEqual({ kind: 'failed', detail: 'the exchange answered 401' });
    expect(await vercelExchange(answering(Response.json({})).fetchFn)('b', STS, signal)).toEqual({
      kind: 'failed',
      detail: 'the exchange answered no token',
    });
  });

  it('never follows a redirect: the exchange is manual and a 3xx fails it', async () => {
    const redirects: (RequestRedirect | undefined)[] = [];
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      redirects.push(init?.redirect);
      // A followed 307 would resend the body, the base token included, to the target.
      return init?.redirect === 'manual'
        ? new Response(null, { status: 307, headers: { location: 'https://elsewhere.test/' } })
        : Response.json({ token: 'exchanged' });
    }) as typeof fetch;
    expect(await vercelExchange(fetchFn)('base', STS, signal)).toEqual({
      kind: 'failed',
      detail: 'the exchange answered 307',
    });
    expect(redirects).toEqual(['manual']);
  });

  it('clears its exchange timeout once the exchange settles', async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const fetchFn = (async (_url: string, init?: RequestInit) => {
        signal = init?.signal ?? undefined;
        return Response.json({ token: 'exchanged' });
      }) as typeof fetch;
      expect(await vercelExchange(fetchFn)('base', STS, new AbortController().signal)).toEqual({
        kind: 'token',
        token: 'exchanged',
      });
      expect(signal).toBeInstanceOf(AbortSignal);
      // Past the 10 s exchange timeout: a cleared timer never aborts the settled signal, and
      // no timer is left pending for it.
      await vi.advanceTimersByTimeAsync(11_000);
      expect(signal?.aborted).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts a stalled exchange body at the exchange timeout', async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const fetchFn = (async (_url: string, init?: RequestInit) => {
        signal = init?.signal ?? undefined;
        const requestSignal = init?.signal;
        return new Response(
          new ReadableStream({
            start(controller) {
              if (requestSignal?.aborted) controller.error(requestSignal.reason);
              else {
                requestSignal?.addEventListener(
                  'abort',
                  () => controller.error(requestSignal?.reason),
                  { once: true }
                );
              }
            },
          }),
          { status: 200 }
        );
      }) as typeof fetch;
      const attempt = vercelExchange(fetchFn)('base', STS, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(0);
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(signal?.aborted).toBe(true);
      expect(await attempt).toEqual({ kind: 'failed', detail: 'the exchange answered no token' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts a stalled exchange body when the shared-token deadline aborts its signal', async () => {
    const deadline = new AbortController();
    let signal: AbortSignal | undefined;
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      const requestSignal = init?.signal;
      return new Response(
        new ReadableStream({
          start(controller) {
            if (requestSignal?.aborted) controller.error(requestSignal.reason);
            else {
              requestSignal?.addEventListener(
                'abort',
                () => controller.error(requestSignal?.reason),
                { once: true }
              );
            }
          },
        }),
        { status: 200 }
      );
    }) as typeof fetch;
    const attempt = vercelExchange(fetchFn)('base', STS, deadline.signal);
    deadline.abort();
    expect(signal?.aborted).toBe(true);
    expect(await attempt).toEqual({ kind: 'failed', detail: 'the exchange answered no token' });
  });

  it('aborts the exchange when the shared-token deadline aborts its signal', async () => {
    const deadline = new AbortController();
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      return await promise;
    }) as typeof fetch;
    const attempt = vercelExchange(fetchFn)('base', STS, deadline.signal);
    deadline.abort();
    expect(await attempt).toEqual({
      kind: 'failed',
      detail: 'the exchange request failed (AbortError)',
    });
  });
});
