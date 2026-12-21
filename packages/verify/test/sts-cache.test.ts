import { exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  JWKS_REFRESH_AFTER_MS,
  clearStsCache,
  createVerifier,
  type VerifyResult,
} from '../src/index';
import {
  AUDIENCE,
  OTHER_SCOPE,
  SCOPE,
  STS_ISSUER,
  STS_REGISTRY,
  bearer,
  drain,
  gate,
  harness,
  sign,
  stsClaims,
  utsClaims,
  type Harness,
  type Issuer,
} from './helpers';

let h: Harness;
let verifyCalls: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-25T12:00:00Z'));
  h = await harness();
  verifyCalls = vi.spyOn(crypto.subtle, 'verify');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function advance(ms: number): void {
  vi.setSystemTime(Date.now() + ms);
}

async function verifyToken(token: string, scope = SCOPE): Promise<VerifyResult> {
  return await h.verifier.verify(bearer(token), { issuer: 'sts', scope }, h.ctx);
}

function subtleVerifyCount(): number {
  return verifyCalls.mock.calls.length;
}

/** A new key under an existing kid, so rotation keeps the kid but replaces the CryptoKey. */
async function rotatedIssuer(kid: string): Promise<Issuer> {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true });
  const exported = await exportJWK(publicKey);
  return {
    issuer: STS_ISSUER,
    kid,
    jwk: { ...exported, kid, alg: 'EdDSA', use: 'sig' },
    privateKey,
  };
}

