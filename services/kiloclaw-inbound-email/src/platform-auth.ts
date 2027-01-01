import { brokerProofFromEnv, type SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  STS_KILOCLAW_PLATFORM_INBOUND_EMAIL_DELIVER,
  requireWorkerEnvironment,
} from '@kilocode/sts-contracts';
import {
  PlatformCredentialError,
  kiloclawPlatformCredential as resolveKiloclawPlatformCredential,
  type PlatformCredential,
  type PlatformCredentialFailure,
} from '@kilocode/worker-utils/platform-credential';
import type { AppEnv } from './types';

export { PlatformCredentialError };
export type { PlatformCredential, PlatformCredentialFailure };

/**
 * The credential for `POST /api/platform/inbound-email`: an STS bearer for
 * `STS_KILOCLAW_PLATFORM_INBOUND_EMAIL_DELIVER`.
 */
export function kiloclawPlatformCredential(
  env: AppEnv,
  ctx?: SecretsExecutionContext
): Promise<PlatformCredential> {
  return resolveKiloclawPlatformCredential(env, STS_KILOCLAW_PLATFORM_INBOUND_EMAIL_DELIVER, ctx, {
    brokerProof: () =>
      brokerProofFromEnv(env, 'kiloclaw-inbound-email', requireWorkerEnvironment(env.WORKER_ENV)),
  });
}
