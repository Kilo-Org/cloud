import { exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  JWKS_MAX_STALE_MS,
  JWKS_REFRESH_AFTER_MS,
  clearStsCache,
  clearUtsCache,
  createVerifier,
  type Route,
  type VerifyResult,
} from '../src/index';
import {
  AUDIENCE,
  OTHER_SCOPE,
  SCOPE,
  UTS_ISSUER,
  UTS_REGISTRY,
  bearer,
  createIssuer,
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

function subtleVerifyCount(): number {
  // Count only access-token signature checks: the feed head is also an Ed25519 signature.
  return verifyCalls.mock.calls.filter((call: unknown[]) => {
    const data = call[3];
    if (!(data instanceof Uint8Array)) return false;
    const segment = new TextDecoder().decode(data).split('.')[0];
    if (segment === undefined) return false;
    const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
    try {
      const header = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')));
      return header.typ === 'at+jwt';
    } catch {
      return false;
    }
  }).length;
}

async function verifyToken(
  token: string,
  route: Route = { issuer: 'uts', scope: SCOPE }
): Promise<VerifyResult> {
  return await h.verifier.verify(bearer(token), route, h.ctx);
}

async function rotatedIssuer(kid: string): Promise<Issuer> {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true });
  const exported = await exportJWK(publicKey);
  return {
    issuer: UTS_ISSUER,
    kid,
    jwk: { ...exported, kid, alg: 'EdDSA', use: 'sig' },
    privateKey,
  };
}

