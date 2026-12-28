import type { BundleResult } from '@kilocode/sts-contracts';
import { UTS_ACCESS_TOKEN_LIFETIME_SECONDS } from '@kilocode/uts-contracts';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyDpopProof } from '../../src/oauth/dpop';
import {
  DPOP_NONCE_BUCKET_SECONDS,
  type DpopNonceConfig,
  type DpopNonceState,
  dpopNonceIsValid,
  issueDpopNonce,
  readDpopNonce,
  withDpopNonce,
} from '../../src/oauth/dpop-nonce';
import { firstPartyProof } from '../../src/oauth/proof';
import type { SecretsEnv } from '../../src/secrets';

const TOKEN_URL = 'https://uts.kiloapps.io/token';
const NOW = 1_800_000_000;
const DIRECT_KEY = 'd'.repeat(32);
const BROKER_KEY = 'uts-broker-key-that-is-long-enough-01234567890';

const hmacKey = (secret: string) =>
  crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

const KEY = await hmacKey('k'.repeat(32));
const EXPAND: DpopNonceConfig = { key: KEY, strict: false };
const STRICT: DpopNonceConfig = { key: KEY, strict: true };
const ON_EXPAND: DpopNonceState = { status: 'on', ...EXPAND };
const ON_STRICT: DpopNonceState = { status: 'on', ...STRICT };

/** An env with an STS binding that records every bundle read, and an optional direct key. */
function secretsEnv(directKey?: string) {
  const getBundle = vi.fn(async (): Promise<BundleResult> => {
    throw new Error('the DPoP nonce key never reads the STS bundle');
  });
  const env: SecretsEnv = {
    STS: { getBundle },
    STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY,
    ...(directKey === undefined ? {} : { UTS_DO_RPC_HMAC_KEY: directKey }),
  };
  return { env, getBundle };
}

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

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('stateless DPoP nonces', () => {
  it('accepts a nonce of the current and the previous three buckets only', async () => {
    const nonce = await issueDpopNonce(EXPAND, NOW);
    expect(nonce).toMatch(/^[0-9]+\.[A-Za-z0-9_-]{43}$/);
    expect(await dpopNonceIsValid(EXPAND, nonce, NOW)).toBe(true);
    expect(await dpopNonceIsValid(EXPAND, nonce, NOW + DPOP_NONCE_BUCKET_SECONDS)).toBe(true);
    expect(await dpopNonceIsValid(EXPAND, nonce, NOW + 2 * DPOP_NONCE_BUCKET_SECONDS)).toBe(true);
    expect(await dpopNonceIsValid(EXPAND, nonce, NOW + 3 * DPOP_NONCE_BUCKET_SECONDS)).toBe(true);
    expect(await dpopNonceIsValid(EXPAND, nonce, NOW + 4 * DPOP_NONCE_BUCKET_SECONDS)).toBe(false);
    expect(await dpopNonceIsValid(EXPAND, nonce, NOW - DPOP_NONCE_BUCKET_SECONDS)).toBe(false);
  });

  it('keeps a bucket-end nonce valid across the access-token lifetime', async () => {
    const issuedAt = NOW + DPOP_NONCE_BUCKET_SECONDS - 1;
    const nonce = await issueDpopNonce(EXPAND, issuedAt);
    expect(
      await dpopNonceIsValid(EXPAND, nonce, issuedAt + UTS_ACCESS_TOKEN_LIFETIME_SECONDS)
    ).toBe(true);
  });

  it('refuses a tampered tag, a moved bucket, another key and garbage', async () => {
    const nonce = await issueDpopNonce(EXPAND, NOW);
    const [bucket, tag] = nonce.split('.');
    const flipped = `${bucket}.${tag.startsWith('A') ? 'B' : 'A'}${tag.slice(1)}`;
    expect(await dpopNonceIsValid(EXPAND, flipped, NOW)).toBe(false);
    expect(await dpopNonceIsValid(EXPAND, `${Number(bucket) - 1}.${tag}`, NOW)).toBe(false);
    const other = { key: await hmacKey('o'.repeat(32)), strict: false };
    expect(await dpopNonceIsValid(other, nonce, NOW)).toBe(false);
    expect(await dpopNonceIsValid(EXPAND, 'not-a-nonce', NOW)).toBe(false);
  });

  it('adds a fresh DPoP-Nonce to an answer and keeps one the answer carries', async () => {
    const answer = await withDpopNonce(new Response('{}', { status: 400 }), ON_EXPAND, NOW);
    expect(answer.status).toBe(400);
    expect(await dpopNonceIsValid(EXPAND, answer.headers.get('DPoP-Nonce') ?? '', NOW)).toBe(true);
    const kept = await withDpopNonce(
      new Response(null, { headers: { 'DPoP-Nonce': 'held' } }),
      ON_EXPAND,
      NOW
    );
    expect(kept.headers.get('DPoP-Nonce')).toBe('held');
    for (const state of [{ status: 'off' }, { status: 'unavailable' }] as const) {
      const none = await withDpopNonce(new Response(null), state, NOW);
      expect(none.headers.has('DPoP-Nonce')).toBe(false);
    }
  });
});

