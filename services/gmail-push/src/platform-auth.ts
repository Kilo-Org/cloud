import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  PlatformCredentialError,
  kiloclawPlatformCredential as resolveKiloclawPlatformCredential,
  type PlatformCredential,
  type PlatformCredentialFailure,
} from '@kilocode/worker-utils/platform-credential';
import { gmailPushBrokerProof, readGmailPushSecret } from './secrets';
import type { AppEnv } from './types';

export { PlatformCredentialError };
export type { PlatformCredential, PlatformCredentialFailure };

/**
 * The credential for one KiloClaw platform route, minted for that route's own scope. Production
 * (`WORKER_ENV=production`) pins STS; local development reads `KILOCLAW_PLATFORM_AUTH` (legacy
 * by default) so the shared-secret header stays available without a local STS mint.
 */
export function kiloclawPlatformCredential(
  env: AppEnv,
  target: { audience: string; scope: string },
  ctx?: SecretsExecutionContext
): Promise<PlatformCredential> {
  return resolveKiloclawPlatformCredential(env, target, ctx, {
    brokerProof: () => gmailPushBrokerProof(env),
    readLegacySecret: () => readGmailPushSecret(env, 'INTERNAL_API_SECRET', ctx),
  });
}
