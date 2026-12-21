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

/** The JWS algorithms a UTS token signing key may carry, from the canonical public JWK schema. */
export const UTS_SIGNING_ALGS = UtsPublicJwkSchema.options.map(option => option.shape.alg.value);
export type UtsSigningAlg = (typeof UTS_SIGNING_ALGS)[number];

export function isUtsSigningAlg(alg: unknown): alg is UtsSigningAlg {
  return typeof alg === 'string' && (UTS_SIGNING_ALGS as readonly string[]).includes(alg);
}

/** One signing key as its object stores it; the private half never leaves the object. */
export type KeyMaterial = { kid: string; publicJwk: UtsPublicJwk; privateJwk: PrivateJwk };

/**
 * Step 2a rollback floor: keep generating Ed25519 keys while `PrivateJwkSchema`, `importSigningKey`,
 * `UtsSignerDO`, `signFeedHead`, and `verifyIdTokenHint` accept and sign both `OKP`/`Ed25519` and
 * `AKP`/`ML-DSA-87`. Once this release is live in production as the rollback floor, Step 2b flips
 * `generateKey` to `ML-DSA-87` with zero rollback risk.
 */
async function generateKey(kidOf: (thumbprint: string) => string): Promise<KeyMaterial> {
  const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const privateJwk = Ed25519PrivateJwkSchema.parse(await exportJWK(pair.privateKey));
  const thumbprint = await calculateJwkThumbprint({ kty: 'OKP', crv: 'Ed25519', x: privateJwk.x });
  const kid = kidOf(thumbprint);
  const publicJwk = UtsPublicJwkSchema.parse({
    kty: 'OKP',
    crv: 'Ed25519',
    x: privateJwk.x,
    kid,
    alg: 'EdDSA',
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
