import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  STS_KILOCLAW_PLATFORM_LIFECYCLE_WRITE,
  STS_WEB_KILOCLAW_BILLING_SIDE_EFFECTS_WRITE,
} from '@kilocode/sts-contracts';
import { readStsToken, senderAuth } from '@kilocode/worker-utils/sts-sender';
import {
  webInternalCredential,
  type WebInternalCredentialFailure,
} from '@kilocode/worker-utils/web-internal-credential';
import { kiloclawBillingBrokerProof, readKiloclawBillingSecret } from './secrets.js';
import type { BillingWorkerEnv } from './types.js';

/** The resolved credential as the header a request carries. */
export type SenderCredential = { header: string; value: string };

export type SenderCredentialFailure =
  | WebInternalCredentialFailure
  | 'auth_misconfigured'
  | 'secret_missing';

/**
 * No credential for an outbound call. `retryable` is true only for `token_unavailable`: STS gave
 * no token in time and a later queue attempt can succeed. A denied token, a missing binding and a
 * misconfigured switch need a policy or deployment change; the queue handler decides per kind
 * whether to ack early or retry to the DLQ. Neither case ever falls back to
 * `INTERNAL_API_SECRET`.
 */
export class SenderCredentialError extends Error {
  constructor(
    readonly reason: SenderCredentialFailure,
    readonly retryable: boolean
  ) {
    super(`Outbound credential unavailable: ${reason}`);
    this.name = 'SenderCredentialError';
  }
}

export function isNonRetryableSenderCredentialError(error: unknown): boolean {
  return error instanceof SenderCredentialError && !error.retryable;
}

/**
 * The credential for the web app's billing side-effects route: production pins an STS bearer;
 * outside production, requests keep the legacy shared-secret header (Web's receiver only admits
 * the shared key outside production).
 */
export async function billingSideEffectsCredential(
  env: BillingWorkerEnv,
  url: string,
  ctx?: SecretsExecutionContext
): Promise<SenderCredential> {
  const credential = await webInternalCredential(
    env.WORKER_ENV === 'production' ? { auth: 'sts', STS: env.STS } : { auth: 'legacy' },
    STS_WEB_KILOCLAW_BILLING_SIDE_EFFECTS_WRITE,
    {
      header: 'x-internal-api-key',
      secret: () => readKiloclawBillingSecret(env, 'INTERNAL_API_SECRET', ctx),
    },
    url,
    { ctx, brokerProof: () => kiloclawBillingBrokerProof(env) }
  );
  if (credential.kind === 'unavailable') {
    throw new SenderCredentialError(credential.reason, credential.reason === 'token_unavailable');
  }
  return { header: credential.header, value: credential.value };
}

/**
 * The credential for KiloClaw's platform lifecycle routes. Production pins an STS bearer for
 * `STS_KILOCLAW_PLATFORM_LIFECYCLE_WRITE`; local development reads `KILOCLAW_PLATFORM_AUTH`
 * (legacy by default) so the shared-secret header stays available without a local STS mint.
 */
export async function kiloclawPlatformCredential(
  env: BillingWorkerEnv,
  ctx?: SecretsExecutionContext
): Promise<SenderCredential> {
  const mode = env.WORKER_ENV === 'production' ? 'sts' : senderAuth(env.KILOCLAW_PLATFORM_AUTH);
  if (mode === null) throw new SenderCredentialError('auth_misconfigured', false);
  if (mode === 'legacy') {
    const secret = await readKiloclawBillingSecret(env, 'INTERNAL_API_SECRET', ctx);
    if (!secret) throw new SenderCredentialError('secret_missing', false);
    return { header: 'x-internal-api-key', value: secret };
  }
  const read = await readStsToken(env.STS, STS_KILOCLAW_PLATFORM_LIFECYCLE_WRITE, ctx, {
    brokerProof: kiloclawBillingBrokerProof(env),
  });
  if (read.kind === 'unavailable') {
    throw new SenderCredentialError(read.reason, read.reason === 'token_unavailable');
  }
  return { header: 'authorization', value: `Bearer ${read.token}` };
}
