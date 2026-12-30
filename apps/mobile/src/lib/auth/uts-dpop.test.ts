/* eslint-disable import/no-nodejs-modules -- Verify the device's ES384/ES256 proof with Node's independent implementation. */
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { p256, p384 } from '@noble/curves/nist.js';
import type * as NobleNist from '@noble/curves/nist.js';
import { bytesToHex } from '@noble/curves/utils.js';
import { digestStringAsync } from 'expo-crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  clearDpopKeyCache,
  createDpopKey,
  dpopProof,
  dpopThumbprint,
  randomOAuthValue,
  sha256Base64url,
} from './uts-dpop';

vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  CryptoEncoding: { BASE64: 'base64' },
  digestStringAsync: vi.fn(async (_: string, text: string) => {
    await Promise.resolve();
    return createHash('sha256').update(text).digest('base64');
  }),
  getRandomBytesAsync: vi.fn(async (count: number) => {
    await Promise.resolve();
    return new Uint8Array(randomBytes(count));
  }),
  randomUUID,
}));

const es384HeaderSchema = z.object({
  typ: z.literal('dpop+jwt'),
  alg: z.literal('ES384'),
  jwk: z.strictObject({
    crv: z.literal('P-384'),
    kty: z.literal('EC'),
    x: z.string(),
    y: z.string(),
  }),
});
const es256HeaderSchema = z.object({
  typ: z.literal('dpop+jwt'),
  alg: z.literal('ES256'),
  jwk: z.strictObject({
    crv: z.literal('P-256'),
    kty: z.literal('EC'),
    x: z.string(),
    y: z.string(),
  }),
});
const proofClaims = z.object({ htu: z.string(), htm: z.string(), iat: z.number(), jti: z.uuid() });

vi.mock('@noble/curves/nist.js', async importOriginal => {
  const actual = await importOriginal<typeof NobleNist>();
  return {
    ...actual,
    p256: { ...actual.p256 },
    p384: { ...actual.p384 },
  };
});

const spies: { mockRestore(): void }[] = [];

function trackSpy<T extends { mockRestore(): void }>(spy: T): T {
  spies.push(spy);
  return spy;
}

beforeEach(() => {
  clearDpopKeyCache();
  vi.mocked(digestStringAsync).mockClear();
});

afterEach(() => {
  for (const spy of spies.splice(0)) {
    spy.mockRestore();
  }
  clearDpopKeyCache();
  vi.useRealTimers();
});

it('signs the exact token endpoint with a fresh P-384 ES384 key and proof id', async () => {
  const key = await createDpopKey();
  const url = 'http://localhost:8800/token';
  const [rawHeader = '', rawClaims = '', signature = ''] = dpopProof(key, url).split('.');
  const header = es384HeaderSchema.parse(
    JSON.parse(Buffer.from(rawHeader, 'base64url').toString())
  );
  const claims = proofClaims.parse(JSON.parse(Buffer.from(rawClaims, 'base64url').toString()));
  const publicKey = createPublicKey({ key: header.jwk, format: 'jwk' });
  const verified = verify(
    'sha384',
    Buffer.from(`${rawHeader}.${rawClaims}`),
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(signature, 'base64url')
  );
  expect(verified).toBe(true);
  expect(claims).toMatchObject({ htm: 'POST', htu: url });
  expect(claims.iat).toBeGreaterThan(Math.floor(Date.now() / 1000) - 2);
  expect(await dpopThumbprint(key)).toBe(
    createHash('sha256').update(JSON.stringify(header.jwk)).digest('base64url')
  );
  expect(dpopProof(key, url)).not.toBe(`${rawHeader}.${rawClaims}.${signature}`);
});

it('continues signing existing bound 32-byte P-256 keys with ES256 without forcing re-login', async () => {
  const legacyKey = bytesToHex(p256.utils.randomSecretKey(new Uint8Array(randomBytes(48))));
  const url = 'http://localhost:8800/token';
  const [rawHeader = '', rawClaims = '', signature = ''] = dpopProof(legacyKey, url).split('.');
  const header = es256HeaderSchema.parse(
    JSON.parse(Buffer.from(rawHeader, 'base64url').toString())
  );
  const publicKey = createPublicKey({ key: header.jwk, format: 'jwk' });
  const verified = verify(
    'sha256',
    Buffer.from(`${rawHeader}.${rawClaims}`),
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(signature, 'base64url')
  );
  expect(verified).toBe(true);
  expect(await dpopThumbprint(legacyKey)).toBe(
    createHash('sha256').update(JSON.stringify(header.jwk)).digest('base64url')
  );
});

