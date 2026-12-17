import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyDpopProof } from '../../src/oauth/dpop';
import {
  DPOP_NONCE_BUCKET_SECONDS,
  type DpopNonceConfig,
  dpopNonceIsValid,
  issueDpopNonce,
  withDpopNonce,
} from '../../src/oauth/dpop-nonce';
import { firstPartyProof } from '../../src/oauth/proof';

const TOKEN_URL = 'https://uts.kiloapps.io/token';
const NOW = 1_800_000_000;
const EXPAND: DpopNonceConfig = { key: 'k'.repeat(32), strict: false };
const STRICT: DpopNonceConfig = { key: 'k'.repeat(32), strict: true };

async function proofRequest(nonce?: string, iat = NOW): Promise<Request> {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { extractable: true });
  const token = await new SignJWT({
    jti: crypto.randomUUID(),
    htm: 'POST',
    htu: TOKEN_URL,
    iat,
    ...(nonce === undefined ? {} : { nonce }),
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'dpop+jwt', jwk: await exportJWK(publicKey) })
    .sign(privateKey);
  return new Request(TOKEN_URL, { method: 'POST', headers: { DPoP: token } });
}

describe('stateless DPoP nonces', () => {
  it('accepts a nonce of the current and the previous bucket only', async () => {
    const nonce = await issueDpopNonce(EXPAND, NOW);
    expect(nonce).toMatch(/^[0-9]+\.[A-Za-z0-9_-]{43}$/);
    expect(await dpopNonceIsValid(EXPAND, nonce, NOW)).toBe(true);
    expect(await dpopNonceIsValid(EXPAND, nonce, NOW + DPOP_NONCE_BUCKET_SECONDS)).toBe(true);
    expect(await dpopNonceIsValid(EXPAND, nonce, NOW + 2 * DPOP_NONCE_BUCKET_SECONDS)).toBe(false);
    expect(await dpopNonceIsValid(EXPAND, nonce, NOW - DPOP_NONCE_BUCKET_SECONDS)).toBe(false);
  });

  it('refuses a tampered tag, a moved bucket, another key and garbage', async () => {
    const nonce = await issueDpopNonce(EXPAND, NOW);
    const [bucket, tag] = nonce.split('.');
    const flipped = `${bucket}.${tag.startsWith('A') ? 'B' : 'A'}${tag.slice(1)}`;
    expect(await dpopNonceIsValid(EXPAND, flipped, NOW)).toBe(false);
    expect(await dpopNonceIsValid(EXPAND, `${Number(bucket) - 1}.${tag}`, NOW)).toBe(false);
    expect(await dpopNonceIsValid({ key: 'o'.repeat(32), strict: false }, nonce, NOW)).toBe(false);
    expect(await dpopNonceIsValid(EXPAND, 'not-a-nonce', NOW)).toBe(false);
  });

  it('adds a fresh DPoP-Nonce to an answer and keeps one the answer carries', async () => {
    const answer = await withDpopNonce(new Response('{}', { status: 400 }), EXPAND, NOW);
    expect(answer.status).toBe(400);
    expect(await dpopNonceIsValid(EXPAND, answer.headers.get('DPoP-Nonce') ?? '', NOW)).toBe(true);
    const kept = await withDpopNonce(
      new Response(null, { headers: { 'DPoP-Nonce': 'held' } }),
      EXPAND,
      NOW
    );
    expect(kept.headers.get('DPoP-Nonce')).toBe('held');
    const none = await withDpopNonce(new Response(null), undefined, NOW);
    expect(none.headers.has('DPoP-Nonce')).toBe(false);
  });
});

describe('DPoP proof nonce claim', () => {
  it('accepts a valid nonce and a proof without one in expand mode', async () => {
    const nonce = await issueDpopNonce(EXPAND, NOW);
    const withNonce = await proofRequest(nonce);
    expect((await verifyDpopProof(withNonce, 'POST', TOKEN_URL, NOW, EXPAND)).status).toBe('valid');
    const without = await verifyDpopProof(await proofRequest(), 'POST', TOKEN_URL, NOW, EXPAND);
    expect(without.status).toBe('valid');
  });

  it('refuses an expired or tampered nonce, and a missing one in strict mode', async () => {
    const stale = await issueDpopNonce(EXPAND, NOW - 2 * DPOP_NONCE_BUCKET_SECONDS);
    expect(
      await verifyDpopProof(await proofRequest(stale), 'POST', TOKEN_URL, NOW, EXPAND)
    ).toEqual({ status: 'use_dpop_nonce', reason: 'invalid nonce' });
    expect(
      await verifyDpopProof(await proofRequest('1.x'), 'POST', TOKEN_URL, NOW, EXPAND)
    ).toEqual({ status: 'use_dpop_nonce', reason: 'invalid nonce' });
    expect(await verifyDpopProof(await proofRequest(), 'POST', TOKEN_URL, NOW, STRICT)).toEqual({
      status: 'use_dpop_nonce',
      reason: 'missing nonce',
    });
  });

  it('ignores the nonce claim when no nonce key is configured', async () => {
    const check = await verifyDpopProof(await proofRequest('anything'), 'POST', TOKEN_URL, NOW);
    expect(check.status).toBe('valid');
  });
});

describe('first-party proof nonce answers', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW * 1000);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function expectUseNonce(answer: unknown) {
    expect(answer).toBeInstanceOf(Response);
    if (!(answer instanceof Response)) return;
    expect(answer.status).toBe(400);
    expect(await answer.json()).toMatchObject({ error: 'use_dpop_nonce' });
    expect(await dpopNonceIsValid(EXPAND, answer.headers.get('DPoP-Nonce') ?? '', NOW)).toBe(true);
  }

  it('answers 400 use_dpop_nonce with a fresh DPoP-Nonce for a stale nonce', async () => {
    const stale = await issueDpopNonce(EXPAND, NOW - 3 * DPOP_NONCE_BUCKET_SECONDS);
    await expectUseNonce(await firstPartyProof(await proofRequest(stale), TOKEN_URL, EXPAND));
  });

  it('answers 400 use_dpop_nonce for a proof without a nonce in strict mode only', async () => {
    await expectUseNonce(await firstPartyProof(await proofRequest(), TOKEN_URL, STRICT));
    const admitted = await firstPartyProof(await proofRequest(), TOKEN_URL, EXPAND);
    expect(admitted).not.toBeInstanceOf(Response);
  });

  it('admits a proof that carries the nonce of a refused attempt', async () => {
    const refused = await firstPartyProof(await proofRequest(), TOKEN_URL, STRICT);
    const nonce = refused instanceof Response ? refused.headers.get('DPoP-Nonce') : null;
    expect(nonce).not.toBeNull();
    const retried = await firstPartyProof(await proofRequest(nonce ?? ''), TOKEN_URL, STRICT);
    expect(retried).not.toBeInstanceOf(Response);
  });
});