describe('positive STS verification cache', () => {
  it('reuses a verification without repeating the Ed25519 signature check', async () => {
    const token = await sign(h.sts, stsClaims());
    expect(await verifyToken(token)).toMatchObject({
      ok: true,
      credential: 'access_token',
      issuerKind: 'sts',
    });
    expect(subtleVerifyCount()).toBe(1);
    expect(await verifyToken(token)).toMatchObject({
      ok: true,
      credential: 'access_token',
      issuerKind: 'sts',
    });
    expect(subtleVerifyCount()).toBe(1);
  });

  it('keeps cache entries isolated by route scope', async () => {
    const token = await sign(h.sts, stsClaims());
    expect(await verifyToken(token, SCOPE)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(1);
    expect(await verifyToken(token, OTHER_SCOPE)).toMatchObject({
      ok: false,
      status: 403,
      reason: 'scope_mismatch',
    });
    expect(subtleVerifyCount()).toBe(2);
  });

  it('expires a cache entry before the token exp and falls through to verification', async () => {
    const token = await sign(h.sts, stsClaims());
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(1);
    // The entry expires at exp - 1 s, before the token expires at exp.
    advance(299_000);
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(2);
    // With 1 s left the fresh verification is not cached again.
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(3);
  });

  it('never caches tokens within the clock-skew window', async () => {
    const token = await sign(h.sts, stsClaims({ exp: Math.floor(Date.now() / 1000) + 30 }));
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(2);
  });

  it('never caches failures and keeps the UTS cache separate', async () => {
    const wrongScope = await sign(h.sts, stsClaims({ scope: OTHER_SCOPE }));
    expect(await verifyToken(wrongScope)).toMatchObject({ ok: false, reason: 'scope_mismatch' });
    expect(await verifyToken(wrongScope)).toMatchObject({ ok: false, reason: 'scope_mismatch' });
    expect(subtleVerifyCount()).toBe(2);

    const utsToken = await sign(h.uts, utsClaims());
    const verifyUts = () =>
      h.verifier.verify(bearer(utsToken), { issuer: 'uts', scope: SCOPE }, h.ctx);
    expect(await verifyUts()).toMatchObject({ ok: true });
    const afterFirstUts = subtleVerifyCount();
    expect(await verifyUts()).toMatchObject({ ok: true });
    // The UTS verification has its own positive cache: a hit repeats no Ed25519 check.
    expect(subtleVerifyCount()).toBe(afterFirstUts);
    clearStsCache();
    expect(await verifyUts()).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(afterFirstUts);
  });

  it('evicts the least recently used entry past the bounded capacity', async () => {
    const tokens = await Promise.all(Array.from({ length: 65 }, () => sign(h.sts, stsClaims())));
    for (const token of tokens.slice(0, 64)) {
      expect(await verifyToken(token)).toMatchObject({ ok: true });
    }
    expect(subtleVerifyCount()).toBe(64);
    // Touch the first entry so the second becomes the least recently used.
    expect(await verifyToken(tokens[0]!)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(64);
    expect(await verifyToken(tokens[64]!)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(65);
    expect(await verifyToken(tokens[0]!)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(65);
    expect(await verifyToken(tokens[1]!)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(66);
  });

  it('invalidates a cached entry when the signing key rotates', async () => {
    const token = await sign(h.sts, stsClaims());
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    advance(JWKS_REFRESH_AFTER_MS);
    const rotated = await rotatedIssuer(h.sts.kid);
    h.stsJwks.keys = [rotated.jwk];
    // A request with another token triggers the due background key-set refresh.
    expect(await verifyToken(await sign(h.sts, stsClaims()))).toMatchObject({ ok: true });
    await drain(h.background);
    expect(await verifyToken(token)).toMatchObject({
      ok: false,
      status: 401,
      reason: 'signature',
    });
  });

  it('invalidates a cached entry when its kid disappears from the key set', async () => {
    const token = await sign(h.sts, stsClaims());
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    advance(JWKS_REFRESH_AFTER_MS);
    h.stsJwks.keys = [];
    // The refresh removes the cached kid while the cached entry is still inside its TTL.
    expect(await verifyToken(await sign(h.sts, stsClaims()))).toMatchObject({ ok: true });
    await drain(h.background);
    expect(await verifyToken(token)).toMatchObject({
      ok: false,
      status: 401,
      reason: 'unknown_kid',
    });
  });

  it('invalidates a cached entry when the key set is unavailable', async () => {
    h.stsJwks.age = 200;
    const token = await sign(h.sts, stsClaims());
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    // The key set expires at t0 + 100 s while the token cache entry lives until t0 + 299 s.
    h.stsJwks.mode = 'fail';
    advance(150_000);
    expect(await verifyToken(token)).toMatchObject({
      ok: false,
      status: 503,
      reason: 'jwks_unavailable',
    });
  });

  it('invalidates every verifier entry on clearStsCache()', async () => {
    const first = await sign(h.sts, stsClaims());
    const second = await sign(h.sts, stsClaims());
    expect(await verifyToken(first)).toMatchObject({ ok: true });
    expect(await verifyToken(second)).toMatchObject({ ok: true });
    const other = createVerifier({
      audience: AUDIENCE,
      environment: 'production',
      sts: { issuer: STS_ISSUER, jwks: h.stsJwks.source, scopeRegistry: STS_REGISTRY },
    });
    const background: Promise<unknown>[] = [];
    const verifyOther = () =>
      other.verify(
        bearer(first),
        { issuer: 'sts', scope: SCOPE },
        { waitUntil: promise => background.push(promise), clientAddress: '203.0.113.7' }
      );
    expect(await verifyOther()).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(3);
    clearStsCache();
    expect(await verifyToken(first)).toMatchObject({ ok: true });
    expect(await verifyToken(second)).toMatchObject({ ok: true });
    expect(await verifyOther()).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(6);
    await drain(background);
  });

  it('does not start a second key-set fetch after revalidation confirms an unknown kid', async () => {
    expect(await verifyToken(await sign(h.sts, stsClaims()))).toMatchObject({ ok: true });
    advance(100_000);
    const token = await sign(h.sts, stsClaims());
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    // The key set loaded at t0 expires at t0 + 300 s while this entry lives until t0 + 399 s.
    advance(200_000);
    h.stsJwks.keys = [];
    expect(h.stsJwks.calls).toBe(1);
    expect(await verifyToken(token)).toMatchObject({
      ok: false,
      status: 401,
      reason: 'unknown_kid',
    });
    expect(h.stsJwks.calls).toBe(2);
  });

  it('drops an in-flight revalidation invalidated by clearStsCache()', async () => {
    expect(await verifyToken(await sign(h.sts, stsClaims()))).toMatchObject({ ok: true });
    advance(100_000);
    const token = await sign(h.sts, stsClaims());
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(2);
    advance(200_000);
    const held = gate();
    h.stsJwks.gate = held;
    const pending = verifyToken(token);
    await vi.waitFor(() => expect(h.stsJwks.calls).toBe(2));
    clearStsCache();
    held.release();
    expect(await pending).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(3);
    expect(h.stsJwks.calls).toBe(2);
  });

  it('drops an in-flight revalidation whose entry expires while waiting', async () => {
    expect(await verifyToken(await sign(h.sts, stsClaims()))).toMatchObject({ ok: true });
    advance(100_000);
    const token = await sign(h.sts, stsClaims());
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(2);
    advance(200_000);
    const held = gate();
    h.stsJwks.gate = held;
    const pending = verifyToken(token);
    await vi.waitFor(() => expect(h.stsJwks.calls).toBe(2));
    advance(101_000);
    held.release();
    expect(await pending).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(3);
    expect(h.stsJwks.calls).toBe(2);
  });

  it('caps a cache entry lifetime at five minutes', async () => {
    const now = Math.floor(Date.now() / 1000);
    // Issued 60 s in the future, expiring 300 s after that: exp - 1 s is 359 s away.
    const token = await sign(h.sts, stsClaims({ iat: now + 60, exp: now + 60 + 300 }));
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(1);
    advance(299_000);
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(1);
    advance(2_000);
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(2);
  });

  it('returns fresh copies of claims and caller on cache hits', async () => {
    const token = await sign(h.sts, stsClaims({ extra: { tags: ['a'] } }));
    const first = await verifyToken(token);
    expect(first).toMatchObject({ ok: true, credential: 'access_token' });
    expect(subtleVerifyCount()).toBe(1);
    if (!first.ok || first.credential !== 'access_token') throw new Error('unexpected');
    first.claims.sub = 'mutated';
    (first.claims as unknown as { extra: { tags: string[] } }).extra.tags.push('mutated');
    if (first.caller.kind !== 'service') throw new Error('unexpected caller');
    first.caller.workload = 'mutated';

    const second = await verifyToken(token);
    expect(second).toMatchObject({
      ok: true,
      credential: 'access_token',
      claims: { sub: 'service:cloud-agent-next', extra: { tags: ['a'] } },
      caller: { kind: 'service', workload: 'cloud-agent-next' },
    });
    expect(subtleVerifyCount()).toBe(1);
    if (!second.ok || second.credential !== 'access_token') throw new Error('unexpected');
    second.claims.sub = 'mutated-again';
    (second.claims as unknown as { extra: { tags: string[] } }).extra.tags.push('mutated-again');
    if (second.caller.kind !== 'service') throw new Error('unexpected caller');
    second.caller.workload = 'mutated-again';

    const third = await verifyToken(token);
    expect(third).toMatchObject({
      ok: true,
      credential: 'access_token',
      claims: { sub: 'service:cloud-agent-next', extra: { tags: ['a'] } },
      caller: { kind: 'service', workload: 'cloud-agent-next' },
    });
    expect(subtleVerifyCount()).toBe(1);
  });

  it('keeps separate caches for separate verifiers', async () => {
    const token = await sign(h.sts, stsClaims());
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    const other = createVerifier({
      audience: AUDIENCE,
      environment: 'production',
      sts: { issuer: STS_ISSUER, jwks: h.stsJwks.source, scopeRegistry: STS_REGISTRY },
    });
    const background: Promise<unknown>[] = [];
    const result = await other.verify(
      bearer(token),
      { issuer: 'sts', scope: SCOPE },
      { waitUntil: promise => background.push(promise), clientAddress: '203.0.113.7' }
    );
    expect(result).toMatchObject({ ok: true, claims: { aud: AUDIENCE } });
    expect(subtleVerifyCount()).toBe(2);
    await drain(background);
  });
});
