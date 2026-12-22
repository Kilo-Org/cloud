import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { STS_KILOCLAW_PLATFORM_INBOUND_EMAIL_DELIVER } from '@kilocode/sts-contracts';
import {
  readStsToken,
  type StsTokenUnavailableReason,
} from '@kilocode/worker-utils/sts-sender';
import { kiloclawInboundEmailBrokerProof } from './secrets';
import type { AppEnv } from './types';

/** The resolved credential as the header a request carries. */
export type PlatformCredential = { header: string; value: string };

export type PlatformCredentialFailure = StsTokenUnavailableReason;

/**
 * No credential for the KiloClaw platform delivery. `retryable` is true only for
 * `token_unavailable`: STS gave no token in time and a later attempt can succeed. A denied
 * token or a missing binding needs a policy or deployment change. Neither case ever falls back
 * to `INTERNAL_API_SECRET`; the caller throws either way, so the queue retries within its bound
 * and then dead-letters the message for replay.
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
 * The credential for `POST /api/platform/inbound-email`: an STS bearer for
 * `STS_KILOCLAW_PLATFORM_INBOUND_EMAIL_DELIVER`.
 */
export async function kiloclawPlatformCredential(
  env: AppEnv,
  ctx?: SecretsExecutionContext
): Promise<PlatformCredential> {
  const read = await readStsToken(env.STS, STS_KILOCLAW_PLATFORM_INBOUND_EMAIL_DELIVER, ctx, {
    brokerProof: kiloclawInboundEmailBrokerProof(env),
  });
  if (read.kind === 'unavailable') {
    throw new PlatformCredentialError(read.reason, read.reason === 'token_unavailable');
  }
  return { header: 'authorization', value: `Bearer ${read.token}` };
}
