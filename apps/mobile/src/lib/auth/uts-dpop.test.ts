/* eslint-disable import/no-nodejs-modules -- Verify the device's ES384/ES256 proof with Node's independent implementation. */
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { p256 } from '@noble/curves/nist.js';
import { bytesToHex } from '@noble/curves/utils.js';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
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
