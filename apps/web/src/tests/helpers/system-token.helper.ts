import type { User } from '@kilocode/db/schema';
import { verifyKiloToken } from '@kilocode/worker-utils/kilo-token';
import { KILO_API_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  isKiloCredentialExchangeEligible,
  verifyKiloTokenForPolicy,
} from '@kilocode/worker-utils/kilo-token-policy';
import { expect } from '@jest/globals';
import jwt from 'jsonwebtoken';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { validateAuthorizationHeader } from '@kilocode/web-shared/lib/tokens';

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
  expect(claims.exp - claims.iat).toBe(30 * 24 * 60 * 60);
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
}
