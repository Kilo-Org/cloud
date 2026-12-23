import {
  MlDsa87PublicJwkSchema,
  signerOfOidcKid,
  signerOfTokenKid,
  UTS_FEED_KID_PREFIX,
  UTS_OIDC_KID_PATTERN,
  UTS_OIDC_KID_PREFIX,
  UTS_SIGNER_COUNT,
  UTS_TOKEN_KID_PATTERN,
  UTS_TOKEN_KID_PREFIX,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';

export {
  signerOfOidcKid,
  signerOfTokenKid,
  UTS_FEED_KID_PREFIX,
  UTS_OIDC_KID_PATTERN,
  UTS_OIDC_KID_PREFIX,
  UTS_SIGNER_COUNT,
  UTS_TOKEN_KID_PREFIX,
} from '@kilocode/sts-contracts/service-names';

/** A base64url value of 32 bytes without padding: an Ed25519 public key or a SHA-256 digest. */
const Base64Url32Schema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const UtsSignerIndexSchema = z
  .number()
  .int()
  .min(0)
  .max(UTS_SIGNER_COUNT - 1);

/**
 * The `kid` of a token signing key: `uts-token-<signer, two digits>-<RFC 7638 thumbprint>`. The
 * prefix names the key's role. The feed keys in the same key set carry `UTS_FEED_KID_PREFIX`, so a
 * verifier selects token keys by this prefix and never accepts a feed key for a token.
 */
export const UtsTokenKidSchema = z
  .string()
  .regex(UTS_TOKEN_KID_PATTERN)
  .refine(kid => signerOfTokenKid(kid) !== null, 'signer index out of range');

function signerKid(prefix: string, signer: number, thumbprint: string): string {
  const index = UtsSignerIndexSchema.parse(signer);
  return `${prefix}${String(index).padStart(2, '0')}-${Base64Url32Schema.parse(thumbprint)}`;
}

export function tokenKid(signer: number, thumbprint: string): string {
  return signerKid(UTS_TOKEN_KID_PREFIX, signer, thumbprint);
}

/**
 * The `kid` of an OIDC signing key: `uts-oidc-<signer, two digits>-<RFC 7638 thumbprint>`. It signs
 * ID and Logout Tokens for relying parties only; an access-token verifier selects `uts-token-`.
 */
export const UtsOidcKidSchema = z
  .string()
  .regex(UTS_OIDC_KID_PATTERN)
  .refine(kid => signerOfOidcKid(kid) !== null, 'signer index out of range');

export function oidcKid(signer: number, thumbprint: string): string {
  return signerKid(UTS_OIDC_KID_PREFIX, signer, thumbprint);
}

/** The `kid` of any key a signer object holds: a token key or an OIDC key, never a feed key. */
export const UtsSignerKidSchema = z.union([UtsTokenKidSchema, UtsOidcKidSchema]);

/** The signer object that holds the key a `UtsSignerKidSchema` value names, or null for another. */
export function signerOfSignerKid(kid: string): number | null {
  return signerOfTokenKid(kid) ?? signerOfOidcKid(kid);
}

/** Design 5.6: two revocation-feed objects, each with its own head-signing keys. */
export const UTS_FEED_COUNT = 2;

export const UtsFeedIndexSchema = z
  .number()
  .int()
  .min(0)
  .max(UTS_FEED_COUNT - 1);

const FEED_KID_PATTERN = /^uts-feed-(\d)-[A-Za-z0-9_-]{43}$/;

/** The `kid` of a feed-head key: `uts-feed-<feed object, one digit>-<RFC 7638 thumbprint>`. */
export function feedKid(feed: number, thumbprint: string): string {
  const index = UtsFeedIndexSchema.parse(feed);
  return `${UTS_FEED_KID_PREFIX}${index}-${Base64Url32Schema.parse(thumbprint)}`;
}

/** The feed object a feed `kid` names, or null when the value is not a feed `kid`. */
export function feedOfFeedKid(kid: string): number | null {
  const match = FEED_KID_PATTERN.exec(kid);
  if (match === null) return null;
  const index = UtsFeedIndexSchema.safeParse(Number(match[1]));
  return index.success ? index.data : null;
}

const Ed25519PublicJwkSchema = z.strictObject({
  kty: z.literal('OKP'),
  crv: z.literal('Ed25519'),
  x: Base64Url32Schema,
  kid: z.string().min(1),
  alg: z.literal('EdDSA'),
  use: z.literal('sig'),
});

/** A base64url P-384 coordinate: 48 bytes without padding. */
const P384CoordinateSchema = z.string().regex(/^[A-Za-z0-9_-]{64}$/);

/**
 * A CNSA 1.0 `ES384` public key. Its `kid` is always an OIDC `kid`, so an `ES384` key can never be
 * published under the prefix access-token and feed verifiers select.
 */
export const Es384PublicJwkSchema = z.strictObject({
  kty: z.literal('EC'),
  crv: z.literal('P-384'),
  x: P384CoordinateSchema,
  y: P384CoordinateSchema,
  kid: UtsOidcKidSchema,
  alg: z.literal('ES384'),
  use: z.literal('sig'),
});

export const UtsPublicJwkSchema = z.discriminatedUnion('kty', [
  Ed25519PublicJwkSchema,
  MlDsa87PublicJwkSchema,
  Es384PublicJwkSchema,
]);
export type UtsPublicJwk = z.infer<typeof UtsPublicJwkSchema>;

/** The signer object that publishes `key`: named by an OIDC `kid` for `ES384`, else a token `kid`. */
export function signerOfPublicJwk(key: UtsPublicJwk): number | null {
  return key.kty === 'EC' ? signerOfOidcKid(key.kid) : signerOfTokenKid(key.kid);
}

function uniqueKids(keys: readonly UtsPublicJwk[]): boolean {
  return new Set(keys.map(key => key.kid)).size === keys.length;
}

/**
 * The UTS key set the feed Worker serves at `jwks_uri`: the current and next key of every signer
 * object and of both feed objects, plus each retired key until it leaves (design 5.6, 5.7).
 */
export const UtsJwksSchema = z.strictObject({
  keys: z.array(UtsPublicJwkSchema).min(1).refine(uniqueKids, 'duplicate kid'),
});
export type UtsJwks = z.infer<typeof UtsJwksSchema>;
