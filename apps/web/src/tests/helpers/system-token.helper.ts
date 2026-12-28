import type { User } from '@kilocode/db/schema';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  isKiloCredentialExchangeEligible,
  verifyKiloTokenForPolicy,
} from '@kilocode/worker-utils/kilo-token-policy';
import { expect } from '@jest/globals';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { validateAuthorizationHeader } from '@kilocode/web-shared/lib/tokens';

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
}
