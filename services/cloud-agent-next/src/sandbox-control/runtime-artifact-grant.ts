import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { verifyGrant } from './grant-verification.js';
import { SHA256_PATTERN } from './runtime-release.js';

const audience = 'cloud-agent-runtime-artifact-read';
export const RUNTIME_ARTIFACT_GRANT_MAX_HEADER_LENGTH = 4096;
const hashesSchema = z.tuple([z.string().regex(SHA256_PATTERN), z.string().regex(SHA256_PATTERN)]);
const grantSchema = z
  .object({
    type: z.literal('runtime_artifact_read'),
    aud: z.literal(audience),
    hashes: hashesSchema,
    iat: z.number().int().nonnegative(),
    exp: z.number().nonnegative(),
  })
  .strict();
export type RuntimeArtifactGrant = { hashes: [string, string] };

/** Never persist the result. The allocation's latest first-connect deadline owns expiry. */
export function mintRuntimeArtifactGrant(
  hashes: [string, string],
  secret: string,
  expiresAt: number
): string {
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())
    throw new Error('Runtime grant deadline passed');
  return jwt.sign(
    { type: 'runtime_artifact_read', hashes: hashesSchema.parse(hashes), exp: expiresAt / 1000 },
    secret,
    { algorithm: 'HS384', audience }
  );
}

export function validateRuntimeArtifactGrant(
  authorization: string | null,
  secret: string | null
): RuntimeArtifactGrant | undefined {
  const grant = verifyGrant(authorization, secret, grantSchema, { audience });
  return grant ? { hashes: grant.hashes } : undefined;
}
