import { z } from 'zod';
import { Base64Url32Schema, Base64Url48Schema } from './service-names';

export const Es384PublicJwkSchema = z.strictObject({
  kty: z.literal('EC'),
  crv: z.literal('P-384'),
  alg: z.literal('ES384'),
  x: Base64Url48Schema,
  y: Base64Url48Schema,
});

export const EdDsaPublicJwkSchema = z.strictObject({
  kty: z.literal('OKP'),
  crv: z.literal('Ed25519'),
  alg: z.literal('EdDSA'),
  x: Base64Url32Schema,
});

export const WebAssertionAlgorithmSchema = z.enum([
  EdDsaPublicJwkSchema.shape.alg.value,
  Es384PublicJwkSchema.shape.alg.value,
]);