it('names the server nonce in the proof only when the issuer gave one', async () => {
  const key = await createDpopKey();
  const url = 'http://localhost:8800/token';
  const claimsOf = (proof: string) =>
    proofClaims
      .extend({ nonce: z.string().optional() })
      .parse(JSON.parse(Buffer.from(proof.split('.')[1] ?? '', 'base64url').toString()));
  expect(claimsOf(dpopProof(key, url, 'server-nonce')).nonce).toBe('server-nonce');
  expect(claimsOf(dpopProof(key, url))).not.toHaveProperty('nonce');
});

it('derives PKCE S256 from independent random base64url values', async () => {
  const verifier = await randomOAuthValue();
  const state = await randomOAuthValue();
  expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(state).not.toBe(verifier);
  expect(await sha256Base64url(verifier)).toBe(
    createHash('sha256').update(verifier).digest('base64url')
  );
});

it('derives a P-384 public key and thumbprint once across repeated proofs', async () => {
  const key = await createDpopKey();
  const getPublicKey = trackSpy(vi.spyOn(p384, 'getPublicKey'));
  const url = 'https://example.test/token';

  const firstThumbprint = await dpopThumbprint(key);
  const secondThumbprint = await dpopThumbprint(key);
  dpopProof(key, url);
  dpopProof(key, url);

  expect(secondThumbprint).toBe(firstThumbprint);
  expect(getPublicKey).toHaveBeenCalledTimes(1);
  expect(digestStringAsync).toHaveBeenCalledTimes(1);
});

it('derives a P-256 public key and thumbprint once across repeated proofs', async () => {
  const key = bytesToHex(p256.utils.randomSecretKey(new Uint8Array(randomBytes(48))));
  const getPublicKey = trackSpy(vi.spyOn(p256, 'getPublicKey'));
  const url = 'https://example.test/token';

  dpopProof(key, url);
  dpopProof(key, url);
  await dpopThumbprint(key);

  expect(getPublicKey).toHaveBeenCalledTimes(1);
  expect(digestStringAsync).toHaveBeenCalledTimes(1);
});

it('bounds the DPoP key cache to four keys with LRU eviction', async () => {
  const url = 'https://example.test/token';
  const keys = await Promise.all(Array.from({ length: 5 }, () => createDpopKey()));
  const firstKey = keys[0];
  const fifthKey = keys[4];
  if (firstKey === undefined || fifthKey === undefined) {
    throw new Error('expected five generated keys');
  }
  const getPublicKey = trackSpy(vi.spyOn(p384, 'getPublicKey'));

  for (const key of keys) {
    dpopProof(key, url);
  }
  expect(getPublicKey).toHaveBeenCalledTimes(5);

  // The oldest key was evicted by the fifth insertion and derives again.
  dpopProof(firstKey, url);
  expect(getPublicKey).toHaveBeenCalledTimes(6);
  // A key still in the cache is reused, and the reinserted key is now cached.
  dpopProof(firstKey, url);
  dpopProof(fifthKey, url);
  expect(getPublicKey).toHaveBeenCalledTimes(6);
});

it('expires cached DPoP derivations after the TTL', async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(1_000_000);
    const key = await createDpopKey();
    const url = 'https://example.test/token';
    const getPublicKey = trackSpy(vi.spyOn(p384, 'getPublicKey'));

    dpopProof(key, url);
    dpopProof(key, url);
    expect(getPublicKey).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(10 * 60 * 1000 + 1);
    dpopProof(key, url);

    expect(getPublicKey).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it('clears memoized DPoP derivations explicitly', async () => {
  const key = await createDpopKey();
  const url = 'https://example.test/token';
  const getPublicKey = trackSpy(vi.spyOn(p384, 'getPublicKey'));

  await dpopThumbprint(key);
  clearDpopKeyCache();
  dpopProof(key, url);
  await dpopThumbprint(key);

  expect(getPublicKey).toHaveBeenCalledTimes(2);
  expect(digestStringAsync).toHaveBeenCalledTimes(2);
});

it('retries thumbprint derivation after a transient digest failure', async () => {
  const key = await createDpopKey();
  const url = 'https://example.test/token';
  const getPublicKey = trackSpy(vi.spyOn(p384, 'getPublicKey'));
  vi.mocked(digestStringAsync).mockRejectedValueOnce(new Error('digest failed'));

  await expect(dpopThumbprint(key)).rejects.toThrow('digest failed');
  expect(getPublicKey).toHaveBeenCalledTimes(1);
  expect(digestStringAsync).toHaveBeenCalledTimes(1);

  const thumbprint = await dpopThumbprint(key);
  const [rawHeader = ''] = dpopProof(key, url).split('.');
  const header = es384HeaderSchema.parse(
    JSON.parse(Buffer.from(rawHeader, 'base64url').toString())
  );

  expect(digestStringAsync).toHaveBeenCalledTimes(2);
  expect(getPublicKey).toHaveBeenCalledTimes(1);
  expect(thumbprint).toBe(
    createHash('sha256').update(JSON.stringify(header.jwk)).digest('base64url')
  );
});