describe('nonce key resolution', () => {
  async function issuedUnder(state: DpopNonceState, secret: string): Promise<boolean> {
    if (state.status !== 'on') return false;
    const nonce = await issueDpopNonce(state, NOW);
    return await dpopNonceIsValid({ key: await hmacKey(secret), strict: false }, nonce, NOW);
  }

  it('uses the direct Worker secret and never reads the STS bundle', async () => {
    const { env, getBundle } = secretsEnv(DIRECT_KEY);
    const state = await readDpopNonce(env, { dpopNonceStrict: true });
    expect(state).toMatchObject({ status: 'on', strict: true });
    expect(await issuedUnder(state, DIRECT_KEY)).toBe(true);
    expect(getBundle).not.toHaveBeenCalled();
  });

  it('turns nonces off without a direct secret, and fails closed in strict mode', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { env, getBundle } = secretsEnv();
    expect(await readDpopNonce(env, {})).toEqual({ status: 'off' });
    expect(await readDpopNonce(env, { dpopNonceStrict: true })).toEqual({ status: 'unavailable' });
    expect(getBundle).not.toHaveBeenCalled();
  });

  it('logs a malformed direct key by name and length, never its value', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { env, getBundle } = secretsEnv('short');
    expect(await readDpopNonce(env, {})).toEqual({ status: 'off' });
    expect(await readDpopNonce(env, { dpopNonceStrict: true })).toEqual({ status: 'unavailable' });
    expect(getBundle).not.toHaveBeenCalled();
    const lines = errors.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown);
    expect(lines).toContainEqual({
      event: 'uts.do_rpc.misconfigured_key',
      name: 'UTS_DO_RPC_HMAC_KEY',
      length: 5,
    });
    expect(lines).toContainEqual({ event: 'uts.dpop.nonce_key_unavailable' });
    expect(errors.mock.calls.flat().join('\n')).not.toContain('short');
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
    const stale = await issueDpopNonce(EXPAND, NOW - 4 * DPOP_NONCE_BUCKET_SECONDS);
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

  const read = (state: DpopNonceState) => async () => state;

  async function expectUseNonce(answer: unknown) {
    expect(answer).toBeInstanceOf(Response);
    if (!(answer instanceof Response)) return;
    expect(answer.status).toBe(400);
    expect(await answer.json()).toMatchObject({ error: 'use_dpop_nonce' });
    expect(await dpopNonceIsValid(EXPAND, answer.headers.get('DPoP-Nonce') ?? '', NOW)).toBe(true);
  }

  it('answers 400 use_dpop_nonce with a fresh DPoP-Nonce for a stale nonce', async () => {
    const stale = await issueDpopNonce(EXPAND, NOW - 4 * DPOP_NONCE_BUCKET_SECONDS);
    await expectUseNonce(
      await firstPartyProof(await proofRequest(stale), TOKEN_URL, read(ON_EXPAND))
    );
  });

  it('logs nonce challenges as info without a refusal warning or the proof value', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stale = await issueDpopNonce(EXPAND, NOW - 4 * DPOP_NONCE_BUCKET_SECONDS);
    const staleRequest = await proofRequest(stale);
    const strictRequest = await proofRequest();
    const staleToken = staleRequest.headers.get('DPoP') ?? '';
    const strictToken = strictRequest.headers.get('DPoP') ?? '';
    await expectUseNonce(await firstPartyProof(staleRequest, TOKEN_URL, read(ON_EXPAND)));
    await expectUseNonce(await firstPartyProof(strictRequest, TOKEN_URL, read(ON_STRICT)));

    const lines = info.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown);
    expect(lines).toContainEqual({
      event: 'uts.dpop.nonce_challenge',
      reason: 'invalid nonce',
      path: '/token',
    });
    expect(lines).toContainEqual({
      event: 'uts.dpop.nonce_challenge',
      reason: 'missing nonce',
      path: '/token',
    });
    expect(warn).not.toHaveBeenCalled();
    const logged = info.mock.calls.flat().join('\n');
    expect(logged).not.toContain(staleToken);
    expect(logged).not.toContain(strictToken);
  });

  it('answers 400 use_dpop_nonce for a proof without a nonce in strict mode only', async () => {
    await expectUseNonce(await firstPartyProof(await proofRequest(), TOKEN_URL, read(ON_STRICT)));
    const admitted = await firstPartyProof(await proofRequest(), TOKEN_URL, read(ON_EXPAND));
    expect(admitted).not.toBeInstanceOf(Response);
  });

  it('admits a proof that carries the nonce of a refused attempt', async () => {
    const refused = await firstPartyProof(await proofRequest(), TOKEN_URL, read(ON_STRICT));
    const nonce = refused instanceof Response ? refused.headers.get('DPoP-Nonce') : null;
    expect(nonce).not.toBeNull();
    const retried = await firstPartyProof(
      await proofRequest(nonce ?? ''),
      TOKEN_URL,
      read(ON_STRICT)
    );
    expect(retried).not.toBeInstanceOf(Response);
  });

  it('fails closed with a retryable 503 in strict mode without a readable key', async () => {
    const answer = await firstPartyProof(
      await proofRequest(),
      TOKEN_URL,
      read({ status: 'unavailable' })
    );
    expect(answer).toBeInstanceOf(Response);
    if (answer instanceof Response) {
      expect(answer.status).toBe(503);
      expect(answer.headers.get('Retry-After')).not.toBeNull();
    }
  });

  it('admits a proof without a nonce check while nonces are off', async () => {
    const answer = await firstPartyProof(
      await proofRequest('anything'),
      TOKEN_URL,
      read({ status: 'off' })
    );
    expect(answer).not.toBeInstanceOf(Response);
  });
});
