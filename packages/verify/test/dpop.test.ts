import {
  ACCESS_TOKEN_TYPE,
  DPOP_ALGORITHMS as STS_DPOP_ALGORITHMS,
  STS_ISSUERS,
  serviceSubject,
} from '@kilocode/sts-contracts';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DPOP_ALGORITHMS,
  DPOP_REPLAY_LIFETIME_SECONDS,
  clearStsCache,
  computeDpopAth,
  createDpopReplayCache,
  createVerifier,
  verifyDpopProof,
  verifyResourceDpopProof,
  type DpopReplayDecision,
  type JwksSource,
} from '../src';

describe('DPoP algorithms', () => {
  it('re-exports the canonical algorithms from sts-contracts', () => {
    expect(DPOP_ALGORITHMS).toBe(STS_DPOP_ALGORITHMS);
  });
});

describe('createDpopReplayCache', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('refuses new proofs at capacity instead of forgetting a live one', () => {
    vi.useFakeTimers();
    const consume = createDpopReplayCache(2);
    expect(consume('first', 0, 'key')).toBe(true);
    expect(consume('second', 0, 'key')).toBe(true);
    expect(consume('third', 0, 'key')).toBe(false);
    expect(consume('first', 0, 'key')).toBe(false);
    expect(consume('second', 0, 'key')).toBe(false);
  });

  it('reclaims expired entries', () => {
    vi.useFakeTimers();
    const consume = createDpopReplayCache(1);
    expect(consume('first', 0, 'key')).toBe(true);
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(consume('second', 0, 'key')).toBe(true);
  });

  it('caps a single key without exhausting capacity for other keys', () => {
    vi.useFakeTimers();
    const consume = createDpopReplayCache(10, 2);
    expect(consume('first', 0, 'key')).toBe(true);
    expect(consume('second', 0, 'key')).toBe(true);
    expect(consume('third', 0, 'key')).toBe(false);
    // Live entries of the capped key still register as replays.
    expect(consume('first', 0, 'key')).toBe(false);
    expect(consume('second', 0, 'key')).toBe(false);
    // Other keys can still use the remaining global capacity.
    expect(consume('first', 0, 'other-key')).toBe(true);
    expect(consume('second', 0, 'other-key')).toBe(true);
    expect(consume('third', 0, 'other-key')).toBe(false);
  });

  it('applies a default per-key cap below the global cap', () => {
    vi.useFakeTimers();
    const consume = createDpopReplayCache();
    for (let i = 0; i < 1_000; i += 1) {
      expect(consume(`jti-${i}`, 0, 'key')).toBe(true);
    }
    expect(consume('overflow', 0, 'key')).toBe(false);
    expect(consume('other', 0, 'other-key')).toBe(true);
  });

  it('reclaims per-key quota after entries expire', () => {
    vi.useFakeTimers();
    const consume = createDpopReplayCache(10, 2);
    expect(consume('first', 0, 'key')).toBe(true);
    expect(consume('second', 0, 'key')).toBe(true);
    expect(consume('third', 0, 'key')).toBe(false);
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(consume('third', 0, 'key')).toBe(true);
  });

  it('reports capacity separately from a replay', () => {
    vi.useFakeTimers();
    const consume = createDpopReplayCache(10, 2);
    expect(consume.decide('first', 0, 'key')).toBe('accepted');
    expect(consume.decide('second', 0, 'key')).toBe('accepted');
    expect(consume.decide('first', 0, 'key')).toBe('replayed');
    expect(consume.decide('third', 0, 'key')).toBe('capacity');
  });
});

const ISSUER = STS_ISSUERS.development;
const AUDIENCE = 'kilo-gateway';
const SCOPE = `${AUDIENCE}:inference`;
const TARGET_URL = 'https://api.kilo.ai/api/v1/chat/completions';

let signerPriv: CryptoKey;
let signerJwks: JwksSource;
let signerKid: string;

let dpopPriv: CryptoKey;
let dpopPubJwk: Record<string, unknown>;
let dpopJkt: string;

let otherPriv: CryptoKey;
let otherPubJwk: Record<string, unknown>;

