import jwt from 'jsonwebtoken';
import type { z } from 'zod';

const maximumAuthorizationLength = 4096;

export function verifyGrant<G extends { iat: number; exp: number }>(
  authorization: string | null,
  secret: string | null,
  schema: z.ZodType<G>,
  options: { audience?: string; maximumLifetimeSeconds?: (grant: G) => number } = {}
): G | undefined {
  if (!secret || !authorization || authorization.length > maximumAuthorizationLength)
    return undefined;
  const match = /^Bearer (\S+)$/.exec(authorization);
  if (!match) return undefined;
  try {
    const parsed = schema.safeParse(
      jwt.verify(match[1], secret, { algorithms: ['HS384', 'HS256'], audience: options.audience })
    );
    if (!parsed.success) return undefined;
    const { iat, exp } = parsed.data;
    if (exp <= iat || iat > Date.now() / 1000 + 30) return undefined;
    if (options.maximumLifetimeSeconds && exp - iat > options.maximumLifetimeSeconds(parsed.data))
      return undefined;
    return parsed.data;
  } catch {
    return undefined;
  }
}
