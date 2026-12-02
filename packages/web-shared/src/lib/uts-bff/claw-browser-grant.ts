import 'server-only';
import {
  CLAW_BROWSER_GRANT_TTL_SECONDS,
  ClawBrowserGrantClaimsSchema,
  UTS_ACCESS_TOKEN_TYPE,
  type ClawBrowserGrantTarget,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { errors, jwtVerify, type JWTVerifyGetKey } from 'jose';

export async function verifyClawBrowserGrant(
  token: string,
  keys: JWTVerifyGetKey,
  expected: ClawBrowserGrantTarget & {
    issuer: string;
    environment: UtsEnvironment;
    actor: string;
    sessionId: string;
  }
): Promise<{ expiresAt: number } | 'denied' | 'unavailable'> {
  let payload: unknown;
  try {
    ({ payload } = await jwtVerify(token, keys, {
      algorithms: ['EdDSA'],
      typ: UTS_ACCESS_TOKEN_TYPE,
      issuer: expected.issuer,
      audience: 'kilo-api',
      maxTokenAge: CLAW_BROWSER_GRANT_TTL_SECONDS,
    }));
  } catch (error) {
    return error instanceof errors.JWKSTimeout || !(error instanceof errors.JOSEError)
      ? 'unavailable'
      : 'denied';
  }
  const grant = ClawBrowserGrantClaimsSchema.safeParse(payload);
  if (!grant.success) return 'denied';
  const claims = grant.data;
  return claims.env === expected.environment &&
    claims.sub === expected.actor &&
    claims.sid === expected.sessionId &&
    claims.scope === expected.scope &&
    claims.claw_instance === expected.claw_instance &&
    claims.org === expected.org
    ? { expiresAt: claims.exp }
    : 'denied';
}
