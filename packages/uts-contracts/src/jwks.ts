import {
  MlDsa87PublicJwkSchema,
  signerOfTokenKid,
  UTS_FEED_KID_PREFIX,
  UTS_SIGNER_COUNT,
  UTS_TOKEN_KID_PATTERN,
  UTS_TOKEN_KID_PREFIX,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';

export {
  signerOfTokenKid,
  UTS_FEED_KID_PREFIX,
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

export function tokenKid(signer: number, thumbprint: string): string {
  const index = UtsSignerIndexSchema.parse(signer);
  return `${UTS_TOKEN_KID_PREFIX}${String(index).padStart(2, '0')}-${Base64Url32Schema.parse(thumbprint)}`;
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
export const UtsPublicJwkSchema = z.discriminatedUnion('kty', [
  Ed25519PublicJwkSchema,
  MlDsa87PublicJwkSchema,
]);
export type UtsPublicJwk = z.infer<typeof UtsPublicJwkSchema>;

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
