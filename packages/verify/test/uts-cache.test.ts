import { exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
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
  drain,
  harness,
  sign,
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
    clearUtsCache();
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(await verifyOther()).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(4);
    await drain(background);
  });

  it('expires a cache entry before the token exp', async () => {
    const token = await sign(h.uts, utsClaims());
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(1);
    advance(599_000);
    expect(await verifyToken(token)).toMatchObject({ ok: true });
    expect(subtleVerifyCount()).toBe(2);
  });
});
