import {
  feedKid,
  oidcKid,
  tokenKid,
  UtsPublicJwkSchema,
  type UtsPublicJwk,
} from '@kilocode/uts-contracts';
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

export const Es384PrivateJwkSchema = z.strictObject({
  kty: z.literal('EC'),
  crv: z.literal('P-384'),
  x: z.string().min(1),
  y: z.string().min(1),
  d: z.string().min(1),
});

export const PrivateJwkSchema = z.discriminatedUnion('kty', [
  Ed25519PrivateJwkSchema,
  MlDsa87PrivateJwkSchema,
  Es384PrivateJwkSchema,
]);
export type PrivateJwk = z.infer<typeof PrivateJwkSchema>;

/** The JWS algorithms an access-token (`uts-token-`) signing key may carry; never `ES384`. */
export const UTS_SIGNING_ALGS = ['ML-DSA-87', 'EdDSA'] as const;
export type UtsSigningAlg = (typeof UTS_SIGNING_ALGS)[number];

/**
 * The JWS algorithms an ID or Logout Token may carry: `ML-DSA-87` by default, `ES384` (CNSA 1.0)
 * for a client whose metadata asks for it, and `EdDSA` while the last such keys drain.
 */
export const UTS_ID_TOKEN_SIGNING_ALGS = ['ML-DSA-87', 'ES384', 'EdDSA'] as const;
export type IdTokenSigningAlg = (typeof UTS_ID_TOKEN_SIGNING_ALGS)[number];

/** The algorithms a client document can ask for by `id_token_signed_response_alg`. */
export const UTS_CLIENT_ID_TOKEN_ALGS = ['ML-DSA-87', 'ES384'] as const;
export type ClientIdTokenAlg = (typeof UTS_CLIENT_ID_TOKEN_ALGS)[number];

export function isIdTokenSigningAlg(alg: unknown): alg is IdTokenSigningAlg {
  return typeof alg === 'string' && (UTS_ID_TOKEN_SIGNING_ALGS as readonly string[]).includes(alg);
}

export function isUtsSigningAlg(alg: unknown): alg is UtsSigningAlg {
  return typeof alg === 'string' && (UTS_SIGNING_ALGS as readonly string[]).includes(alg);
}

/** One signing key as its object stores it; the private half never leaves the object. */
export type KeyMaterial = { kid: string; publicJwk: UtsPublicJwk; privateJwk: PrivateJwk };

/**
 * Step 2b CNSA 2.0 keygen flip: generate `ML-DSA-87` (`AKP`, RFC 9964) keys for all new rotations.
 * Existing active `Ed25519` keys continue signing until the next scheduled sliding-window rotation
 * promotes the pre-published `ML-DSA-87` `next` key, and remain in JWKS through full token drain.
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

/** An `ES384` key for one signer object's OIDC tokens (`uts-oidc-<signer>-<thumbprint>`). */
export async function generateEs384OidcKey(signer: number): Promise<KeyMaterial> {
  const pair = await generateKeyPair('ES384', { extractable: true });
  const privateJwk = Es384PrivateJwkSchema.parse(await exportJWK(pair.privateKey));
  const { kty, crv, x, y } = privateJwk;
  const kid = oidcKid(signer, await calculateJwkThumbprint({ kty, crv, x, y }));
  const publicJwk = UtsPublicJwkSchema.parse({ kty, crv, x, y, kid, alg: 'ES384', use: 'sig' });
  return { kid, publicJwk, privateJwk };
}

const ALG_BY_KEY_TYPE = { AKP: 'ML-DSA-87', EC: 'ES384', OKP: 'EdDSA' } as const;

export async function importSigningKey(privateJwk: PrivateJwk): Promise<CryptoKey> {
  const alg = ALG_BY_KEY_TYPE[privateJwk.kty];
  const key = await importJWK(privateJwk, alg, { extractable: false });
  if (!(key instanceof CryptoKey)) throw new Error('signing key did not import as a CryptoKey');
  return key;
}
