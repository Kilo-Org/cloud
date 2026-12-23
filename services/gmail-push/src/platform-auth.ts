import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  PlatformCredentialError,
  kiloclawPlatformCredential as resolveKiloclawPlatformCredential,
  type PlatformCredential,
  type PlatformCredentialFailure,
} from '@kilocode/worker-utils/platform-credential';
import { gmailPushBrokerProof } from './secrets';
import type { AppEnv } from './types';

export { PlatformCredentialError };
export type { PlatformCredential, PlatformCredentialFailure };

/**
 * The credential for one KiloClaw platform route, minted over STS for that route's own scope.
 */
export function kiloclawPlatformCredential(
  env: AppEnv,
  target: { audience: string; scope: string },
  ctx?: SecretsExecutionContext
): Promise<PlatformCredential> {
  return resolveKiloclawPlatformCredential(env, target, ctx, {
    brokerProof: () => gmailPushBrokerProof(env),
  });
}
