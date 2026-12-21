import { feedKid, tokenKid, UtsPublicJwkSchema, type UtsPublicJwk } from '@kilocode/uts-contracts';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK } from 'jose';
import { z } from 'zod';

const Ed25519PrivateJwkSchema = z.strictObject({
  kty: z.literal('OKP'),
  crv: z.literal('Ed25519'),
  x: z.string().min(1),
  d: z.string().min(1),
});

const MlDsa87PrivateJwkSchema = z.strictObject({
  kty: z.literal('AKP'),
  alg: z.literal('ML-DSA-87'),
  pub: z.string().min(1),
  priv: z.string().min(1),
});

export const PrivateJwkSchema = z.discriminatedUnion('kty', [
  Ed25519PrivateJwkSchema,
  MlDsa87PrivateJwkSchema,
]);
export type PrivateJwk = z.infer<typeof PrivateJwkSchema>;

/** One signing key as its object stores it; the private half never leaves the object. */
export type KeyMaterial = { kid: string; publicJwk: UtsPublicJwk; privateJwk: PrivateJwk };

/**
 * Generates an ML-DSA-87 (CNSA 2.0, RFC 9964 AKP) key published under the `kid` that `kidOf`
 * builds from its RFC 7638 thumbprint. Existing stored Ed25519 keys remain readable and signable
 * through the normal sliding-window rotation until drained.
 */
async function generateKey(kidOf: (thumbprint: string) => string): Promise<KeyMaterial> {
  const pair = await generateKeyPair('ML-DSA-87', { extractable: true });
  const privateJwk = MlDsa87PrivateJwkSchema.parse(await exportJWK(pair.privateKey));
  const thumbprint = await calculateJwkThumbprint({
    kty: 'AKP',
    alg: 'ML-DSA-87',
    pub: privateJwk.pub,
  });
  const kid = kidOf(thumbprint);
  const publicJwk = UtsPublicJwkSchema.parse({
    kty: 'AKP',
    alg: 'ML-DSA-87',
    pub: privateJwk.pub,
    kid,
    use: 'sig',
  });
  return { kid, publicJwk, privateJwk };
}

/** A token signing key for one signer object (`uts-token-<signer>-<thumbprint>`). */
export async function generateSigningKey(signer: number): Promise<KeyMaterial> {
  return await generateKey(thumbprint => tokenKid(signer, thumbprint));
}

/** A feed-head key for one feed object (`uts-feed-<feed>-<thumbprint>`). */
export async function generateFeedKey(feed: number): Promise<KeyMaterial> {
  return await generateKey(thumbprint => feedKid(feed, thumbprint));
}

export async function importSigningKey(privateJwk: PrivateJwk): Promise<CryptoKey> {
  const alg = privateJwk.kty === 'AKP' ? 'ML-DSA-87' : 'EdDSA';
  const key = await importJWK(privateJwk, alg, { extractable: false });
  if (!(key instanceof CryptoKey)) throw new Error('signing key did not import as a CryptoKey');
  return key;
}