beforeAll(async () => {
  const signer = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  signerPriv = signer.privateKey;
  const pubJwk = await exportJWK(signer.publicKey);
  signerKid = await calculateJwkThumbprint(pubJwk);
  signerJwks = async () => ({
    body: { keys: [{ ...pubJwk, kid: signerKid, alg: 'EdDSA', use: 'sig' }] },
    age: 0,
    oldestAge: null,
  });

  const dpop = await generateKeyPair('ES256', { extractable: true });
  dpopPriv = dpop.privateKey;
  dpopPubJwk = await exportJWK(dpop.publicKey);
  dpopJkt = await calculateJwkThumbprint(dpopPubJwk);

  const other = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  otherPriv = other.privateKey;
  otherPubJwk = await exportJWK(other.publicKey);
});

async function mintStsToken(options: { cnfJkt?: string } = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({
    client_id: 'web',
    req: 'web',
    env: 'development',
    scope: SCOPE,
    ...(options.cnfJkt !== undefined ? { cnf: { jkt: options.cnfJkt } } : {}),
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: ACCESS_TOKEN_TYPE, kid: signerKid })
    .setIssuer(ISSUER)
    .setSubject(serviceSubject('web'))
    .setAudience(AUDIENCE)
    .setJti(crypto.randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(signerPriv);
}

async function signProof(options: {
  key?: CryptoKey;
  jwk?: Record<string, unknown>;
  alg?: 'ES256' | 'EdDSA';
  htm?: string;
  htu?: string;
  ath?: string | null;
  iat?: number;
  jti?: string;
  typ?: string;
}): Promise<string> {
  const now = options.iat ?? Math.floor(Date.now() / 1000);
  return await new SignJWT({
    jti: options.jti ?? `dpop-${crypto.randomUUID()}`,
    htm: options.htm ?? 'POST',
    htu: options.htu ?? TARGET_URL,
    iat: now,
    ...(options.ath !== undefined && options.ath !== null ? { ath: options.ath } : {}),
  })
    .setProtectedHeader({
      alg: options.alg ?? 'ES256',
      typ: options.typ ?? 'dpop+jwt',
      jwk: options.jwk ?? dpopPubJwk,
    })
    .sign(options.key ?? dpopPriv);
}

describe('RFC 9449 DPoP sender-constrained access tokens', () => {
  it('verifies valid EdDSA, ES256, and ES384 DPoP proofs with ath and normalized htu', async () => {
    const token = await mintStsToken({ cnfJkt: dpopJkt });
    const ath = await computeDpopAth(token);
    const proof = await signProof({
      ath,
      htu: 'https://api.kilo.ai/api/v1/chat/%63ompletions',
    });
    const ok = await verifyResourceDpopProof({
      proof,
      method: 'POST',
      url: `${TARGET_URL}?stream=true#frag`,
      accessToken: token,
      expectedJkt: dpopJkt,
    });
    expect(ok).toMatchObject({ ok: true, jkt: dpopJkt });

    // ES384 proof also verifies cleanly.
    const p384 = await generateKeyPair('ES384', { extractable: true });
    const p384Pub = await exportJWK(p384.publicKey);
    const p384Jkt = await calculateJwkThumbprint(p384Pub);
    const p384Proof = await new SignJWT({
      jti: `dpop-${crypto.randomUUID()}`,
      htm: 'GET',
      htu: TARGET_URL,
      iat: Math.floor(Date.now() / 1000),
      ath,
    })
      .setProtectedHeader({ alg: 'ES384', typ: 'dpop+jwt', jwk: p384Pub })
      .sign(p384.privateKey);
    expect(
      await verifyResourceDpopProof({
        proof: p384Proof,
        method: 'GET',
        url: TARGET_URL,
        accessToken: token,
        expectedJkt: p384Jkt,
      })
    ).toMatchObject({ ok: true, jkt: p384Jkt });

    // Rejects private key material embedded in the DPoP header jwk.
    const privJwk = await exportJWK(dpopPriv);
    const leaked = await signProof({ jwk: privJwk, ath });
    expect(await verifyDpopProof({ proof: leaked, method: 'POST', url: TARGET_URL })).toEqual({
      ok: false,
      reason: 'dpop_invalid',
    });
  });

  it('awaits asynchronous decide results from a shared replay store', async () => {
    clearStsCache();
    const seen = new Set<string>();
    const capacity = 1;
    const dpopReplay = Object.assign(
      async (jti: string, _iat: number, jkt?: string) => {
        const entry = `${jkt ?? ''}.${jti}`;
        if (seen.has(entry)) return false;
        if (seen.size >= capacity) return false;
        seen.add(entry);
        return true;
      },
      {
        async decide(jti: string, _iat: number, jkt?: string) {
          const entry = `${jkt ?? ''}.${jti}`;
          if (seen.has(entry)) return 'replayed' as const;
          if (seen.size >= capacity) return 'capacity' as const;
          seen.add(entry);
          return 'accepted' as const;
        },
      }
    );
    const verifier = createVerifier({
      audience: AUDIENCE,
      environment: 'development',
      sts: { issuer: ISSUER, jwks: signerJwks, scopeRegistry: { [AUDIENCE]: { scopes: [SCOPE] } } },
      dpopReplay,
    });
    const waitUntil = () => {};
    const route = { issuer: 'sts' as const, scope: SCOPE };
    const boundToken = await mintStsToken({ cnfJkt: dpopJkt });
    const ath = await computeDpopAth(boundToken);
    const firstProof = await signProof({ ath });
    const secondProof = await signProof({ ath });
    const request = (proof: string) =>
      new Request(TARGET_URL, {
        method: 'POST',
        headers: { Authorization: `DPoP ${boundToken}`, DPoP: proof },
      });

    expect(await verifier.verify(request(firstProof), route, { waitUntil })).toMatchObject({
      ok: true,
    });
    expect(await verifier.verify(request(firstProof), route, { waitUntil })).toMatchObject({
      ok: false,
      status: 401,
      reason: 'dpop_replayed',
    });
    expect(await verifier.verify(request(secondProof), route, { waitUntil })).toMatchObject({
      ok: false,
      status: 503,
      reason: 'dpop_replay_capacity',
    });
  });

  it('applies direct DPoP proof replay decisions including asynchronous capacity', async () => {
    const proof = await signProof({});
    const replayCheck = (decision: DpopReplayDecision | string) =>
      Object.assign(async () => true, {
        async decide() {
          return decision as DpopReplayDecision;
        },
      });

    expect(
      await verifyDpopProof({
        proof,
        method: 'POST',
        url: TARGET_URL,
        consumeJti: replayCheck('accepted'),
      })
    ).toMatchObject({ ok: true });
    expect(
      await verifyDpopProof({
        proof,
        method: 'POST',
        url: TARGET_URL,
        consumeJti: replayCheck('replayed'),
      })
    ).toEqual({ ok: false, reason: 'dpop_replayed' });
    expect(
      await verifyDpopProof({
        proof,
        method: 'POST',
        url: TARGET_URL,
        consumeJti: replayCheck('capacity'),
      })
    ).toEqual({ ok: false, reason: 'dpop_replay_capacity' });
    expect(
      await verifyDpopProof({
        proof,
        method: 'POST',
        url: TARGET_URL,
        consumeJti: replayCheck('unexpected'),
      })
    ).toEqual({ ok: false, reason: 'dpop_replayed' });
  });

  it('enforces a configured global replay cache limit', async () => {
    clearStsCache();
    const verifier = createVerifier({
      audience: AUDIENCE,
      environment: 'development',
      sts: { issuer: ISSUER, jwks: signerJwks, scopeRegistry: { [AUDIENCE]: { scopes: [SCOPE] } } },
      dpopReplayCache: { maxEntries: 1, maxEntriesPerKey: 5 },
    });
    const waitUntil = () => {};
    const route = { issuer: 'sts' as const, scope: SCOPE };
    const boundToken = await mintStsToken({ cnfJkt: dpopJkt });
    const ath = await computeDpopAth(boundToken);
    const firstProof = await signProof({ ath });
    const secondProof = await signProof({ ath });

    const request = (proof: string) =>
      new Request(TARGET_URL, {
        method: 'POST',
        headers: { Authorization: `DPoP ${boundToken}`, DPoP: proof },
      });

    expect(await verifier.verify(request(firstProof), route, { waitUntil })).toMatchObject({
      ok: true,
    });
    const capacityFailure = await verifier.verify(request(secondProof), route, { waitUntil });
    expect(capacityFailure).toMatchObject({
      ok: false,
      status: 503,
      reason: 'dpop_replay_capacity',
    });
    if (!capacityFailure.ok) {
      expect(capacityFailure.headers['retry-after']).toBe(String(DPOP_REPLAY_LIFETIME_SECONDS));
    }
  });

  it('reports per-key replay cache capacity separately and honors configured limits', async () => {
    clearStsCache();
    const verifier = createVerifier({
      audience: AUDIENCE,
      environment: 'development',
      sts: { issuer: ISSUER, jwks: signerJwks, scopeRegistry: { [AUDIENCE]: { scopes: [SCOPE] } } },
      dpopReplayCache: { maxEntries: 10, maxEntriesPerKey: 1 },
    });
    const waitUntil = () => {};
    const route = { issuer: 'sts' as const, scope: SCOPE };
    const boundToken = await mintStsToken({ cnfJkt: dpopJkt });
    const ath = await computeDpopAth(boundToken);
    const firstProof = await signProof({ ath });
    const secondProof = await signProof({ ath });

    const request = (proof: string) =>
      new Request(TARGET_URL, {
        method: 'POST',
        headers: { Authorization: `DPoP ${boundToken}`, DPoP: proof },
      });

    expect(await verifier.verify(request(firstProof), route, { waitUntil })).toMatchObject({
      ok: true,
    });
    expect(await verifier.verify(request(firstProof), route, { waitUntil })).toMatchObject({
      ok: false,
      status: 401,
      reason: 'dpop_replayed',
    });
    expect(await verifier.verify(request(secondProof), route, { waitUntil })).toMatchObject({
      ok: false,
      status: 503,
      reason: 'dpop_replay_capacity',
    });
  });

  it('enforces cnf.jkt + ath in createVerifier (including live proof check on cache hits)', async () => {
    clearStsCache();
    const verifier = createVerifier({
      audience: AUDIENCE,
      environment: 'development',
      sts: { issuer: ISSUER, jwks: signerJwks, scopeRegistry: { [AUDIENCE]: { scopes: [SCOPE] } } },
    });
    const waitUntil = () => {};
    const route = { issuer: 'sts' as const, scope: SCOPE };

    const boundToken = await mintStsToken({ cnfJkt: dpopJkt });
    const ath = await computeDpopAth(boundToken);
    const validProof = await signProof({ ath });

    // Happy path: Authorization: DPoP <token> + valid DPoP header.
    const req1 = new Request(`${TARGET_URL}?foo=1`, {
      method: 'POST',
      headers: { Authorization: `DPoP ${boundToken}`, DPoP: validProof },
    });
    const res1 = await verifier.verify(req1, route, { waitUntil });
    expect(res1.ok).toBe(true);

    // Positive verification cache hit STILL checks DPoP proof live on every request:
    // presenting the cached bound token as Bearer is refused with WWW-Authenticate: DPoP.
    const bearerAttempt = await verifier.verify(
      new Request(TARGET_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${boundToken}` },
      }),
      route,
      { waitUntil }
    );
    expect(bearerAttempt).toMatchObject({ ok: false, status: 401, reason: 'dpop_required' });
    if (!bearerAttempt.ok) {
      const challenge = bearerAttempt.headers['www-authenticate'];
      expect(challenge).toContain('DPoP error="invalid_token"');
      expect(challenge).toContain(`algs="${STS_DPOP_ALGORITHMS.join(' ')}"`);
    }

    // Wrong DPoP key -> dpop_jkt_mismatch (even on cache hit).
    const wrongKeyProof = await signProof({
      key: otherPriv,
      jwk: otherPubJwk,
      alg: 'EdDSA',
      ath,
    });
    expect(
      await verifier.verify(
        new Request(TARGET_URL, {
          method: 'POST',
          headers: { Authorization: `DPoP ${boundToken}`, DPoP: wrongKeyProof },
        }),
        route,
        { waitUntil }
      )
    ).toMatchObject({ ok: false, status: 401, reason: 'dpop_jkt_mismatch' });

    // Missing or wrong ath -> dpop_ath_mismatch.
    const missingAthProof = await signProof({ ath: null });
    expect(
      await verifier.verify(
        new Request(TARGET_URL, {
          method: 'POST',
          headers: { Authorization: `DPoP ${boundToken}`, DPoP: missingAthProof },
        }),
        route,
        { waitUntil }
      )
    ).toMatchObject({ ok: false, status: 401, reason: 'dpop_ath_mismatch' });

    // Wrong htm / htu / stale iat.
    expect(
      await verifier.verify(
        new Request(TARGET_URL, {
          method: 'GET',
          headers: { Authorization: `DPoP ${boundToken}`, DPoP: validProof },
        }),
        route,
        { waitUntil }
      )
    ).toMatchObject({ ok: false, status: 401, reason: 'dpop_htm_mismatch' });
    expect(
      await verifier.verify(
        new Request('https://api.kilo.ai/other', {
          method: 'POST',
          headers: { Authorization: `DPoP ${boundToken}`, DPoP: validProof },
        }),
        route,
        { waitUntil }
      )
    ).toMatchObject({ ok: false, status: 401, reason: 'dpop_htu_mismatch' });
    const staleProof = await signProof({ ath, iat: Math.floor(Date.now() / 1000) - 600 });
    expect(
      await verifier.verify(
        new Request(TARGET_URL, {
          method: 'POST',
          headers: { Authorization: `DPoP ${boundToken}`, DPoP: staleProof },
        }),
        route,
        { waitUntil }
      )
    ).toMatchObject({ ok: false, status: 401, reason: 'dpop_iat' });

    // Plain Bearer token works as Bearer, is refused under DPoP scheme, and is refused on requireDpop routes.
    const bearerToken = await mintStsToken();
    expect(
      await verifier.verify(
        new Request(TARGET_URL, {
          method: 'POST',
          headers: { Authorization: `Bearer ${bearerToken}` },
        }),
        route,
        { waitUntil }
      )
    ).toMatchObject({ ok: true });
    expect(
      await verifier.verify(
        new Request(TARGET_URL, {
          method: 'POST',
          headers: { Authorization: `DPoP ${bearerToken}`, DPoP: validProof },
        }),
        route,
        { waitUntil }
      )
    ).toMatchObject({ ok: false, status: 401, reason: 'dpop_unbound_token' });
    expect(
      await verifier.verify(
        new Request(TARGET_URL, {
          method: 'POST',
          headers: { Authorization: `Bearer ${bearerToken}` },
        }),
        { ...route, requireDpop: true },
        { waitUntil }
      )
    ).toMatchObject({ ok: false, status: 401, reason: 'dpop_required' });

    // Case-sensitive HTTP method check (RFC 9110 §9.1 / RFC 9449 §4.3): lowercase `post` fails.
    const lowercaseHtmProof = await signProof({
      htm: 'post',
      ath: await computeDpopAth(boundToken),
    });
    expect(
      await verifier.verify(
        new Request(TARGET_URL, {
          method: 'POST',
          headers: { Authorization: `DPoP ${boundToken}`, DPoP: lowercaseHtmProof },
        }),
        route,
        { waitUntil }
      )
    ).toMatchObject({ ok: false, status: 401, reason: 'dpop_htm_mismatch' });

    // Single-use `jti` replay protection (RFC 9449 §11.1): reusing `validProof` is rejected.
    expect(
      await verifier.verify(
        new Request(TARGET_URL, {
          method: 'POST',
          headers: { Authorization: `DPoP ${boundToken}`, DPoP: validProof },
        }),
        route,
        { waitUntil }
      )
    ).toMatchObject({ ok: false, status: 401, reason: 'dpop_replayed' });
  });
});
