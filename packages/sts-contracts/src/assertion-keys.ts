import { z } from 'zod';

// RFC 7518: each P-384 coordinate is exactly 48 bytes (64 unpadded base64url characters).
const P384Coordinate = z.string().regex(/^[A-Za-z0-9_-]{64}$/);

export const Es384PublicJwkSchema = z.strictObject({
  kty: z.literal('EC'),
  crv: z.literal('P-384'),
  alg: z.literal('ES384'),
  x: P384Coordinate,
  y: P384Coordinate,
});

export const EdDsaPublicJwkSchema = z.strictObject({
  kty: z.literal('OKP'),
  crv: z.literal('Ed25519'),
  alg: z.literal('EdDSA'),
  x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

export const WebAssertionAlgorithmSchema = z.enum([
  EdDsaPublicJwkSchema.shape.alg.value,
  Es384PublicJwkSchema.shape.alg.value,
]);
