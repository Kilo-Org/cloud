import type { BundleBinding } from '@kilocode/secrets-client';
import type { BundleResult } from '@kilocode/sts-contracts';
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
const BUNDLE_KEY = 'b'.repeat(32);
const BROKER_KEY = 'uts-broker-key-that-is-long-enough-01234567890';
const DEVELOPMENT = { environment: 'development' } as const;
const CTX = { waitUntil: () => undefined };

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

/** An STS binding whose bundle holds `values` (the provisioning production uses). */
function stsEnv(values: Record<string, string>) {
  const secrets: Record<string, { value: string; version: number }> = {};
  for (const [name, value] of Object.entries(values)) secrets[name] = { value, version: 1 };
  const bundle: BundleResult = {
    status: 'ok',
    workload: 'uts',
    environment: 'development',
    etag: `"${crypto.randomUUID().replaceAll('-', '')}"`,
    stale: false,
    fetchedAt: new Date().toISOString(),
    secrets,
    missing: [],
  };
  const binding: BundleBinding = { getBundle: async () => bundle };
  return { STS: binding, STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY } satisfies SecretsEnv;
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

  it('uses the direct Worker secret without reading the bundle', async () => {
    const env = { ...stsEnv({ UTS_DO_RPC_HMAC_KEY: BUNDLE_KEY }), UTS_DO_RPC_HMAC_KEY: DIRECT_KEY };
    const getBundle = vi.spyOn(env.STS, 'getBundle');
    const state = await readDpopNonce(env, DEVELOPMENT, CTX);
    expect(state).toMatchObject({ status: 'on', strict: false });
    expect(await issuedUnder(state, DIRECT_KEY)).toBe(true);
    expect(getBundle).not.toHaveBeenCalled();
  });

  it('falls back to the key the STS bundle holds when no direct secret is set', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const state = await readDpopNonce(
      stsEnv({ UTS_DO_RPC_HMAC_KEY: BUNDLE_KEY }),
      { ...DEVELOPMENT, dpopNonceStrict: true },
      CTX
    );
    expect(state).toMatchObject({ status: 'on', strict: true });
    expect(await issuedUnder(state, BUNDLE_KEY)).toBe(true);
  });

  it('logs a malformed direct key by name and length and never falls back to the bundle', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const env = { ...stsEnv({ UTS_DO_RPC_HMAC_KEY: BUNDLE_KEY }), UTS_DO_RPC_HMAC_KEY: 'short' };
    expect(await readDpopNonce(env, DEVELOPMENT, CTX)).toEqual({ status: 'off' });
    expect(await readDpopNonce(env, { ...DEVELOPMENT, dpopNonceStrict: true }, CTX)).toEqual({
      status: 'unavailable',
    });
    const lines = errors.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown);
    expect(lines).toContainEqual({
      event: 'uts.do_rpc.misconfigured_key',
      name: 'UTS_DO_RPC_HMAC_KEY',
      length: 5,
    });
    expect(lines).toContainEqual({ event: 'uts.dpop.nonce_key_unavailable' });
    expect(errors.mock.calls.flat().join('\n')).not.toContain('short');
  });

  it('turns nonces off when neither source holds a key', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await readDpopNonce(stsEnv({}), DEVELOPMENT, CTX)).toEqual({ status: 'off' });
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

  const read = (state: DpopNonceState) => async () => state;

  async function expectUseNonce(answer: unknown) {
    expect(answer).toBeInstanceOf(Response);
    if (!(answer instanceof Response)) return;
    expect(answer.status).toBe(400);
    expect(await answer.json()).toMatchObject({ error: 'use_dpop_nonce' });
    expect(await dpopNonceIsValid(EXPAND, answer.headers.get('DPoP-Nonce') ?? '', NOW)).toBe(true);
  }

  it('answers 400 use_dpop_nonce with a fresh DPoP-Nonce for a stale nonce', async () => {
    const stale = await issueDpopNonce(EXPAND, NOW - 3 * DPOP_NONCE_BUCKET_SECONDS);
    await expectUseNonce(
      await firstPartyProof(await proofRequest(stale), TOKEN_URL, read(ON_EXPAND))
    );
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
