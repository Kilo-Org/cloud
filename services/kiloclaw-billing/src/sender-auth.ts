import { brokerProofFromEnv, type SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  STS_KILOCLAW_PLATFORM_LIFECYCLE_WRITE,
  STS_WEB_KILOCLAW_BILLING_SIDE_EFFECTS_WRITE,
  requireWorkerEnvironment,
} from '@kilocode/sts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import {
  webStsCredential,
  type WebInternalCredentialFailure,
} from '@kilocode/worker-utils/web-internal-credential';
import type { BillingWorkerEnv } from './types.js';

/** The resolved credential as the header a request carries. */
export type SenderCredential = { header: string; value: string };

export type SenderCredentialFailure = WebInternalCredentialFailure;

/**
 * No credential for an outbound call. `retryable` is true only for `token_unavailable`: STS gave
 * no token in time and a later queue attempt can succeed. A denied token or a missing binding
 * needs a policy or deployment change; the queue handler decides per kind whether to ack early or
 * retry to the DLQ. Neither case ever falls back to `INTERNAL_API_SECRET`.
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
 * The credential for the web app's billing side-effects route: an STS bearer for
 * `STS_WEB_KILOCLAW_BILLING_SIDE_EFFECTS_WRITE`. Production pins `WEB_PRODUCTION_ORIGINS` by
 * omitting `STS_ISSUER`; local development passes `STS_ISSUER` so loopback `sts-local` can
 * target the local web app.
 */
export async function billingSideEffectsCredential(
  env: BillingWorkerEnv,
  url: string,
  ctx?: SecretsExecutionContext
): Promise<SenderCredential> {
  const workerEnv = requireWorkerEnvironment(env.WORKER_ENV);
  const credential = await webStsCredential(
    workerEnv === 'development' ? { STS: env.STS, STS_ISSUER: env.STS_ISSUER } : { STS: env.STS },
    STS_WEB_KILOCLAW_BILLING_SIDE_EFFECTS_WRITE,
    url,
    { ctx, brokerProof: () => brokerProofFromEnv(env, 'kiloclaw-billing', workerEnv) }
  );
  if (credential.kind === 'unavailable') {
    throw new SenderCredentialError(credential.reason, credential.reason === 'token_unavailable');
  }
  return { header: credential.header, value: credential.value };
}

/**
 * The credential for KiloClaw's platform lifecycle routes: an STS bearer for
 * `STS_KILOCLAW_PLATFORM_LIFECYCLE_WRITE`.
 */
export async function kiloclawPlatformCredential(
  env: BillingWorkerEnv,
  ctx?: SecretsExecutionContext
): Promise<SenderCredential> {
  const workerEnv = requireWorkerEnvironment(env.WORKER_ENV);
  const read = await readStsToken(env.STS, STS_KILOCLAW_PLATFORM_LIFECYCLE_WRITE, ctx, {
    brokerProof: brokerProofFromEnv(env, 'kiloclaw-billing', workerEnv),
  });
  if (read.kind === 'unavailable') {
    throw new SenderCredentialError(read.reason, read.reason === 'token_unavailable');
  }
  return { header: 'authorization', value: `Bearer ${read.token}` };
}
