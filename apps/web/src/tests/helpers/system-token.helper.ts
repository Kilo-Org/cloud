import { device_sessions, type User } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { verifyKiloToken } from '@kilocode/worker-utils/kilo-token';
import { KILO_API_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  isKiloCredentialExchangeEligible,
  verifyKiloTokenForPolicy,
} from '@kilocode/worker-utils/kilo-token-policy';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { expect } from '@jest/globals';
import { NextRequest } from 'next/server';
import jwt from 'jsonwebtoken';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { validateAuthorizationHeader } from '@kilocode/web-shared/lib/tokens';
import { POST as exchangeNativeCredentials } from '@/app/api/auth/native/exchange/route';

// A five-segment base64url JWE spelling at least 100 chars long: the shape
// `classifyAdmissionPayload` requires for an Android Play Integrity payload.
const androidPlayIntegrityPayload = `${'a'.repeat(30)}.${'b'.repeat(30)}.${'c'.repeat(30)}.${'d'.repeat(30)}.${'e'.repeat(30)}`;

export async function expectNonExchangeableSystemToken(
  token: string,
  user: User,
  tokenSource: string
): Promise<void> {
  const secret = getEnvVariable('NEXTAUTH_SECRET');
  const claims = jwt.verify(token, secret, { algorithms: ['HS256'] });
  if (typeof claims === 'string') throw new Error('Expected an object JWT payload');

  expect(claims).toMatchObject({
    env: process.env.NODE_ENV,
    kiloUserId: user.id,
    apiTokenPepper: user.api_token_pepper,
    version: 3,
    tokenSource,
  });
  if (typeof claims.exp !== 'number' || typeof claims.iat !== 'number') {
    throw new Error('Expected numeric issued-at and expiration claims');
  }
  // Delegated tokens clamp their expiry to the caller authority token's remaining
  // lifetime, so crossing a wall-clock second boundary during a test legitimately
  // shortens `exp - iat` by the elapsed seconds while never exceeding 30 days.
  const thirtyDaysSeconds = 30 * 24 * 60 * 60;
  const lifetimeSeconds = claims.exp - claims.iat;
  expect(lifetimeSeconds).toBeLessThanOrEqual(thirtyDaysSeconds);
  expect(lifetimeSeconds).toBeGreaterThanOrEqual(thirtyDaysSeconds - 60);
  expect(Object.keys(claims).sort()).toEqual(
    ['apiTokenPepper', 'env', 'exp', 'iat', 'kiloUserId', 'tokenSource', 'version'].sort()
  );

  const authorization = await validateAuthorizationHeader(
    new Headers({ Authorization: `Bearer ${token}` })
  );
  expect(authorization).toMatchObject({
    kiloUserId: user.id,
    apiTokenPepper: user.api_token_pepper,
    tokenSource,
  });

  await expect(verifyKiloToken(token, secret)).resolves.toMatchObject({
    kiloUserId: user.id,
    tokenSource,
  });
  const context = await verifyKiloTokenForPolicy(token, secret, {
    audience: KILO_API_AUDIENCE,
    mode: 'allow-legacy',
  });
  expect(isKiloCredentialExchangeEligible(context, { legacy: 'five-year-api' })).toBe(false);

  const getSessions = () =>
    db
      .select({ id: device_sessions.id })
      .from(device_sessions)
      .where(eq(device_sessions.kilo_user_id, user.id))
      .orderBy(device_sessions.id);
  const sessionsBefore = await getSessions();
  const response = await exchangeNativeCredentials(
    new NextRequest(`${APP_URL}/api/auth/native/exchange`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        admission: {
          platform: 'android',
          kind: 'assertion',
          challenge: 'challenge',
          payload: androidPlayIntegrityPayload,
        },
      }),
    })
  );
  expect(response.status).toBe(401);
  const body = await response.json();
  expect(body).not.toHaveProperty('token');
  expect(body).not.toHaveProperty('refreshToken');
  expect(await getSessions()).toEqual(sessionsBefore);
}
