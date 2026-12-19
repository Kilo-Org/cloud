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

  it('never caches failures or UTS tokens', async () => {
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
    expect(subtleVerifyCount()).toBe(afterFirstUts + 1);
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
    const token = await sign(h.sts, stsClaims());
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(1);
    clearStsCache();
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(2);
  });

  it('returns fresh copies of claims and caller on cache hits', async () => {
    const token = await sign(h.sts, stsClaims());
    const first = await verifyToken(token);
    expect(first).toMatchObject({ ok: true, credential: 'access_token' });
    if (!first.ok || first.credential !== 'access_token') throw new Error('unexpected');
    first.claims.sub = 'mutated';
    if (first.caller.kind !== 'service') throw new Error('unexpected caller');
    first.caller.workload = 'mutated';

    const second = await verifyToken(token);
    expect(second).toMatchObject({
      ok: true,
      credential: 'access_token',
      claims: { sub: 'service:cloud-agent-next' },
      caller: { kind: 'service', workload: 'cloud-agent-next' },
    });
    if (!second.ok || second.credential !== 'access_token') throw new Error('unexpected');
    second.claims.sub = 'mutated-again';
    if (second.caller.kind !== 'service') throw new Error('unexpected caller');
    second.caller.workload = 'mutated-again';

    const third = await verifyToken(token);
    expect(third).toMatchObject({
      ok: true,
      credential: 'access_token',
      claims: { sub: 'service:cloud-agent-next' },
      caller: { kind: 'service', workload: 'cloud-agent-next' },
    });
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
