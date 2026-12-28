import { device_sessions, type User } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  isKiloCredentialExchangeEligible,
  verifyKiloTokenForPolicy,
} from '@kilocode/worker-utils/kilo-token-policy';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { expect } from '@jest/globals';
import { NextRequest } from 'next/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { validateAuthorizationHeader } from '@kilocode/web-shared/lib/tokens';
import { POST as exchangeNativeCredentials } from '@/app/api/auth/native/exchange/route';

// A five-segment base64url JWE spelling at least 100 chars long: the shape
// `classifyAdmissionPayload` requires for an Android Play Integrity payload.
const androidPlayIntegrityPayload = `${'a'.repeat(30)}.${'b'.repeat(30)}.${'c'.repeat(30)}.${'d'.repeat(30)}.${'e'.repeat(30)}`;

export async function expectNonExchangeableCloudAgentToken(
  token: string,
  user: User
): Promise<void> {
  const context = await verifyKiloTokenForPolicy(token, getEnvVariable('NEXTAUTH_SECRET'), {
    audience: CLOUD_AGENT_NEXT_AUDIENCE,
    mode: 'required',
  });
  const { claims } = context;
  expect(claims).toMatchObject({
    aud: CLOUD_AGENT_NEXT_AUDIENCE,
    env: process.env.NODE_ENV,
    kiloUserId: user.id,
    apiTokenPepper: user.api_token_pepper,
    version: 3,
    tokenSource: 'cloud-agent',
    tokenPurpose: 'human-api',
    credentialExchange: false,
    runtimeAdmission: {
      source: 'user',
      authorizationUserId: user.id,
      authorizationPepper: user.api_token_pepper,
    },
  });
  if (typeof claims.exp !== 'number' || typeof claims.iat !== 'number') {
    throw new Error('Expected numeric issued-at and expiration claims');
  }
  // Delegated tokens clamp their expiry to the caller authority token's remaining
  // lifetime, so crossing a wall-clock second boundary during a test legitimately
  // shortens `exp - iat` by the elapsed seconds while never exceeding one hour.
  const oneHourSeconds = 3600;
  const lifetimeSeconds = claims.exp - claims.iat;
  expect(lifetimeSeconds).toBeLessThanOrEqual(oneHourSeconds);
  expect(lifetimeSeconds).toBeGreaterThanOrEqual(oneHourSeconds - 60);
  expect(isKiloCredentialExchangeEligible(context, { legacy: 'five-year-api' })).toBe(false);

  await expect(
    validateAuthorizationHeader(new Headers({ Authorization: `Bearer ${token}` }))
  ).resolves.toMatchObject({ reason: 'audience_not_allowed' });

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