describe('positive UTS verification cache', () => {
  it('reuses a verification without repeating the Ed25519 signature check', async () => {
    const token = await sign(h.uts, utsClaims());
    expect(await verifyToken(token)).toMatchObject({
      ok: true,
      credential: 'access_token',
      issuerKind: 'uts',
    });
    expect(subtleVerifyCount()).toBe(1);
    expect(await verifyToken(token)).toMatchObject({
      ok: true,
      credential: 'access_token',
      issuerKind: 'uts',
    });
    expect(subtleVerifyCount()).toBe(1);
  });

  it('still enforces route scope on a cache hit', async () => {
    const token = await sign(h.uts, utsClaims());
    expect(await verifyToken(token, { issuer: 'uts', scope: SCOPE })).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(1);
    // Same token, different route scope: a new key isolates the cache entry.
    expect(await verifyToken(token, { issuer: 'uts', scope: OTHER_SCOPE })).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(subtleVerifyCount()).toBe(2);
  });

  it('still enforces revocation on a cache hit and evicts the entry', async () => {
    const token = await sign(h.uts, utsClaims());
    h.feed.headIssuedAt = Date.now() - 2_000;
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(1);
    h.feed.headIssuedAt = Date.now();
    h.feed.list = { ...h.feed.list, revokedSids: new Set(['grant-1']) };
    expect(
      await verifyToken(token, { issuer: 'uts', scope: SCOPE, feed: 'refresh' })
    ).toMatchObject({ ok: false, status: 401, reason: 'revoked_session' });
    expect(subtleVerifyCount()).toBe(1);
    // The refusal evicted the cached verification: the next call verifies the signature again.
    expect(
      await verifyToken(token, { issuer: 'uts', scope: SCOPE, feed: 'refresh' })
    ).toMatchObject({ ok: false, status: 401, reason: 'revoked_session' });
    expect(subtleVerifyCount()).toBe(2);
  });

  it('still enforces key rotation on a cache hit', async () => {
    const first = await sign(h.uts, utsClaims());
    expect(await verifyToken(first)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(1);
    advance(JWKS_REFRESH_AFTER_MS);
    const rotated = await rotatedIssuer(h.uts.kid);
    h.utsJwks.keys = [rotated.jwk, h.feedSigner.jwk];
    // Another token triggers the due background key-set refresh.
    expect(await verifyToken(await sign(h.uts, utsClaims()))).toMatchObject({ ok: true });
    await drain(h.background);
    expect(await verifyToken(first)).toMatchObject({ ok: false, status: 401, reason: 'signature' });
  });

  it('never caches tokens within the clock-skew window or failed verifications', async () => {
    const nearExpiry = await sign(h.uts, utsClaims({ exp: Math.floor(Date.now() / 1000) + 30 }));
    expect(await verifyToken(nearExpiry)).toMatchObject({ ok: true });
    expect(await verifyToken(nearExpiry)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(2);

    const wrongScope = await sign(h.uts, utsClaims({ scope: OTHER_SCOPE }));
    expect(await verifyToken(wrongScope)).toMatchObject({ ok: false, reason: 'scope_mismatch' });
    expect(await verifyToken(wrongScope)).toMatchObject({ ok: false, reason: 'scope_mismatch' });
    expect(subtleVerifyCount()).toBe(4);
  });

  it('evicts the least recently used entry past the bounded capacity', async () => {
    const tokens = await Promise.all(Array.from({ length: 257 }, () => sign(h.uts, utsClaims())));
    for (const token of tokens.slice(0, 256)) {
      expect(await verifyToken(token)).toMatchObject({ ok: true });
    }
    expect(subtleVerifyCount()).toBe(256);
    // Touch the first entry so the second becomes the least recently used.
    expect(await verifyToken(tokens[0]!)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(256);
    expect(await verifyToken(tokens[256]!)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(257);
    expect(await verifyToken(tokens[0]!)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(257);
    expect(await verifyToken(tokens[1]!)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(258);
  });

  it('returns fresh copies of claims and caller on cache hits', async () => {
    const token = await sign(h.uts, utsClaims({ act: { sub: 'agent-1' } }));
    const first = await verifyToken(token);
    expect(first).toMatchObject({ ok: true, credential: 'access_token' });
    expect(subtleVerifyCount()).toBe(1);
    if (!first.ok || first.credential !== 'access_token' || first.caller.kind !== 'user') {
      throw new Error('unexpected result');
    }
    first.claims.sub = 'mutated';
    first.caller.subject = 'mutated';
    if (first.caller.actor !== null && first.caller.actor !== undefined) {
      first.caller.actor.sub = 'mutated';
    }

    const second = await verifyToken(token);
    expect(second).toMatchObject({
      ok: true,
      credential: 'access_token',
      claims: { sub: 'user-1', act: { sub: 'agent-1' } },
      caller: { kind: 'user', subject: 'user-1', actor: { sub: 'agent-1' } },
    });
    expect(subtleVerifyCount()).toBe(1);
    if (!second.ok || second.credential !== 'access_token' || second.caller.kind !== 'user') {
      throw new Error('unexpected result');
    }
    second.claims.sub = 'mutated-again';
    second.caller.subject = 'mutated-again';
    if (second.caller.actor !== null && second.caller.actor !== undefined) {
      second.caller.actor.sub = 'mutated-again';
    }

    const third = await verifyToken(token);
    expect(third).toMatchObject({
      ok: true,
      credential: 'access_token',
      claims: { sub: 'user-1', act: { sub: 'agent-1' } },
      caller: { kind: 'user', subject: 'user-1', actor: { sub: 'agent-1' } },
    });
    expect(subtleVerifyCount()).toBe(1);
  });

  it('keeps the STS and UTS cache generations independent', async () => {
    const stsToken = await sign(h.sts, stsClaims());
    const utsToken = await sign(h.uts, utsClaims());
    const stsRoute: Route = { issuer: 'sts', scope: SCOPE };
    expect(await verifyToken(stsToken, stsRoute)).toMatchObject({ ok: true });
    expect(await verifyToken(utsToken)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(2);

    clearUtsCache();
    expect(await verifyToken(stsToken, stsRoute)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(2);
    expect(await verifyToken(utsToken)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(3);

    clearStsCache();
    expect(await verifyToken(utsToken)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(3);
    expect(await verifyToken(stsToken, stsRoute)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(4);
  });

  it('invalidates every verifier entry on clearUtsCache() without clearing STS', async () => {
    const token = await sign(h.uts, utsClaims());
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    const other = createVerifier({
      audience: AUDIENCE,
      environment: 'production',
      uts: {
        issuer: UTS_ISSUER,
        jwks: h.utsJwks.source,
        scopeRegistry: UTS_REGISTRY,
        revocation: h.feed.source,
      },
    });
    const background: Promise<unknown>[] = [];
    const verifyOther = () =>
      other.verify(
        bearer(token),
        { issuer: 'uts', scope: SCOPE },
        { waitUntil: promise => background.push(promise), clientAddress: '203.0.113.7' }
      );
    expect(await verifyOther()).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(2);
    clearStsCache();
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(await verifyOther()).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(2);

    const stsToken = await sign(h.sts, stsClaims());
    const stsRoute: Route = { issuer: 'sts', scope: SCOPE };
    expect(await verifyToken(stsToken, stsRoute)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(3);

    clearUtsCache();
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(await verifyOther()).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(5);
    // An STS cache hit does not repeat its Ed25519 check: clearUtsCache() leaves it intact.
    expect(await verifyToken(stsToken, stsRoute)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(5);
    await drain(background);
  });

  it('caps a cache entry lifetime at five minutes', async () => {
    const token = await sign(h.uts, utsClaims());
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(1);
    advance(299_000);
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(1);
    advance(2_000);
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(2);
  });

  it('expires a cache entry before the token exp', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await sign(h.uts, utsClaims({ exp: now + 120 }));
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(1);
    // The entry expires at exp - 1 s (119 s), before the five-minute cap and before token exp.
    advance(118_000);
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(1);
    advance(1_000);
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(2);
  });

  it('invalidates a cached entry when its kid disappears from the key set', async () => {
    const token = await sign(h.uts, utsClaims());
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(1);
    advance(JWKS_REFRESH_AFTER_MS);
    const replacement = await createIssuer(UTS_ISSUER, 'uts-token-01-');
    h.utsJwks.keys = [replacement.jwk, h.feedSigner.jwk];
    // The due background refresh removes the cached kid while the cached entry is still inside
    // its TTL.
    expect(await verifyToken(await sign(h.uts, utsClaims()))).toMatchObject({ ok: true });
    await drain(h.background);
    expect(await verifyToken(token)).toMatchObject({
      ok: false,
      status: 401,
      reason: 'unknown_kid',
    });
    expect(subtleVerifyCount()).toBe(2);
  });

  it('invalidates a cached entry when the key set is unavailable', async () => {
    h.utsJwks.oldestAge = JWKS_MAX_STALE_MS / 1000 - 100;
    const token = await sign(h.uts, utsClaims());
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(1);
    // The key set stops serving at t0 + 100 s while the token cache entry lives until t0 + 300 s.
    h.utsJwks.mode = 'fail';
    advance(150_000);
    expect(await verifyToken(token)).toMatchObject({
      ok: false,
      status: 503,
      reason: 'jwks_unavailable',
    });
    expect(subtleVerifyCount()).toBe(1);
  });

  it('does not start a second key-set fetch after revalidation confirms an unknown kid', async () => {
    expect(await verifyToken(await sign(h.uts, utsClaims()))).toMatchObject({ ok: true });
    advance(100_000);
    const token = await sign(h.uts, utsClaims());
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    // The key set loaded at t0 refreshes at t0 + 300 s while this entry lives until t0 + 400 s.
    advance(200_000);
    const replacement = await createIssuer(UTS_ISSUER, 'uts-token-01-');
    h.utsJwks.keys = [replacement.jwk, h.feedSigner.jwk];
    expect(h.utsJwks.calls).toBe(1);
    expect(await verifyToken(token)).toMatchObject({
      ok: false,
      status: 401,
      reason: 'unknown_kid',
    });
    expect(h.utsJwks.calls).toBe(2);
  });

  it('drops an in-flight revalidation invalidated by clearUtsCache()', async () => {
    expect(await verifyToken(await sign(h.uts, utsClaims()))).toMatchObject({ ok: true });
    advance(100_000);
    const token = await sign(h.uts, utsClaims());
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(2);
    advance(200_000);
    const held = gate();
    h.utsJwks.gate = held;
    const pending = verifyToken(token);
    await vi.waitFor(() => expect(h.utsJwks.calls).toBe(2));
    clearUtsCache();
    held.release();
    expect(await pending).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(3);
    expect(h.utsJwks.calls).toBe(2);
  });

  it('drops an in-flight revalidation whose entry expires while waiting', async () => {
    expect(await verifyToken(await sign(h.uts, utsClaims()))).toMatchObject({ ok: true });
    advance(100_000);
    const token = await sign(h.uts, utsClaims());
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(2);
    advance(200_000);
    const held = gate();
    h.utsJwks.gate = held;
    const pending = verifyToken(token);
    await vi.waitFor(() => expect(h.utsJwks.calls).toBe(2));
    advance(101_000);
    held.release();
    expect(await pending).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(3);
    expect(h.utsJwks.calls).toBe(2);
  });
});
