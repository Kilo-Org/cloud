import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import {
  cacheTtlSeconds,
  SharedExchangedToken,
  type Clock,
  type Exchange,
  type SharedCache,
  type SharedTokenResult,
  type SharedTokenSettings,
} from '../src/vercel/shared-token';

// The D10 algorithm `vercelIdentity` and the proof-run harness use, against stand-ins for
// the Runtime Cache and the exchange. Proof run 2 measures the real ones; this checks the logic.

const AUDIENCE = 'https://sts.test';

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function unsignedJwt(claims: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}.signature`;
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

function baseToken(claims: Record<string, unknown> = {}): string {
  return unsignedJwt({ ...DEPLOYMENT, iat: nowSeconds(), exp: nowSeconds() + 7200, ...claims });
}

function claimsOf(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
}

const BASE_TOKEN = baseToken();

/** A regional Runtime Cache stand-in: entries expire on their TTL, every call takes `latencyMs`. */
function fakeCache(latencyMs = 5): SharedCache {
  const entries = new Map<string, { value: unknown; expiresAt: number }>();
  return {
    async get(key) {
      await sleep(latencyMs);
      const entry = entries.get(key);
      return entry !== undefined && entry.expiresAt > Date.now()
        ? structuredClone(entry.value)
        : null;
    },
    async set(key, value, { ttl }) {
      await sleep(latencyMs);
      entries.set(key, { value: structuredClone(value), expiresAt: Date.now() + ttl * 1000 });
    },
    async delete(key) {
      await sleep(latencyMs);
      entries.delete(key);
    },
  };
}

/** The exchange stand-in: `budget` tokens, then 429s, as proof run 1 saw about 100 per burst. */
function fakeExchange(options: {
  budget: number;
  exp?: number;
  answers?: ('rate_limited' | 'token')[];
}) {
  const calls = { attempts: 0, served: 0 };
  const exchange: Exchange = async base => {
    calls.attempts += 1;
    await sleep(50);
    const scripted = options.answers?.[calls.attempts - 1];
    if (scripted === 'rate_limited' || (scripted === undefined && calls.served >= options.budget)) {
      return { kind: 'rate_limited' };
    }
    calls.served += 1;
    const claims = claimsOf(base);
    return {
      kind: 'token',
      token: unsignedJwt({
        ...claims,
        jti: `tok-${calls.served}`,
        exp: options.exp ?? claims.exp,
        aud: AUDIENCE,
        act: ACT,
      }),
    };
  };
  return { calls, exchange };
}

/** Cold instances: each starts with empty memory, and all share one cache. */
async function coldWave(
  instances: number,
  cache: SharedCache,
  exchange: Exchange,
  settings: Partial<SharedTokenSettings> = {},
  baseFor: (index: number) => string = () => BASE_TOKEN
): Promise<SharedTokenResult[]> {
  return await Promise.all(
    Array.from({ length: instances }, (_, index) =>
      new SharedExchangedToken(cache, { settings }).get(baseFor(index), AUDIENCE, exchange)
    )
  );
}

function total(results: readonly SharedTokenResult[], key: 'rateLimited' | 'exchangeAttempts') {
  return results.reduce((sum, result) => sum + result.report[key], 0);
}

describe('shared exchanged token (D10)', () => {
  it('shares one cold acquisition between concurrent get() calls on one instance', async () => {
    const cache = fakeCache();
    const { calls, exchange } = fakeExchange({ budget: 100 });
    const instance = new SharedExchangedToken(cache, {
      settings: { jitterMs: 1, claim: false },
    });
    const [first, second] = await Promise.all([
      instance.get(BASE_TOKEN, AUDIENCE, exchange),
      instance.get(BASE_TOKEN, AUDIENCE, exchange),
    ]);
    expect(first.status).toBe('ok');
    expect(second.status).toBe('ok');
    expect(second.status === 'ok' && first.status === 'ok' && second.token === first.token).toBe(
      true
    );
    // With claim arbitration off, uncoalesced callers would each exchange their own token.
    expect(calls.attempts).toBe(1);
  });

  it('peeks for a held token in memory or the cache without exchanging, and stops after a refusal', async () => {
    const cache = fakeCache();
    const { calls, exchange } = fakeExchange({ budget: 100 });
    const settings = { jitterMs: 1, claim: false };
    const instance = new SharedExchangedToken(cache, { settings });

    expect(await instance.peek(BASE_TOKEN, AUDIENCE)).toBe(false);
    expect(calls.attempts).toBe(0);

    const acquired = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
    expect(calls.attempts).toBe(1);
    const token = acquired.status === 'ok' ? acquired.token : '';

    // A fresh instance sees the cached token through the probe, still without exchanging.
    const fresh = new SharedExchangedToken(cache, { settings });
    expect(await fresh.peek(BASE_TOKEN, AUDIENCE)).toBe(true);
    expect(calls.attempts).toBe(1);

    expect(await fresh.invalidate(token)).toBe(true);
    expect(await fresh.peek(BASE_TOKEN, AUDIENCE)).toBe(false);
    expect(calls.attempts).toBe(1);
  });

  it('reads the shared cache again in peek() after invalidate() settles', async () => {
    const cache = fakeCache();
    const { calls, exchange } = fakeExchange({ budget: 100 });
    const settings = { jitterMs: 1, claim: false };
    await new SharedExchangedToken(cache, { settings }).get(BASE_TOKEN, AUDIENCE, exchange);
    const instance = new SharedExchangedToken(cache, { settings });
    const acquired = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
    expect(acquired).toMatchObject({ status: 'ok', report: { source: 'cache' } });
    const token = acquired.status === 'ok' ? acquired.token : '';

    expect(await instance.invalidate(token)).toBe(true);
    // Another instance caches a fresh token after the dropped entry's deletion settled; the
    // probe must read the cache rather than treat the deployment as permanently dropped.
    const other = new SharedExchangedToken(cache, { settings });
    const replacement = await other.get(BASE_TOKEN, AUDIENCE, exchange);
    expect(replacement).toMatchObject({ status: 'ok', report: { source: 'exchanged' } });
    expect(await instance.peek(BASE_TOKEN, AUDIENCE)).toBe(true);
    expect(calls.attempts).toBe(2);
  });

  it('refuses an exchanged token whose margin the cache write consumed', async () => {
    let nowMs = Date.parse('2026-11-25T01:00:00.000Z');
    // Every cache operation settles at once; the token write below is the only slow step.
    const clock: Clock = { now: () => nowMs, sleep: async () => {}, random: () => 0 };
    const exp = Math.floor(nowMs / 1000) + 7_200;
    const base = unsignedJwt({ ...DEPLOYMENT, iat: Math.floor(nowMs / 1000), exp });
    const cache: SharedCache = {
      get: async () => null,
      set: async (_key, value) => {
        if (typeof value === 'object' && value !== null && 'token' in value) nowMs += 7_200_000;
      },
      delete: async () => {},
    };
    const exchange: Exchange = async () => ({
      kind: 'token',
      token: unsignedJwt({ ...DEPLOYMENT, exp, aud: AUDIENCE, act: ACT }),
    });
    const instance = new SharedExchangedToken(cache, {
      clock,
      settings: { jitterMs: 0, settleMs: 0, deadlineMs: 20_000 },
    });

    // The write ate the token's whole margin: the identity fails retryably instead of presenting
    // an attestation STS refuses.
    expect(await instance.get(base, AUDIENCE, exchange)).toMatchObject({
      status: 'failed',
      detail: 'the exchanged token expires within 60 seconds',
    });
  });

  it('stops serving a remembered token exactly 60 seconds before exp', async () => {
    // A start inside the second: a lifetime counted from `now` overshoots by its millisecond part.
    let nowMs = Date.parse('2026-11-25T01:00:00.500Z');
    const clock: Clock = { now: () => nowMs, sleep: async () => {}, random: () => 0 };
    const now = Math.floor(nowMs / 1000);
    const exp = now + 120;
    const base = unsignedJwt({ ...DEPLOYMENT, iat: now, exp: now + 7_200 });
    // Every cache call settles at once. Every exchange answers the same token, so the deadline read
    // must exchange again and still fail: a memory hit would have answered without an exchange.
    const cache: SharedCache = {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
    };
    let exchanges = 0;
    const exchange: Exchange = async () => {
      exchanges += 1;
      return {
        kind: 'token',
        token: unsignedJwt({ ...DEPLOYMENT, exp, aud: AUDIENCE, act: ACT }),
      };
    };
    const instance = new SharedExchangedToken(cache, {
      clock,
      settings: { jitterMs: 0, settleMs: 0, claim: false, deadlineMs: 20_000 },
    });

    const first = await instance.get(base, AUDIENCE, exchange);
    expect(first.report.source).toBe('exchanged');

    // One millisecond before the deadline the memory copy still serves.
    const marginEndsAt = (exp - 60) * 1000;
    nowMs = marginEndsAt - 1;
    expect((await instance.get(base, AUDIENCE, exchange)).report.source).toBe('memory');

    // At the deadline it must not: the memory copy and the cache count to the same instant, and
    // the token is inside the 60 s STS margin, so this is a retryable identity failure.
    nowMs = marginEndsAt;
    expect(await instance.get(base, AUDIENCE, exchange)).toMatchObject({
      status: 'failed',
      detail: 'the exchanged token expires within 60 seconds',
      report: { exchangeAttempts: 1 },
    });
    expect(exchanges).toBe(2);
  });

  it('serves a 2,500-instance cold wave with about one exchange and no 429', async () => {
    const { calls, exchange } = fakeExchange({ budget: 100 });
    const results = await coldWave(2_500, fakeCache(), exchange);
    expect(results.every(result => result.status === 'ok')).toBe(true);
    expect(calls.attempts).toBeLessThanOrEqual(3);
    expect(total(results, 'rateLimited')).toBe(0);
    const slowest = Math.max(...results.map(result => result.report.timeToTokenMs));
    expect(slowest).toBeLessThan(3_000);
  }, 15_000);

  it('without claims, exceeds the budget but still serves every instance from the cache after a 429', async () => {
    const { calls, exchange } = fakeExchange({ budget: 100 });
    const results = await coldWave(2_500, fakeCache(), exchange, { claim: false });
    expect(results.every(result => result.status === 'ok')).toBe(true);
    expect(calls.attempts).toBeGreaterThan(100);
    expect(calls.served).toBe(100);
    expect(total(results, 'rateLimited')).toBe(calls.attempts - 100);
  }, 15_000);

  it('does not exchange again after a 429 until the claim marker expires', async () => {
    const { calls, exchange } = fakeExchange({ budget: 100, answers: ['rate_limited'] });
    const results = await coldWave(50, fakeCache(), exchange, {
      claimTtlSeconds: 1,
      deadlineMs: 5_000,
    });
    expect(results.every(result => result.status === 'ok')).toBe(true);
    expect(calls.attempts).toBe(2);
    expect(total(results, 'rateLimited')).toBe(1);
  }, 15_000);

  it('keeps a token with 5 minutes left until 60 seconds before exp, without re-exchanging', async () => {
    const { calls, exchange } = fakeExchange({ budget: 100, exp: nowSeconds() + 300 });
    const cache = fakeCache();
    const instance = new SharedExchangedToken(cache, { settings: { jitterMs: 1 } });
    expect((await instance.get(BASE_TOKEN, AUDIENCE, exchange)).report.source).toBe('exchanged');
    expect((await instance.get(BASE_TOKEN, AUDIENCE, exchange)).report.source).toBe('memory');
    const another = new SharedExchangedToken(cache, { settings: { jitterMs: 1 } });
    expect((await another.get(BASE_TOKEN, AUDIENCE, exchange)).report.source).toBe('cache');
    expect(calls.attempts).toBe(1);
  });

  it('computes the cache lifetime as exp minus 60 seconds, with no refresh margin', () => {
    const now = nowSeconds();
    expect(cacheTtlSeconds(now + 7200, now)).toBe(7140);
    expect(cacheTtlSeconds(now + 300, now)).toBe(240);
    expect(cacheTtlSeconds(now + 30, now)).toBeNull();
  });

  it('on a miss, fails at once with no exchange and no waiting when the base token has under 60 s left', async () => {
    const { calls, exchange } = fakeExchange({ budget: 100 });
    const expiring = baseToken({ iat: nowSeconds() - 7150, exp: nowSeconds() + 50 });
    const result = await new SharedExchangedToken(fakeCache()).get(expiring, AUDIENCE, exchange);
    expect(result).toMatchObject({
      status: 'failed',
      detail: 'the base token expires within 60 seconds',
      report: { exchangeAttempts: 0, cacheReads: 1, waitedMs: 0 },
    });
    expect(calls.attempts).toBe(0);
  });

  it('keeps one key when Vercel renews the base token mid-wave', async () => {
    const { calls, exchange } = fakeExchange({ budget: 100 });
    const renewed = baseToken({ iat: nowSeconds() + 33, exp: nowSeconds() + 7233 });
    const cache = fakeCache();
    const keys = new Set<string>();
    const recording: SharedCache = {
      get: async key => {
        if (!/:(claim|refused)$/.test(key)) keys.add(key);
        return await cache.get(key);
      },
      set: async (key, value, options) => await cache.set(key, value, options),
      delete: async key => await cache.delete(key),
    };
    const results = await coldWave(2_500, recording, exchange, {}, index =>
      index % 2 === 0 ? BASE_TOKEN : renewed
    );
    expect(keys.size).toBe(1);
    expect(results.every(result => result.status === 'ok')).toBe(true);
    expect(calls.attempts).toBeLessThanOrEqual(3);
    expect(total(results, 'rateLimited')).toBe(0);
    const slowest = Math.max(...results.map(result => result.report.timeToTokenMs));
    expect(slowest).toBeLessThan(3_000);
  }, 15_000);

  it('serves a still-valid cached token to an instance holding a newer base token', async () => {
    const { calls, exchange } = fakeExchange({ budget: 100 });
    const cache = fakeCache();
    await new SharedExchangedToken(cache).get(BASE_TOKEN, AUDIENCE, exchange);
    const renewed = baseToken({ iat: nowSeconds() + 600, exp: nowSeconds() + 7800 });
    const later = await new SharedExchangedToken(cache).get(renewed, AUDIENCE, exchange);
    expect(later.report.source).toBe('cache');
    expect(calls.attempts).toBe(1);
  });

  it('keys deployments apart and ignores a cached token of another deployment', async () => {
    const { calls, exchange } = fakeExchange({ budget: 100 });
    const shared = new Map<string, unknown>();
    const cache: SharedCache = {
      get: async key => shared.get(key) ?? null,
      set: async (key, value) => void shared.set(key, value),
      delete: async key => void shared.delete(key),
    };
    await new SharedExchangedToken(cache).get(BASE_TOKEN, AUDIENCE, exchange);
    const other = baseToken({ deployment_id: 'dpl_D2' });
    const result = await new SharedExchangedToken(cache).get(other, AUDIENCE, exchange);
    expect(result.report.source).toBe('exchanged');
    expect(calls.attempts).toBe(2);

    // An entry written under this deployment's key with another deployment's token is a miss.
    for (const stored of shared.keys()) if (stored.endsWith(':claim')) shared.delete(stored);
    const [key = ''] = shared.keys();
    const foreign = unsignedJwt({
      ...DEPLOYMENT,
      deployment_id: 'dpl_D9',
      exp: nowSeconds() + 7200,
      aud: AUDIENCE,
      act: ACT,
    });
    shared.set(key, { token: foreign, exp: nowSeconds() + 7200 });
    const third = await new SharedExchangedToken(cache, { settings: { jitterMs: 1 } }).get(
      BASE_TOKEN,
      AUDIENCE,
      exchange
    );
    expect(third.status === 'ok' && claimsOf(third.token).deployment_id).toBe('dpl_D1');
  });

  it('fails a base token without the deployment claims', async () => {
    const { calls, exchange } = fakeExchange({ budget: 100 });
    const bare = unsignedJwt({ iat: nowSeconds(), exp: nowSeconds() + 7200 });
    const result = await new SharedExchangedToken(fakeCache()).get(bare, AUDIENCE, exchange);
    expect(result).toMatchObject({
      status: 'failed',
      detail: 'the base token lacks a deployment claim',
    });
    expect(calls.attempts).toBe(0);
  });

  it('fails closed on malformed compact JWS base tokens without touching cache or exchange', async () => {
    const cacheGets = vi.fn(async () => null);
    const cache: SharedCache = {
      get: cacheGets,
      set: async () => {},
      delete: async () => {},
    };
    const { calls, exchange } = fakeExchange({ budget: 100 });
    const instance = new SharedExchangedToken(cache, { settings: { jitterMs: 1, claim: false } });
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const validHeader = encode({ alg: 'RS256', typ: 'JWT' });
    const validPayload = encode({ ...DEPLOYMENT, iat: nowSeconds(), exp: nowSeconds() + 7200 });

    const malformed = [
      '',
      'not-a-jwt',
      `${validHeader}.${validPayload}`,
      `${validHeader}.${validPayload}.sig.extra`,
      `.${validPayload}.signature`,
      `${validHeader}.${validPayload}.`,
      `not-json.${validPayload}.signature`,
      `${encode(['not', 'an', 'object'])}.${validPayload}.signature`,
      `${validHeader}.${encode(['not', 'an', 'object'])}.signature`,
      `${validHeader}.${validPayload}.sig with spaces`,
    ];

    for (const bad of malformed) {
      expect(await instance.get(bad, AUDIENCE, exchange)).toMatchObject({
        status: 'failed',
        detail: 'the base token lacks a deployment claim',
        report: { cacheReads: 0, exchangeAttempts: 0 },
      });
      expect(await instance.peek(bad, AUDIENCE)).toBe(false);
    }
    expect(cacheGets).not.toHaveBeenCalled();
    expect(calls.attempts).toBe(0);
  });

  it('fails closed on base tokens with wrong iss, aud, owner, act, or missing exp even when the deployment is cached', async () => {
    const inner = fakeCache(0);
    let cacheGets = 0;
    const cache: SharedCache = {
      get: async key => {
        cacheGets += 1;
        return await inner.get(key);
      },
      set: async (key, value, options) => await inner.set(key, value, options),
      delete: async key => await inner.delete(key),
    };
    const { calls, exchange } = fakeExchange({ budget: 100 });
    const instance = new SharedExchangedToken(cache, { settings: { jitterMs: 1, claim: false } });

    // Warm both instance memory and the shared Runtime Cache for this deployment.
    const warmed = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
    expect(warmed.status).toBe('ok');
    cacheGets = 0;
    const warmedExchanges = calls.attempts;

    const invalidIssuerOrAudience: Record<string, unknown>[] = [
      { iss: undefined },
      { iss: 'https://evil.example/kilocode' },
      { iss: 'https://oidc.vercel.com/other' },
      { iss: 'https://oidc.vercel.com/' },
      { owner: undefined },
      { owner: 'kilocode/evil' },
      { aud: undefined },
      { aud: AUDIENCE },
      { aud: 'https://vercel.com/other' },
      { aud: ['https://vercel.com/kilocode'] },
      { act: ACT },
    ];

    for (const override of invalidIssuerOrAudience) {
      const bad = baseToken(override);
      expect(await instance.get(bad, AUDIENCE, exchange)).toMatchObject({
        status: 'failed',
        detail: 'the base token is not a Vercel function token',
        report: { cacheReads: 0, exchangeAttempts: 0 },
      });
      expect(await instance.peek(bad, AUDIENCE)).toBe(false);
    }

    const noExp = baseToken({ exp: undefined });
    expect(await instance.get(noExp, AUDIENCE, exchange)).toMatchObject({
      status: 'failed',
      detail: 'the base token has no exp',
      report: { cacheReads: 0, exchangeAttempts: 0 },
    });
    expect(await instance.peek(noExp, AUDIENCE)).toBe(false);

    expect(cacheGets).toBe(0);
    expect(calls.attempts).toBe(warmedExchanges);
  });

  it('accepts a global-issuer Vercel base token and still requires the team issuer on the exchanged token', async () => {
    const exp = nowSeconds() + 7200;
    const globalBase = baseToken({ iss: 'https://oidc.vercel.com', exp });
    const exchangedWithTeamIssuer = unsignedJwt({
      ...DEPLOYMENT,
      iss: 'https://oidc.vercel.com/kilocode',
      exp,
      aud: AUDIENCE,
      act: ACT,
    });
    const exchange: Exchange = async () => ({ kind: 'token', token: exchangedWithTeamIssuer });
    const instance = new SharedExchangedToken(fakeCache(0), {
      settings: { jitterMs: 1, claim: false },
    });

    const result = await instance.get(globalBase, AUDIENCE, exchange);
    expect(result).toMatchObject({ status: 'ok', token: exchangedWithTeamIssuer });
  });

  it('enforces expectedDeployment on get, peek, and invalidate so foreign claims cannot access or evict another deployment', async () => {
    const cache = fakeCache(0);
    const { calls, exchange } = fakeExchange({ budget: 100 });
    const victimBase = baseToken({ deployment_id: 'dpl_VICTIM' });
    const victimInstance = new SharedExchangedToken(cache, {
      settings: { jitterMs: 1, claim: false },
      expectedDeployment: {
        deploymentId: 'dpl_VICTIM',
        projectId: 'prj_P1',
        environment: 'production',
      },
    });
    const victimResult = await victimInstance.get(victimBase, AUDIENCE, exchange);
    expect(victimResult.status).toBe('ok');
    const victimExchanged = victimResult.status === 'ok' ? victimResult.token : '';

    const ownInstance = new SharedExchangedToken(cache, {
      settings: { jitterMs: 1, claim: false },
      expectedDeployment: {
        deploymentId: 'dpl_OWN',
        projectId: 'prj_P1',
        environment: 'production',
      },
    });

    // Foreign base token cannot peek, read, or invalidate dpl_VICTIM's cached entry.
    expect(await ownInstance.peek(victimBase, AUDIENCE)).toBe(false);
    expect(await ownInstance.get(victimBase, AUDIENCE, exchange)).toMatchObject({
      status: 'failed',
      detail: 'the base token deployment_id does not match this Vercel deployment',
      report: { cacheReads: 0, exchangeAttempts: 0 },
    });
    expect(await ownInstance.invalidate(victimExchanged)).toBe(false);
    // Victim entry remains intact in the shared cache.
    expect(await victimInstance.peek(victimBase, AUDIENCE)).toBe(true);
    expect(calls.attempts).toBe(1);
  });

  it('never stores nor serves a token without the team issuer or act STS requires', async () => {
    const shared = new Map<string, unknown>();
    const cache: SharedCache = {
      get: async key => shared.get(key) ?? null,
      set: async (key, value) => void shared.set(key, value),
      delete: async key => void shared.delete(key),
    };
    const exp = nowSeconds() + 7200;
    const malformed = [
      { act: undefined },
      { act: ACT.aud },
      { act: { aud: 'https://vercel.com/other' } },
      { act: { ...ACT, act: { aud: 'https://vercel.com/kilocode' } } },
      { iss: 'https://oidc.vercel.com/other' },
      { iss: 'https://oidc.vercel.com' },
    ];
    const settings = { jitterMs: 1, claim: false };
    for (const claims of malformed) {
      shared.clear();
      const token = unsignedJwt({ ...DEPLOYMENT, exp, aud: AUDIENCE, act: ACT, ...claims });
      const exchange: Exchange = async () => ({ kind: 'token', token });
      const instance = new SharedExchangedToken(cache, { settings });
      expect(await instance.get(BASE_TOKEN, AUDIENCE, exchange)).toMatchObject({
        status: 'failed',
        detail: 'the exchanged token is not one STS accepts for this deployment and audience',
      });
      expect([...shared.values()]).toEqual([]);

      // The same token written to the cache under this deployment's key is a miss.
      const { exchange: valid } = fakeExchange({ budget: 100 });
      await new SharedExchangedToken(cache, { settings }).get(BASE_TOKEN, AUDIENCE, valid);
      const [key = ''] = shared.keys();
      shared.set(key, { token, exp });
      const later = await new SharedExchangedToken(cache, { settings }).get(
        BASE_TOKEN,
        AUDIENCE,
        valid
      );
      expect(later).toMatchObject({ status: 'ok', report: { source: 'exchanged' } });
    }
  });

  it('exchanges once per instance when the cache keeps nothing', async () => {
    const { calls, exchange } = fakeExchange({ budget: 100 });
    const nothing: SharedCache = {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
    };
    const results = await coldWave(10, nothing, exchange, { jitterMs: 1 });
    expect(results.every(result => result.status === 'ok')).toBe(true);
    expect(calls.attempts).toBe(10);
  });

  it('fails at once on a 429 when the cache keeps nothing, instead of polling to the deadline', async () => {
    const { calls, exchange } = fakeExchange({ budget: 0 });
    const nothing: SharedCache = {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
    };
    const [result] = await coldWave(1, nothing, exchange, { jitterMs: 1, deadlineMs: 5_000 });
    expect(result).toMatchObject({
      status: 'failed',
      detail: 'the exchange answered 429 and the shared cache keeps nothing',
      report: { exchangeAttempts: 1, rateLimited: 1 },
    });
    expect(result?.report.timeToTokenMs).toBeLessThan(1_000);
    expect(calls.attempts).toBe(1);
  });

  it('fails at the deadline when no token arrives', async () => {
    const { exchange } = fakeExchange({ budget: 0 });
    const [result] = await coldWave(1, fakeCache(), exchange, { jitterMs: 1, deadlineMs: 300 });
    expect(result).toMatchObject({
      status: 'failed',
      detail: 'no token before the deadline',
      report: { exchangeAttempts: 1, rateLimited: 1 },
    });
  });

  it('abandons and aborts an exchange still running at the deadline', async () => {
    let aborted = false;
    const slow: Exchange = async (_base, _audience, signal) => {
      signal.addEventListener('abort', () => (aborted = true), { once: true });
      await sleep(2_000);
      return { kind: 'token', token: unsignedJwt({ ...DEPLOYMENT, exp: nowSeconds() + 7200 }) };
    };
    const [result] = await coldWave(1, fakeCache(), slow, { jitterMs: 1, deadlineMs: 400 });
    expect(result).toMatchObject({
      status: 'failed',
      detail: 'no token before the deadline',
      report: { exchangeAttempts: 1 },
    });
    expect(result?.report.timeToTokenMs).toBeLessThan(600);
    expect(aborted).toBe(true);
  });

  it('stops waiting on a cache that answers after the deadline', async () => {
    const { calls, exchange } = fakeExchange({ budget: 100 });
    const [result] = await coldWave(1, fakeCache(2_000), exchange, {
      jitterMs: 1,
      deadlineMs: 300,
    });
    expect(result).toMatchObject({
      status: 'failed',
      detail: 'no token before the deadline',
      report: { exchangeAttempts: 0, cacheReads: 1 },
    });
    expect(result?.report.timeToTokenMs).toBeLessThan(500);
    expect(calls.attempts).toBe(0);
  });

  it('returns the token in hand at the deadline when writing it runs past it, and keeps it in memory', async () => {
    const { calls, exchange } = fakeExchange({ budget: 100 });
    const stored = new Map<string, unknown>();
    // Reads and the claim marker are quick; the token write hangs.
    const cache: SharedCache = {
      get: async key => stored.get(key) ?? null,
      set: async (key, value) => {
        if (!key.endsWith(':claim')) await sleep(2_000);
        stored.set(key, value);
      },
      delete: async key => void stored.delete(key),
    };
    const instance = new SharedExchangedToken(cache, {
      settings: { jitterMs: 1, deadlineMs: 400 },
    });
    const first = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
    expect(first).toMatchObject({ status: 'ok', report: { source: 'exchanged' } });
    // The write was cut at the 400 ms deadline instead of taking its 2 s.
    expect(first.report.timeToTokenMs).toBeGreaterThanOrEqual(390);
    expect(first.report.timeToTokenMs).toBeLessThan(600);
    expect((await instance.get(BASE_TOKEN, AUDIENCE, exchange)).report.source).toBe('memory');
    expect(calls.attempts).toBe(1);
  });

  describe('concurrent invalidations', () => {
    /** A cache that holds every refusal-marker read until the test releases it. */
    function gatedRefusalCache() {
      const inner = fakeCache(0);
      const refused: Array<() => void> = [];
      let gated = false;
      const cache: SharedCache = {
        async get(key) {
          if (gated && key.endsWith(':refused')) {
            const held = Promise.withResolvers<void>();
            refused.push(() => held.resolve());
            await held.promise;
          }
          return await inner.get(key);
        },
        set: async (key, value, options) => await inner.set(key, value, options),
        delete: async key => await inner.delete(key),
      };
      return {
        cache,
        refused,
        startGating: () => {
          gated = true;
        },
        stopGating: () => {
          gated = false;
        },
      };
    }

    async function until(condition: () => boolean): Promise<void> {
      for (let step = 0; step < 1_000 && !condition(); step++) await sleep(1);
    }

    /** A cache whose refusal reads, token reads, or deletes the test can hold. */
    function heldCache() {
      const inner = fakeCache(0);
      const held = {
        refused: [] as Array<() => void>,
        token: [] as Array<() => void>,
        deleted: [] as Array<() => void>,
      };
      const gated = { refused: false, token: false, deleted: false };
      const hold = (queue: Array<() => void>): Promise<void> => {
        const gate = Promise.withResolvers<void>();
        queue.push(gate.resolve);
        return gate.promise;
      };
      const cache: SharedCache = {
        async get(key) {
          if (gated.refused && key.endsWith(':refused')) await hold(held.refused);
          else if (gated.token && !/:(refused|claim)$/.test(key)) await hold(held.token);
          return await inner.get(key);
        },
        set: async (key, value, options) => await inner.set(key, value, options),
        async delete(key) {
          if (gated.deleted) await hold(held.deleted);
          await inner.delete(key);
        },
      };
      return { cache, held, gated };
    }

    it('keeps a replacement another invalidation installed while it waited', async () => {
      const { cache, refused, startGating, stopGating } = gatedRefusalCache();
      const { calls, exchange } = fakeExchange({ budget: 100 });
      const settings = { jitterMs: 1, claim: false };
      const first = await new SharedExchangedToken(cache, { settings }).get(
        BASE_TOKEN,
        AUDIENCE,
        exchange
      );
      expect(first).toMatchObject({ status: 'ok', report: { source: 'exchanged' } });

      // This instance takes the token from the cache, so its invalidation drops the cache entry.
      const instance = new SharedExchangedToken(cache, { settings });
      const cached = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
      expect(cached).toMatchObject({ status: 'ok', report: { source: 'cache' } });
      const token = cached.status === 'ok' ? cached.token : '';

      startGating();

      const firstInvalidation = instance.invalidate(token);
      await until(() => refused.length === 1);
      // Started only after the first invalidation is held at its marker read, so it reads the
      // token from memory before that first call deletes it.
      const secondInvalidation = instance.invalidate(token);
      await until(() => refused.length === 2);
      stopGating();
      expect(refused).toHaveLength(2);

      refused[0]?.();
      expect(await firstInvalidation).toBe(true);
      const replacement = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
      expect(replacement).toMatchObject({ status: 'ok', report: { source: 'exchanged' } });
      const replacementToken = replacement.status === 'ok' ? replacement.token : '';

      // The second invalidation found the token it was told about already replaced: it asks for
      // another one, and never deletes the replacement it did not refuse.
      refused[1]?.();
      expect(await secondInvalidation).toBe(true);
      const served = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
      expect(served).toMatchObject({ status: 'ok', report: { source: 'memory' } });
      expect(served.status === 'ok' && served.token).toBe(replacementToken);
      expect(calls.attempts).toBe(2);
    });

    it('holds an invalidation that finds the token already dropped until its deletion settles', async () => {
      const { cache, held, gated } = heldCache();
      const { calls, exchange } = fakeExchange({ budget: 100 });
      const settings = { jitterMs: 1, claim: false };
      await new SharedExchangedToken(cache, { settings }).get(BASE_TOKEN, AUDIENCE, exchange);
      const instance = new SharedExchangedToken(cache, { settings });
      const cached = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
      expect(cached).toMatchObject({ status: 'ok', report: { source: 'cache' } });
      const token = cached.status === 'ok' ? cached.token : '';

      // The first call has deleted memory and is still checking the cache entry.
      gated.token = true;
      const firstInvalidation = instance.invalidate(token);
      await until(() => held.token.length === 1);
      const secondInvalidation = instance.invalidate(token);
      let secondSettled = false;
      void secondInvalidation.then(() => (secondSettled = true));
      await sleep(5);
      expect(secondSettled).toBe(false);

      gated.token = false;
      held.token[0]?.();
      expect(await firstInvalidation).toBe(true);
      // It answered only after the cache deletion, so the retry cannot read the dropped token.
      expect(await secondInvalidation).toBe(true);
      const replacement = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
      expect(replacement).toMatchObject({ status: 'ok', report: { source: 'exchanged' } });
      expect(replacement.status === 'ok' && replacement.token).not.toBe(token);
      expect(calls.attempts).toBe(2);
    });

    it('answers true for a staggered invalidation of a dropped token after its deletion settles', async () => {
      const cache = fakeCache(0);
      const { calls, exchange } = fakeExchange({ budget: 100 });
      const settings = { jitterMs: 1, claim: false };
      await new SharedExchangedToken(cache, { settings }).get(BASE_TOKEN, AUDIENCE, exchange);
      const instance = new SharedExchangedToken(cache, { settings });
      const cached = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
      expect(cached).toMatchObject({ status: 'ok', report: { source: 'cache' } });
      const token = cached.status === 'ok' ? cached.token : '';

      expect(await instance.invalidate(token)).toBe(true);
      // Before a replacement is cached in memory, a staggered caller still holding the refused
      // token must retry, not fail with a non-retryable refusal.
      expect(await instance.invalidate(token)).toBe(true);

      const replacement = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
      expect(replacement).toMatchObject({ status: 'ok', report: { source: 'exchanged' } });
      expect(calls.attempts).toBe(2);
    });

    it('holds an invalidation that raced a drop until the cache deletion settles', async () => {
      const { cache, held, gated } = heldCache();
      const { calls, exchange } = fakeExchange({ budget: 100 });
      const settings = { jitterMs: 1, claim: false };
      await new SharedExchangedToken(cache, { settings }).get(BASE_TOKEN, AUDIENCE, exchange);
      const instance = new SharedExchangedToken(cache, { settings });
      const cached = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
      expect(cached).toMatchObject({ status: 'ok', report: { source: 'cache' } });
      const token = cached.status === 'ok' ? cached.token : '';

      gated.refused = true;
      gated.deleted = true;
      const firstInvalidation = instance.invalidate(token);
      await until(() => held.refused.length === 1);
      // Started while the first call still holds the token in memory, so it reads it.
      const secondInvalidation = instance.invalidate(token);
      await until(() => held.refused.length === 2);

      // The first call deletes memory and is held deleting the cache entry.
      held.refused[0]?.();
      await until(() => held.deleted.length === 1);
      // The second call then finds its token gone and must wait for that deletion.
      held.refused[1]?.();
      let secondSettled = false;
      void secondInvalidation.then(() => (secondSettled = true));
      await sleep(5);
      expect(secondSettled).toBe(false);

      gated.refused = false;
      gated.deleted = false;
      held.deleted[0]?.();
      expect(await firstInvalidation).toBe(true);
      expect(await secondInvalidation).toBe(true);
      const replacement = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
      expect(replacement).toMatchObject({ status: 'ok', report: { source: 'exchanged' } });
      expect(replacement.status === 'ok' && replacement.token).not.toBe(token);
      expect(calls.attempts).toBe(2);
    });

    it('never resurrects a dropped token when a concurrent get() runs during cache deletion', async () => {
      const { cache, held, gated } = heldCache();
      const { calls, exchange } = fakeExchange({ budget: 100 });
      const settings = { jitterMs: 1, claim: false };
      await new SharedExchangedToken(cache, { settings }).get(BASE_TOKEN, AUDIENCE, exchange);
      const instance = new SharedExchangedToken(cache, { settings });
      const cached = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
      expect(cached).toMatchObject({ status: 'ok', report: { source: 'cache' } });
      const token = cached.status === 'ok' ? cached.token : '';

      gated.deleted = true;
      const invalidation = instance.invalidate(token);
      await until(() => held.deleted.length === 1);
      const concurrentRead = instance.get(BASE_TOKEN, AUDIENCE, exchange);
      await sleep(5);

      gated.deleted = false;
      held.deleted[0]?.();
      expect(await invalidation).toBe(true);
      const replacement = await concurrentRead;
      expect(replacement).toMatchObject({ status: 'ok', report: { source: 'exchanged' } });
      expect(replacement.status === 'ok' && replacement.token).not.toBe(token);
      const retry = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
      expect(retry).toMatchObject({ status: 'ok', report: { source: 'memory' } });
      expect(retry.status === 'ok' && retry.token).toBe(
        replacement.status === 'ok' ? replacement.token : ''
      );
      expect(calls.attempts).toBe(2);
    });

    it('ignores a delayed cache read of a refused token even after a replacement landed', async () => {
      const inner = fakeCache(0);
      const delayed = Promise.withResolvers<void>();
      let captureNext = false;
      let captured = false;
      const cache: SharedCache = {
        async get(key) {
          const value = await inner.get(key);
          if (captureNext && !key.endsWith(':refused') && !key.endsWith(':claim')) {
            captureNext = false;
            captured = true;
            await delayed.promise;
          }
          return value;
        },
        set: async (key, value, options) => await inner.set(key, value, options),
        delete: async key => await inner.delete(key),
      };
      const { calls, exchange } = fakeExchange({ budget: 100 });
      const settings = { jitterMs: 1, claim: false };
      const seeded = await new SharedExchangedToken(cache, { settings }).get(
        BASE_TOKEN,
        AUDIENCE,
        exchange
      );
      const refused = seeded.status === 'ok' ? seeded.token : '';
      const instance = new SharedExchangedToken(cache, { settings });

      // Capture the old token from cache BEFORE invalidation, then hold its delivery until after
      // the replacement lands so the stale value genuinely arrives late. Use peek() to populate
      // instance memory without joining slowRead's coalesced cold acquisition.
      captureNext = true;
      const slowRead = instance.get(BASE_TOKEN, AUDIENCE, exchange);
      await until(() => captured);

      expect(await instance.peek(BASE_TOKEN, AUDIENCE)).toBe(true);
      expect(await instance.invalidate(refused)).toBe(true);
      const fresh = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
      expect(fresh).toMatchObject({ status: 'ok', report: { source: 'exchanged' } });
      const replacement = fresh.status === 'ok' ? fresh.token : '';
      expect(replacement).not.toBe(refused);

      // Release the delayed stale read: keep() must reject it (never returning source: 'cache' or
      // overwriting the replacement in memory).
      delayed.resolve();
      const slowOutcome = await slowRead;
      expect(slowOutcome).toMatchObject({ status: 'ok', report: { source: 'cache_after_jitter' } });
      expect(slowOutcome.status === 'ok' && slowOutcome.token).toBe(replacement);
      const after = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
      expect(after).toMatchObject({ status: 'ok', report: { source: 'memory' } });
      expect(after.status === 'ok' && after.token).toBe(replacement);
      expect(calls.attempts).toBe(2);
    });

    it('bounds a stalled cache delete in invalidate() by deadlineMs', async () => {
      const { cache, held, gated } = heldCache();
      const { exchange } = fakeExchange({ budget: 100 });
      const settings = { jitterMs: 1, claim: false, deadlineMs: 200 };
      const seeded = await new SharedExchangedToken(cache, { settings }).get(
        BASE_TOKEN,
        AUDIENCE,
        exchange
      );
      expect(seeded.status).toBe('ok');
      const instance = new SharedExchangedToken(cache, { settings });
      const cached = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
      expect(cached).toMatchObject({ status: 'ok', report: { source: 'cache' } });
      const token = cached.status === 'ok' ? cached.token : '';

      gated.deleted = true;
      expect(await instance.invalidate(token)).toBe(true);
      expect(held.deleted).toHaveLength(1);
      // Release after return so no promise leaks.
      held.deleted[0]?.();
    });

    it('refuses an exchange that returns an already-refused token', async () => {
      const cache = fakeCache(0);
      const sameToken = unsignedJwt({
        ...DEPLOYMENT,
        jti: 'stuck-token',
        exp: nowSeconds() + 7200,
        aud: AUDIENCE,
        act: ACT,
      });
      const stuckExchange: Exchange = async () => ({ kind: 'token', token: sameToken });
      const settings = { jitterMs: 1, claim: false };
      await new SharedExchangedToken(cache, { settings }).get(BASE_TOKEN, AUDIENCE, stuckExchange);
      const instance = new SharedExchangedToken(cache, { settings });
      const cached = await instance.get(BASE_TOKEN, AUDIENCE, stuckExchange);
      expect(cached).toMatchObject({ status: 'ok', report: { source: 'cache' } });
      expect(await instance.invalidate(sameToken)).toBe(true);

      const retried = await instance.get(BASE_TOKEN, AUDIENCE, stuckExchange);
      expect(retried).toMatchObject({
        status: 'failed',
        detail: 'the exchanged token was already refused by STS',
      });
    });

    it('keeps the replacement and answers false while a refusal marker lives', async () => {
      const cache = fakeCache(0);
      const { exchange } = fakeExchange({ budget: 100 });
      const instance = new SharedExchangedToken(cache, {
        settings: { jitterMs: 1, claim: false },
      });
      const own = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
      expect(own.status).toBe('ok');
      const token = own.status === 'ok' ? own.token : '';

      // STS refused the token this instance exchanged: kept, with the deployment's refusal marker.
      expect(await instance.invalidate(token)).toBe(false);

      // A token another request dropped earlier is not asked for again while the marker lives.
      const earlier = unsignedJwt({
        ...DEPLOYMENT,
        exp: nowSeconds() + 7200,
        aud: AUDIENCE,
        act: ACT,
      });
      expect(await instance.invalidate(earlier)).toBe(false);

      const served = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
      expect(served).toMatchObject({ status: 'ok', report: { source: 'memory' } });
      expect(served.status === 'ok' && served.token).toBe(token);
    });
  });

  describe('a custom environment (step 2b)', () => {
    /** A cache that records every call: a custom environment must make none. */
    function watchedCache() {
      const calls: string[] = [];
      const inner = fakeCache();
      const cache: SharedCache = {
        async get(key) {
          calls.push(`get ${key}`);
          return await inner.get(key);
        },
        async set(key, value, options) {
          calls.push(`set ${key}`);
          await inner.set(key, value, options);
        },
        async delete(key) {
          calls.push(`delete ${key}`);
          await inner.delete(key);
        },
      };
      return { cache, calls };
    }

    const CUSTOM = baseToken({
      environment: 'qa',
      custom_environment_id: 'env_AWLwIFdyYSjUqXEoh7aH9E8Kg39b',
    });

    it('keeps its token in instance memory only, never reading or writing the Runtime Cache', async () => {
      const { cache, calls } = watchedCache();
      const { calls: exchanges, exchange } = fakeExchange({ budget: 100 });
      const instance = new SharedExchangedToken(cache);
      const first = await instance.get(CUSTOM, AUDIENCE, exchange);
      expect(first).toMatchObject({
        status: 'ok',
        report: { source: 'exchanged', cacheReads: 0, cacheWrites: 0, waitedMs: 0 },
      });
      expect((await instance.get(CUSTOM, AUDIENCE, exchange)).report.source).toBe('memory');
      // Another instance shares nothing: it exchanges for itself.
      const other = await new SharedExchangedToken(cache).get(CUSTOM, AUDIENCE, exchange);
      expect(other.report.source).toBe('exchanged');
      expect(exchanges.attempts).toBe(2);
      // STS refusing its own token keeps it and writes no refusal marker.
      expect(first.status === 'ok' && (await instance.invalidate(first.token))).toBe(false);
      expect(calls).toEqual([]);
    });

    it('treats an environment other than preview and production as custom even without its id', async () => {
      const { cache, calls } = watchedCache();
      const { exchange } = fakeExchange({ budget: 100 });
      const result = await new SharedExchangedToken(cache).get(
        baseToken({ environment: 'qa' }),
        AUDIENCE,
        exchange
      );
      expect(result.report.source).toBe('exchanged');
      expect(calls).toEqual([]);
    });

    it('treats a token carrying custom_environment_id as custom even when environment is production', async () => {
      const { cache, calls } = watchedCache();
      const { exchange } = fakeExchange({ budget: 100 });
      const result = await new SharedExchangedToken(cache).get(
        baseToken({
          environment: 'production',
          custom_environment_id: 'env_AWLwIFdyYSjUqXEoh7aH9E8Kg39b',
        }),
        AUDIENCE,
        exchange
      );
      expect(result.report.source).toBe('exchanged');
      expect(calls).toEqual([]);
    });

    it('fails at once on a 429, with no poll', async () => {
      const { cache, calls } = watchedCache();
      const { exchange } = fakeExchange({ budget: 0 });
      const result = await new SharedExchangedToken(cache).get(CUSTOM, AUDIENCE, exchange);
      expect(result).toMatchObject({
        status: 'failed',
        detail: 'the exchange answered 429 and a custom environment shares no token',
        report: { exchangeAttempts: 1, rateLimited: 1, waitedMs: 0 },
      });
      expect(calls).toEqual([]);
    });

    it('still uses the shared cache for preview and production', async () => {
      const { cache, calls } = watchedCache();
      const { exchange } = fakeExchange({ budget: 100 });
      const preview = baseToken({ environment: 'preview' });
      await new SharedExchangedToken(cache, { settings: { jitterMs: 1 } }).get(
        preview,
        AUDIENCE,
        exchange
      );
      const later = await new SharedExchangedToken(cache).get(preview, AUDIENCE, exchange);
      expect(later.report.source).toBe('cache');
      expect(calls.length).toBeGreaterThan(0);
    });
  });

  describe('peek provenance race', () => {
    it('does not overwrite a freshly exchanged token provenance when a delayed peek completes', async () => {
      const inner = fakeCache(0);
      const peekEntered = Promise.withResolvers<void>();
      const peekGate = Promise.withResolvers<void>();
      let gateFirstPeek = true;
      const refusedWrites: string[] = [];
      const cache: SharedCache = {
        async get(key) {
          if (gateFirstPeek && !key.endsWith(':refused') && !key.endsWith(':claim')) {
            gateFirstPeek = false;
            peekEntered.resolve();
            await peekGate.promise;
          }
          return await inner.get(key);
        },
        async set(key, value, options) {
          if (key.endsWith(':refused')) refusedWrites.push(key);
          await inner.set(key, value, options);
        },
        delete: async key => await inner.delete(key),
      };
      const { exchange } = fakeExchange({ budget: 100 });
      const instance = new SharedExchangedToken(cache, {
        settings: { jitterMs: 1, claim: false },
      });

      // Start peek while the cache is cold and wait until it enters cache.get() before
      // starting acquire(), so acquire() finishes exchanging and writing to memory
      // (shared: false) and cache while peek's read is held.
      const probing = instance.peek(BASE_TOKEN, AUDIENCE);
      let ownToken = '';
      try {
        await peekEntered.promise;
        const acquired = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
        expect(acquired).toMatchObject({ status: 'ok', report: { source: 'exchanged' } });
        ownToken = acquired.status === 'ok' ? acquired.token : '';
      } finally {
        peekGate.resolve();
      }

      // Release the delayed peek: it reads ownToken back from cache, but must preserve
      // shared: false in memory so invalidate() still writes the deployment refusal marker.
      await expect(probing).resolves.toBe(true);
      await expect(instance.invalidate(ownToken)).resolves.toBe(false);
      expect(refusedWrites).toHaveLength(1);
    });
  });
});

describe('memoized identity and overlapped polling', () => {
  it('does no hashing or decoding on steady-state memory hits', async () => {
    const instance = new SharedExchangedToken(fakeCache(0), {
      settings: { jitterMs: 0, claim: false },
    });
    const { exchange } = fakeExchange({ budget: 100 });
    const first = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
    expect(first.status).toBe('ok');
    const digest = vi.spyOn(crypto.subtle, 'digest');
    const atobSpy = vi.spyOn(globalThis, 'atob');
    try {
      const second = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
      expect(second.report.source).toBe('memory');
      expect(await instance.peek(BASE_TOKEN, AUDIENCE)).toBe(true);
      expect(digest).not.toHaveBeenCalled();
      expect(atobSpy).not.toHaveBeenCalled();
    } finally {
      digest.mockRestore();
      atobSpy.mockRestore();
    }
  });

  it('never computes a cache key for a custom environment across get, peek, and invalidate', async () => {
    const custom = baseToken({
      environment: 'qa',
      custom_environment_id: 'env_AWLwIFdyYSjUqXEoh7aH9E8Kg39b',
    });
    const instance = new SharedExchangedToken(fakeCache(0));
    const { exchange } = fakeExchange({ budget: 100 });
    const digest = vi.spyOn(crypto.subtle, 'digest');
    try {
      const first = await instance.get(custom, AUDIENCE, exchange);
      expect(first.status).toBe('ok');
      expect(await instance.peek(custom, AUDIENCE)).toBe(true);
      expect(first.status === 'ok' && (await instance.invalidate(first.token))).toBe(false);
      expect(digest).not.toHaveBeenCalled();
    } finally {
      digest.mockRestore();
    }
  });

  it('reuses the cache-key memo within its TTL, expires it, and clears memos on invalidate', async () => {
    let nowMs = Date.parse('2026-12-21T01:00:00.000Z');
    const clock: Clock = { now: () => nowMs, sleep: async () => {}, random: () => 0 };
    const exp = Math.floor(nowMs / 1000) + 7_200;
    const base = unsignedJwt({ ...DEPLOYMENT, iat: Math.floor(nowMs / 1000), exp });
    const exchange: Exchange = async () => ({
      kind: 'token',
      token: unsignedJwt({ ...DEPLOYMENT, exp, aud: AUDIENCE, act: ACT }),
    });
    const digest = vi.spyOn(crypto.subtle, 'digest');
    try {
      const instance = new SharedExchangedToken(fakeCache(0), {
        clock,
        settings: { jitterMs: 0, claim: false },
      });
      expect(await instance.peek(base, AUDIENCE)).toBe(false);
      expect(digest).toHaveBeenCalledTimes(1);
      nowMs += 120_000;
      expect(await instance.peek(base, AUDIENCE)).toBe(false);
      expect(digest).toHaveBeenCalledTimes(2);

      digest.mockClear();
      const second = new SharedExchangedToken(fakeCache(0), {
        clock,
        settings: { jitterMs: 0, claim: false },
      });
      expect(await second.peek(base, AUDIENCE)).toBe(false);
      expect(digest).toHaveBeenCalledTimes(1);
      const acquired = await second.get(base, AUDIENCE, exchange);
      expect(acquired.status).toBe('ok');
      expect(digest).toHaveBeenCalledTimes(1);

      if (acquired.status === 'ok') await second.invalidate(acquired.token);
      const memos = second as unknown as {
        cacheKeyMemo: Map<string, unknown>;
        baseTokenMemo: Map<string, unknown>;
      };
      expect(memos.cacheKeyMemo.size).toBe(0);
      expect(memos.baseTokenMemo.size).toBe(0);
    } finally {
      digest.mockRestore();
    }
  });

  it('bounds both identity memos', async () => {
    const cache: SharedCache = {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
    };
    const instance = new SharedExchangedToken(cache, {
      settings: { jitterMs: 0, claim: false },
    });
    const now = nowSeconds();
    for (let index = 0; index < 300; index++) {
      const token = unsignedJwt({
        ...DEPLOYMENT,
        deployment_id: `dpl_${index}`,
        iat: now,
        exp: now + 7_200,
      });
      expect(await instance.peek(token, AUDIENCE)).toBe(false);
    }
    const memos = instance as unknown as {
      cacheKeyMemo: Map<string, unknown>;
      baseTokenMemo: Map<string, unknown>;
    };
    expect(memos.cacheKeyMemo.size).toBeGreaterThan(0);
    expect(memos.cacheKeyMemo.size).toBeLessThanOrEqual(256);
    expect(memos.baseTokenMemo.size).toBeGreaterThan(0);
    expect(memos.baseTokenMemo.size).toBeLessThanOrEqual(256);
  });

  it('overlaps polling token and claim reads instead of serializing them', async () => {
    const inner = fakeCache(0);
    const { exchange } = fakeExchange({ budget: 100 });
    const tokenGate = Promise.withResolvers<void>();
    let claimGets = 0;
    let tokenGets = 0;
    let tokenPending = false;
    let overlap = false;
    const cache: SharedCache = {
      async get(key) {
        if (key.endsWith(':claim')) {
          claimGets += 1;
          if (claimGets === 1) return { owner: 'other' };
          if (claimGets === 2) {
            overlap = tokenPending;
            tokenGate.resolve();
            return null;
          }
          return null;
        }
        if (key.endsWith(':refused')) return null;
        tokenGets += 1;
        if (tokenGets <= 2) return null;
        if (tokenGets === 3) {
          tokenPending = true;
          await Promise.race([tokenGate.promise, sleep(100)]);
          tokenPending = false;
          return null;
        }
        return null;
      },
      set: async (key, value, options) => await inner.set(key, value, options),
      delete: async key => await inner.delete(key),
    };
    const instance = new SharedExchangedToken(cache, {
      settings: { jitterMs: 0, settleMs: 0, claim: true },
    });
    const result = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
    expect(result.status).toBe('ok');
    expect(overlap).toBe(true);
  });

  it('re-reads the claim marker after a slow token read instead of overwriting a live claim', async () => {
    const exp = nowSeconds() + 7_200;
    const token = unsignedJwt({ ...DEPLOYMENT, exp, aud: AUDIENCE, act: ACT });
    const shared = new Map<string, unknown>();
    let claimKey = '';
    let claimGets = 0;
    let tokenGets = 0;
    let claimWrites = 0;
    let exchangeAttempts = 0;
    const claimSampled = Promise.withResolvers<void>();
    const cache: SharedCache = {
      async get(key) {
        if (key.endsWith(':refused')) return null;
        if (key.endsWith(':claim')) {
          claimKey = key;
          claimGets += 1;
          if (claimGets === 1) return { owner: 'other' };
          if (claimGets === 2) {
            claimSampled.resolve();
            return null;
          }
          return shared.get(key) ?? null;
        }
        tokenGets += 1;
        if (tokenGets <= 2) return null;
        if (tokenGets === 3) {
          // A fast claim sample (null) resolved before this slow token read; another instance
          // wrote its live claim marker while this request was still waiting for the token.
          await claimSampled.promise;
          shared.set(claimKey, { owner: 'winner' });
          await sleep(0);
          return null;
        }
        return { token, exp };
      },
      set: async (key, value) => {
        if (key.endsWith(':claim')) claimWrites += 1;
        shared.set(key, value);
      },
      delete: async key => void shared.delete(key),
    };
    const exchange: Exchange = async () => {
      exchangeAttempts += 1;
      return { kind: 'token', token };
    };
    const instance = new SharedExchangedToken(cache, {
      settings: { jitterMs: 0, settleMs: 0, claim: true, pollStartMs: 5, pollMaxMs: 10 },
    });
    const result = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
    expect(result).toMatchObject({ status: 'ok', report: { source: 'poll' } });
    expect(exchangeAttempts).toBe(0);
    expect(claimWrites).toBe(0);
    expect(shared.get(claimKey)).toEqual({ owner: 'winner' });
  });

  it('re-reads the claim marker after a slow token read before exchanging', async () => {
    const exp = nowSeconds() + 7_200;
    const token = unsignedJwt({ ...DEPLOYMENT, exp, aud: AUDIENCE, act: ACT });
    const shared = new Map<string, unknown>();
    let claimKey = '';
    let claimGets = 0;
    let tokenGets = 0;
    let claimWrites = 0;
    let exchangeAttempts = 0;
    let ownMarker: unknown = null;
    let tokenReleased = false;
    const cache: SharedCache = {
      async get(key) {
        if (key.endsWith(':refused')) return null;
        if (key.endsWith(':claim')) {
          claimKey = key;
          claimGets += 1;
          if (claimGets === 1) return shared.get(key) ?? null;
          // Before the slow token read settles this returns a snapshot of this request's own
          // marker, which another instance overwrites while that token read is in flight.
          if (!tokenReleased) return ownMarker;
          return shared.get(key) ?? null;
        }
        tokenGets += 1;
        if (tokenGets <= 2) return null;
        if (tokenGets === 3) {
          await sleep(0);
          shared.set(claimKey, { owner: 'other-winner' });
          await sleep(0);
          tokenReleased = true;
          return null;
        }
        return { token, exp };
      },
      set: async (key, value) => {
        if (key.endsWith(':claim')) {
          claimWrites += 1;
          ownMarker = value;
        }
        shared.set(key, value);
      },
      delete: async key => void shared.delete(key),
    };
    const exchange: Exchange = async () => {
      exchangeAttempts += 1;
      return { kind: 'token', token };
    };
    const instance = new SharedExchangedToken(cache, {
      settings: { jitterMs: 0, settleMs: 0, claim: true, pollStartMs: 5, pollMaxMs: 10 },
    });
    const result = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
    expect(result).toMatchObject({ status: 'ok', report: { source: 'poll' } });
    expect(exchangeAttempts).toBe(0);
    expect(claimWrites).toBe(1);
    expect(shared.get(claimKey)).toEqual({ owner: 'other-winner' });
  });

  it('returns a token found during claim read-back and cancels the pending claim read', async () => {
    let nowMs = Date.parse('2026-12-21T01:00:00.000Z');
    const timers: Array<{ active: boolean; resolve: () => void }> = [];
    let shortSleeps = 0;
    const clock: Clock = {
      now: () => nowMs,
      sleep: (ms, signal) => {
        if (ms < 1_000) {
          shortSleeps += 1;
          return Promise.resolve();
        }
        const { promise, resolve } = Promise.withResolvers<void>();
        const timer = { active: true, resolve: () => {} };
        timer.resolve = () => {
          if (timer.active) {
            timer.active = false;
            resolve();
          }
        };
        signal?.addEventListener('abort', timer.resolve, { once: true });
        timers.push(timer);
        return promise;
      },
      random: () => 0,
    };
    const exp = Math.floor(nowMs / 1000) + 7_200;
    const base = unsignedJwt({ ...DEPLOYMENT, iat: Math.floor(nowMs / 1000), exp });
    const token = unsignedJwt({ ...DEPLOYMENT, exp, aud: AUDIENCE, act: ACT });
    const claimGate = Promise.withResolvers<void>();
    let claimGets = 0;
    let tokenGets = 0;
    const cache: SharedCache = {
      async get(key) {
        if (key.endsWith(':claim')) {
          claimGets += 1;
          if (claimGets === 1) return null;
          if (claimGets === 2) {
            await Promise.race([claimGate.promise, sleep(100)]);
            return null;
          }
          return null;
        }
        if (key.endsWith(':refused')) return null;
        tokenGets += 1;
        if (tokenGets <= 2) return null;
        return { token, exp };
      },
      set: async () => {},
      delete: async () => {},
    };
    let exchanges = 0;
    const exchange: Exchange = async () => {
      exchanges += 1;
      return { kind: 'token', token };
    };
    const instance = new SharedExchangedToken(cache, {
      clock,
      settings: { jitterMs: 0, settleMs: 1, claim: true },
    });
    const result = await instance.get(base, AUDIENCE, exchange);
    expect(result).toMatchObject({
      status: 'ok',
      report: { source: 'poll', exchangeAttempts: 0 },
    });
    expect(exchanges).toBe(0);
    expect(shortSleeps).toBe(2);
    expect(timers.filter(timer => timer.active)).toHaveLength(0);

    const snapshot = { ...result.report };
    nowMs += 100;
    claimGate.resolve();
    await sleep(10);
    expect(result.report).toEqual(snapshot);
  });

  it('never reads the claim marker when claims are disabled', async () => {
    const keys: string[] = [];
    const cache: SharedCache = {
      get: async key => {
        keys.push(key);
        return null;
      },
      set: async () => {},
      delete: async () => {},
    };
    const instance = new SharedExchangedToken(cache, {
      settings: {
        jitterMs: 0,
        claim: false,
        deadlineMs: 80,
        pollStartMs: 5,
        pollMaxMs: 10,
      },
    });
    const exchange: Exchange = async () => ({ kind: 'rate_limited' });
    const result = await instance.get(BASE_TOKEN, AUDIENCE, exchange);
    expect(result.status).toBe('failed');
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.some(key => key.endsWith(':claim'))).toBe(false);
  });

  it('invalidates a cached token whose owner claim is absent when its iss matches the team issuer', async () => {
    const exp = nowSeconds() + 3600;
    const { owner: _omitted, ...deploymentWithoutOwner } = DEPLOYMENT;
    const ownerlessCachedToken = unsignedJwt({
      ...deploymentWithoutOwner,
      aud: AUDIENCE,
      iat: nowSeconds(),
      exp,
      act: ACT,
    });
    const freshToken = unsignedJwt({
      ...DEPLOYMENT,
      aud: AUDIENCE,
      iat: nowSeconds(),
      exp: exp + 60,
      act: ACT,
    });
    let stored: unknown = { token: ownerlessCachedToken, exp };
    const deleted: string[] = [];
    const cache: SharedCache = {
      get: async key => (key.endsWith(':refused') || key.endsWith(':claim') ? null : stored),
      set: async (key, value) => {
        if (!key.endsWith(':refused') && !key.endsWith(':claim')) stored = value;
      },
      delete: async key => {
        deleted.push(key);
        stored = null;
      },
    };
    const instance = new SharedExchangedToken(cache, {
      settings: { jitterMs: 0, claim: false },
    });
    const first = await instance.get(BASE_TOKEN, AUDIENCE, async () => ({
      kind: 'token',
      token: freshToken,
    }));
    expect(first).toMatchObject({ status: 'ok', token: ownerlessCachedToken });

    await expect(instance.invalidate(ownerlessCachedToken)).resolves.toBe(true);
    expect(deleted.length).toBe(1);
    await expect(instance.peek(BASE_TOKEN, AUDIENCE)).resolves.toBe(false);

    const second = await instance.get(BASE_TOKEN, AUDIENCE, async () => ({
      kind: 'token',
      token: freshToken,
    }));
    expect(second).toMatchObject({ status: 'ok', token: freshToken });
  });
});
