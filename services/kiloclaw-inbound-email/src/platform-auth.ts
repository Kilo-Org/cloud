import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { STS_KILOCLAW_PLATFORM_INBOUND_EMAIL_DELIVER } from '@kilocode/sts-contracts';
import {
  readStsToken,
  senderAuth,
  type StsTokenUnavailableReason,
} from '@kilocode/worker-utils/sts-sender';
import { kiloclawInboundEmailBrokerProof, readKiloclawInboundEmailSecret } from './secrets';
import type { AppEnv } from './types';

/** The resolved credential as the header a request carries. */
export type PlatformCredential = { header: string; value: string };

export type PlatformCredentialFailure =
  | StsTokenUnavailableReason
  | 'auth_misconfigured'
  | 'secret_missing';

/**
 * No credential for the KiloClaw platform delivery. `retryable` is true only for
 * `token_unavailable`: STS gave no token in time and a later attempt can succeed. A denied
 * token, a missing binding and a misconfigured switch need a policy or deployment change.
 * Neither case ever falls back to `INTERNAL_API_SECRET`; the caller throws either way, so the
 * queue retries within its bound and then dead-letters the message for replay.
 */
export class PlatformCredentialError extends Error {
  constructor(
    readonly reason: PlatformCredentialFailure,
    readonly retryable: boolean
  ) {
    super(`KiloClaw platform credential unavailable: ${reason}`);
    this.name = 'PlatformCredentialError';
  }
}

/**
 * The credential for `POST /api/platform/inbound-email`. Production (`WORKER_ENV=production`)
 * pins an STS bearer for `STS_KILOCLAW_PLATFORM_INBOUND_EMAIL_DELIVER`; local development
 * reads `KILOCLAW_PLATFORM_AUTH` (legacy by default) so the shared-secret header stays
 * available without a local STS mint.
 */
export async function kiloclawPlatformCredential(
  env: AppEnv,
  ctx?: SecretsExecutionContext
): Promise<PlatformCredential> {
  const mode = env.WORKER_ENV === 'production' ? 'sts' : senderAuth(env.KILOCLAW_PLATFORM_AUTH);
  if (mode === null) throw new PlatformCredentialError('auth_misconfigured', false);
  if (mode === 'legacy') {
    const secret = await readKiloclawInboundEmailSecret(env, 'INTERNAL_API_SECRET', ctx);
    if (!secret) throw new PlatformCredentialError('secret_missing', false);
    return { header: 'x-internal-api-key', value: secret };
  }
  const read = await readStsToken(env.STS, STS_KILOCLAW_PLATFORM_INBOUND_EMAIL_DELIVER, ctx, {
    brokerProof: kiloclawInboundEmailBrokerProof(env),
  });
  if (read.kind === 'unavailable') {
    throw new PlatformCredentialError(read.reason, read.reason === 'token_unavailable');
  }
  return { header: 'authorization', value: `Bearer ${read.token}` };
}
